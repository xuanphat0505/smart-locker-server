import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Payment, PaymentDocument } from '../schemas/payment.schema';
import { PaymentMethod, PaymentStatus } from '../enums/payment.enums';
import { SepayWebhookDto } from '../dto';
import {
  getSepayBankAccount,
  isTransferToAccount,
  lookupOrderInvoiceByPayCode,
  parseOrderCodeFromContent,
  parseSepayPgCodeFromContent,
} from '../utils/payment-gateway.util';
import {
  calculateRemaining,
  isFullyPaid,
  resolveTransactionId,
} from '../utils/payment-receipt.util';
import { PaymentSettlementService } from './payment-settlement.service';

// Trạng thái đơn hàng của cổng SePay PG khi tiền đã được thu thành công
const PG_ORDER_CAPTURED_STATUS = 'CAPTURED';

// Dịch vụ tiếp nhận webhook SePay: xác thực chữ ký, ghi nhận khoản tiền chống trùng và chốt đơn khi đã nhận đủ
@Injectable()
export class SepayWebhookService {
  private readonly logger = new Logger(SepayWebhookService.name);

  constructor(
    @InjectModel(Payment.name)
    private readonly paymentModel: Model<PaymentDocument>,
    private readonly paymentSettlementService: PaymentSettlementService,
  ) {}

  // Xử lý dữ liệu webhook từ SePay để tự động gạch nợ và phân nhánh nghiệp vụ an toàn
  async handleSepayWebhook(dto: SepayWebhookDto, authHeader?: string, xSecretKey?: string) {
    const expectedSecret =
      process.env.SEPAY_WEBHOOK_SECRET || process.env.SEPAY_SECRET_KEY || process.env.SECRET_KEY;

    if (expectedSecret) {
      const token = xSecretKey || authHeader?.replace(/^(Apikey|Bearer)\s+/i, '').trim();

      if (token !== expectedSecret) {
        this.logger.warn(
          `[SEPAY_WEBHOOK] Token xác thực webhook không hợp lệ (${token ? 'sai giá trị' : 'thiếu token'})`,
        );
        throw new UnauthorizedException('Chữ ký xác thực webhook SePay không hợp lệ');
      }
    }

    const isPgIpn =
      dto.notification_type === 'ORDER_PAID' || Boolean(dto.order?.order_invoice_number);

    let orderCode: number | null = null;
    let transferAmount = 0;
    let referenceCode: string | undefined;
    let sepayTransactionId: string | undefined;

    if (isPgIpn && dto.order?.order_status !== PG_ORDER_CAPTURED_STATUS) {
      this.logger.warn(
        `[SEPAY_WEBHOOK] Bỏ qua IPN PG vì trạng thái đơn không phải ${PG_ORDER_CAPTURED_STATUS}: ${dto.order?.order_status}`,
      );
      return {
        success: false,
        message: 'Đơn hàng cổng thanh toán chưa ở trạng thái đã thanh toán',
      };
    }

    // Giao dịch chuyển khoản ngân hàng phải vào đúng tài khoản thụ hưởng đã cấu hình
    if (!isPgIpn) {
      const bankAccount = getSepayBankAccount();
      if (!bankAccount || !isTransferToAccount(dto, bankAccount)) {
        this.logger.warn(
          `[SEPAY_WEBHOOK] Bỏ qua giao dịch vào tài khoản không khớp cấu hình (accountNumber=${dto.accountNumber}, subAccount=${dto.subAccount})`,
        );
        return { success: false, message: 'Giao dịch không vào tài khoản thụ hưởng của hệ thống' };
      }
    }

    if (isPgIpn && dto.order) {
      orderCode = parseInt(String(dto.order.order_invoice_number), 10);
      transferAmount = parseFloat(String(dto.order.order_amount || 0));
      sepayTransactionId = String(dto.order.order_id || '');
      referenceCode = dto.order.transaction_id || dto.order.order_id;
      this.logger.log(
        `[SEPAY_WEBHOOK] Tiếp nhận IPN Cổng thanh toán SePay PG cho đơn hàng #${orderCode} - Trạng thái: ${dto.order.order_status}`,
      );
    } else {
      orderCode = parseOrderCodeFromContent(dto.content || '');

      // Tra cứu ngược mã đơn hàng nếu nội dung chuyển khoản chứa mã phiên PAY của cổng SePay
      if (!orderCode && dto.content) {
        const payCode = parseSepayPgCodeFromContent(dto.content);
        if (payCode) {
          this.logger.log(
            `[SEPAY_WEBHOOK] Phát hiện mã phiên SePay PG ${payCode} trong nội dung: ${dto.content}, đang tra cứu mã đơn hàng...`,
          );
          orderCode = await lookupOrderInvoiceByPayCode(payCode);
          if (orderCode) {
            this.logger.log(
              `[SEPAY_WEBHOOK] Đã tra cứu thành công mã phiên ${payCode} thành đơn hàng #${orderCode}`,
            );
          }
        }
      }

      transferAmount = Number(dto.transferAmount || 0);
      sepayTransactionId = dto.id ? String(dto.id) : undefined;
      referenceCode = dto.referenceCode;
    }

    if (!orderCode) {
      this.logger.warn(
        `[SEPAY_WEBHOOK] Không trích xuất được orderCode từ nội dung chuyển khoản: ${dto.content || JSON.stringify(dto)}`,
      );
      return {
        success: false,
        message: 'Nội dung chuyển khoản không chứa mã đơn hàng orderCode hợp lệ',
      };
    }

    const { transactionId, isDedupable } = resolveTransactionId({
      sepayTransactionId,
      referenceCode,
    });
    if (!isDedupable) {
      this.logger.warn(
        `[SEPAY_WEBHOOK] Giao dịch cho đơn #${orderCode} không có mã giao dịch, không thể chống tính trùng nếu cổng gửi lại`,
      );
    }
    const receivedNow = Number.isFinite(transferAmount) ? Math.max(0, transferAmount) : 0;

    // Bước 1: ghi nhận khoản tiền vào đơn, bỏ qua nếu mã giao dịch này đã được tính trước đó
    let recorded = await this.recordReceipt(orderCode, transactionId, receivedNow, dto);

    if (!recorded) {
      if (await this.isAlreadyHandled(orderCode, transactionId)) {
        return this.alreadyProcessedResult(orderCode);
      }

      // Đơn trong nội dung chuyển khoản đã bị hủy do đổi biểu phí: ghi tiền vào đơn chờ thay thế
      const replacementOrderCode = await this.findReplacementOrderCode(orderCode);
      if (replacementOrderCode) {
        this.logger.warn(
          `[SEPAY_WEBHOOK] Đơn #${orderCode} đã bị hủy, chuyển khoản này được ghi vào đơn thay thế #${replacementOrderCode}`,
        );
        orderCode = replacementOrderCode;
        recorded = await this.recordReceipt(orderCode, transactionId, receivedNow, dto);
        if (!recorded && (await this.isAlreadyHandled(orderCode, transactionId))) {
          return this.alreadyProcessedResult(orderCode);
        }
      }
    }

    if (!recorded) {
      this.logger.warn(
        `[SEPAY_WEBHOOK] Không tìm thấy phiên thanh toán PENDING cho mã đơn #${orderCode}, khoản ${receivedNow} VNĐ (mã giao dịch ${transactionId}) cần Ban Quản Lý đối soát`,
      );
      return {
        success: false,
        message: `Không tìm thấy phiên thanh toán PENDING cho mã đơn #${orderCode}`,
      };
    }

    // Bước 2: chỉ chốt PAID khi tổng tiền đã nhận đủ, kể cả với IPN của cổng thanh toán PG
    if (!isFullyPaid(recorded.amount, recorded.receivedAmount)) {
      this.logger.warn(
        `[SEPAY_WEBHOOK] Giao dịch #${orderCode} chưa đủ tiền: đã nhận ${recorded.receivedAmount}/${recorded.amount} VNĐ, giữ đơn ở trạng thái PENDING`,
      );
      await this.paymentSettlementService.logPaymentReceived(recorded, receivedNow, 'PARTIAL');
      await this.paymentSettlementService.notifyPartialPayment(recorded);

      return {
        success: true,
        partial: true,
        message: 'Đã nhận một phần số tiền, đơn chưa được chốt',
        orderCode,
        receivedAmount: recorded.receivedAmount,
        remainingAmount: calculateRemaining(recorded.amount, recorded.receivedAmount),
      };
    }

    const payment = await this.paymentModel.findOneAndUpdate(
      {
        _id: recorded._id,
        status: PaymentStatus.PENDING,
        receivedAmount: { $gte: recorded.amount },
      },
      {
        $set: {
          status: PaymentStatus.PAID,
          sepayTransactionId: sepayTransactionId || String(orderCode),
          referenceCode: referenceCode,
          paidAt: new Date(),
          paymentMethod: PaymentMethod.SEPAY,
        },
        $max: { receivedAmount: recorded.amount },
      },
      { new: true },
    );

    if (!payment) {
      return this.alreadyProcessedResult(orderCode);
    }

    await this.paymentSettlementService.logPaymentReceived(payment, receivedNow, 'PAID');

    return this.paymentSettlementService.completePaidPayment(payment, orderCode);
  }

