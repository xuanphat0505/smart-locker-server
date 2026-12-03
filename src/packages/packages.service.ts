import {
  Injectable,
  ConflictException,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { HydratedDocument, Model, Types } from 'mongoose';
import * as crypto from 'crypto';
import { Package } from './schemas';
import { Locker } from '../lockers/schemas/locker.schema';
import { Box } from '../lockers/schemas/box.schema';
import { User } from '../users/schemas/user.schema';
import { DropOffPackageDto } from './dto';
import { PaginationQueryDto } from '../common/dto/pagination.dto';
import { PackageStatus } from './enums';
import { BOX_SIZE_RANK, BoxSize, BoxStatus, DoorStatus } from '../lockers/enums';
import { findPreferredBoxSize } from './utils/box-size.util';
import { Role } from '../auth/enums/role.enum';
import { ApprovalStatus } from '../users/enums/approval-status.enum';
import { MqttService } from '../mqtt/mqtt.service';
import { normalizeShipperName } from './utils/shipper-verification.util';
import { computeExpiredAt, resolveStorageLimitHours } from './utils/package-status.util';
import {
  DEPOSIT_RESULT_WINDOW_MS,
  assertTrackingNumberNotInUse,
  generateDepositToken,
  generateUniquePinCode,
  hashDepositToken,
  normalizeTrackingNumber,
  verifyDepositToken,
} from './utils/package-code.util';
import {
  DEPOSIT_TTL_MS,
  DROP_OFF_UNLOCK_MS,
  isSensorReportingItem,
} from './utils/deposit-decision.util';
import { normalizeCode, normalizeVnPhone } from '../common/utils/text.util';
import { ShipperAuthService } from './services/shipper-auth.service';

// Dịch vụ gửi hàng của tài xế và tra cứu bưu kiện của cư dân
@Injectable()
export class PackagesService {
  private readonly logger = new Logger(PackagesService.name);

  constructor(
    @InjectModel(Package.name) private readonly packageModel: Model<Package>,
    @InjectModel(Locker.name) private readonly lockerModel: Model<Locker>,
    @InjectModel(Box.name) private readonly boxModel: Model<Box>,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    private readonly mqttService: MqttService,
    private readonly shipperAuthService: ShipperAuthService,
  ) {}

  // Tài xế bắt đầu gửi hàng: giữ chỗ ngăn tủ, mở khóa và tạo kiện ở trạng thái chờ đặt hàng; kiện chỉ được ghi nhận và báo cho cư dân khi cảm biến xác nhận hàng đã nằm trong ngăn
  async dropOff(dto: DropOffPackageDto) {
    // Xác thực phiên tài xế trước mọi truy vấn khác để người chưa xác thực không dò được dữ liệu cư dân hay ngăn tủ
    const normalizedShipperPhone = normalizeVnPhone(dto.shipperPhone);
    const validSession = await this.shipperAuthService.assertActiveSession(
      normalizedShipperPhone,
      dto.sessionToken,
    );
    const isShipperVerified = true;
    const verifiedShipperName = validSession.name;

    const formattedLockerCode = normalizeCode(dto.lockerCode);
    const locker = await this.lockerModel
      .findOne({ code: formattedLockerCode })
      .populate('buildingId', 'name code pricingPolicy');

    if (!locker) {
      throw new NotFoundException(`Trạm tủ với mã ${dto.lockerCode} không tồn tại`);
    }

    const building = locker.buildingId as unknown as {
      _id: Types.ObjectId;
      name?: string;
      pricingPolicy?: { t3Hours?: number };
    };
    const targetBuildingId = building?._id || locker.buildingId;

    // Khớp cả dạng 0xxx và +84xxx để không lọt cư dân đã lưu số theo dạng quốc tế
    const receiverPhone = normalizeVnPhone(dto.receiverPhone);
    const resident = await this.userModel.findOne({
      phone: { $in: [receiverPhone, `+84${receiverPhone.slice(1)}`] },
      buildingId: targetBuildingId,
      role: Role.RESIDENT,
      approvalStatus: ApprovalStatus.ACTIVE,
    });

    if (!resident) {
      throw new NotFoundException(
        'Số điện thoại người nhận chưa đăng ký làm cư dân hoặc chưa được duyệt',
      );
    }

    const box = await this.boxModel.findOne({
      lockerId: locker._id,
      boxNumber: dto.boxNumber,
    });

    if (!box) {
      throw new NotFoundException(`Ngăn tủ số ${dto.boxNumber} không tồn tại trên trạm này`);
    }

    if (box.status !== BoxStatus.AVAILABLE) {
      throw new BadRequestException(
        `Ngăn tủ số ${dto.boxNumber} hiện không khả dụng (đang chứa hàng hoặc bảo trì)`,
      );
    }

    // Kiểm tra cấp bậc kích thước ngăn tủ có đủ chứa kiện hàng không
    if (BOX_SIZE_RANK[box.size] < BOX_SIZE_RANK[dto.boxSize]) {
      throw new BadRequestException(
        `Ngăn tủ số #${dto.boxNumber} (Cỡ ${box.size}) không đủ chứa kiện hàng (Cỡ ${dto.boxSize}). Vui lòng chọn ngăn lớn hơn hoặc bằng.`,
      );
    }

    // Chỉ cho dùng ngăn lớn hơn cần thiết khi các ngăn nhỏ hơn mà vẫn đủ chứa đã hết
    await this.assertPreferredBoxSize(locker._id, box.size, dto.boxSize);

    // Ngăn được ghi nhận trống nhưng cảm biến vừa báo có vật thì không cho gửi chồng, cần người vận hành kiểm tra
    if (this.isBoxReportingItem(box)) {
      throw new ConflictException(
        `Cảm biến báo ngăn số ${dto.boxNumber} đang có vật bên trong, vui lòng chọn ngăn khác hoặc báo Ban Quản Lý kiểm tra`,
      );
    }

    const trackingNumber = normalizeTrackingNumber(dto.trackingNumber);
    await assertTrackingNumberNotInUse(this.packageModel, trackingNumber, targetBuildingId);

    const pinCode = await generateUniquePinCode(this.packageModel, locker._id);

    const qrCodeToken = crypto.randomBytes(16).toString('hex');
    const droppedOffAt = new Date();
    const expiredAt = computeExpiredAt(
      droppedOffAt,
      resolveStorageLimitHours(building?.pricingPolicy),
    );

    // Giữ chỗ ngăn bằng cập nhật có điều kiện để hai tài xế chọn cùng một ngăn thì chỉ một người giữ được
    const claimedBox = await this.boxModel.findOneAndUpdate(
      { _id: box._id, status: BoxStatus.AVAILABLE },
      {
        $set: {
          status: BoxStatus.OCCUPIED,
          doorStatus: DoorStatus.OPEN,
          hasItem: false,
        },
      },
      { returnDocument: 'after' },
    );
    if (!claimedBox) {
      throw new ConflictException(
        `Ngăn tủ số ${dto.boxNumber} vừa được người khác sử dụng, vui lòng chọn ngăn khác`,
      );
    }

    const depositToken = generateDepositToken();
    const depositExpiresAt = new Date(droppedOffAt.getTime() + DEPOSIT_TTL_MS);

    let newPackage: HydratedDocument<Package>;
    try {
      newPackage = await this.packageModel.create({
        trackingNumber,
        lockerId: locker._id,
        boxId: box._id,
        boxNumber: dto.boxNumber,
        boxSize: dto.boxSize,
        buildingId: targetBuildingId,
        residentId: resident._id,
        receiverPhone: resident.phone,
        receiverName: resident.name,
        apartment: resident.apartment || '',
        shipperPhone: normalizedShipperPhone,
        // Tài xế đã xác thực thì dùng tên gắn với phiên, không tin tên do client gửi theo từng đơn
        shipperName:
          verifiedShipperName ||
          (dto.shipperName ? normalizeShipperName(dto.shipperName) : undefined),
        isShipperVerified,
        carrierName: dto.carrierName.trim(),
        pinCode,
        qrCodeToken,
        status: PackageStatus.PENDING_DEPOSIT,
        droppedOffAt,
        expiredAt,
        depositTokenHash: hashDepositToken(depositToken),
        depositUnlockedAt: droppedOffAt,
        depositExpiresAt,
        note: dto.note?.trim(),
      });
    } catch (error) {
      // Tạo kiện thất bại thì trả ngăn về trống để không giữ chỗ vô ích
      await this.boxModel.updateOne(
        { _id: box._id },
        { $set: { status: BoxStatus.AVAILABLE, hasItem: false } },
      );
      throw error;
    }

    await this.boxModel.updateOne({ _id: box._id }, { $set: { currentPackageId: newPackage._id } });

    // Phát lệnh mở khóa Solenoid tới phần cứng ESP32 qua MQTT; thời gian mở dài hơn lúc nhận hàng để tài xế kịp kéo cửa
    this.mqttService
      .publishDoorUnlock(locker.code, box.boxNumber, DROP_OFF_UNLOCK_MS)
      .catch((err) => {
        this.logger.error(
          `Lỗi khi phát lệnh mở cửa MQTT cho trạm ${locker.code} ngăn #${box.boxNumber}: ${err}`,
        );
      });

    return {
      message:
        'Đã mở ngăn tủ, vui lòng đặt hàng vào và đóng cửa để hoàn tất. Kiện chỉ được ghi nhận khi cảm biến xác nhận',
      package: {
        _id: String(newPackage._id),
        trackingNumber: newPackage.trackingNumber,
        receiverName: newPackage.receiverName,
        receiverPhone: newPackage.receiverPhone,
        apartment: newPackage.apartment,
        boxNumber: newPackage.boxNumber,
        boxSize: newPackage.boxSize,
        status: newPackage.status,
        isShipperVerified: newPackage.isShipperVerified,
        droppedOffAt: newPackage.droppedOffAt,
        expiredAt: newPackage.expiredAt,
      },
      depositToken,
      depositExpiresAt,
      action: {
        command: 'OPEN_DOOR',
        boxNumber: newPackage.boxNumber,
      },
    };
  }

  // Cảm biến mới nhất báo ngăn đang có vật dù hệ thống ghi nhận ngăn trống
  private isBoxReportingItem(box: Pick<Box, 'lastSensor'>): boolean {
    return isSensorReportingItem(
      box.lastSensor
        ? {
            doorStatus: box.lastSensor.doorStatus,
            hasItem: box.lastSensor.hasItem,
            at: new Date(box.lastSensor.at).getTime(),
          }
        : null,
      Date.now(),
    );
  }

  // Từ chối ngăn lớn hơn cần thiết khi trạm vẫn còn ngăn nhỏ hơn đủ chứa kiện; ngăn bị cảm biến báo có vật không được tính là còn trống
  private async assertPreferredBoxSize(
    lockerId: Types.ObjectId,
    chosenSize: BoxSize,
    parcelSize: BoxSize,
  ): Promise<void> {
    const availableBoxes = await this.boxModel
      .find({ lockerId, status: BoxStatus.AVAILABLE })
      .select('size lastSensor');
    const usableBoxes = availableBoxes.filter((candidate) => !this.isBoxReportingItem(candidate));

    const preferred = findPreferredBoxSize(usableBoxes, parcelSize);
    if (preferred && BOX_SIZE_RANK[chosenSize] > BOX_SIZE_RANK[preferred]) {
      throw new BadRequestException(
        `Trạm vẫn còn ngăn cỡ ${preferred} phù hợp với kiện hàng cỡ ${parcelSize}, vui lòng chọn ngăn cỡ ${preferred} trước`,
      );
    }
  }

  // Tra cứu kết quả lượt gửi bằng mã xác nhận của tài xế; chỉ trả OTP sau khi đã được cảm biến xác nhận và trong thời gian ngắn
  async getDepositStatus(id: string, depositToken?: string) {
    if (!Types.ObjectId.isValid(id)) {
      throw new BadRequestException('Mã kiện hàng không hợp lệ');
    }

    const pkg = await this.packageModel.findById(id).select('+depositTokenHash');
    if (!pkg) {
      throw new NotFoundException('Kiện hàng không tồn tại trong hệ thống');
    }
    if (!verifyDepositToken(depositToken, pkg.depositTokenHash)) {
      throw new ForbiddenException('Mã xác nhận lượt gửi không hợp lệ');
    }

    const confirmedRecently =
      pkg.status === PackageStatus.WAITING_FOR_PICKUP &&
      pkg.depositConfirmedAt &&
      Date.now() - pkg.depositConfirmedAt.getTime() <= DEPOSIT_RESULT_WINDOW_MS;

    return {
      packageId: String(pkg._id),
      status: pkg.status,
      doorOpened: Boolean(pkg.depositDoorOpenedAt),
      depositExpiresAt: pkg.depositExpiresAt,
      cancelReason: pkg.depositCancelReason,
      package: confirmedRecently
        ? {
            _id: String(pkg._id),
            trackingNumber: pkg.trackingNumber,
            receiverName: pkg.receiverName,
            receiverPhone: pkg.receiverPhone,
            apartment: pkg.apartment,
            boxNumber: pkg.boxNumber,
            boxSize: pkg.boxSize,
            pinCode: pkg.pinCode,
            shipperName: pkg.shipperName,
            status: pkg.status,
            droppedOffAt: pkg.droppedOffAt,
            expiredAt: pkg.expiredAt,
          }
        : undefined,
    };
  }

  // Lấy một trang bưu kiện của cư dân kèm số lượng theo trạng thái trên toàn bộ danh sách
  async getMyPackages(residentId: string, query: PaginationQueryDto) {
    if (!Types.ObjectId.isValid(residentId)) {
      throw new BadRequestException('Mã cư dân không hợp lệ');
    }

    const filter = {
      residentId: new Types.ObjectId(residentId),
      status: {
        $nin: [PackageStatus.PENDING_DEPOSIT, PackageStatus.DEPOSIT_CANCELLED],
      },
    };

    const { page, limit } = query;
    const [packages, statusCounts] = await Promise.all([
      this.packageModel
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate('lockerId', 'name code locationDescription'),
      this.packageModel.aggregate<{ _id: PackageStatus; count: number }>([
        { $match: filter },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
    ]);

    const countOf = (status: PackageStatus) =>
      statusCounts.find((c) => c._id === status)?.count ?? 0;
    const total = statusCounts.reduce((sum, c) => sum + c.count, 0);
    const totalPages = Math.ceil(total / limit);

    return {
      data: this.mapMyPackages(packages),
      counts: {
        total,
        ready: countOf(PackageStatus.WAITING_FOR_PICKUP),
        overdue: countOf(PackageStatus.OVERDUE),
        delivered: countOf(PackageStatus.PICKED_UP),
      },
      pagination: { total, page, limit, totalPages, hasNext: page < totalPages },
    };
  }

  // Chuẩn hóa bưu kiện đã populate thành dữ liệu trả về cho app cư dân
  private mapMyPackages(packages: Package[]) {
    return packages.map((pkg) => {
      const locker = pkg.lockerId as unknown as {
        name?: string;
        code?: string;
        locationDescription?: string;
      };

      return {
        _id: String(pkg._id),
        trackingNumber: pkg.trackingNumber,
        lockerName: locker?.name || 'Trạm Tủ Thông Minh',
        lockerCode: locker?.code || '',
        locationDescription: locker?.locationDescription || '',
        boxNumber: pkg.boxNumber,
        boxSize: pkg.boxSize,
        pinCode: pkg.pinCode,
        qrCodeToken: pkg.qrCodeToken,
        status: pkg.status,
        carrierName: pkg.carrierName,
        shipperName: pkg.shipperName,
        shipperPhone: pkg.shipperPhone,
        droppedOffAt: pkg.droppedOffAt,
        expiredAt: pkg.expiredAt,
        pickedUpAt: pkg.pickedUpAt,
        returnedAt: pkg.returnedAt,
        note: pkg.note,
      };
    });
  }

  // Lấy thông tin chi tiết một bưu kiện cụ thể
  async getPackageById(id: string, residentId: string) {
    if (!Types.ObjectId.isValid(id)) {
      throw new BadRequestException('Mã bưu kiện không hợp lệ');
    }

    const pkg = await this.packageModel
      .findById(id)
      .populate('lockerId', 'name code locationDescription')
      .populate('buildingId', 'name code address');

    if (!pkg) {
      throw new NotFoundException('Kiện hàng không tồn tại trong hệ thống');
    }

    if (String(pkg.residentId) !== residentId) {
      throw new ForbiddenException('Bạn không có quyền xem kiện hàng của người khác');
    }

    return pkg;
  }

  // Lấy mã QR Token động dùng để quét mở cửa tủ
  async getQrToken(id: string, residentId: string) {
    const pkg = await this.getPackageById(id, residentId);
    return {
      qrCodeToken: pkg.qrCodeToken,
      expiredAt: pkg.expiredAt,
      status: pkg.status,
    };
  }
}
