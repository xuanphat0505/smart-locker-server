import { Injectable, NotFoundException } from '@nestjs/common';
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
      { _id: new Types.ObjectId(conversationId), userId: new Types.ObjectId(userId) },
      // $slice trong projection chỉ tải các tin cuối thay vì cả mảng
      { messages: { $slice: -ASSISTANT_CONTEXT_MAX_MESSAGES } },
    );
    if (!conversation) {
      throw new NotFoundException('Không tìm thấy hội thoại');
    }
    return conversation;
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
