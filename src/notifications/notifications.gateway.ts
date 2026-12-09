import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  ConnectedSocket,
  MessageBody,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger } from '@nestjs/common';
import { normalizeCode } from '../common/utils/text.util';
import { ActivityCategory, ActivityStatus } from '../activity-logs/enums/activity-log.enums';
import { DepositCredential, SocketAccessService, SocketUser } from './socket-access.service';
import {
  ACTIVITY_LOG_SYSTEM_ROOM,
  activityLogBuildingRoomName,
  buildingRoomName,
  lockerRoomName,
  residentRoomName,
} from './utils/socket-rooms';

// Tín hiệu có nhật ký thao tác mới, chỉ mang thông tin tối thiểu để trang quản trị tự tải lại theo bộ lọc của mình
export interface ActivityLogSignal {
  id: string;
  buildingId?: string;
  category: ActivityCategory;
  status: ActivityStatus;
  createdAt: Date;
}

// Trạng thái cảm biến của một ngăn trong bản tin tổng hợp của trạm
export interface BoxSensorState {
  boxNumber: number;
  doorStatus: 'OPEN' | 'CLOSED';
  hasItem: boolean;
}

// Bản tin phần cứng gửi tới client: bản tin cấp ngăn có doorStatus và hasItem, bản tin cấp trạm (boxNumber 0) chỉ có danh sách boxes
export interface HardwareStatusPayload {
  boxNumber: number;
  event: string;
  doorStatus?: 'OPEN' | 'CLOSED';
  hasItem?: boolean;
  boxes?: BoxSensorState[];
  timestamp?: number;
}

