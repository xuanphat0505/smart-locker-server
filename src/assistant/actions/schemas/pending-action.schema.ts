import { Prop, Schema, SchemaFactory, raw } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import { IssueCategory } from '../../../issues/enums/issue.enums';

// Dữ liệu phiếu sự cố đã được kiểm tra và đang chờ người dùng xác nhận
export interface CreateIssueActionPayload {
  title: string;
  description: string;
  category: IssueCategory;
  lockerCode?: string;
}

// Trạng thái của hành động chờ xác nhận, chỉ chuyển từ PENDING sang CONFIRMED đúng một lần
export type PendingActionStatus = 'PENDING' | 'CONFIRMED';

// Hành động ghi mà trợ lý đề xuất, chỉ được thực hiện sau khi chính chủ bấm xác nhận
@Schema({ timestamps: true, collection: 'assistant_actions' })
export class PendingAction extends Document {
  @Prop({ type: Types.ObjectId, required: true, index: true })
  userId: Types.ObjectId;

  @Prop({ type: String, enum: ['CREATE_ISSUE'], required: true })
  type: 'CREATE_ISSUE';

  @Prop(
    raw({
      title: { type: String, required: true },
      description: { type: String, required: true },
      category: { type: String, enum: IssueCategory, required: true },
      lockerCode: { type: String },
    }),
  )
  payload: CreateIssueActionPayload;

  @Prop({ type: String, enum: ['PENDING', 'CONFIRMED'], default: 'PENDING' })
  status: PendingActionStatus;

  // MongoDB tự xóa tài liệu khi đến thời điểm này nhờ TTL index bên dưới
  @Prop({ type: Date, required: true })
  expireAt: Date;
}

export const PendingActionSchema = SchemaFactory.createForClass(PendingAction);

// TTL index: expireAfterSeconds 0 nghĩa là xóa đúng lúc đến expireAt
PendingActionSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });
