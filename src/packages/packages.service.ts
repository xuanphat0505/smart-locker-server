import {
  Injectable,
  ConflictException,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { HydratedDocument, Model, Types } from 'mongoose';
import * as crypto from 'crypto';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Package, ShipperSession } from './schemas';
import { Locker } from '../lockers/schemas/locker.schema';
import { Box } from '../lockers/schemas/box.schema';
import { User } from '../users/schemas/user.schema';
import {
  DropOffPackageDto,
  PickupOtpDto,
  PickupQrDto,
  PickupFaceDto,
  SendShipperOtpDto,
  VerifyShipperOtpDto,
  VerifyFirebaseTokenDto,
} from './dto';
import { PaginationQueryDto } from '../common/dto/pagination.dto';
import { PackageStatus } from './enums';
import { BOX_SIZE_RANK, BoxSize, BoxStatus, DoorStatus, LockerAction } from '../lockers/enums';
import { findPreferredBoxSize } from './utils/box-size.util';
import { Role } from '../auth/enums/role.enum';
import { ApprovalStatus } from '../users/enums/approval-status.enum';
import { NotificationsService } from '../notifications/notifications.service';
import { MailService } from '../mail/mail.service';
import { MqttService } from '../mqtt/mqtt.service';
import { FaceVerificationService } from '../ai/services/face-verification.service';
import { PaymentsService } from '../payments/payments.service';
import { PaymentType } from '../payments/enums/payment.enums';
import { ActivityLogsService } from '../activity-logs/activity-logs.service';
import { PickupAttemptLimiter } from './utils/pickup-attempt-limiter';
import { PickupErrorCode, buildPickupError } from './utils/pickup-error.util';
import type { VerifyFaceHardwareResult } from '../ai/interfaces/face-verification.interface';
import { normalizeShipperName, resolveSessionName } from './utils/shipper-verification.util';
import {
  EXPIRY_WARNING_HOURS,
  PICKUPABLE_STATUSES,
  buildExpiringSoonFilter,
  buildOverdueFilter,
  claimPackageForPickup,
  computeExpiredAt,
  releaseBoxAfterPickup,
  resolveStorageLimitHours,
} from './utils/package-status.util';
import {
  assertTrackingNumberNotInUse,
  generateUniquePinCode,
  normalizeTrackingNumber,
  verifyDynamicQrToken,
} from './utils/package-code.util';
import { normalizeCode } from '../common/utils/text.util';
import { isKioskRequest } from '../auth/guards/pickup-auth.guard';
import {
  DEPOSIT_TTL_MS,
  DROP_OFF_UNLOCK_MS,
  isSensorReportingItem,
} from './utils/deposit-decision.util';
import {
  DEPOSIT_RESULT_WINDOW_MS,
  generateDepositToken,
  hashDepositToken,
  verifyDepositToken,
} from './utils/package-code.util';
import { getFirebaseAuth } from '../config/firebase-admin.config';
import { SmsService } from '../sms/sms.service';
import { normalizeVnPhone, toE164Vn } from '../common/utils/text.util';
import {
  OTP_MAX_SENDS_PER_HOUR,
  OTP_RESEND_INTERVAL_MS,
  OTP_SEND_WINDOW_MS,
  OTP_TTL_MS,
  buildOtpMessage,
  generateOtp,
  hashOtp,
  verifyOtp,
} from './utils/shipper-verification.util';

// Khóa mở tủ bằng ứng dụng 15 phút khi một tài khoản nhập sai 5 lần trong 15 phút ở cùng một trạm
const APP_PICKUP_MAX_FAILURES = 5;
const APP_PICKUP_WINDOW_MS = 15 * 60 * 1000;
const APP_PICKUP_LOCK_MS = 15 * 60 * 1000;

// Khóa nhập mã tại màn hình Kiosk của một trạm 5 phút khi có 20 lần sai trong 5 phút (mọi người dùng chung màn hình nên ngưỡng cao hơn ứng dụng)
const KIOSK_PICKUP_MAX_FAILURES = 20;
const KIOSK_PICKUP_WINDOW_MS = 5 * 60 * 1000;
const KIOSK_PICKUP_LOCK_MS = 5 * 60 * 1000;

// Bộ đếm lần sai áp cho một yêu cầu lấy hàng cùng khóa định danh của nó
interface PickupAttempt {
  limiter: PickupAttemptLimiter;
  key: string;
  resetOnSuccess: boolean;
}

