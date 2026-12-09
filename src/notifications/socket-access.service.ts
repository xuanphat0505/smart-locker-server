import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Role } from '../auth/enums/role.enum';
import { JwtPayload } from '../auth/interfaces/auth.interface';
import { ApprovalStatus } from '../users/enums/approval-status.enum';
import { Locker } from '../lockers/schemas/locker.schema';
import { Package } from '../packages/schemas';
import { PackageStatus } from '../packages/enums';
import { verifyDepositToken } from '../packages/utils/package-code.util';
import { normalizeCode } from '../common/utils/text.util';
import { ACTIVITY_LOG_SYSTEM_ROOM, activityLogBuildingRoomName } from './utils/socket-rooms';

// Người dùng đã xác thực của một kết nối socket, lấy từ access token lúc bắt tay
export interface SocketUser {
  userId: string;
  role: Role;
  buildingId?: string;
  approvalStatus?: ApprovalStatus;
}

// Thông tin lượt gửi mà tài xế không có tài khoản dùng để chứng minh quyền theo dõi trạm
export interface DepositCredential {
  packageId?: unknown;
  depositToken?: unknown;
}

// Độ dài tối đa của mã trạm hoặc mã tòa nhà nhận từ client, chặn chuỗi rác quá dài
const MAX_ID_LENGTH = 64;

// Kiểm tra danh tính và quyền tham gia các phòng socket, tách khỏi gateway để dễ kiểm thử
@Injectable()
export class SocketAccessService {
  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    @InjectModel(Locker.name) private readonly lockerModel: Model<Locker>,
    @InjectModel(Package.name) private readonly packageModel: Model<Package>,
  ) {}

  // Giải mã access token: không có token là khách, token sai hoặc là token tạm 2FA thì ném lỗi
  async authenticate(token: unknown): Promise<SocketUser | null> {
    if (typeof token !== 'string' || !token) return null;

    const payload = await this.jwtService.verifyAsync<JwtPayload>(token, {
      secret: this.configService.getOrThrow<string>('JWT_ACCESS_SECRET_KEY'),
    });
    if (!payload.sub || !payload.role) {
      throw new Error('Token không phải access token hợp lệ');
    }
    return {
      userId: payload.sub,
      role: payload.role,
      buildingId: payload.buildingId,
      approvalStatus: payload.approvalStatus,
    };
  }

  // Quản trị hệ thống vào mọi tòa; quản trị tòa và cư dân đã duyệt chỉ vào đúng tòa của mình
  canJoinBuilding(user: SocketUser | null, buildingId: unknown): boolean {
    if (!user || !isShortString(buildingId)) return false;
    if (user.role === Role.SYSTEM_ADMIN) return true;
    return this.isBuildingMember(user, buildingId);
  }

  // Cho vào phòng trạm nếu là quản trị hệ thống, thành viên của tòa chứa trạm, hoặc tài xế có lượt gửi đang chờ tại trạm này
  async canJoinLocker(
    user: SocketUser | null,
    lockerCode: unknown,
    deposit?: DepositCredential,
  ): Promise<boolean> {
    if (!isShortString(lockerCode)) return false;

    const locker = await this.lockerModel
      .findOne({ code: normalizeCode(lockerCode) })
      .select('_id buildingId')
      .lean();
    if (!locker) return false;

    if (user?.role === Role.SYSTEM_ADMIN) return true;
    if (user && this.isBuildingMember(user, String(locker.buildingId))) return true;
    return this.hasPendingDeposit(locker._id, deposit);
  }

  // Chọn phòng nhật ký thao tác theo vai trò: quản trị hệ thống nghe toàn bộ, quản trị tòa chỉ nghe tòa lấy từ token, vai trò khác không được vào
  resolveActivityLogRoom(user: SocketUser | null): string | null {
    if (user?.role === Role.SYSTEM_ADMIN) return ACTIVITY_LOG_SYSTEM_ROOM;
    if (user?.role === Role.BUILDING_ADMIN && user.buildingId) {
      return activityLogBuildingRoomName(user.buildingId);
    }
    return null;
  }

  // Quản trị tòa hoặc cư dân đang hoạt động thuộc đúng tòa nhà
  private isBuildingMember(user: SocketUser, buildingId: string): boolean {
    if (!user.buildingId || user.buildingId !== buildingId) return false;
    if (user.role === Role.BUILDING_ADMIN) return true;
    return user.role === Role.RESIDENT && user.approvalStatus === ApprovalStatus.ACTIVE;
  }

  // Đối chiếu mã lượt gửi với kiện đang chờ đặt hàng tại đúng trạm
  private async hasPendingDeposit(
    lockerId: Types.ObjectId,
    deposit?: DepositCredential,
  ): Promise<boolean> {
    const packageId = deposit?.packageId;
    const depositToken = deposit?.depositToken;
    if (typeof packageId !== 'string' || !Types.ObjectId.isValid(packageId)) return false;
    if (typeof depositToken !== 'string') return false;

    const pkg = await this.packageModel
      .findOne({ _id: packageId, lockerId, status: PackageStatus.PENDING_DEPOSIT })
      .select('+depositTokenHash')
      .lean();
    return verifyDepositToken(depositToken, pkg?.depositTokenHash);
  }
}

// Chuỗi khác rỗng và không quá dài
function isShortString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH;
}
