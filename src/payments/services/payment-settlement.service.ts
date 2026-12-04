import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { HydratedDocument, Model } from 'mongoose';
import { Payment, PaymentDocument } from '../schemas/payment.schema';
import { Package } from '../../packages/schemas/package.schema';
import { Locker } from '../../lockers/schemas/locker.schema';
import { Box } from '../../lockers/schemas/box.schema';
import { User } from '../../users/schemas/user.schema';
import { PackageStatus } from '../../packages/enums/package.enums';
import {
  claimPackageForPickup,
  releaseBoxAfterPickup,
} from '../../packages/utils/package-status.util';
import { LockerAction } from '../../lockers/enums/locker.enums';
import { PaymentMethod, PaymentStatus, PaymentType } from '../enums/payment.enums';
import { calculateRemaining, isFullyPaid } from '../utils/payment-receipt.util';
import { computeRenewedExpiry } from '../utils/subscription.util';
import { EInvoiceService } from '../../einvoice/einvoice.service';
import { MqttService } from '../../mqtt/mqtt.service';
import { ActivityLogsService } from '../../activity-logs/activity-logs.service';
import { NotificationsService } from '../../notifications/notifications.service';
import {
  NotificationCategory,
  NotificationPriority,
  NotificationType,
} from '../../notifications/enums/notification.enums';
import { ActivityCategory, ActivityStatus } from '../../activity-logs/enums/activity-log.enums';
import { Role } from '../../auth/enums/role.enum';
import { toIdString } from '../../common/utils/building-scope.util';
import { getErrorMessage, normalizeCode } from '../../common/utils/text.util';

// Dịch vụ xử lý đơn sau khi nhận tiền: ghi nhật ký, báo chuyển thiếu, kích hoạt gói tháng, gia hạn lưu kho và mở tủ tại Kiosk
@Injectable()
export class PaymentSettlementService {
  private readonly logger = new Logger(PaymentSettlementService.name);

  constructor(
    @InjectModel(Payment.name)
    private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(Package.name)
    private readonly packageModel: Model<Package>,
    @InjectModel(Locker.name)
    private readonly lockerModel: Model<Locker>,
    @InjectModel(Box.name)
    private readonly boxModel: Model<Box>,
    @InjectModel(User.name)
    private readonly userModel: Model<User>,
    private readonly mqttService: MqttService,
    private readonly activityLogsService: ActivityLogsService,
    private readonly notificationsService: NotificationsService,
    private readonly eInvoiceService: EInvoiceService,
  ) {}

  // Ghi nhật ký khoản tiền vừa nhận; chưa đủ hoặc chuyển dư đều được đánh dấu cảnh báo để Ban Quản Lý đối soát
  async logPaymentReceived(
    payment: PaymentDocument,
    receivedNow: number,
    outcome: 'PARTIAL' | 'PAID',
  ): Promise<void> {
    const resident = payment.userId
      ? await this.userModel.findById(payment.userId).select('name phone').lean()
      : null;
    const received = payment.receivedAmount ?? 0;
    const overpaid = outcome === 'PAID' && received > payment.amount;
    const title =
      payment.paymentType === PaymentType.MONTHLY_SUBSCRIPTION
        ? 'Thanh toán gói tháng'
        : payment.isKiosk
          ? 'Thanh toán phí lưu kho tại Kiosk'
          : 'Thanh toán phí lưu kho từ xa';

    let description = `Đơn #${payment.orderCode} - ${payment.amount} VNĐ`;
    if (outcome === 'PARTIAL') {
      description = `Đơn #${payment.orderCode} - vừa nhận ${receivedNow} VNĐ, đã nhận ${received}/${payment.amount} VNĐ, còn thiếu ${calculateRemaining(payment.amount, received)} VNĐ`;
    } else if (overpaid) {
      description = `Đơn #${payment.orderCode} - nhận ${received} VNĐ, nhiều hơn ${payment.amount} VNĐ cần nộp (chuyển dư ${received - payment.amount} VNĐ)`;
    }

    await this.activityLogsService.log({
      actor: {
        userId: payment.userId,
        name: resident?.name ?? 'Cư dân',
        phone: resident?.phone,
        role: Role.RESIDENT,
      },
      buildingId: payment.buildingId,
      category: ActivityCategory.PAYMENT,
      status: outcome === 'PARTIAL' || overpaid ? ActivityStatus.WARNING : ActivityStatus.SUCCESS,
      title: outcome === 'PARTIAL' ? `${title} (chưa đủ tiền)` : title,
      description,
      target: payment.packageId
        ? { type: 'PACKAGE', id: String(payment.packageId) }
        : { type: 'USER', id: String(payment.userId) },
      metadata: {
        orderCode: payment.orderCode,
        amount: payment.amount,
        receivedAmount: received,
        paymentType: payment.paymentType,
        isKiosk: payment.isKiosk ?? false,
      },
    });
  }