// Khóa nhận diện khuôn mặt tại một trạm 5 phút khi có 10 lần thất bại trong 5 phút
const FACE_PICKUP_MAX_FAILURES = 10;
const FACE_PICKUP_WINDOW_MS = 5 * 60 * 1000;
const FACE_PICKUP_LOCK_MS = 5 * 60 * 1000;

@Injectable()
export class PackagesService {
  private readonly logger = new Logger(PackagesService.name);

  private readonly appPickupLimiter = new PickupAttemptLimiter(
    APP_PICKUP_MAX_FAILURES,
    APP_PICKUP_WINDOW_MS,
    APP_PICKUP_LOCK_MS,
  );

  private readonly kioskPickupLimiter = new PickupAttemptLimiter(
    KIOSK_PICKUP_MAX_FAILURES,
    KIOSK_PICKUP_WINDOW_MS,
    KIOSK_PICKUP_LOCK_MS,
  );

  private readonly facePickupLimiter = new PickupAttemptLimiter(
    FACE_PICKUP_MAX_FAILURES,
    FACE_PICKUP_WINDOW_MS,
    FACE_PICKUP_LOCK_MS,
  );

  constructor(
    @InjectModel(Package.name) private readonly packageModel: Model<Package>,
    @InjectModel(ShipperSession.name)
    private readonly shipperSessionModel: Model<ShipperSession>,
    @InjectModel(Locker.name) private readonly lockerModel: Model<Locker>,
    @InjectModel(Box.name) private readonly boxModel: Model<Box>,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    private readonly notificationsService: NotificationsService,
    private readonly mailService: MailService,
    private readonly mqttService: MqttService,
    private readonly faceVerificationService: FaceVerificationService,
    private readonly paymentsService: PaymentsService,
    private readonly activityLogsService: ActivityLogsService,
    private readonly smsService: SmsService,
    private readonly configService: ConfigService,
  ) {}

  // Chọn bộ đếm lần sai: Kiosk đếm chung theo trạm, ứng dụng đếm theo trạm và tài khoản; null khi ứng dụng thiếu mã tài khoản
  private resolvePickupAttempt(
    lockerCode: string,
    authSource?: string,
    actorId?: string,
  ): PickupAttempt | null {
    if (isKioskRequest(authSource)) {
      return { limiter: this.kioskPickupLimiter, key: lockerCode, resetOnSuccess: false };
    }
    if (!actorId) return null;
    return {
      limiter: this.appPickupLimiter,
      key: `${lockerCode}:${actorId}`,
      resetOnSuccess: true,
    };
  }

  // Ghi một lần nhập mã sai vào bộ đếm tương ứng
  private recordPickupFailure(attempt: PickupAttempt | null): void {
    attempt?.limiter.recordFailure(attempt.key);
  }

  // Xóa bộ đếm sau khi nhập đúng; bộ đếm chung của Kiosk không xóa để một lượt đúng không xóa dấu vết dò mã của người khác
  private resetPickupAttempt(attempt: PickupAttempt | null): void {
    if (attempt?.resetOnSuccess) attempt.limiter.reset(attempt.key);
  }

  // Chặn thao tác khi khóa đếm đang bị khóa do nhập sai quá nhiều lần
  private assertNotLockedOut(limiter: PickupAttemptLimiter, key: string | null): void {
    if (!key) return;
    const remainingSeconds = limiter.getRemainingLockSeconds(key);
    if (remainingSeconds > 0) {
      throw buildPickupError(
        HttpStatus.TOO_MANY_REQUESTS,
        PickupErrorCode.PICKUP_LOCKED,
        `Bạn đã thử sai quá nhiều lần. Vui lòng thử lại sau ${Math.ceil(remainingSeconds / 60)} phút`,
      );
    }
  }

  // Khóa bí mật dùng để băm mã OTP, ưu tiên khóa riêng và dự phòng bằng khóa JWT
  private getOtpSecret(): string {
    return (
      this.configService.get<string>('OTP_HASH_SECRET') ||
      this.configService.get<string>('JWT_ACCESS_SECRET_KEY') ||
      ''
    );
  }

