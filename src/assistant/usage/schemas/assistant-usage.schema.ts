import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

// Bộ đếm số lượt hỏi trợ lý của một người dùng trong một ngày
@Schema({ collection: 'assistant_usage' })
export class AssistantUsage extends Document {
  @Prop({ type: Types.ObjectId, required: true })
  userId: Types.ObjectId;

  // Khóa ngày theo giờ Việt Nam, dạng YYYY-MM-DD
  @Prop({ type: String, required: true })
  day: string;

  @Prop({ type: Number, default: 0 })
  count: number;

  // MongoDB tự xóa bộ đếm cũ khi đến thời điểm này
  @Prop({ type: Date, required: true })
  expireAt: Date;
}

export const AssistantUsageSchema = SchemaFactory.createForClass(AssistantUsage);

// Mỗi người dùng chỉ có đúng một bộ đếm mỗi ngày, ràng buộc này là nền của phép đếm nguyên tử
AssistantUsageSchema.index({ userId: 1, day: 1 }, { unique: true });
AssistantUsageSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });
