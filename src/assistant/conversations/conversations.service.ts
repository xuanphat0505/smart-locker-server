import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AssistantConversation, ConversationMessage } from './schemas/conversation.schema';
import {
  ASSISTANT_CONTEXT_MAX_MESSAGES,
  ASSISTANT_CONVERSATION_MAX_MESSAGES,
  ASSISTANT_CONVERSATION_TTL_MS,
  ASSISTANT_TITLE_MAX_LENGTH,
} from '../assistant.constants';
import { LlmMessage, LlmUsage } from '../llm/llm-provider.interface';
import { PaginatedResult, PaginationQueryDto } from '../../common/dto/pagination.dto';

// Tóm tắt một hội thoại để hiển thị trong danh sách lịch sử
export interface ConversationSummary {
  id: string;
  title: string;
  updatedAt: Date;
  messageCount: number;
}

// Toàn bộ nội dung một hội thoại để dựng lại màn hình chat
export interface ConversationDetail {
  id: string;
  title: string;
  updatedAt: Date;
  messages: ConversationMessage[];
}

@Injectable()
export class ConversationsService {
  constructor(
    @InjectModel(AssistantConversation.name)
    private readonly conversationModel: Model<AssistantConversation>,
  ) {}

  // Tạo hội thoại mới cho user, tiêu đề lấy từ phần đầu của câu hỏi đầu tiên
  async create(userId: string, firstMessage: string): Promise<AssistantConversation> {
    return this.conversationModel.create({
      userId: new Types.ObjectId(userId),
      title: firstMessage.slice(0, ASSISTANT_TITLE_MAX_LENGTH),
      messages: [],
      tokenUsage: { input: 0, output: 0 },
      expireAt: this.nextExpiry(),
    });
  }

  // Lấy hội thoại của chính user kèm đúng số tin cần cho ngữ cảnh, luôn lọc theo userId nên không đọc chéo được
  async findOwned(conversationId: string, userId: string): Promise<AssistantConversation> {
    const conversation = await this.conversationModel.findOne(
      { _id: this.toObjectId(conversationId), userId: new Types.ObjectId(userId) },
      // $slice trong projection chỉ tải các tin cuối thay vì cả mảng
      { messages: { $slice: -ASSISTANT_CONTEXT_MAX_MESSAGES } },
    );
    if (!conversation) {
      throw new NotFoundException('Không tìm thấy hội thoại');
    }
    return conversation;
  }

  // Liệt kê hội thoại của chính user, mới cập nhật nhất lên đầu, chỉ trả tóm tắt không kèm nội dung tin nhắn
  async listOwned(
    userId: string,
    query: PaginationQueryDto,
  ): Promise<PaginatedResult<ConversationSummary>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const filter = { userId: new Types.ObjectId(userId) };

    const [rows, total] = await Promise.all([
      this.conversationModel.aggregate<{
        _id: Types.ObjectId;
        title: string;
        updatedAt: Date;
        messageCount: number;
      }>([
        { $match: filter },
        { $sort: { updatedAt: -1 } },
        { $skip: (page - 1) * limit },
        { $limit: limit },
        { $project: { title: 1, updatedAt: 1, messageCount: { $size: '$messages' } } },
      ]),
      this.conversationModel.countDocuments(filter),
    ]);

    const data = rows.map((row) => ({
      id: String(row._id),
      title: row.title,
      updatedAt: row.updatedAt,
      messageCount: row.messageCount,
    }));
    return { data, total, page, limit };
  }

  // Lấy toàn bộ tin nhắn của một hội thoại thuộc về user để hiển thị lại, người khác không đọc được
  async getOwnedDetail(conversationId: string, userId: string): Promise<ConversationDetail> {
    const conversation = await this.conversationModel.findOne({
      _id: this.toObjectId(conversationId),
      userId: new Types.ObjectId(userId),
    });
    if (!conversation) {
      throw new NotFoundException('Không tìm thấy hội thoại');
    }
    return {
      id: String(conversation._id),
      title: conversation.title,
      updatedAt: conversation.updatedAt,
      messages: conversation.messages.map(({ role, content, createdAt }) => ({
        role,
        content,
        createdAt,
      })),
    };
  }

  // Xóa hội thoại của chính user, không tìm thấy hoặc của người khác đều báo không tồn tại
  async removeOwned(conversationId: string, userId: string): Promise<void> {
    const result = await this.conversationModel.deleteOne({
      _id: this.toObjectId(conversationId),
      userId: new Types.ObjectId(userId),
    });
    if (result.deletedCount === 0) {
      throw new NotFoundException('Không tìm thấy hội thoại');
    }
  }

  // Chuyển id từ đường dẫn sang ObjectId, id sai định dạng trả 400 thay vì lỗi 500
  private toObjectId(id: string): Types.ObjectId {
    if (!Types.ObjectId.isValid(id)) {
      throw new BadRequestException('Mã hội thoại không hợp lệ');
    }
    return new Types.ObjectId(id);
  }

  // Thêm một tin nhắn vào cuối hội thoại bằng $push nguyên tử, chỉ khi đúng chủ sở hữu, cắt bớt tin cũ và gia hạn thời gian lưu
  async appendMessage(
    conversationId: string,
    userId: string,
    role: ConversationMessage['role'],
    content: string,
    usage?: LlmUsage,
  ): Promise<void> {
    await this.conversationModel.updateOne(
      { _id: new Types.ObjectId(conversationId), userId: new Types.ObjectId(userId) },
      {
        $push: {
          messages: {
            $each: [{ role, content, createdAt: new Date() }],
            $slice: -ASSISTANT_CONVERSATION_MAX_MESSAGES,
          },
        },
        $set: { expireAt: this.nextExpiry() },
        ...(usage && {
          $inc: {
            'tokenUsage.input': usage.inputTokens,
            'tokenUsage.output': usage.outputTokens,
          },
        }),
      },
    );
  }

  // Thời điểm hết hạn mới tính từ lúc này
  private nextExpiry(): Date {
    return new Date(Date.now() + ASSISTANT_CONVERSATION_TTL_MS);
  }

  // Dựng ngữ cảnh gửi cho model gồm các tin nhắn gần nhất và bắt đầu bằng tin của user
  buildContext(messages: ConversationMessage[]): LlmMessage[] {
    const recent = messages.slice(-ASSISTANT_CONTEXT_MAX_MESSAGES);
    const firstUserIndex = recent.findIndex((message) => message.role === 'user');
    if (firstUserIndex < 0) return [];
    return recent
      .slice(firstUserIndex)
      .map((message) => ({ role: message.role, content: message.content }));
  }
}