  // Tài xế bắt đầu gửi hàng: giữ chỗ ngăn tủ, mở khóa và tạo kiện ở trạng thái chờ đặt hàng; kiện chỉ được ghi nhận và báo cho cư dân khi cảm biến xác nhận hàng đã nằm trong ngăn
  async dropOff(dto: DropOffPackageDto) {
    // Xác thực phiên tài xế trước mọi truy vấn khác để người chưa xác thực không dò được dữ liệu cư dân hay ngăn tủ
    const normalizedShipperPhone = normalizeVnPhone(dto.shipperPhone);
    const validSession = await this.shipperSessionModel.findOne({
      phone: normalizedShipperPhone,
      sessionToken: dto.sessionToken.trim(),
      sessionExpiresAt: { $gt: new Date() },
    });
    // Dùng 403 thay vì 401 để interceptor của ứng dụng không nhầm với hết hạn token đăng nhập
    if (!validSession) {
      throw new ForbiddenException(
        'Phiên xác thực tài xế không hợp lệ hoặc đã hết hạn, vui lòng xác thực lại số điện thoại',
      );
    }
    const isShipperVerified = true;
    const verifiedShipperName = validSession.name;
    // Gia hạn phiên thêm 60 ngày kể từ lần gửi này (Sliding Expiration)
    validSession.sessionExpiresAt = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000);
    await validSession.save();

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

    let newPackage;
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

  // Gửi mã xác thực OTP 6 số tới số điện thoại của tài xế giao hàng
  async sendShipperOtp(dto: SendShipperOtpDto) {
    const normalizedPhone = normalizeVnPhone(dto.phone);

    const existingSession = await this.shipperSessionModel.findOne({
      phone: normalizedPhone,
    });
    const now = Date.now();

    // Giới hạn tần suất gửi lại mã OTP tối thiểu 60 giây
    if (
      existingSession?.lastResendAt &&
      now - existingSession.lastResendAt.getTime() < OTP_RESEND_INTERVAL_MS
    ) {
      const waitSeconds = Math.ceil(
        (OTP_RESEND_INTERVAL_MS - (now - existingSession.lastResendAt.getTime())) / 1000,
      );
      throw new BadRequestException(
        `Vui lòng đợi ${waitSeconds} giây trước khi yêu cầu gửi lại mã OTP`,
      );
    }

    // Giới hạn số tin nhắn gửi tới mỗi số trong một giờ để tránh bị lợi dụng làm tốn cước SMS
    const windowStartedAt = existingSession?.sendWindowStartedAt;
    const isWindowActive =
      !!windowStartedAt && now - windowStartedAt.getTime() < OTP_SEND_WINDOW_MS;
    const sendCount = isWindowActive ? (existingSession?.sendCount ?? 0) : 0;
    if (sendCount >= OTP_MAX_SENDS_PER_HOUR) {
      throw new BadRequestException(
        'Bạn đã yêu cầu mã OTP quá nhiều lần, vui lòng thử lại sau 1 giờ',
      );
    }

    // Gửi SMS trước khi lưu: nếu cổng SMS lỗi thì không có mã nào còn hiệu lực
    const otp = generateOtp();
    await this.smsService.send(toE164Vn(normalizedPhone), buildOtpMessage(otp));

    await this.shipperSessionModel.findOneAndUpdate(
      { phone: normalizedPhone },
      {
        phone: normalizedPhone,
        otp: hashOtp(normalizedPhone, otp, this.getOtpSecret()),
        otpExpiresAt: new Date(now + OTP_TTL_MS),
        failedAttempts: 0,
        lastResendAt: new Date(now),
        sendCount: sendCount + 1,
        sendWindowStartedAt: isWindowActive ? windowStartedAt : new Date(now),
      },
      { upsert: true, returnDocument: 'after' },
    );

    this.logger.log(`[SMS_OTP] Đã gửi mã xác thực tới tài xế ${normalizedPhone}`);

    return {
      success: true,
      message: `Đã gửi mã xác thực 6 số qua SMS tới ${normalizedPhone}`,
      expiresInSeconds: OTP_TTL_MS / 1000,
      // Chỉ trả mã về khi bật chế độ thử nghiệm để phục vụ demo
      ...(this.smsService.devMode ? { devOtp: otp } : {}),
    };
  }

