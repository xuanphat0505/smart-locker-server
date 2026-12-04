import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, QueryFilter, Types } from 'mongoose';
import { Payment, PaymentDocument } from '../schemas/payment.schema';
import { Package } from '../../packages/schemas/package.schema';
import { Building } from '../../buildings/schemas/building.schema';
import { User } from '../../users/schemas/user.schema';
import { PaymentMethod, PaymentStatus, PaymentType } from '../enums/payment.enums';
import { CreatePaymentIntentDto, CreateSubscriptionIntentDto } from '../dto';
import {
  generateOrderCode,
  generateSepayCheckoutUrl,
  generateSepayQrUrl,
  generateSepayTransferContent,
  generateVietQrPayload,
  getSepayBankAccount,
  initSepayOneTimePaymentFields,
  type ConfiguredBankAccount,
} from '../utils/payment-gateway.util';
import {
  PaymentReceipt,
  calculateRemaining,
  emptyCredit,
  sumCredit,
} from '../utils/payment-receipt.util';
import { DEFAULT_PRICING_POLICY } from '../utils/storage-pricing.util';
import { PaymentFeeService } from './payment-fee.service';
import { PaymentSettlementService } from './payment-settlement.service';

// Thời gian chờ thanh toán của một phiên, được gia hạn lại khi cư dân mở lại phiên đang chờ
const PAYMENT_SESSION_TTL_MS = 15 * 60 * 1000;

// Dịch vụ tạo phiên thanh toán VietQR cho phí lưu kho và gói tháng, tái sử dụng phiên đang chờ khi số tiền không đổi
@Injectable()
export class PaymentIntentService {
  private readonly logger = new Logger(PaymentIntentService.name);

  constructor(
    @InjectModel(Payment.name)
    private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(Package.name)
    private readonly packageModel: Model<Package>,
    @InjectModel(Building.name)
    private readonly buildingModel: Model<Building>,
    @InjectModel(User.name)
    private readonly userModel: Model<User>,
    private readonly paymentFeeService: PaymentFeeService,
    private readonly paymentSettlementService: PaymentSettlementService,
  ) {}

  // Sinh mã đơn hàng chưa trùng với đơn nào đã có, thử lại tối đa vài lần khi gặp va chạm
  private async generateUniqueOrderCode(): Promise<number> {
    let orderCode = generateOrderCode();
    let collisionCheck = await this.paymentModel.findOne({ orderCode });
    let attempts = 0;
    while (collisionCheck && attempts < 5) {
      orderCode = generateOrderCode();
      collisionCheck = await this.paymentModel.findOne({ orderCode });
      attempts++;
    }
    return orderCode;
  }

  // Dựng liên kết thanh toán, mã QR ảnh và payload VietQR của một đơn từ tài khoản thụ hưởng
  private async buildSepaySession(params: {
    orderCode: number;
    amount: number;
    description: string;
    bankAccount: ConfiguredBankAccount;
  }) {
    const { orderCode, amount, description, bankAccount } = params;
    const bankName = bankAccount.bankName ?? '';

    const qrCodeUrl = generateSepayQrUrl({
      bankName,
      accountNumber: bankAccount.accountNumber,
      amount,
      description,
      accountName: bankAccount.accountName,
    });
    const paymentUrl = await generateSepayCheckoutUrl({ orderCode, amount, description });
    const qrPayload = generateVietQrPayload({
      bankBin: bankAccount.bankBin,
      accountNumber: bankAccount.accountNumber,
      amount,
      description,
    });

    return { bankName, qrCodeUrl, paymentUrl, qrPayload };
  }

  // Hủy từng đơn chờ cũ bằng cập nhật có điều kiện để lấy đúng số tiền tại thời điểm hủy, webhook đến sau đó sẽ được chuyển sang đơn mới
  private async cancelPendingAndCollectCredit(
    filter: QueryFilter<PaymentDocument>,
    excludeId: Types.ObjectId,
  ): Promise<{ receivedAmount: number; receipts: PaymentReceipt[] }> {
    const pendings = await this.paymentModel
      .find({ ...filter, status: PaymentStatus.PENDING, _id: { $ne: excludeId } })
      .select('_id')
      .lean();

    const cancelled: Array<{ receivedAmount?: number; receipts?: PaymentReceipt[] }> = [];
    for (const { _id } of pendings) {
      const doc = await this.paymentModel
        .findOneAndUpdate(
          { _id, status: PaymentStatus.PENDING },
          { $set: { status: PaymentStatus.CANCELLED } },
          { new: true },
        )
        .select('receivedAmount receipts')
        .lean();
      if (doc) cancelled.push(doc);
    }

    return sumCredit(cancelled);
  }

  // Tạo đơn mới trước rồi mới hủy các đơn chờ cũ và cộng phần tiền đã nhận của chúng sang, để không có lúc nào thiếu đơn PENDING nhận tiền
  private async carryOverPendingCredit(
    filter: QueryFilter<PaymentDocument>,
    payment: PaymentDocument,
  ): Promise<PaymentDocument> {
    const credit = await this.cancelPendingAndCollectCredit(filter, payment._id);
    if (credit.receivedAmount <= 0 && credit.receipts.length === 0) return payment;

    const updated = await this.paymentModel.findOneAndUpdate(
      { _id: payment._id },
      {
        $inc: { receivedAmount: credit.receivedAmount },
        $push: { receipts: { $each: credit.receipts } },
      },
      { new: true },
    );
    return updated ?? payment;
  }

  // Khởi tạo phiên giao dịch thanh toán VietQR và sinh chuỗi dữ liệu phục vụ hiển thị
  async createPaymentIntent(
    dto: CreatePaymentIntentDto,
    userId?: string,
    options: { isKiosk?: boolean } = {},
  ) {
    if (!Types.ObjectId.isValid(dto.packageId)) {
      throw new BadRequestException('Mã bưu kiện không hợp lệ');
    }

    const pkg = await this.packageModel
      .findById(dto.packageId)
      .populate('buildingId')
      .populate('lockerId');

    if (!pkg) {
      throw new NotFoundException('Không tìm thấy bưu kiện');
    }

    const bankAccount = getSepayBankAccount();
    if (!bankAccount) {
      throw new BadRequestException('Hệ thống chưa cấu hình tài khoản ngân hàng thụ hưởng');
    }

    const feeInfo = await this.paymentFeeService.checkFee(dto.packageId);
    if (feeInfo.feeDue <= 0) {
      throw new BadRequestException('Bưu kiện hiện không có khoản phí nào cần thanh toán');
    }

    if (feeInfo.isPendingRetrieval) {
      throw new BadRequestException(
        `Bưu kiện đã vượt quá ${feeInfo.policy.t3Hours} giờ và đang chờ Ban Quản Lý thu hồi về kho`,
      );
    }

    // Tìm giao dịch chờ thanh toán gần nhất của kiện hàng này
    const activePendingPayment = await this.paymentModel
      .findOne({
        packageId: pkg._id,
        status: PaymentStatus.PENDING,
      })
      .sort({ createdAt: -1 });

    if (activePendingPayment && activePendingPayment.amount === feeInfo.feeDue) {
      // Gia hạn thời gian chờ thanh toán thêm 15 phút tính từ thời điểm hiện tại
      const renewedExpiresAt = new Date(Date.now() + PAYMENT_SESSION_TTL_MS);
      const isKioskMode = options.isKiosk ?? activePendingPayment.isKiosk ?? false;

      activePendingPayment.expiresAt = renewedExpiresAt;
      activePendingPayment.isKiosk = isKioskMode;
      if (userId && !activePendingPayment.userId) {
        activePendingPayment.userId = new Types.ObjectId(userId);
      }
      await activePendingPayment.save();

      const checkoutFormFields = initSepayOneTimePaymentFields({
        orderCode: activePendingPayment.orderCode,
        amount: activePendingPayment.amount,
        description:
          activePendingPayment.description ||
          generateSepayTransferContent('LOCKER', activePendingPayment.orderCode),
      });

      this.logger.log(
        `[PAYMENT_INTENT_REUSE] Tái sử dụng và gia hạn đơn hàng PENDING #${activePendingPayment.orderCode} - Hạn mới: ${renewedExpiresAt.toISOString()}`,
      );

      return {
        orderCode: activePendingPayment.orderCode,
        amount: activePendingPayment.amount,
        description: activePendingPayment.description,
        paymentUrl: activePendingPayment.paymentUrl,
        checkoutFormFields,
        qrCodeUrl: activePendingPayment.qrCodeUrl,
        qrPayload: activePendingPayment.qrPayload,
        recipientAccount: activePendingPayment.recipientAccount,
        expiresAt: renewedExpiresAt,
        isKiosk: isKioskMode,
        receivedAmount: activePendingPayment.receivedAmount ?? 0,
        remainingAmount: calculateRemaining(
          activePendingPayment.amount,
          activePendingPayment.receivedAmount,
        ),
      };
    }

    const orderCode = await this.generateUniqueOrderCode();

    const description = generateSepayTransferContent('LOCKER', orderCode);
    const expiresAt = new Date(Date.now() + PAYMENT_SESSION_TTL_MS);
    const { bankName, qrCodeUrl, paymentUrl, qrPayload } = await this.buildSepaySession({
      orderCode,
      amount: feeInfo.feeDue,
      description,
      bankAccount,
    });

    const created = await this.paymentModel.create({
      orderCode,
      packageId: pkg._id,
      userId: userId ? new Types.ObjectId(userId) : pkg.residentId,
      buildingId: pkg.buildingId._id || pkg.buildingId,
      lockerId: pkg.lockerId._id || pkg.lockerId,
      boxId: pkg.boxId,
      boxNumber: pkg.boxNumber,
      isKiosk: options.isKiosk ?? false,
      paymentType: dto.paymentType || PaymentType.OVERDUE_PICKUP,
      paymentMethod: PaymentMethod.SEPAY,
      amount: feeInfo.feeDue,
      extensionHours: 24,
      recipientAccount: {
        bankBin: bankAccount.bankBin,
        bankName,
        accountNumber: bankAccount.accountNumber,
        accountName: bankAccount.accountName,
      },
      status: PaymentStatus.PENDING,
      paymentUrl,
      qrCodeUrl,
      qrPayload,
      description,
      expiresAt,
      ...emptyCredit(),
    });

    // Số tiền phí đã đổi do chuyển khung giờ: hủy đơn chờ cũ và chuyển phần tiền đã nhận sang đơn mới
    const payment = activePendingPayment
      ? await this.carryOverPendingCredit({ packageId: pkg._id }, created)
      : created;
    const alreadyPaid = await this.paymentSettlementService.settleIfFullyPaid(payment);

    const checkoutFormFields = initSepayOneTimePaymentFields({
      orderCode,
      amount: feeInfo.feeDue,
      description,
    });

    this.logger.log(
      `[PAYMENT_INTENT] Đã tạo phiên thanh toán Order #${orderCode} - Số tiền: ${feeInfo.feeDue} VNĐ`,
    );

    return {
      orderCode: payment.orderCode,
      amount: payment.amount,
      description: payment.description,
      paymentUrl: payment.paymentUrl,
      checkoutFormFields,
      qrCodeUrl: payment.qrCodeUrl,
      qrPayload: payment.qrPayload,
      recipientAccount: payment.recipientAccount,
      expiresAt: payment.expiresAt,
      isKiosk: payment.isKiosk ?? false,
      receivedAmount: payment.receivedAmount ?? 0,
      remainingAmount: calculateRemaining(payment.amount, payment.receivedAmount),
      alreadyPaid,
    };
  }

  // Khởi tạo phiên giao dịch thanh toán đăng ký hoặc gia hạn gói tháng VIP 30k
  async createSubscriptionIntent(dto: CreateSubscriptionIntentDto, userId: string) {
    if (!userId || !Types.ObjectId.isValid(userId)) {
      throw new BadRequestException('Mã người dùng không hợp lệ');
    }

    const user = await this.userModel.findById(userId);
    if (!user) {
      throw new NotFoundException('Không tìm thấy thông tin người dùng');
    }

    const buildingId = dto?.buildingId || user.buildingId;
    if (!buildingId || !Types.ObjectId.isValid(buildingId)) {
      throw new BadRequestException('Vui lòng chọn tòa nhà để đăng ký gói dịch vụ tháng');
    }

    const building = await this.buildingModel.findById(buildingId);
    if (!building) {
      throw new NotFoundException('Không tìm thấy thông tin tòa nhà');
    }

    const bankAccount = getSepayBankAccount();
    if (!bankAccount) {
      throw new BadRequestException('Hệ thống chưa cấu hình tài khoản ngân hàng thụ hưởng');
    }

    const subscriptionFee =
      building.pricingPolicy?.monthlySubscriptionFee ??
      DEFAULT_PRICING_POLICY.monthlySubscriptionFee;

    // Tìm giao dịch đăng ký gói tháng chờ thanh toán gần nhất của cư dân
    const activePending = await this.paymentModel
      .findOne({
        userId: user._id,
        paymentType: PaymentType.MONTHLY_SUBSCRIPTION,
        status: PaymentStatus.PENDING,
      })
      .sort({ createdAt: -1 });

    if (activePending && activePending.amount === subscriptionFee) {
      // Gia hạn thời gian chờ thanh toán thêm 15 phút tính từ thời điểm hiện tại
      const renewedExpiresAt = new Date(Date.now() + PAYMENT_SESSION_TTL_MS);
      activePending.expiresAt = renewedExpiresAt;
      if (buildingId && String(activePending.buildingId) !== String(buildingId)) {
        activePending.buildingId = building._id as unknown as Types.ObjectId;
      }
      await activePending.save();

      const checkoutFormFields = initSepayOneTimePaymentFields({
        orderCode: activePending.orderCode,
        amount: activePending.amount,
        description:
          activePending.description || generateSepayTransferContent('SUB', activePending.orderCode),
      });

      this.logger.log(
        `[SUBSCRIPTION_INTENT_REUSE] Tái sử dụng và gia hạn đơn hàng gói tháng PENDING #${activePending.orderCode} - Hạn mới: ${renewedExpiresAt.toISOString()}`,
      );

      return {
        orderCode: activePending.orderCode,
        amount: activePending.amount,
        description: activePending.description,
        paymentUrl: activePending.paymentUrl,
        checkoutFormFields,
        qrCodeUrl: activePending.qrCodeUrl,
        qrPayload: activePending.qrPayload,
        recipientAccount: activePending.recipientAccount,
        expiresAt: renewedExpiresAt,
      };
    }

    const orderCode = await this.generateUniqueOrderCode();

    const description = generateSepayTransferContent('SUB', orderCode);
    const expiresAt = new Date(Date.now() + PAYMENT_SESSION_TTL_MS);
    const { bankName, qrCodeUrl, paymentUrl, qrPayload } = await this.buildSepaySession({
      orderCode,
      amount: subscriptionFee,
      description,
      bankAccount,
    });

    const created = await this.paymentModel.create({
      orderCode,
      userId: user._id,
      buildingId: building._id,
      paymentType: PaymentType.MONTHLY_SUBSCRIPTION,
      paymentMethod: PaymentMethod.SEPAY,
      amount: subscriptionFee,
      extensionHours: 0,
      recipientAccount: {
        bankBin: bankAccount.bankBin,
        bankName,
        accountNumber: bankAccount.accountNumber,
        accountName: bankAccount.accountName,
      },
      status: PaymentStatus.PENDING,
      paymentUrl,
      qrCodeUrl,
      qrPayload,
      description,
      expiresAt,
      ...emptyCredit(),
    });

    // Biểu phí gói tháng đã đổi: hủy đơn chờ cũ và chuyển phần tiền đã nhận sang đơn mới
    const payment = activePending
      ? await this.carryOverPendingCredit(
          { userId: user._id, paymentType: PaymentType.MONTHLY_SUBSCRIPTION },
          created,
        )
      : created;
    const alreadyPaid = await this.paymentSettlementService.settleIfFullyPaid(payment);

    const checkoutFormFields = initSepayOneTimePaymentFields({
      orderCode,
      amount: subscriptionFee,
      description,
    });

    this.logger.log(
      `[SUBSCRIPTION_INTENT] Đã tạo phiên đăng ký gói tháng Order #${orderCode} - Cư dân: ${user.phone} - Số tiền: ${subscriptionFee} VNĐ`,
    );

    return {
      orderCode: payment.orderCode,
      amount: payment.amount,
      description: payment.description,
      paymentUrl: payment.paymentUrl,
      checkoutFormFields,
      qrCodeUrl: payment.qrCodeUrl,
      qrPayload: payment.qrPayload,
      recipientAccount: payment.recipientAccount,
      expiresAt: payment.expiresAt,
      receivedAmount: payment.receivedAmount ?? 0,
      remainingAmount: calculateRemaining(payment.amount, payment.receivedAmount),
      alreadyPaid,
    };
  }
}