@WebSocketGateway({
  cors: {
    origin: '*',
    credentials: true,
  },
  namespace: '/notifications',
})
export class NotificationsGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(NotificationsGateway.name);

  constructor(private readonly socketAccess: SocketAccessService) {}

  // Xác thực lúc bắt tay: không gửi token là khách (chỉ vào phòng trạm bằng mã lượt gửi), token sai thì từ chối để client tự kết nối lại với token mới
  afterInit(server: Server): void {
    server.use((socket, next) => {
      const auth = socket.handshake.auth as { token?: unknown } | undefined;
      this.socketAccess
        .authenticate(auth?.token)
        .then((user) => {
          (socket.data as { user?: SocketUser | null }).user = user;
          next();
        })
        .catch(() => next(new Error('UNAUTHORIZED')));
    });
  }

  // Xử lý khi có client (Web Admin hoặc Mobile) kết nối tới kênh thông báo
  handleConnection(client: Socket): void {
    this.logger.log(`Client kết nối Socket: ${client.id}`);
  }

  // Xử lý khi client ngắt kết nối
  handleDisconnect(client: Socket): void {
    this.logger.log(`Client ngắt kết nối Socket: ${client.id}`);
  }

  // Lấy người dùng đã xác thực gắn vào kết nối, null nếu là khách
  private getUser(client: Socket): SocketUser | null {
    return (client.data as { user?: SocketUser | null }).user ?? null;
  }

  // Báo client bị từ chối vào phòng để giao diện xử lý thay vì chờ mãi
  private denyJoin(client: Socket, room: string): void {
    this.logger.warn(`Từ chối client ${client.id} vào phòng ${room}`);
    client.emit('join_denied', { room });
  }

  // Cho phép quản trị viên và cư dân đã duyệt đăng ký nhận thông báo của đúng tòa nhà mình
  @SubscribeMessage('join_building')
  async handleJoinBuilding(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { buildingId: string },
  ): Promise<void> {
    if (!this.socketAccess.canJoinBuilding(this.getUser(client), payload?.buildingId)) {
      this.denyJoin(client, 'building');
      return;
    }
    const roomName = buildingRoomName(payload.buildingId);
    await client.join(roomName);
    this.logger.log(`Client ${client.id} đã tham gia phòng: ${roomName}`);
    client.emit('joined_building', {
      room: roomName,
      message: 'Tham gia phòng nhận thông báo tòa nhà thành công',
    });
  }

  // Cho phép Admin rời khỏi phòng của tòa nhà
  @SubscribeMessage('leave_building')
  async handleLeaveBuilding(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { buildingId: string },
  ): Promise<void> {
    if (payload?.buildingId) {
      const roomName = buildingRoomName(payload.buildingId);
      await client.leave(roomName);
      this.logger.log(`Client ${client.id} đã rời khỏi phòng: ${roomName}`);
    }
  }

  // Cư dân vào phòng cá nhân của chính mình; mã phòng lấy từ token, bỏ qua residentId client gửi lên
  @SubscribeMessage('join_resident')
  async handleJoinResident(@ConnectedSocket() client: Socket): Promise<void> {
    const user = this.getUser(client);
    if (!user) {
      this.denyJoin(client, 'resident');
      return;
    }
    const roomName = residentRoomName(user.userId);
    await client.join(roomName);
    this.logger.log(`Cư dân ${client.id} đã tham gia phòng: ${roomName}`);
  }

  // Cho phép theo dõi trạm tủ khi có quyền theo tòa nhà hoặc có mã lượt gửi đang chờ tại trạm
  @SubscribeMessage('join_locker')
  async handleJoinLocker(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { lockerCode: string } & DepositCredential,
  ): Promise<void> {
    const allowed = await this.socketAccess.canJoinLocker(
      this.getUser(client),
      payload?.lockerCode,
      payload,
    );
    if (!allowed) {
      this.denyJoin(client, 'locker');
      return;
    }
    const roomName = lockerRoomName(payload.lockerCode);
    await client.join(roomName);
    this.logger.log(`Client ${client.id} đã tham gia phòng tủ: ${roomName}`);
    client.emit('joined_locker', {
      room: roomName,
      message: `Đã kết nối phòng trạm tủ ${normalizeCode(payload.lockerCode)}`,
    });
  }

  // Cho phép Mobile App rời khỏi phòng theo dõi trạm tủ
  @SubscribeMessage('leave_locker')
  async handleLeaveLocker(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { lockerCode: string },
  ): Promise<void> {
    if (payload?.lockerCode) {
      const roomName = lockerRoomName(payload.lockerCode);
      await client.leave(roomName);
      this.logger.log(`Client ${client.id} đã rời khỏi phòng tủ: ${roomName}`);
    }
  }

  // Quản trị viên vào phòng nhật ký thao tác; phòng được chọn từ token nên quản trị tòa không thể nghe nhật ký của tòa khác
  @SubscribeMessage('join_activity_logs')
  async handleJoinActivityLogs(@ConnectedSocket() client: Socket): Promise<void> {
    const roomName = this.socketAccess.resolveActivityLogRoom(this.getUser(client));
    if (!roomName) {
      this.denyJoin(client, 'activity_logs');
      return;
    }
    await client.join(roomName);
    this.logger.log(`Client ${client.id} đã tham gia phòng nhật ký: ${roomName}`);
    client.emit('joined_activity_logs', { room: roomName });
  }

  // Quản trị viên rời phòng nhật ký thao tác khi đóng trang nhật ký
  @SubscribeMessage('leave_activity_logs')
  async handleLeaveActivityLogs(@ConnectedSocket() client: Socket): Promise<void> {
    const roomName = this.socketAccess.resolveActivityLogRoom(this.getUser(client));
    if (roomName) {
      await client.leave(roomName);
    }
  }

  // Báo có nhật ký thao tác mới cho quản trị hệ thống và quản trị của đúng tòa nhà phát sinh sự kiện
  notifyActivityLog(signal: ActivityLogSignal): void {
    if (!this.server) return;
    const payload = { ...signal, timestamp: Date.now() };
    const rooms = signal.buildingId
      ? [ACTIVITY_LOG_SYSTEM_ROOM, activityLogBuildingRoomName(signal.buildingId)]
      : [ACTIVITY_LOG_SYSTEM_ROOM];
    this.server.to(rooms).emit('ACTIVITY_LOG_NEW', payload);
  }

  // Phát sóng trạng thái cảm biến phần cứng tủ đồ tới các client đang theo dõi trạm
  notifyHardwareStatus(lockerCode: string, eventData: HardwareStatusPayload): void {
    const roomName = lockerRoomName(lockerCode);
    this.logger.log(
      `Phát sự kiện HARDWARE_STATUS tới phòng ${roomName}: [${eventData.event}] Ngăn #${eventData.boxNumber}, Cửa: ${eventData.doorStatus ?? '-'}, Hàng: ${eventData.hasItem ?? '-'}`,
    );
    this.server.to(roomName).emit('HARDWARE_STATUS', {
      lockerCode: normalizeCode(lockerCode),
      ...eventData,
      timestamp: eventData.timestamp || Date.now(),
    });
  }

  // Phát thông báo hồ sơ cư dân mới cho Ban Quản Lý tòa nhà
  notifyNewResident(
    buildingId: string,
    resident: {
      id: string;
      name: string;
      phone: string;
      email?: string;
      apartment?: string;
      buildingId: string;
      createdAt: Date;
    },
  ): void {
    const roomName = buildingRoomName(buildingId);
    this.logger.log(
      `Phát sự kiện NEW_PENDING_RESIDENT tới phòng: ${roomName} cho cư dân ${resident.name}`,
    );

    const eventPayload = {
      type: 'NEW_PENDING_RESIDENT',
      title: 'Hồ sơ cư dân mới chờ duyệt',
      message: `Cư dân ${resident.name} (Căn hộ: ${resident.apartment}) vừa hoàn tất đăng ký`,
      resident,
      timestamp: new Date().toISOString(),
    };

    // Bắn thông báo vào phòng riêng của các building_admin của tòa nhà
    this.server.to(roomName).emit('NEW_PENDING_RESIDENT', eventPayload);
  }

  // Phát thông báo kết quả phê duyệt hoặc từ chối hồ sơ cư dân
  notifyResidentApprovalResult(
    buildingId: string,
    residentId: string,
    result: {
      status: 'ACTIVE' | 'REJECTED';
      apartment?: string;
      reason?: string;
    },
  ): void {
    const buildingRoom = buildingRoomName(buildingId);
    const residentRoom = residentRoomName(residentId);

    const eventPayload = {
      type: 'RESIDENT_APPROVAL_RESULT',
      residentId,
      status: result.status,
      apartment: result.apartment,
      reason: result.reason,
      timestamp: new Date().toISOString(),
    };

    this.server.to(buildingRoom).emit('RESIDENT_APPROVAL_RESULT', eventPayload);
    this.server.to(residentRoom).emit('RESIDENT_APPROVAL_RESULT', eventPayload);
  }

  // Báo kết quả lượt gửi hàng (đã xác nhận hoặc bị hủy) tới các client đang theo dõi trạm; không kèm OTP vì phòng này không xác thực
  notifyDepositResult(
    lockerCode: string,
    payload: {
      packageId: string;
      boxNumber: number;
      status: 'CONFIRMED' | 'CANCELLED';
      reason?: string;
    },
  ): void {
    const roomName = lockerRoomName(lockerCode);
    const eventName = payload.status === 'CONFIRMED' ? 'DEPOSIT_CONFIRMED' : 'DEPOSIT_CANCELLED';
    this.server.to(roomName).emit(eventName, {
      lockerCode: normalizeCode(lockerCode),
      ...payload,
      timestamp: Date.now(),
    });
  }

  // Báo tức thì cho cư dân đang mở ứng dụng rằng tài khoản vừa bị tạm khóa
  notifyAccountSuspended(residentId: string): void {
    this.server.to(residentRoomName(residentId)).emit('ACCOUNT_SUSPENDED', {
      type: 'ACCOUNT_SUSPENDED',
      residentId,
      timestamp: new Date().toISOString(),
    });
  }

  // Phát thông báo bưu kiện mới: phòng của người nhận có mã OTP, phòng tòa nhà chỉ nhận bản không có OTP vì mọi cư dân trong tòa đều ở phòng này
  notifyPackageDropOff(
    residentId: string,
    buildingId: string,
    packageInfo: {
      id: string;
      trackingNumber: string;
      boxNumber: number;
      lockerName: string;
      lockerCode: string;
      pinCode: string;
      carrierName: string;
      droppedOffAt: Date;
    },
  ): void {
    const residentRoom = residentRoomName(residentId);
    const buildingRoom = buildingRoomName(buildingId);

    const { pinCode, ...publicInfo } = packageInfo;
    const title = `Bưu kiện mới tại Ngăn #${packageInfo.boxNumber}!`;
    const baseMessage = `Đơn hàng ${packageInfo.trackingNumber} từ ${packageInfo.carrierName} đã được đặt tại Ngăn #${packageInfo.boxNumber} (${packageInfo.lockerName}).`;
    const timestamp = new Date().toISOString();

    this.server.to(residentRoom).emit('PACKAGE_NEW', {
      type: 'PACKAGE_NEW',
      title,
      message: `${baseMessage} Mã OTP nhận hàng: ${pinCode}`,
      package: packageInfo,
      timestamp,
    });
    this.server.to(buildingRoom).emit('PACKAGE_NEW', {
      type: 'PACKAGE_NEW',
      title,
      message: baseMessage,
      package: publicInfo,
      timestamp,
    });
  }

  // Báo tức thì cho cư dân có bưu kiện sắp hết hạn hoặc đã quá hạn lưu kho để app làm mới hộp thư
  notifyPackageStorageAlert(
    residentId: string,
    eventName: 'PACKAGE_EXPIRING' | 'PACKAGE_OVERDUE',
    payload: { packageId: string; trackingNumber: string; boxNumber: number },
  ): void {
    this.server.to(residentRoomName(residentId)).emit(eventName, {
      type: eventName,
      ...payload,
      timestamp: new Date().toISOString(),
    });
  }

  // Phát sóng thông báo chung tới toàn bộ cư dân và quản trị viên của tòa nhà
  broadcastToBuilding(buildingId: string, payload: any): void {
    const roomName = buildingRoomName(buildingId);
    this.logger.log(`Phát sự kiện SYSTEM_ANNOUNCEMENT tới phòng: ${roomName}`);
    this.server.to(roomName).emit('SYSTEM_ANNOUNCEMENT', payload);
  }
}
