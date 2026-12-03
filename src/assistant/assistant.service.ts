import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ConversationsService } from './conversations/conversations.service';
import { UsageService } from './usage/usage.service';
import { redactSensitive } from './utils/redact';
import { PendingActionsService } from './actions/pending-actions.service';
import { AgentLimitError, AgentLoop, AgentState } from './agent/agent-loop';
import { LlmUnavailableError } from './llm/llm-provider.interface';
import type { LlmMessage } from './llm/llm-provider.interface';
import type { ChatEventSink } from './types/chat-event';
import { ChatDto } from './dto/chat.dto';
import { ASSISTANT_SYSTEM_PROMPT } from './prompts/system-prompt';
import { ASSISTANT_DEFAULT_MAX_OUTPUT_TOKENS } from './assistant.constants';
import { IssuesService } from '../issues/issues.service';
import { AuthenticatedUser } from '../auth/interfaces/auth.interface';

// Thông tin một lượt chat đã chuẩn bị xong, đủ để bắt đầu chạy agent
export interface ChatTurn {
  user: AuthenticatedUser;
  conversationId: string;
  history: LlmMessage[];
}

@Injectable()
export class AssistantService {
  private readonly logger = new Logger(AssistantService.name);

  constructor(
    private readonly conversations: ConversationsService,
    private readonly agent: AgentLoop,
    private readonly actions: PendingActionsService,
    private readonly issues: IssuesService,
    private readonly config: ConfigService,
    private readonly usage: UsageService,
  ) {}

  // Chuẩn bị lượt chat: lấy hoặc tạo hội thoại của user, lưu tin nhắn user và dựng ngữ cảnh
  async startTurn(user: AuthenticatedUser, dto: ChatDto): Promise<ChatTurn> {
    // Trừ hạn mức ngày trước tiên để người hết lượt bị từ chối (429) mà chưa chạm tới DB hội thoại hay LLM
    await this.usage.consume(user.userId);

    // Che OTP, số điện thoại, email người dùng lỡ gõ vào để chúng không bị lưu trong DB hay gửi sang nhà cung cấp LLM
    const message = redactSensitive(dto.message);

    const conversation = dto.conversationId
      ? await this.conversations.findOwned(dto.conversationId, user.userId)
      : await this.conversations.create(user.userId, message);

    const conversationId = String(conversation._id);
    await this.conversations.appendMessage(conversationId, user.userId, 'user', message);

    const history = this.conversations.buildContext([
      ...conversation.messages,
      { role: 'user', content: message, createdAt: new Date() },
    ]);
    return { user, conversationId, history };
  }

  // Chạy agent và đẩy sự kiện xuống client, lưu câu trả lời kể cả khi người dùng bấm dừng giữa chừng
  async streamReply(turn: ChatTurn, sink: ChatEventSink, signal: AbortSignal): Promise<void> {
    sink.send({ type: 'meta', conversationId: turn.conversationId });

    const state: AgentState = { reply: '', usage: { inputTokens: 0, outputTokens: 0 }, tools: [] };
    const startedAt = Date.now();
    let outcome = 'ok';

    try {
      await this.agent.run(
        {
          system: ASSISTANT_SYSTEM_PROMPT,
          history: turn.history,
          maxTokens: this.getMaxOutputTokens(),
          context: { user: turn.user },
          sink,
          signal,
        },
        state,
      );
      if (!signal.aborted) sink.send({ type: 'done', usage: state.usage });
    } catch (error) {
      if (!signal.aborted) outcome = this.sendError(sink, error);
    } finally {
      if (signal.aborted) outcome = 'aborted';
      await this.saveReply(turn, state);
      this.logTurn(turn, state, outcome, Date.now() - startedAt);
    }
  }

  // Thực hiện hành động đã được người dùng xác nhận, chỉ đúng chủ và đúng một lần mới tạo được phiếu
  async confirmAction(user: AuthenticatedUser, actionId: string) {
    const payload = await this.actions.claim(actionId, user.userId);
    try {
      const issue = await this.issues.create(user, payload, []);
      return { ticketCode: issue.ticketCode, title: issue.title };
    } catch (error) {
      // Tạo phiếu lỗi thì trả hành động về trạng thái chờ để người dùng bấm lại được
      await this.actions.release(actionId);
      throw error;
    }
  }

  // Đọc trần token đầu ra từ cấu hình, rơi về giá trị mặc định nếu thiếu hoặc không hợp lệ
  private getMaxOutputTokens(): number {
    const value = Number(this.config.get('ASSISTANT_MAX_OUTPUT_TOKENS'));
    return Number.isInteger(value) && value > 0 ? value : ASSISTANT_DEFAULT_MAX_OUTPUT_TOKENS;
  }

  // Gửi sự kiện lỗi thân thiện, lỗi lạ chỉ ghi log và không lộ chi tiết nội bộ
  private sendError(sink: ChatEventSink, error: unknown): string {
    if (error instanceof LlmUnavailableError) {
      sink.send({ type: 'error', code: 'LLM_UNAVAILABLE', message: error.message });
      return 'LLM_UNAVAILABLE';
    }
    if (error instanceof AgentLimitError) {
      sink.send({
        type: 'error',
        code: 'AGENT_LIMIT',
        message: 'Mình chưa xử lý xong yêu cầu này, bạn thử diễn đạt lại nhé.',
      });
      return 'AGENT_LIMIT';
    }
    this.logger.error(
      'Lỗi không mong đợi khi trả lời',
      redactSensitive(error instanceof Error ? (error.stack ?? error.message) : String(error)),
    );
    sink.send({
      type: 'error',
      code: 'INTERNAL_ERROR',
      message: 'Đã có lỗi xảy ra, vui lòng thử lại.',
    });
    return 'INTERNAL_ERROR';
  }

  // Ghi một dòng log vận hành cho mỗi lượt chat, chỉ có số liệu và tên tool, tuyệt đối không ghi nội dung hội thoại
  private logTurn(turn: ChatTurn, state: AgentState, outcome: string, latencyMs: number): void {
    const tools = state.tools.length ? state.tools.join(',') : '-';
    this.logger.log(
      `Lượt chat user=${turn.user.userId} conv=${turn.conversationId} outcome=${outcome} ` +
        `latencyMs=${latencyMs} tokensIn=${state.usage.inputTokens} ` +
        `tokensOut=${state.usage.outputTokens} tools=${tools}`,
    );
  }

  // Lưu câu trả lời của trợ lý nếu có nội dung, lỗi lưu chỉ ghi log để không làm hỏng luồng đang đóng
  private async saveReply(turn: ChatTurn, state: AgentState): Promise<void> {
    if (!state.reply) return;
    try {
      await this.conversations.appendMessage(
        turn.conversationId,
        turn.user.userId,
        'assistant',
        // Câu trả lời cũng được che OTP, số điện thoại, email phòng khi model nhắc lại trước khi lưu 30 ngày
        redactSensitive(state.reply),
        state.usage,
      );
    } catch (error) {
      this.logger.error(
        'Không lưu được câu trả lời của trợ lý',
        redactSensitive(error instanceof Error ? (error.stack ?? error.message) : String(error)),
      );
    }
  }
}
