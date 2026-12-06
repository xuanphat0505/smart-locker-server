import {
  Injectable,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import * as mqtt from 'mqtt';
import { Subject } from 'rxjs';
import { Locker } from '../lockers/schemas/locker.schema';
import { LockerStatus } from '../lockers/enums';
import { ActivityLogsService } from '../activity-logs/activity-logs.service';
import { ActivityCategory, ActivityStatus } from '../activity-logs/enums/activity-log.enums';
import {
  BoxSensorState,
  HardwareStatusPayload,
  NotificationsGateway,
} from '../notifications/notifications.gateway';
import { normalizeCode, getErrorMessage } from '../common/utils/text.util';

// Số ngăn tối đa nhận từ một bản tin nhịp tim, chặn mảng quá lớn từ bản tin MQTT
const MQTT_MAX_BOXES = 64;

// Trạng thái một ngăn nằm trong mảng boxes của bản tin nhịp tim
interface MqttBoxPayload {
  boxNumber?: number | string;
  doorStatus?: string;
  hasItem?: boolean;
}

// Cấu trúc dữ liệu bản tin trạng thái phần cứng nhận từ MQTT
interface MqttStatusPayload {
  device?: string;
  boxNumber?: number | string;
  event?: string;
  status?: string;
  doorStatus?: string;
  hasItem?: boolean;
  uptimeSec?: number;
  boxes?: MqttBoxPayload[];
}

// Sự kiện cảm biến của một ngăn tủ được phát nội bộ cho các dịch vụ khác theo dõi mà không phụ thuộc ngược vào MqttService
export interface SensorEvent {
  lockerCode: string;
  boxNumber: number;
  event: string;
  doorStatus: 'OPEN' | 'CLOSED';
  hasItem: boolean;
  at: number;
}

@Injectable()
export class MqttService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MqttService.name);
  private client: mqtt.MqttClient | null = null;
  private isConnected = false;

  // Luồng sự kiện cảm biến nội bộ, các dịch vụ nghiệp vụ đăng ký lắng nghe để phản ứng với phần cứng
  readonly sensorEvents$ = new Subject<SensorEvent>();

  constructor(
    private readonly configService: ConfigService,
    @InjectModel(Locker.name)
    private readonly lockerModel: Model<Locker>,
    @Inject(forwardRef(() => NotificationsGateway))
    private readonly notificationsGateway: NotificationsGateway,
    private readonly activityLogsService: ActivityLogsService,
  ) {}

  // Khởi tạo kết nối tới MQTT Broker khi module khởi động
  onModuleInit() {
    this.connect();
  }

  // Đóng kết nối an toàn khi ứng dụng dừng hoạt động
  onModuleDestroy() {
    if (this.client) {
      this.logger.log('Đang đóng kết nối MQTT Client...');
      this.client.end(true);
    }
  }

  // Thiết lập kết nối và đăng ký các sự kiện với MQTT Broker
  private connect() {
    const rawBrokerUrl =
      this.configService.get<string>('MQTT_BROKER_URL') || 'broker.hivemq.com:1883';

    let brokerUrl = rawBrokerUrl.trim();
    if (
      !brokerUrl.startsWith('mqtt://') &&
      !brokerUrl.startsWith('mqtts://') &&
      !brokerUrl.startsWith('ws://') &&
      !brokerUrl.startsWith('wss://')
    ) {
      if (brokerUrl.includes(':8883')) {
        brokerUrl = `mqtts://${brokerUrl}`;
      } else {
        brokerUrl = `mqtt://${brokerUrl}`;
      }
    }

    const clientId =
      this.configService.get<string>('MQTT_CLIENT_ID') ||
      `smart_locker_server_${Math.random().toString(16).substring(2, 8)}`;

    const username = this.configService.get<string>('MQTT_USERNAME');
    const password = this.configService.get<string>('MQTT_PASSWORD');

    const options: mqtt.IClientOptions = {
      clientId,
      clean: true,
      connectTimeout: 10000,
      reconnectPeriod: 5000,
      rejectUnauthorized: false,
    };

    if (username) options.username = username;
    if (password) options.password = password;

    this.logger.log(`Đang kết nối MQTT Broker: ${brokerUrl} (Client ID: ${clientId})`);

    try {
      this.client = mqtt.connect(brokerUrl, options);

      this.client.on('connect', () => {
        this.isConnected = true;
        this.logger.log(`Kết nối MQTT Broker thành công: ${brokerUrl}`);

        // Đăng ký nhận phản hồi trạng thái từ các trạm tủ
        this.client?.subscribe('smartlocker/+/status', (err) => {
          if (err) {
            this.logger.error(`Lỗi khi đăng ký topic smartlocker/+/status: ${err.message}`);
          } else {
            this.logger.log('Đã đăng ký lắng nghe topic: smartlocker/+/status');
          }
        });
      });

      this.client.on('message', (topic, payload) => {
        void this.handleIncomingMessage(topic, payload);
      });

      this.client.on('error', (err) => {
        this.logger.error(`Lỗi MQTT Broker: ${err.message}`);
      });

      this.client.on('offline', () => {
        this.isConnected = false;
        this.logger.warn('MQTT Client đã chuyển sang trạng thái offline');
      });

      this.client.on('reconnect', () => {
        this.logger.log('Đang thử kết nối lại MQTT Broker...');
      });
    } catch (error) {
      this.logger.error(`Khởi tạo MQTT Client thất bại: ${getErrorMessage(error)}`);
    }
  }

  // Xử lý và phân tích bản tin MQTT nhận được từ các trạm tủ
  private async handleIncomingMessage(topic: string, payload: Buffer): Promise<void> {
    try {
      const messageStr = payload.toString();
      this.logger.log(`[MQTT_IN] [${topic}]: ${messageStr}`);

      // Phân tích và tự động cập nhật trạng thái kết nối phần cứng thời gian thực
      if (topic.startsWith('smartlocker/') && topic.endsWith('/status')) {
        const data = JSON.parse(messageStr) as MqttStatusPayload;
        const topicParts = topic.split('/');
        const fallbackDevice = topicParts.length > 1 ? topicParts[1] : '';
        const rawDevice = data.device || fallbackDevice;
        const lockerCode = normalizeCode(rawDevice);

        if (lockerCode) {
          const rawEvent = data.event || data.status || '';
          const event = rawEvent.toUpperCase();
          const boxNumber =
            typeof data.boxNumber === 'number'
              ? data.boxNumber
              : parseInt(String(data.boxNumber || 0), 10) || 0;
          const rawDoorStatus = data.doorStatus || 'CLOSED';
          const doorStatus = rawDoorStatus.toUpperCase() as 'OPEN' | 'CLOSED';
          const hasItem = Boolean(data.hasItem);

          if (event === 'OFFLINE') {
            // Lấy bản ghi trước khi đổi để chỉ ghi nhật ký đúng lúc trạm chuyển sang ngoại tuyến, không lặp lại mỗi bản tin
            const before = await this.lockerModel.findOneAndUpdate(
              {
                code: lockerCode,
                status: {
                  $nin: [LockerStatus.MAINTENANCE, LockerStatus.OFFLINE],
                },
              },
              { status: LockerStatus.OFFLINE },
              { returnDocument: 'before' },
            );
            if (before) {
              await this.activityLogsService.log({
                actor: { name: `Trạm tủ ${lockerCode}`, role: 'DEVICE' },
                buildingId: before.buildingId,
                category: ActivityCategory.HARDWARE,
                status: ActivityStatus.WARNING,
                title: 'Trạm tủ mất kết nối',
                description: `Trạm ${lockerCode} chuyển sang ngoại tuyến`,
                target: {
                  type: 'LOCKER',
                  id: String(before._id),
                  label: lockerCode,
                },
              });
            }
            this.logger.warn(`Trạm tủ ${lockerCode} vừa ngắt kết nối (OFFLINE)`);
          } else if (
            event === 'ONLINE' ||
            event === 'HEARTBEAT' ||
            event === 'DOOR_CLOSED' ||
            event === 'DOOR_UNLOCKED' ||
            event === 'DOOR_OPENED' ||
            event === 'ITEM_DETECTED' ||
            event === 'ITEM_REMOVED'
          ) {
            const now = new Date();
            // Trạm tủ đang bảo trì vẫn ghi nhận nhịp tim nhưng không bị ghi đè trạng thái
            const previous = await this.lockerModel.findOneAndUpdate(
              { code: lockerCode, status: { $ne: LockerStatus.MAINTENANCE } },
              { status: LockerStatus.ONLINE, lastHeartbeatAt: now },
              { returnDocument: 'before' },
            );
            if (previous?.status === LockerStatus.OFFLINE) {
              await this.activityLogsService.log({
                actor: { name: `Trạm tủ ${lockerCode}`, role: 'DEVICE' },
                buildingId: previous.buildingId,
                category: ActivityCategory.HARDWARE,
                status: ActivityStatus.INFO,
                title: 'Trạm tủ kết nối trở lại',
                description: `Trạm ${lockerCode} đã trực tuyến`,
                target: {
                  type: 'LOCKER',
                  id: String(previous._id),
                  label: lockerCode,
                },
              });
            }
            await this.lockerModel.updateOne(
              { code: lockerCode, status: LockerStatus.MAINTENANCE },
              { lastHeartbeatAt: now },
            );
          }

          // Chuyển tiếp trạng thái cảm biến tới phòng Socket của trạm tủ
          this.notificationsGateway.notifyHardwareStatus(
            lockerCode,
            this.buildHardwareStatus(boxNumber, event, doorStatus, hasItem, data.boxes),
          );

          // Phát bản tin cảm biến cho các dịch vụ nội bộ; bản tin ngoại tuyến không mang trạng thái cảm biến nên bỏ qua
          if (event !== 'OFFLINE' && boxNumber > 0) {
            this.sensorEvents$.next({
              lockerCode,
              boxNumber,
              event,
              doorStatus,
              hasItem,
              at: Date.now(),
            });
          }
        }
      }
    } catch (e) {
      this.logger.warn(
        `Lỗi khi đọc bản tin MQTT từ ${topic}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  // Dựng bản tin gửi client: bản tin cấp ngăn kèm trạng thái cửa và hàng, bản tin cấp trạm chỉ kèm danh sách ngăn thật để client không đọc nhầm giá trị mặc định
  private buildHardwareStatus(
    boxNumber: number,
    event: string,
    doorStatus: 'OPEN' | 'CLOSED',
    hasItem: boolean,
    boxes?: MqttBoxPayload[],
  ): HardwareStatusPayload {
    const timestamp = Date.now();
    if (boxNumber > 0) {
      return { boxNumber, event, doorStatus, hasItem, timestamp };
    }
    return { boxNumber, event, boxes: this.parseBoxes(boxes), timestamp };
  }

  // Chuẩn hóa mảng boxes của bản tin nhịp tim: giới hạn số phần tử, bỏ phần tử sai kiểu, số ngăn ngoài khoảng hoặc trùng
  private parseBoxes(boxes?: MqttBoxPayload[]): BoxSensorState[] | undefined {
    if (!Array.isArray(boxes)) return undefined;
    const seen = new Set<number>();
    return boxes.slice(0, MQTT_MAX_BOXES).flatMap((box: unknown) => {
      if (!box || typeof box !== 'object') return [];
      const { boxNumber: rawNumber, doorStatus: rawDoor, hasItem } = box as MqttBoxPayload;
      const boxNumber = Number(rawNumber);
      const doorStatus = typeof rawDoor === 'string' ? rawDoor.toUpperCase() : '';
      const isValidNumber =
        Number.isInteger(boxNumber) && boxNumber >= 1 && boxNumber <= MQTT_MAX_BOXES;
      if (!isValidNumber || seen.has(boxNumber)) return [];
      if (doorStatus !== 'OPEN' && doorStatus !== 'CLOSED') return [];
      seen.add(boxNumber);
      return [{ boxNumber, doorStatus, hasItem: hasItem === true }];
    });
  }

  // Phát bản tin mở khóa Solenoid ngăn tủ tới phần cứng ESP32
  async publishDoorUnlock(
    lockerCode: string,
    boxNumber: number,
    durationMs = 5000,
  ): Promise<boolean> {
    const formattedCode = normalizeCode(lockerCode);
    const topic = `smartlocker/${formattedCode}/control`;

    const payload = JSON.stringify({
      command: 'UNLOCK',
      lockerCode: formattedCode,
      boxNumber,
      durationMs,
      timestamp: Date.now(),
    });

    if (!this.client || !this.isConnected) {
      this.logger.warn(
        `MQTT chưa kết nối hoặc đang offline. Đang xếp hàng gửi lệnh UNLOCK cho Ngăn #${boxNumber} trạm ${formattedCode}`,
      );
    }

    return new Promise((resolve) => {
      if (!this.client) {
        return resolve(false);
      }

      this.client.publish(topic, payload, { qos: 1 }, (err) => {
        if (err) {
          this.logger.error(`Lỗi khi phát lệnh UNLOCK tới ${topic}: ${err.message}`);
          resolve(false);
        } else {
          this.logger.log(
            `[MQTT_OUT] [${topic}] Đã phát lệnh UNLOCK Ngăn #${boxNumber} (Thời gian mở: ${durationMs}ms)`,
          );
          resolve(true);
        }
      });
    });
  }

  // Phát bản tin yêu cầu thanh toán cước phí lưu kho tới phần cứng trạm tủ Kiosk
  async publishPaymentRequired(
    lockerCode: string,
    boxNumber: number,
    paymentData: {
      orderCode: number;
      feeAmount: number;
      qrPayload?: string;
      paymentUrl?: string;
      residentName?: string;
      message?: string;
    },
  ): Promise<boolean> {
    const formattedCode = normalizeCode(lockerCode);
    const topic = `smartlocker/${formattedCode}/control`;

    const payload = JSON.stringify({
      command: 'PAYMENT_REQUIRED',
      lockerCode: formattedCode,
      boxNumber,
      orderCode: paymentData.orderCode,
      feeAmount: paymentData.feeAmount,
      qrPayload: paymentData.qrPayload || '',
      paymentUrl: paymentData.paymentUrl || '',
      residentName: paymentData.residentName || '',
      message: paymentData.message || 'Bưu kiện cần nộp phí trước khi mở tủ',
      timestamp: Date.now(),
    });

    if (!this.client || !this.isConnected) {
      this.logger.warn(
        `MQTT chưa kết nối hoặc đang offline. Đang xếp hàng gửi lệnh PAYMENT_REQUIRED cho Ngăn #${boxNumber} trạm ${formattedCode}`,
      );
    }

    return new Promise((resolve) => {
      if (!this.client) {
        return resolve(false);
      }

      this.client.publish(topic, payload, { qos: 1 }, (err) => {
        if (err) {
          this.logger.error(`Lỗi khi phát lệnh PAYMENT_REQUIRED tới ${topic}: ${err.message}`);
          resolve(false);
        } else {
          this.logger.log(
            `[MQTT_OUT] [${topic}] Đã phát lệnh PAYMENT_REQUIRED Ngăn #${boxNumber} (Order #${paymentData.orderCode}, Số tiền: ${paymentData.feeAmount} VNĐ)`,
          );
          resolve(true);
        }
      });
    });
  }

  // Phát danh sách ngăn chứa kiện của cư dân vừa nhận diện khuôn mặt để màn hình trạm tủ cho người dùng chọn ngăn cần mở
  async publishFaceSelect(
    lockerCode: string,
    selection: {
      expiresInSec: number;
      items: Array<{ packageId: string; boxNumber: number; feeDue: number }>;
    },
  ): Promise<boolean> {
    const formattedCode = normalizeCode(lockerCode);
    const topic = `smartlocker/${formattedCode}/control`;

    const payload = JSON.stringify({
      command: 'FACE_SELECT',
      lockerCode: formattedCode,
      expiresInSec: selection.expiresInSec,
      items: selection.items,
      timestamp: Date.now(),
    });

    return new Promise((resolve) => {
      if (!this.client || !this.isConnected) {
        this.logger.warn(
          `MQTT chưa kết nối, không gửi được danh sách chọn ngăn tới trạm ${formattedCode}`,
        );
        return resolve(false);
      }

      this.client.publish(topic, payload, { qos: 1 }, (err) => {
        if (err) {
          this.logger.error(`Lỗi khi phát lệnh FACE_SELECT tới ${topic}: ${err.message}`);
          resolve(false);
        } else {
          this.logger.log(
            `[MQTT_OUT] [${topic}] Đã phát lệnh FACE_SELECT với ${selection.items.length} ngăn`,
          );
          resolve(true);
        }
      });
    });
  }

  // Kiểm tra trạng thái kết nối của MQTT Client
  isBrokerConnected(): boolean {
    return this.isConnected;
  }
}