  // Xác minh mã OTP 6 số và cấp token phiên tin cậy 60 ngày cho tài xế
  async verifyShipperOtp(dto: VerifyShipperOtpDto) {
    const normalizedPhone = normalizeVnPhone(dto.phone);
    const inputOtp = dto.otp.trim();

    const session = await this.shipperSessionModel.findOne({
      phone: normalizedPhone,
    });

    if (!session || !session.otp || !session.otpExpiresAt) {
      throw new BadRequestException('Số điện thoại chưa yêu cầu gửi mã OTP hoặc phiên đã kết thúc');
    }

    // Chống vét cạn: Quá 5 lần sai thì hủy mã OTP
    if (session.failedAttempts >= 5) {
      await this.shipperSessionModel.updateOne(
        { phone: normalizedPhone },
        { $unset: { otp: 1, otpExpiresAt: 1 } },
      );
      throw new BadRequestException(
        'Bạn đã nhập sai OTP quá 5 lần. Vui lòng yêu cầu mã xác thực mới',
      );
    }

    // Kiểm tra thời hạn hiệu lực của OTP
    if (new Date() > session.otpExpiresAt) {
      throw new BadRequestException('Mã OTP đã hết hạn sử dụng. Vui lòng yêu cầu gửi lại mã mới');
    }

    // So khớp mã OTP
    if (!verifyOtp(normalizedPhone, inputOtp, session.otp, this.getOtpSecret())) {
      await this.shipperSessionModel.updateOne(
        { phone: normalizedPhone },
        { $inc: { failedAttempts: 1 } },
      );
      const remaining = 5 - (session.failedAttempts + 1);
      throw new BadRequestException(`Mã OTP không chính xác. Bạn còn ${remaining} lần thử`);
    }

    // Cấp token phiên giao hàng tin cậy 60 ngày
    const sessionToken = `shp_sess_${crypto.randomBytes(24).toString('hex')}`;
    const sessionExpiresAt = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000);

    const resolvedName = resolveSessionName(session, dto.name);
    session.name = resolvedName.name;
    session.nameStatus = resolvedName.nameStatus;
    session.isVerified = true;
    session.verifiedAt = new Date();
    session.sessionToken = sessionToken;
    session.sessionExpiresAt = sessionExpiresAt;
    session.otp = undefined;
    session.otpExpiresAt = undefined;
    session.failedAttempts = 0;
    await session.save();

    this.logger.log(
      `[SHIPPER_VERIFIED] Tài xế ${normalizedPhone} đã xác thực thành công (Token: ${sessionToken.substring(0, 16)}...)`,
    );