  // Báo cho cư dân biết đã nhận bao nhiêu, còn thiếu bao nhiêu và phải chuyển thêm với cùng nội dung chuyển khoản
  async notifyPartialPayment(payment: PaymentDocument): Promise<void> {
    if (!payment.userId) return;
    const received = payment.receivedAmount ?? 0;
    const remaining = calculateRemaining(payment.amount, received);
    const format = (value: number) => value.toLocaleString('vi-VN');

    await this.notificationsService
      .createNotification({
        recipientId: payment.userId,
        buildingId: payment.buildingId,
        title: 'Chuyển khoản chưa đủ số tiền',
        message: `Đơn #${payment.orderCode} đã nhận ${format(received)} VNĐ, còn thiếu ${format(remaining)} VNĐ. Vui lòng chuyển thêm với cùng nội dung chuyển khoản${payment.description ? ` "${payment.description}"` : ''}.`,
        category: NotificationCategory.SYSTEM,
        type: NotificationType.PAYMENT_PARTIAL,
        priority: NotificationPriority.HIGH,
        metadata: {
          orderCode: payment.orderCode,
          receivedAmount: received,
          remainingAmount: remaining,
        },
      })
      .catch((err: unknown) => {
        this.logger.warn(
          `Không gửi được thông báo chuyển thiếu cho đơn #${payment.orderCode}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  // Chốt đơn thành PAID ngay khi phần tiền chuyển sang đã đủ, vì sẽ không còn webhook nào để chốt
  async settleIfFullyPaid(payment: PaymentDocument): Promise<boolean> {
    if (!isFullyPaid(payment.amount, payment.receivedAmount)) return false;

    const paid = await this.paymentModel.findOneAndUpdate(
      {
        _id: payment._id,
        status: PaymentStatus.PENDING,
        receivedAmount: { $gte: payment.amount },
      },
      {
        $set: {
          status: PaymentStatus.PAID,
          paidAt: new Date(),
          paymentMethod: PaymentMethod.SEPAY,
        },
      },
      { new: true },
    );
    if (!paid) return false;

    await this.logPaymentReceived(paid, 0, 'PAID');
    await this.completePaidPayment(paid, paid.orderCode);
    return true;
  }

  // Yêu cầu phát hành hóa đơn điện tử chạy nền, không chờ và không để lỗi ảnh hưởng thanh toán
  private requestEInvoice(payment: PaymentDocument): void {
    void this.eInvoiceService.issueForPayment(payment).catch((error: unknown) => {
      this.logger.error(
        `Lỗi khi yêu cầu hóa đơn điện tử cho đơn #${payment.orderCode}: ${getErrorMessage(error)}`,
      );
    });
  }

  // Kích hoạt hoặc gia hạn gói tháng của cư dân thêm một kỳ và trả về hạn mới
  private async activateSubscription(user: HydratedDocument<User>): Promise<Date> {
    const newExpiry = computeRenewedExpiry(user.subscriptionExpiresAt);
    user.subscriptionStatus = 'ACTIVE';
    user.subscriptionExpiresAt = newExpiry;
    await user.save();
    return newExpiry;
  }

