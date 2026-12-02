import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { timingSafeEqual } from 'crypto';
import { Locker } from '../../lockers/schemas/locker.schema';
import { normalizeCode } from '../../common/utils/text.util';

// Nguồn xác thực của yêu cầu lấy hàng: thiết bị trạm tủ dùng API key hoặc ứng dụng di động dùng JWT
export const PICKUP_AUTH_SOURCE = { DEVICE: 'DEVICE', MOBILE: 'MOBILE' } as const;

// Thông tin xác thực mà guard gắn vào request để controller dùng lại
export interface PickupAuthRequest {
  authSource?: string;
  locker?: { code: string };
}

// Yêu cầu đến từ thiết bị Kiosk của trạm tủ, không phải từ ứng dụng di động
export function isKioskRequest(authSource?: string): boolean {
  return authSource === PICKUP_AUTH_SOURCE.DEVICE;
}

// Với Kiosk, mã trạm trong body phải trùng trạm sở hữu API key, để key của trạm này không mở được trạm khác
export function assertKioskLockerMatch(request: PickupAuthRequest, lockerCode?: string): void {
  if (!isKioskRequest(request.authSource)) return;
  const ownCode = request.locker?.code;
  if (!ownCode || normalizeCode(lockerCode ?? '') !== normalizeCode(ownCode)) {
    throw new ForbiddenException('Thiết bị chỉ được thao tác trên trạm tủ của chính mình');
  }
}

// So khớp API key theo thời gian cố định để không lộ thông tin qua độ trễ phản hồi
function isSameApiKey(expected: string | undefined, received: string): boolean {
  if (!expected) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}

@Injectable()
export class PickupAuthGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    @InjectModel(Locker.name) private readonly lockerModel: Model<Locker>,
  ) {}

  // Xác thực nguồn gọi mở tủ: bắt buộc x-api-key hợp lệ đối với thiết bị Kiosk hoặc Bearer Token đối với ứng dụng di động
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const apiKey = request.headers['x-api-key'] || request.headers['x-device-key'];
    const authHeader = request.headers['authorization'];

    if (apiKey) {
      const lockerCode =
        request.headers['x-locker-code'] || request.query?.lockerCode || request.body?.lockerCode;
      if (!lockerCode) {
        throw new BadRequestException('Yêu cầu từ thiết bị cần có mã trạm tủ lockerCode');
      }

      const locker = await this.lockerModel
        .findOne({ code: String(lockerCode).trim().toUpperCase() })
        .select('+apiKey');

      if (!locker || !isSameApiKey(locker.apiKey, String(apiKey))) {
        throw new UnauthorizedException(
          'Mã API Key của thiết bị không chính xác hoặc trạm tủ không tồn tại',
        );
      }

      request.authSource = PICKUP_AUTH_SOURCE.DEVICE;
      request.locker = locker;
      return true;
    }

    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.substring(7);
      try {
        const decoded = await this.jwtService.verifyAsync(token);
        request.user = decoded;
        request.authSource = PICKUP_AUTH_SOURCE.MOBILE;
        return true;
      } catch {
        throw new UnauthorizedException('Bearer Token không hợp lệ hoặc đã hết hạn');
      }
    }

    throw new UnauthorizedException(
      'Yêu cầu không được phép. Vui lòng cung cấp x-api-key cho thiết bị hoặc Bearer Token cho ứng dụng di động',
    );
  }
}
