import {
  BadRequestException,
  ForbiddenException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { HydratedDocument, Model } from 'mongoose';
import { Package } from '../schemas';
import { Locker } from '../../lockers/schemas/locker.schema';
import { Box } from '../../lockers/schemas/box.schema';
import { PickupOtpDto, PickupQrDto, PickupFaceDto, ConfirmFacePickupDto } from '../dto';
import { LockerAction } from '../../lockers/enums';
import { Role } from '../../auth/enums/role.enum';
import { MqttService } from '../../mqtt/mqtt.service';
import { FaceVerificationService } from '../../ai/services/face-verification.service';
import { PaymentFeeService } from '../../payments/services/payment-fee.service';
import { PaymentIntentService } from '../../payments/services/payment-intent.service';
import { PaymentType } from '../../payments/enums/payment.enums';
import { ActivityLogsService } from '../../activity-logs/activity-logs.service';
import { PickupAttemptLimiter } from '../utils/pickup-attempt-limiter';
import { PickupErrorCode, buildPickupError } from '../utils/pickup-error.util';
import type { FaceIdentificationResult } from '../../ai/interfaces/face-verification.interface';
import { FacePickupSelectionStore } from '../utils/face-pickup-selection.store';
import {
  PICKUPABLE_STATUSES,
  claimPackageForPickup,
  releaseBoxAfterPickup,
} from '../utils/package-status.util';
import { verifyDynamicQrToken } from '../utils/package-code.util';
import { normalizeCode } from '../../common/utils/text.util';
import { isKioskRequest } from '../../auth/guards/pickup-auth.guard';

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

// Phiên chọn ngăn sau khi nhận diện khuôn mặt còn hiệu lực 60 giây, danh sách gửi xuống tủ tối đa 8 ngăn
const FACE_SELECTION_TTL_MS = 60 * 1000;
const FACE_SELECT_MAX_ITEMS = 8;

// Dịch vụ nhận hàng tại tủ bằng mã OTP, mã QR hoặc khuôn mặt, kèm bộ đếm khóa tạm khi nhập sai nhiều lần
@Injectable()
export class PackagePickupService {
  private readonly logger = new Logger(PackagePickupService.name);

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

  private readonly faceSelections = new FacePickupSelectionStore(FACE_SELECTION_TTL_MS);

  constructor(
    @InjectModel(Package.name) private readonly packageModel: Model<Package>,
    @InjectModel(Locker.name) private readonly lockerModel: Model<Locker>,
    @InjectModel(Box.name) private readonly boxModel: Model<Box>,
    private readonly mqttService: MqttService,
    private readonly faceVerificationService: FaceVerificationService,
    private readonly paymentFeeService: PaymentFeeService,
    private readonly paymentIntentService: PaymentIntentService,
    private readonly activityLogsService: ActivityLogsService,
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

  // Tạo yêu cầu thanh toán phí nhận hàng, trả về null khi kiện không còn phí cần nộp
  private async buildPaymentRequiredResult(
    locker: HydratedDocument<Locker>,
    pkg: HydratedDocument<Package>,
    isKiosk: boolean,
    logTag: string,
  ) {
    const feeInfo = await this.paymentFeeService.checkFee(String(pkg._id));
    if (feeInfo.feeDue <= 0) return null;

    const intent = await this.paymentIntentService.createPaymentIntent(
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
  private async identifyFaceWithLockout(
    lockerCode: string,
    imageBuffer: Buffer,
  ): Promise<FaceIdentificationResult> {
    const faceKey = normalizeCode(lockerCode);
    this.assertNotLockedOut(this.facePickupLimiter, faceKey);

    try {
      const result = await this.faceVerificationService.identifyResidentAtLocker(
        lockerCode,
        imageBuffer,
      );
      this.facePickupLimiter.reset(faceKey);
      return result;
    } catch (error) {
      if (error instanceof UnauthorizedException || error instanceof ForbiddenException) {
        this.facePickupLimiter.recordFailure(faceKey);
      }
      throw error;
    }
  }

  // Nhận diện khuôn mặt cư dân trước camera trạm tủ, mở ngay khi chỉ có một kiện hoặc gửi danh sách ngăn để cư dân chọn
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

    const identified = await this.identifyFaceWithLockout(dto.lockerCode, imageBuffer);
    const scores = {
      matchScore: identified.matchScore,
      livenessScore: identified.livenessScore,
    };

    if (identified.packages.length > 1) {
      return { ...(await this.offerFacePackageSelection(identified)), ...scores };
    }

    const result = await this.pickupFacePackage(identified.locker, identified.packages[0], {
      ...scores,
      verificationMethod: 'AI_FACE_ID',
    });
    return { ...result, ...scores };
  }

  // Gửi danh sách ngăn của cư dân xuống màn hình trạm tủ, kiện miễn phí đứng trước rồi tới kiện gửi sớm, và mở phiên chờ cư dân chọn
  private async offerFacePackageSelection(identified: FaceIdentificationResult) {
    const { locker, residentId, packages } = identified;

    const withFees = await Promise.all(
      packages.slice(0, FACE_SELECT_MAX_ITEMS).map(async (pkg) => {
        const { feeDue } = await this.paymentFeeService.checkFee(String(pkg._id));
        return { packageId: String(pkg._id), boxNumber: pkg.boxNumber, feeDue };
      }),
    );
    // Sắp xếp ổn định nên các kiện cùng nhóm phí vẫn giữ thứ tự gửi vào tủ
    const items = withFees.sort((a, b) => Number(a.feeDue > 0) - Number(b.feeDue > 0));

    this.faceSelections.open(
      normalizeCode(locker.code),
      String(residentId),
      items.map((item) => item.packageId),
    );

    const published = await this.mqttService.publishFaceSelect(locker.code, {
      expiresInSec: FACE_SELECTION_TTL_MS / 1000,
      items,
    });
    if (!published) {
      throw new ServiceUnavailableException(
        'Không gửi được danh sách ngăn tới trạm tủ, vui lòng thử lại',
      );
    }

    this.logger.log(
      `[FACE_SELECT] Trạm ${locker.code} - Cư dân ${identified.residentName} có ${items.length} kiện, chờ chọn ngăn`,
    );

    return {
      requiresSelection: true,
      action: 'SELECT_PACKAGE',
      itemCount: items.length,
      message: `Cư dân có ${items.length} bưu kiện, vui lòng chọn ngăn cần mở trên màn hình trạm tủ`,
    };
  }

  // Cư dân chọn một ngăn trên màn hình trạm tủ sau khi khuôn mặt khớp với nhiều kiện, phiên chọn chỉ dùng được một lần
  async confirmFacePickup(dto: ConfirmFacePickupDto) {
    const lockerCode = normalizeCode(dto.lockerCode);
    this.assertNotLockedOut(this.kioskPickupLimiter, lockerCode);

    const selection = this.faceSelections.consume(lockerCode, dto.packageId);
    if (!selection) {
      this.kioskPickupLimiter.recordFailure(lockerCode);
      throw buildPickupError(
        HttpStatus.BAD_REQUEST,
        PickupErrorCode.SELECTION_EXPIRED,
        'Phiên chọn ngăn đã hết hạn, vui lòng quét khuôn mặt lại',
      );
    }

    const locker = await this.lockerModel.findOne({ code: lockerCode });
    if (!locker) {
      throw buildPickupError(
        HttpStatus.NOT_FOUND,
        PickupErrorCode.LOCKER_NOT_FOUND,
        `Trạm tủ với mã ${dto.lockerCode} không tồn tại`,
      );
    }

    // Kiểm tra lại kiện vì có thể đã được nhận bằng cách khác trong lúc cư dân đang chọn
    const pkg = await this.packageModel.findOne({
      _id: dto.packageId,
      lockerId: locker._id,
      residentId: selection.residentId,
      status: { $in: PICKUPABLE_STATUSES },
    });
    if (!pkg) {
      throw buildPickupError(
        HttpStatus.BAD_REQUEST,
        PickupErrorCode.CODE_INVALID,
        'Bưu kiện không còn chờ nhận tại ngăn này',
      );
    }

    return this.pickupFacePackage(locker, pkg, {
      verificationMethod: 'AI_FACE_ID',
      selectedFromCount: selection.packageIds.length,
    });
  }

  // Mở ngăn của một kiện đã xác định bằng khuôn mặt, hoặc yêu cầu thanh toán trên màn hình trạm tủ nếu kiện còn phí
  private async pickupFacePackage(
    locker: HydratedDocument<Locker>,
    pkg: HydratedDocument<Package>,
    metadata: Record<string, unknown>,
  ) {
    const paymentRequired = await this.buildPaymentRequiredResult(
      locker,
      pkg,
      true,
      '[FACE_PICKUP]',
    );
    if (paymentRequired) return paymentRequired;

    const result = await this.completePickup({
      locker,
      pkg,
      claimErrorMessage: 'Bưu kiện đã được nhận trước đó bởi một yêu cầu khác',
      action: LockerAction.PICKUP_FACE_ID,
      message: `Xác thực khuôn mặt thành công. Cửa ngăn tủ số ${pkg.boxNumber} đã mở!`,
      metadata,
    });
    return { ...result, package: { ...result.package, receiverName: pkg.receiverName } };
  }
}