  // Gia hạn lưu kho của kiện theo số giờ đơn đã mua, cộng phí đã trả và khôi phục kiện quá hạn về chờ nhận
  private async extendPackageStorage(
    pkg: HydratedDocument<Package>,
    payment: PaymentDocument,
  ): Promise<Date> {
    const now = Date.now();
    const baseTime = pkg.paidUntil ? Math.max(new Date(pkg.paidUntil).getTime(), now) : now;
    const newPaidUntil = new Date(baseTime + (payment.extensionHours || 24) * 3600 * 1000);

    // Chỉ khôi phục sang WAITING_FOR_PICKUP nếu đơn hàng đang ở trạng thái OVERDUE
    const updateSet: Record<string, unknown> = {
      paidUntil: newPaidUntil,
    };
    if (pkg.status === PackageStatus.OVERDUE) {
      updateSet.status = PackageStatus.WAITING_FOR_PICKUP;
    }

    const updateResult = await this.packageModel.updateOne(
      {
        _id: payment.packageId,
        status: { $ne: PackageStatus.PICKED_UP },
      },
      {
        $set: updateSet,
        $inc: { totalFeePaid: payment.amount },
      },
    );

    // Nếu đơn hàng đã hoàn tất nhận hàng trước đó chỉ ghi nhận phí và gia hạn bảo chứng
    if (updateResult.matchedCount === 0) {
      await this.packageModel.updateOne(
        { _id: payment.packageId },
        {
          $set: { paidUntil: newPaidUntil },
          $inc: { totalFeePaid: payment.amount },
        },
      );
    }

    return newPaidUntil;
  }

  // Xử lý nghiệp vụ sau khi đơn đã đủ tiền: kích hoạt gói tháng, mở tủ tại Kiosk hoặc gia hạn lưu kho từ xa
  async completePaidPayment(payment: PaymentDocument, orderCode: number) {
    this.requestEInvoice(payment);

    if (payment.paymentType === PaymentType.MONTHLY_SUBSCRIPTION) {
      const user = await this.userModel.findById(payment.userId);
      if (user) {
        const newExpiry = await this.activateSubscription(user);
        this.logger.log(
          `[SEPAY_SUBSCRIPTION] Giao dịch #${orderCode} - Cư dân ${user.phone} gia hạn gói VIP thành công đến ${newExpiry.toISOString()}`,
        );
      }

      return {
        success: true,
        message: 'Thanh toán gói tháng VIP SePay thành công',
        type: 'SUBSCRIPTION',
        orderCode,
      };
    }

    if (payment.isKiosk) {
      this.logger.log(
        `[SEPAY_KIOSK] Giao dịch #${orderCode} tại Kiosk thành công - Tự động kích hoạt mở ô tủ #${payment.boxNumber}`,
      );
      await this.completeKioskPickup(orderCode);

      return {
        success: true,
        message: 'Thanh toán tại Kiosk thành công, cửa tủ đã được bung mở',
        type: 'KIOSK_PICKUP',
        boxNumber: payment.boxNumber,
        orderCode,
      };
    }

    const pkg = await this.packageModel.findById(payment.packageId);
    if (pkg) {
      const newPaidUntil = await this.extendPackageStorage(pkg, payment);
      this.logger.log(
        `[SEPAY_MOBILE] Giao dịch #${orderCode} từ Mobile thành công - Gia hạn tới ${newPaidUntil.toISOString()} (Cửa tủ giữ đóng an toàn)`,
      );
    }

    return {
      success: true,
      message: 'Thanh toán phí lưu kho từ xa thành công, hạn nhận hàng được gia hạn thêm 24 giờ',
      type: 'MOBILE_PICKUP',
      orderCode,
    };
  }

