import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AssistantUsage } from './schemas/assistant-usage.schema';
import {
  ASSISTANT_DEFAULT_DAILY_LIMIT,
  ASSISTANT_USAGE_RETENTION_MS,
  ASSISTANT_USAGE_UTC_OFFSET_MS,
  MONGO_DUPLICATE_KEY_CODE,
} from '../assistant.constants';

@Injectable()
export class UsageService {
  constructor(
    @InjectModel(AssistantUsage.name)
    private readonly usageModel: Model<AssistantUsage>,
    private readonly config: ConfigService,
  ) {}

  // Trừ một lượt hỏi của hôm nay, hết hạn mức thì ném 429 trước khi tốn một đồng token nào
  async consume(userId: string): Promise<void> {
    // Thử hai lần vì lần đầu có thể thua khi hai yêu cầu cùng tạo bộ đếm đầu ngày
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (await this.tryIncrement(userId)) return;
    }
    throw new HttpException(
      'Bạn đã dùng hết lượt hỏi trợ lý hôm nay, vui lòng quay lại vào ngày mai.',
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  // Tăng bộ đếm bằng một phép cập nhật nguyên tử, trả false khi đã chạm hạn mức
  private async tryIncrement(userId: string): Promise<boolean> {
    try {
      await this.usageModel.findOneAndUpdate(
        {
          userId: new Types.ObjectId(userId),
          day: this.todayKey(),
          count: { $lt: this.getLimit() },
        },
        {
          $inc: { count: 1 },
          $setOnInsert: { expireAt: new Date(Date.now() + ASSISTANT_USAGE_RETENTION_MS) },
        },
        { upsert: true },
      );
      return true;
    } catch (error) {
      // Điều kiện count < limit không khớp thì upsert cố tạo bản ghi mới và đụng unique index, nghĩa là đã hết lượt
      if ((error as { code?: number }).code === MONGO_DUPLICATE_KEY_CODE) return false;
      throw error;
    }
  }

  // Khóa ngày theo giờ Việt Nam để hạn mức đặt lại vào nửa đêm địa phương
  private todayKey(): string {
    return new Date(Date.now() + ASSISTANT_USAGE_UTC_OFFSET_MS).toISOString().slice(0, 10);
  }

  // Đọc hạn mức từ cấu hình, rơi về mặc định nếu thiếu hoặc không hợp lệ
  private getLimit(): number {
    const value = Number(this.config.get('ASSISTANT_DAILY_LIMIT'));
    return Number.isInteger(value) && value > 0 ? value : ASSISTANT_DEFAULT_DAILY_LIMIT;
  }
}