  // Cộng khoản tiền vào đơn còn chờ thanh toán, trả null nếu đơn không còn PENDING hoặc mã giao dịch đã được tính
  private recordReceipt(
    orderCode: number,
    transactionId: string,
    receivedNow: number,
    dto: SepayWebhookDto,
  ): Promise<PaymentDocument | null> {
    return this.paymentModel.findOneAndUpdate(
      {
        orderCode,
        status: PaymentStatus.PENDING,
        'receipts.transactionId': { $ne: transactionId },
      },
      {
        $push: {
          receipts: { transactionId, amount: receivedNow, receivedAt: new Date() },
        },
        $inc: { receivedAmount: receivedNow },
        $set: { rawTransactionData: dto },
      },
      { new: true },
    );
  }

  // Giao dịch được coi là đã xử lý khi đơn đã PAID hoặc mã giao dịch đã có trong danh sách khoản đã nhận
  private async isAlreadyHandled(orderCode: number, transactionId: string): Promise<boolean> {
    const found = await this.paymentModel.exists({
      orderCode,
      $or: [{ status: PaymentStatus.PAID }, { 'receipts.transactionId': transactionId }],
    });
    return Boolean(found);
  }

  // Tìm đơn PENDING mới nhất thay cho đơn đã hủy, cùng kiện hàng với phí lưu kho hoặc cùng cư dân và loại thanh toán với gói tháng
  private async findReplacementOrderCode(orderCode: number): Promise<number | null> {
    const cancelled = await this.paymentModel
      .findOne({ orderCode, status: PaymentStatus.CANCELLED })
      .select('packageId userId paymentType')
      .lean();
    if (!cancelled) return null;

    const sameOwner = cancelled.packageId
      ? { packageId: cancelled.packageId }
      : { userId: cancelled.userId, paymentType: cancelled.paymentType };
    const replacement = await this.paymentModel
      .findOne({ ...sameOwner, status: PaymentStatus.PENDING })
      .sort({ createdAt: -1 })
      .select('orderCode')
      .lean();
    return replacement?.orderCode ?? null;
  }

  // Phản hồi cho webhook gửi lại một giao dịch đã được ghi nhận trước đó
  private alreadyProcessedResult(orderCode: number) {
    this.logger.log(
      `[SEPAY_WEBHOOK] Giao dịch #${orderCode} đã được ghi nhận trước đó (Idempotent)`,
    );
    return {
      success: true,
      message: 'Giao dịch đã được ghi nhận thành công trước đó',
      alreadyProcessed: true,
    };
  }
}
