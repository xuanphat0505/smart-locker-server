import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OpenAI from 'openai';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import { LlmUnavailableError } from './llm-provider.interface';
import type {
  LlmMessage,
  LlmProvider,
  LlmStreamEvent,
  LlmStreamParams,
  LlmToolCall,
  LlmToolDefinition,
  LlmUsage,
} from './llm-provider.interface';
import {
  ASSISTANT_LLM_MAX_RETRIES,
  ASSISTANT_LLM_TIMEOUT_MS,
  ASSISTANT_REFUSAL_TEXT,
} from '../assistant.constants';
import { redactSensitive } from '../utils/redact';

// Adapter gọi GPT qua SDK chính thức của OpenAI và đổi sang sự kiện chung của LlmProvider
@Injectable()
export class OpenAiProvider implements LlmProvider {
  private readonly logger = new Logger(OpenAiProvider.name);
  private client: OpenAI | null = null;

  constructor(private readonly config: ConfigService) {}

  // Tạo client ở lần dùng đầu tiên để server vẫn khởi động được khi chưa có API key
  private getClient(): OpenAI {
    if (this.client) return this.client;

    const apiKey = this.config.get<string>('LLM_API_KEY')?.trim();
    if (!apiKey) {
      this.logger.error('Thiếu LLM_API_KEY trong .env nên không gọi được LLM');
      throw new LlmUnavailableError('Trợ lý chưa được cấu hình.');
    }

    this.client = new OpenAI({
      apiKey,
      maxRetries: ASSISTANT_LLM_MAX_RETRIES,
      timeout: ASSISTANT_LLM_TIMEOUT_MS,
    });
    return this.client;
  }

  // Đọc tên model từ cấu hình, bắt buộc khai báo để không phụ thuộc tên model mặc định có thể đã cũ
  private getModel(): string {
    const model = this.config.get<string>('LLM_MODEL')?.trim();
    if (!model) {
      this.logger.error('Thiếu LLM_MODEL trong .env nên không biết gọi model nào');
      throw new LlmUnavailableError('Trợ lý chưa được cấu hình.');
    }
    return model;
  }

  // Gọi model dạng stream, phát từng đoạn chữ rồi phát thống kê token ở cuối
  async *stream(params: LlmStreamParams): AsyncIterable<LlmStreamEvent> {
    const client = this.getClient();
    const model = this.getModel();

    try {
      const chunks = await client.chat.completions.create(
        {
          model,
          reasoning_effort: 'none',
          // OpenAI nhận system prompt như một tin nhắn đầu tiên trong danh sách
          messages: [
            { role: 'system', content: params.system },
            ...params.messages.map((message) => this.toOpenAiMessage(message)),
          ],
          ...(params.tools?.length && {
            tools: params.tools.map((tool) => this.toOpenAiTool(tool)),
          }),
          max_completion_tokens: params.maxTokens,
          stream: true,
          // Bắt buộc để chunk cuối cùng mang số token đã dùng
          stream_options: { include_usage: true },
        },
        { signal: params.signal },
      );

      let hasText = false;
      let refused = false;
      let usage: LlmUsage | null = null;
      // Các mảnh của tool call đến rải rác theo index, ghép lại rồi mới phát khi stream kết thúc
      const pendingCalls = new Map<number, LlmToolCall>();

      for await (const chunk of chunks) {
        const delta = chunk.choices[0]?.delta;
        if (delta?.content) {
          hasText = true;
          yield { type: 'text', text: delta.content };
        }
        if (delta?.refusal) refused = true;
        for (const fragment of delta?.tool_calls ?? []) {
          const call = pendingCalls.get(fragment.index) ?? { id: '', name: '', arguments: '' };
          if (fragment.id) call.id = fragment.id;
          if (fragment.function?.name) call.name += fragment.function.name;
          if (fragment.function?.arguments) call.arguments += fragment.function.arguments;
          pendingCalls.set(fragment.index, call);
        }
        if (chunk.usage) {
          usage = {
            inputTokens: chunk.usage.prompt_tokens,
            outputTokens: chunk.usage.completion_tokens,
          };
        }
      }

      for (const call of pendingCalls.values()) {
        yield { type: 'tool_call', call };
      }
      // Model từ chối vì an toàn thì không có chữ nào, trả câu thay thế để giao diện không trống
      if (refused && !hasText) {
        yield { type: 'text', text: ASSISTANT_REFUSAL_TEXT };
      }
      yield { type: 'usage', usage: usage ?? { inputTokens: 0, outputTokens: 0 } };
    } catch (error) {
      // Người dùng chủ động dừng thì để service tự xử lý, không coi là lỗi nhà cung cấp
      if (params.signal?.aborted) throw error;
      this.logger.error(`Gọi LLM thất bại: ${this.describeError(error)}`);
      throw new LlmUnavailableError();
    }
  }

  // Đổi tin nhắn chung sang định dạng của OpenAI, kết quả tool phải gắn với id của lời gọi tương ứng
  private toOpenAiMessage(message: LlmMessage): ChatCompletionMessageParam {
    if (message.role === 'tool') {
      return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
    }
    if (message.role === 'assistant' && message.toolCalls?.length) {
      return {
        role: 'assistant',
        content: message.content || null,
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: 'function' as const,
          function: { name: call.name, arguments: call.arguments },
        })),
      };
    }
    return { role: message.role, content: message.content };
  }

  // Đổi mô tả tool chung sang định dạng function của OpenAI
  private toOpenAiTool(tool: LlmToolDefinition): ChatCompletionTool {
    return {
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    };
  }

  // Tóm tắt lỗi để ghi log, chỉ lấy mã trạng thái và thông điệp, không ghi toàn bộ đối tượng lỗi
  private describeError(error: unknown): string {
    if (error instanceof OpenAI.APIError) {
      return redactSensitive(`HTTP ${error.status ?? 'n/a'} - ${error.message}`);
    }
    return redactSensitive(error instanceof Error ? error.message : String(error));
  }
}