    return {
      success: true,
      message: 'Xác thực số điện thoại tài xế thành công',
      sessionToken,
      phone: normalizedPhone,
      name: resolvedName.name,
      nameStatus: resolvedName.nameStatus,
      expiresAt: sessionExpiresAt,
    };
  }

  // Xác minh mã idToken từ Google Firebase và cấp token phiên giao hàng tin cậy cho tài xế
  async verifyFirebaseToken(dto: VerifyFirebaseTokenDto) {
    const auth = getFirebaseAuth();

    try {
      const decodedToken = await auth.verifyIdToken(dto.idToken.trim());
      const rawPhone = decodedToken.phone_number;

      if (!rawPhone) {
        throw new BadRequestException('Token Firebase không chứa thông tin số điện thoại hợp lệ');
      }

      // Chuẩn hóa định dạng số điện thoại về 10 chữ số nội địa
      const normalizedPhone = rawPhone.replace(/^(\+84)/, '0').trim();

      // Sinh token phiên giao hàng tin cậy ngẫu nhiên an toàn
      const sessionToken = `shp_sess_${crypto.randomBytes(24).toString('hex')}`;
      const sessionExpiresAt = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000);

      const existingSession = await this.shipperSessionModel.findOne({
        phone: normalizedPhone,
      });
      const resolvedName = resolveSessionName(existingSession ?? {}, dto.name);

      await this.shipperSessionModel.findOneAndUpdate(
        { phone: normalizedPhone },
        {
          phone: normalizedPhone,
          name: resolvedName.name,
          nameStatus: resolvedName.nameStatus,
          isVerified: true,
          verifiedAt: new Date(),
          sessionToken,
          sessionExpiresAt,
          otp: undefined,
          otpExpiresAt: undefined,
          failedAttempts: 0,
        },
        { upsert: true, returnDocument: 'after' },
      );

      this.logger.log(
        `[FIREBASE_AUTH] Tài xế ${normalizedPhone} đã xác thực thành công qua Firebase (Token: ${sessionToken.substring(0, 16)}...)`,
      );

      return {
        success: true,
        message: 'Xác thực số điện thoại tài xế thành công qua Firebase',
        sessionToken,
        phone: normalizedPhone,
        name: resolvedName.name,
        nameStatus: resolvedName.nameStatus,
        expiresAt: sessionExpiresAt,
      };
    } catch (error) {
      this.logger.error('Lỗi khi đối soát Firebase ID Token:', error);
      if (error instanceof BadRequestException) {
        throw error;
      }
      throw new UnauthorizedException('Mã Firebase idToken không hợp lệ hoặc đã hết hạn');
    }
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

  // Tạo yêu cầu thanh toán phí nhận hàng, trả về null khi kiện không còn phí cần nộp
  private async buildPaymentRequiredResult(
    locker: HydratedDocument<Locker>,
    pkg: HydratedDocument<Package>,
    isKiosk: boolean,
    logTag: string,
  ) {
    const feeInfo = await this.paymentsService.checkFee(String(pkg._id));
    if (feeInfo.feeDue <= 0) return null;

    const intent = await this.paymentsService.createPaymentIntent(
      {
        packageId: String(pkg._id),
        paymentType: PaymentType.OVERDUE_PICKUP,
      },
      undefined,
      { isKiosk },
    );

    const paymentMessage = feeInfo.isOverdue
      ? 'Bưu kiện đã quá hạn lưu kho. Vui lòng nộp phí để mở tủ.'
      : 'Vui lòng thanh toán phí lượt nhận hàng để mở tủ.';

    // Chỉ phát bản tin MQTT yêu cầu trạm tủ hiển thị mã QR trên màn hình LCD khi thao tác trực tiếp tại Kiosk
    if (isKiosk) {
      await this.mqttService.publishPaymentRequired(locker.code, pkg.boxNumber, {
        orderCode: intent.orderCode,
        feeAmount: intent.amount,
        qrPayload: intent.qrPayload,
        paymentUrl: intent.paymentUrl,
        residentName: pkg.receiverName,
        message: paymentMessage,
      });
    } else {
      this.logger.log(
        `${logTag} Cư dân thao tác nhận hàng qua Mobile App (Kiện #${String(pkg._id)}) - Bỏ qua lệnh hiển thị QR trên màn hình LCD`,
      );
    }

    return {
      requiresPayment: true,
      action: 'PAYMENT_REQUIRED',
      message: paymentMessage,
      packageId: String(pkg._id),
      boxNumber: pkg.boxNumber,
      feeAmount: intent.amount,
      orderCode: intent.orderCode,
      paymentUrl: intent.paymentUrl,
      qrPayload: intent.qrPayload,
      qrCodeUrl: intent.qrCodeUrl,
      recipientAccount: intent.recipientAccount,
      description: intent.description,
      expiresAt: intent.expiresAt,
    };
  }

  // Hoàn tất lượt nhận hàng gồm chiếm kiện, mở khóa qua MQTT, giải phóng ngăn và ghi nhật ký
  private async completePickup(params: {
    locker: HydratedDocument<Locker>;
    pkg: HydratedDocument<Package>;
    claimErrorMessage: string;
    action: LockerAction;
    message: string;
    metadata?: Record<string, unknown>;
  }) {
    const { locker, pkg, claimErrorMessage, action, message, metadata } = params;

    // Chiếm quyền nhận kiện bằng một lệnh cập nhật duy nhất để hai yêu cầu đồng thời không cùng mở tủ
    const claimedPkg = await claimPackageForPickup(this.packageModel, pkg._id);
    if (!claimedPkg) {
      throw buildPickupError(
        HttpStatus.BAD_REQUEST,
        PickupErrorCode.CODE_INVALID,
        claimErrorMessage,
      );
    }

    // Phát lệnh mở khóa Solenoid tới phần cứng ESP32 qua MQTT ngay sau khi chiếm quyền nhận kiện
    this.mqttService.publishDoorUnlock(locker.code, pkg.boxNumber).catch((err) => {
      this.logger.error(
        `Lỗi khi phát lệnh mở cửa MQTT cho trạm ${locker.code} ngăn #${pkg.boxNumber}: ${err}`,
      );
    });

    await releaseBoxAfterPickup(this.boxModel, pkg.boxId);

    await this.activityLogsService.recordLockerAction({
      locker,
      boxNumber: pkg.boxNumber,
      packageId: pkg._id,
      action,
      performedBy: pkg.receiverPhone,
      status: 'SUCCESS',
      actor: {
        userId: pkg.residentId,
        name: pkg.receiverName,
        phone: pkg.receiverPhone,
        role: Role.RESIDENT,
      },
      metadata,
    });

    return {
      message,
      package: {
        _id: String(pkg._id),
        trackingNumber: pkg.trackingNumber,
        status: claimedPkg.status,
        pickedUpAt: claimedPkg.pickedUpAt,
      },
      boxNumber: pkg.boxNumber,
      action: 'OPEN_DOOR',
    };
  }

  // Xác thực mã OTP 6 số tại màn hình trạm tủ hoặc ứng dụng di động để mở khóa lấy đồ
  async pickupWithOtp(dto: PickupOtpDto, authSource?: string, actorId?: string) {
    const isKiosk = isKioskRequest(authSource);

    const locker = await this.lockerModel
      .findOne({
        code: normalizeCode(dto.lockerCode),
      })
      .select('+apiKey');

    if (!locker) {
      throw buildPickupError(
        HttpStatus.NOT_FOUND,
        PickupErrorCode.LOCKER_NOT_FOUND,
        `Trạm tủ với mã ${dto.lockerCode} không tồn tại`,
      );
    }

    const attempt = this.resolvePickupAttempt(locker.code, authSource, actorId);
    if (attempt) this.assertNotLockedOut(attempt.limiter, attempt.key);

    // Kiểm tra tính hợp lệ của mã QR Token động nếu được gửi kèm để chứng minh cự ly gần
    if (dto.qrProofToken) {
      const isTokenValid = verifyDynamicQrToken(locker.apiKey, locker.code, dto.qrProofToken);

      if (!isTokenValid) {
        throw buildPickupError(
          HttpStatus.BAD_REQUEST,
          PickupErrorCode.QR_PROOF_EXPIRED,
          'Mã QR trạm tủ đã hết hạn hoặc không hợp lệ. Vui lòng chạm vào màn hình trạm tủ để làm mới mã QR.',
        );
      }
    }

    const pkg = await this.packageModel.findOne({
      lockerId: locker._id,
      pinCode: dto.pinCode.trim(),
      status: {
        $in: PICKUPABLE_STATUSES,
      },
    });

    if (!pkg) {
      this.recordPickupFailure(attempt);
      throw buildPickupError(
        HttpStatus.BAD_REQUEST,
        PickupErrorCode.CODE_INVALID,
        'Mã OTP không chính xác hoặc bưu kiện đã được lấy trước đó',
      );
    }
    this.resetPickupAttempt(attempt);

    if (pkg.lockedUntil && pkg.lockedUntil > new Date()) {
      throw buildPickupError(
        HttpStatus.BAD_REQUEST,
        PickupErrorCode.PICKUP_LOCKED,
        'Ngăn tủ này đang bị tạm khóa do nhập sai nhiều lần. Vui lòng thử lại sau',
      );
    }

    // Kiểm tra phí dịch vụ và tính hợp lệ của thời hạn nhận hàng
    const paymentRequired = await this.buildPaymentRequiredResult(
      locker,
      pkg,
      isKiosk,
      '[MOBILE_PICKUP]',
    );
    if (paymentRequired) return paymentRequired;

    return this.completePickup({
      locker,
      pkg,
      claimErrorMessage: 'Mã OTP không chính xác hoặc bưu kiện đã được lấy trước đó',
      action: dto.qrProofToken ? LockerAction.PICKUP_QR : LockerAction.PICKUP_OTP,
      message: `Xác thực mã OTP thành công. Cửa ngăn tủ số ${pkg.boxNumber} đã mở!`,
      metadata: dto.qrProofToken ? { verificationMethod: 'DYNAMIC_QR' } : undefined,
    });
  }

  // Quét mã QR token trước camera của trạm tủ hoặc ứng dụng di động để mở khóa lấy đồ
  async pickupWithQr(dto: PickupQrDto, authSource?: string, actorId?: string) {
    const isKiosk = isKioskRequest(authSource);

    const locker = await this.lockerModel.findOne({
      code: normalizeCode(dto.lockerCode),
    });

    if (!locker) {
      throw buildPickupError(
        HttpStatus.NOT_FOUND,
        PickupErrorCode.LOCKER_NOT_FOUND,
        `Trạm tủ với mã ${dto.lockerCode} không tồn tại`,
      );
    }

    const attempt = this.resolvePickupAttempt(locker.code, authSource, actorId);
    if (attempt) this.assertNotLockedOut(attempt.limiter, attempt.key);

    const pkg = await this.packageModel.findOne({
      lockerId: locker._id,
      qrCodeToken: dto.qrCodeToken.trim(),
      status: {
        $in: PICKUPABLE_STATUSES,
      },
    });

    if (!pkg) {
      this.recordPickupFailure(attempt);
      throw buildPickupError(
        HttpStatus.BAD_REQUEST,
        PickupErrorCode.CODE_INVALID,
        'Mã QR không hợp lệ hoặc bưu kiện đã được lấy trước đó',
      );
    }
    this.resetPickupAttempt(attempt);

    // Kiểm tra phí dịch vụ và tính hợp lệ của thời hạn nhận hàng
    const paymentRequired = await this.buildPaymentRequiredResult(
      locker,
      pkg,
      isKiosk,
      '[MOBILE_PICKUP_QR]',
    );
    if (paymentRequired) return paymentRequired;

    return this.completePickup({
      locker,
      pkg,
      claimErrorMessage: 'Mã QR không hợp lệ hoặc bưu kiện đã được lấy trước đó',
      action: LockerAction.PICKUP_QR,
      message: `Quét mã QR thành công. Cửa ngăn tủ số ${pkg.boxNumber} đã mở!`,
    });
  }

  // Nhận diện khuôn mặt và khóa tạm trạm tủ khi liên tiếp bị từ chối vì sai khuôn mặt hoặc khuôn mặt giả
  private async verifyFaceWithLockout(
    lockerCode: string,
    imageBuffer: Buffer,
  ): Promise<VerifyFaceHardwareResult> {
    const faceKey = normalizeCode(lockerCode);
    this.assertNotLockedOut(this.facePickupLimiter, faceKey);

    try {
      const result = await this.faceVerificationService.verifyAndUnlock(lockerCode, imageBuffer);
      this.facePickupLimiter.reset(faceKey);
      return result;
    } catch (error) {
      if (error instanceof UnauthorizedException || error instanceof ForbiddenException) {
        this.facePickupLimiter.recordFailure(faceKey);
      }
      throw error;
    }
  }

  // Nhận diện khuôn mặt cư dân trước camera trạm tủ để mở khóa lấy bưu kiện
  async pickupWithFace(dto?: PickupFaceDto, file?: Express.Multer.File) {
    if (!dto?.lockerCode) {
      throw new BadRequestException('Vui lòng cung cấp mã trạm tủ (lockerCode)');
    }

    let imageBuffer: Buffer | null = null;

    if (file?.buffer) {
      imageBuffer = file.buffer;
    } else if (dto.imageBase64) {
      const cleanBase64 = dto.imageBase64.replace(/^data:image\/\w+;base64,/, '');
      imageBuffer = Buffer.from(cleanBase64, 'base64');
    }

    if (!imageBuffer || imageBuffer.length === 0) {
      throw new BadRequestException(
        'Vui lòng tải lên file ảnh hoặc cung cấp chuỗi imageBase64 từ camera',
      );
    }

    const result = await this.verifyFaceWithLockout(dto.lockerCode, imageBuffer);

    if (result.requiresPayment) {
      return {
        requiresPayment: true,
        action: 'PAYMENT_REQUIRED',
        message:
          result.message ||
          `Bưu kiện tại ngăn số ${result.boxNumber} cần thanh toán phí trước khi nhận tủ.`,
        boxNumber: result.boxNumber,
        feeAmount: result.feeAmount,
        orderCode: result.orderCode,
        qrPayload: result.qrPayload,
        paymentUrl: result.paymentUrl,
        package: {
          trackingNumber: result.trackingNumber,
          receiverName: result.residentName,
          receiverPhone: result.residentPhone,
          apartment: result.apartment,
        },
        matchScore: result.matchScore,
        livenessScore: result.livenessScore,
        inferenceTimeMs: result.inferenceTimeMs,
      };
    }

    return {
      message: `Xác thực khuôn mặt thành công. Cửa ngăn tủ số ${result.boxNumber} đã mở!`,
      package: {
        trackingNumber: result.trackingNumber,
        receiverName: result.residentName,
        receiverPhone: result.residentPhone,
        apartment: result.apartment,
      },
      boxNumber: result.boxNumber,
      action: 'OPEN_DOOR',
      matchScore: result.matchScore,
      livenessScore: result.livenessScore,
      inferenceTimeMs: result.inferenceTimeMs,
    };
  }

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
