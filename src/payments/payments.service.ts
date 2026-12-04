import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Payment, PaymentDocument } from './schemas/payment.schema';
import { Package } from '../packages/schemas/package.schema';
import { Building } from '../buildings/schemas/building.schema';
import { Locker } from '../lockers/schemas/locker.schema';
import { User } from '../users/schemas/user.schema';
import { PICKUPABLE_STATUSES } from '../packages/utils/package-status.util';
import { PaymentStatus } from './enums/payment.enums';
import { calculateRemaining } from './utils/payment-receipt.util';
import { isSubscriptionActive } from './utils/subscription.util';
import { InvoicePackageInput, InvoicePaymentInput, buildInvoices } from './utils/invoice.util';
import { assertPaymentAccess } from './utils/payment-access.util';
import { PaymentFeeService } from './services/payment-fee.service';
import { PaginationQueryDto } from '../common/dto/pagination.dto';
import { AuthenticatedUser } from '../auth/interfaces/auth.interface';

// Dịch vụ tra cứu giao dịch, hóa đơn và trạng thái thanh toán của cư dân
@Injectable()
export class PaymentsService {
  constructor(
    @InjectModel(Payment.name)
    private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(Package.name)
    private readonly packageModel: Model<Package>,
    @InjectModel(User.name)
    private readonly userModel: Model<User>,
    private readonly paymentFeeService: PaymentFeeService,
  ) {}

  // Lấy lịch sử các giao dịch thanh toán của cư dân
  async getMyPayments(userId: string) {
    if (!Types.ObjectId.isValid(userId)) {
      throw new BadRequestException('Mã người dùng không hợp lệ');
    }

    return this.paymentModel
      .find({ userId: new Types.ObjectId(userId) })
      .sort({ createdAt: -1 })
      .populate('packageId', 'trackingNumber receiverPhone receiverName apartment')
      .populate('buildingId', 'name code')
      .populate('lockerId', 'name code');
  }

  // Lấy hóa đơn theo kiện hàng của cư dân, gồm phí đang nợ, khoản đã trả, khoản đã nhận chờ đủ và biên nhận gói tháng
  async getMyInvoices(userId: string, query: PaginationQueryDto) {
    if (!Types.ObjectId.isValid(userId)) {
      throw new BadRequestException('Mã người dùng không hợp lệ');
    }
    const residentId = new Types.ObjectId(userId);

    const [resident, payments] = await Promise.all([
      this.userModel.findById(residentId).select('subscriptionStatus subscriptionExpiresAt').lean(),
      this.paymentModel
        .find({
          userId: residentId,
          status: { $in: [PaymentStatus.PAID, PaymentStatus.PENDING] },
        })
        .lean(),
    ]);

    const hasActiveSubscription = isSubscriptionActive(resident);

    const paidPackageIds = payments
      .map((p) => p.packageId)
      .filter((id): id is Types.ObjectId => !!id);

    const activeStatuses = PICKUPABLE_STATUSES;

    const packages = await this.packageModel
      .find({
        $or: [{ residentId, status: { $in: activeStatuses } }, { _id: { $in: paidPackageIds } }],
      })
      .populate('buildingId', 'name pricingPolicy')
      .populate('lockerId', 'name');

    const packageInputs = packages.map((pkg) => {
      const isActive = activeStatuses.includes(pkg.status);
      const locker = pkg.lockerId as unknown as Locker;
      let liveTotalFee = 0;
      let currentTier: InvoicePackageInput['currentTier'] = null;

      if (isActive) {
        const fee = this.paymentFeeService.calculateFee(
          pkg,
          pkg.buildingId as unknown as Building,
          hasActiveSubscription,
        );
        liveTotalFee = Math.min(
          fee.baseFee + fee.overdueFee,
          fee.baseFee + fee.policy.maxOverdueFeeCap,
        );
        currentTier = fee.currentTier;
      }

      return {
        packageId: String(pkg._id),
        trackingNumber: pkg.trackingNumber,
        lockerName: locker?.name,
        boxNumber: pkg.boxNumber,
        packageStatus: pkg.status,
        droppedOffAt: pkg.droppedOffAt,
        isActive,
        liveTotalFee,
        currentTier,
      };
    });

    const paymentInputs: InvoicePaymentInput[] = payments.map((p) => ({
      orderCode: p.orderCode,
      packageId: p.packageId ? String(p.packageId) : undefined,
      paymentType: p.paymentType,
      status: p.status,
      amount: p.amount,
      receivedAmount: p.receivedAmount || 0,
      paidAt: p.paidAt,
      receiptAt: p.receipts?.length ? p.receipts[p.receipts.length - 1].receivedAt : undefined,
      description: p.description,
      expiresAt: p.expiresAt,
      sepayTransactionId: p.sepayTransactionId,
      eInvoice: p.eInvoice
        ? {
            status: p.eInvoice.status,
            invoiceNumber: p.eInvoice.invoiceNumber,
            pdfUrl: p.eInvoice.pdfUrl,
          }
        : undefined,
    }));

    const { invoices, subscriptionReceipts } = buildInvoices(packageInputs, paymentInputs);

    // Phân trang trên danh sách đã sắp xếp (hóa đơn còn nợ luôn ở trang đầu), biên nhận gói tháng chỉ trả ở trang đầu
    const { page, limit } = query;
    const total = invoices.length;
    const totalPages = Math.ceil(total / limit);

    return {
      asOf: new Date(),
      invoices: invoices.slice((page - 1) * limit, page * limit),
      subscriptionReceipts: page === 1 ? subscriptionReceipts : [],
      pagination: { total, page, limit, totalPages, hasNext: page < totalPages },
    };
  }

  // Tra cứu chi tiết một giao dịch theo mã orderCode duy nhất
  async getPaymentByOrderCode(orderCode: number, user: AuthenticatedUser) {
    const payment = await this.paymentModel
      .findOne({ orderCode })
      .populate('packageId', 'trackingNumber receiverPhone receiverName apartment')
      .populate('buildingId', 'name code')
      .populate('lockerId', 'name code');

    if (!payment) {
      throw new NotFoundException(`Không tìm thấy giao dịch với mã #${orderCode}`);
    }

    assertPaymentAccess(user, payment.userId, payment.buildingId);
    return payment;
  }

  // Tra cứu nhanh trạng thái giao dịch phục vụ cơ chế Auto-Polling tự động từ Client
  async getPaymentStatus(orderCode: number, user: AuthenticatedUser) {
    const payment = await this.paymentModel.findOne({ orderCode });
    if (!payment) {
      throw new NotFoundException(`Không tìm thấy phiên giao dịch #${orderCode}`);
    }

    assertPaymentAccess(user, payment.userId, payment.buildingId);

    let paidUntil: Date | undefined;
    if (payment.packageId) {
      const pkg = await this.packageModel.findById(payment.packageId).select('paidUntil');
      paidUntil = pkg?.paidUntil;
    }

    return {
      orderCode: payment.orderCode,
      status: payment.status,
      paymentType: payment.paymentType,
      amount: payment.amount,
      paidAt: payment.paidAt,
      paidUntil,
      boxNumber: payment.boxNumber,
      isKiosk: payment.isKiosk ?? false,
      receivedAmount: payment.receivedAmount ?? 0,
      remainingAmount: calculateRemaining(payment.amount, payment.receivedAmount),
    };
  }
}