  // Xác thực thiết bị Kiosk bằng x-api-key và chỉ cho mở khi giao dịch là phiên Kiosk thuộc đúng trạm tủ của thiết bị
  async completeKioskPickupForDevice(orderCode: number, apiKey?: string, lockerCode?: string) {
    if (!apiKey || !lockerCode) {
      throw new UnauthorizedException(
        'Yêu cầu từ thiết bị cần có x-api-key và mã trạm tủ x-locker-code',
      );
    }

    const locker = await this.lockerModel
      .findOne({ code: normalizeCode(String(lockerCode)) })
      .select('+apiKey');

    if (!locker || locker.apiKey !== apiKey) {
      throw new UnauthorizedException(
        'Mã API Key của thiết bị không chính xác hoặc trạm tủ không tồn tại',
      );
    }

    const payment = await this.paymentModel.findOne({ orderCode });
    if (!payment || !payment.isKiosk || toIdString(payment.lockerId) !== String(locker._id)) {
      throw new ForbiddenException(
        'Giao dịch này không thuộc phiên thanh toán tại trạm tủ của thiết bị',
      );
    }

    return this.completeKioskPickup(orderCode);
  }

  // Kích hoạt mở tủ sau khi cư dân đã quét và thanh toán thành công tại Kiosk - chỉ xử lý hành động cơ khí vật lý
  async completeKioskPickup(orderCode: number) {
    const payment = await this.paymentModel.findOne({
      orderCode,
      status: PaymentStatus.PAID,
    });

    if (!payment) {
      throw new BadRequestException('Giao dịch chưa được thanh toán hoặc không tồn tại');
    }

    const pkg = await this.packageModel.findById(payment.packageId);
    if (!pkg) {
      throw new NotFoundException('Không tìm thấy kiện hàng liên kết với giao dịch');
    }
    const boxNumber = payment.boxNumber ?? pkg.boxNumber;

    const alreadyProcessedResult = {
      success: true,
      message: 'Bưu kiện đã được hoàn tất mở tủ lấy hàng trước đó',
      boxNumber,
      alreadyProcessed: true,
    };
    if (pkg.status === PackageStatus.PICKED_UP) {
      return alreadyProcessedResult;
    }

    // Chiếm quyền nhận kiện và cộng phí bằng một lệnh cập nhật duy nhất để webhook và thiết bị gọi song song không mở tủ hai lần
    const claimedPkg = await claimPackageForPickup(this.packageModel, pkg._id, {
      totalFeePaid: payment.amount,
    });
    if (!claimedPkg) {
      return alreadyProcessedResult;
    }

    const lockerId = payment.lockerId || pkg.lockerId;
    const locker = await this.lockerModel.findById(lockerId);
    if (locker) {
      await this.mqttService.publishDoorUnlock(locker.code, boxNumber);
    }

    const boxId = payment.boxId || pkg.boxId;
    await releaseBoxAfterPickup(this.boxModel, boxId);

    await this.activityLogsService.recordLockerAction({
      locker: locker ?? {
        _id: lockerId,
        code: String(lockerId),
        buildingId: payment.buildingId,
      },
      boxNumber,
      packageId: payment.packageId,
      action: LockerAction.PICKUP_OTP,
      performedBy: pkg.receiverPhone || 'RESIDENT',
      status: 'SUCCESS',
      actor: {
        userId: pkg.residentId,
        name: pkg.receiverName,
        phone: pkg.receiverPhone,
        role: Role.RESIDENT,
      },
      metadata: {
        note: `Cư dân nộp phí quá hạn tại Kiosk #${orderCode} và mở tủ thành công`,
        orderCode,
        amount: payment.amount,
      },
    });

    this.logger.log(
      `[KIOSK_PICKUP] Giao dịch #${orderCode} - Cửa tủ số ${boxNumber} trạm ${locker?.code} đã được kích hoạt mở`,
    );

    return {
      success: true,
      message: 'Cửa ngăn tủ đã được kích hoạt mở. Hãy lấy đồ của bạn!',
      boxNumber,
    };
  }
}
