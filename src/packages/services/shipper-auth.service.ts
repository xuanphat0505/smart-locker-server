import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { HydratedDocument, Model } from 'mongoose';
import * as crypto from 'crypto';
import { ShipperSession } from '../schemas';
import { SendShipperOtpDto, VerifyShipperOtpDto, VerifyFirebaseTokenDto } from '../dto';
import { SmsService } from '../../sms/sms.service';
import { getFirebaseAuth } from '../../config/firebase-admin.config';
import { normalizeVnPhone, toE164Vn } from '../../common/utils/text.util';
import {
  OTP_MAX_SENDS_PER_HOUR,
  OTP_RESEND_INTERVAL_MS,
  OTP_SEND_WINDOW_MS,
  OTP_TTL_MS,
  buildOtpMessage,
  generateOtp,
  hashOtp,
  resolveSessionName,
  verifyOtp,
} from '../utils/shipper-verification.util';

// Thời hạn phiên giao hàng tin cậy của tài xế, được gia hạn lại sau mỗi lần gửi hàng
const SHIPPER_SESSION_TTL_MS = 60 * 24 * 60 * 60 * 1000;

// Dịch vụ xác thực tài xế giao hàng bằng OTP SMS hoặc Firebase và quản lý phiên giao hàng tin cậy
@Injectable()
export class ShipperAuthService {
  private readonly logger = new Logger(ShipperAuthService.name);

  constructor(
    @InjectModel(ShipperSession.name)
    private readonly shipperSessionModel: Model<ShipperSession>,
    private readonly smsService: SmsService,
    private readonly configService: ConfigService,
  ) {}

  // Khóa bí mật dùng để băm mã OTP, ưu tiên khóa riêng và dự phòng bằng khóa JWT
  private getOtpSecret(): string {
    return (
      this.configService.get<string>('OTP_HASH_SECRET') ||
      this.configService.get<string>('JWT_ACCESS_SECRET_KEY') ||
      ''
    );
  }

  // Kiểm tra phiên tài xế còn hiệu lực rồi gia hạn thêm một kỳ kể từ lần gửi này (Sliding Expiration)
  async assertActiveSession(
    phone: string,
    sessionToken: string,
  ): Promise<HydratedDocument<ShipperSession>> {
    const validSession = await this.shipperSessionModel.findOne({
      phone,
      sessionToken: sessionToken.trim(),
      sessionExpiresAt: { $gt: new Date() },
    });
    // Dùng 403 thay vì 401 để interceptor của ứng dụng không nhầm với hết hạn token đăng nhập
    if (!validSession) {
      throw new ForbiddenException(
        'Phiên xác thực tài xế không hợp lệ hoặc đã hết hạn, vui lòng xác thực lại số điện thoại',
      );
    }
    validSession.sessionExpiresAt = new Date(Date.now() + SHIPPER_SESSION_TTL_MS);
    await validSession.save();
    return validSession;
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
    const sessionExpiresAt = new Date(Date.now() + SHIPPER_SESSION_TTL_MS);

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
      const sessionExpiresAt = new Date(Date.now() + SHIPPER_SESSION_TTL_MS);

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
}
