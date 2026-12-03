import { Prop, Schema, SchemaFactory, raw } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

// Một tin nhắn trong hội thoại, chỉ được thêm vào cuối
export interface ConversationMessage {
  role: 'user' | 'assistant';
  content: string;
  createdAt: Date;
}

// Hội thoại với trợ lý, luôn thuộc về đúng một người dùng
@Schema({ timestamps: true, collection: 'assistant_conversations' })
export class AssistantConversation extends Document {
  @Prop({ type: Types.ObjectId, required: true, index: true })
  userId: Types.ObjectId;

  @Prop({ required: true, trim: true })
  title: string;

  @Prop({
    type: [
      raw({
        role: { type: String, enum: ['user', 'assistant'], required: true },
        content: { type: String, required: true },
        createdAt: { type: Date, default: Date.now },
      }),
    ],
    default: [],
  })
  messages: ConversationMessage[];

  @Prop(
    raw({
      input: { type: Number, default: 0 },
      output: { type: Number, default: 0 },
    }),
  )
  tokenUsage: { input: number; output: number };

  // Gia hạn mỗi khi có tin nhắn mới, hội thoại bỏ dở quá lâu sẽ bị MongoDB tự xóa
  @Prop({ type: Date })
  expireAt?: Date;

  // Do timestamps của Mongoose tự quản, khai báo kiểu để đọc được trong code
  createdAt: Date;

  updatedAt: Date;
}

export const AssistantConversationSchema = SchemaFactory.createForClass(AssistantConversation);

// Index phục vụ danh sách hội thoại của một user theo thời gian cập nhật mới nhất
AssistantConversationSchema.index({ userId: 1, updatedAt: -1 });

// TTL index: xóa hội thoại khi đến expireAt để không lưu nội dung người dùng vô thời hạn
AssistantConversationSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });
