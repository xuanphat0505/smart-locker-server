import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Model } from 'mongoose';
import { Package } from '../schemas';
import { PackageStatus } from '../enums';
import { User } from '../../users/schemas/user.schema';
import { NotificationsService } from '../../notifications/notifications.service';
import { MailService } from '../../mail/mail.service';
import {
  EXPIRY_WARNING_HOURS,
  buildExpiringSoonFilter,
  buildOverdueFilter,
} from '../utils/package-status.util';

// Tác vụ nền theo giờ chuyển kiện quá hạn lưu kho và nhắc cư dân các kiện sắp hết hạn
@Injectable()
export class PackageExpiryScheduler {
  private readonly logger = new Logger(PackageExpiryScheduler.name);

  constructor(
    @InjectModel(Package.name) private readonly packageModel: Model<Package>,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    private readonly notificationsService: NotificationsService,
    private readonly mailService: MailService,
  ) {}

  // Tác vụ nền tự động chuyển các đơn hàng quá hạn lưu kho của tòa nhà (mốc T3) sang trạng thái quá hạn và báo cư dân qua thông báo và email
  @Cron(CronExpression.EVERY_HOUR)
  async handleOverduePackagesCron(): Promise<void> {
    const overdue = await this.packageModel
      .find(buildOverdueFilter(new Date()))
      .populate('lockerId', 'name')
      .lean();

    let movedCount = 0;
    for (const pkg of overdue) {
      const moved = await this.packageModel.updateOne(
        { _id: pkg._id, status: PackageStatus.WAITING_FOR_PICKUP },
        { $set: { status: PackageStatus.OVERDUE } },
      );
      if (moved.modifiedCount === 0) continue;
      movedCount += 1;

      const locker = pkg.lockerId as unknown as { name?: string } | null;
      await this.notifyResidentOverdue(pkg, locker?.name || 'Trạm Tủ Thông Minh');
    }

    if (movedCount > 0) {
      this.logger.warn(
        `Đã tự động chuyển ${movedCount} bưu kiện quá hạn lưu kho sang trạng thái OVERDUE`,
      );
    }
  }

  // Báo cư dân bưu kiện vừa quá hạn qua thông báo và email; lỗi gửi chỉ ghi log để không chặn các kiện còn lại
  private async notifyResidentOverdue(
    pkg: {
      _id: unknown;
      residentId: unknown;
      buildingId: unknown;
      trackingNumber: string;
      boxNumber: number;
    },
    lockerName: string,
  ): Promise<void> {
    const packageInfo = {
      id: String(pkg._id),
      trackingNumber: pkg.trackingNumber,
      boxNumber: pkg.boxNumber,
      lockerName,
    };

    await this.notificationsService.notifyPackageOverdue(
      String(pkg.residentId),
      String(pkg.buildingId),
      packageInfo,
    );

    try {
      const resident = await this.userModel
        .findById(pkg.residentId)
        .select('name email apartment')
        .lean();

      await this.notificationsService.notifyAdminsPackageOverdue(String(pkg.buildingId), {
        ...packageInfo,
        residentName: resident?.name || 'Cư dân',
        apartment: resident?.apartment,
      });

      await this.mailService.sendPackageOverdueNotice(
        resident?.email,
        resident?.name || 'Cư dân',
        packageInfo,
      );
    } catch (err) {
      this.logger.error(
        `Lỗi khi gửi email bưu kiện quá hạn ${pkg.trackingNumber}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Tác vụ nền nhắc cư dân các kiện sắp hết hạn lưu kho; đánh dấu đã nhắc có điều kiện nên mỗi kiện chỉ được nhắc một lần
  @Cron(CronExpression.EVERY_HOUR)
  async handleExpiringPackagesCron(): Promise<void> {
    const now = new Date();
    const candidates = await this.packageModel
      .find(buildExpiringSoonFilter(now, EXPIRY_WARNING_HOURS))
      .populate('lockerId', 'name')
      .lean();

    for (const pkg of candidates) {
      const claimed = await this.packageModel.updateOne(
        { _id: pkg._id, expiryWarnedAt: { $exists: false } },
        { $set: { expiryWarnedAt: now } },
      );
      if (claimed.modifiedCount === 0) continue;

      const locker = pkg.lockerId as unknown as { name?: string } | null;
      await this.notificationsService.notifyPackageExpiring(
        String(pkg.residentId),
        String(pkg.buildingId),
        {
          id: String(pkg._id),
          trackingNumber: pkg.trackingNumber,
          boxNumber: pkg.boxNumber,
          lockerName: locker?.name || 'Trạm Tủ Thông Minh',
          hoursLeft: Math.max(1, Math.ceil((pkg.expiredAt.getTime() - now.getTime()) / 3600000)),
        },
      );
    }
  }
}
