import { Inject, Injectable } from '@nestjs/common';
import { LLM_PROVIDER } from '../llm/llm-provider.interface';
import type { LlmMessage, LlmProvider, LlmToolCall, LlmUsage } from '../llm/llm-provider.interface';
import { ToolRegistry } from '../tools/tool-registry';
import type { ToolContext } from '../tools/tool.types';
import type { ChatEventSink } from '../types/chat-event';
import { ASSISTANT_MAX_AGENT_STEPS, ASSISTANT_TOOL_OUTPUT_MAX_CHARS } from '../assistant.constants';

// Lỗi khi model gọi tool quá số vòng cho phép trong một lượt chat
export class AgentLimitError extends Error {
  constructor() {
    super('Vượt quá số bước xử lý cho phép của trợ lý');
    this.name = 'AgentLimitError';
  }
}

// Kết quả tích lũy của một lượt chạy, do service giữ để vẫn lưu được phần đã sinh khi bị hủy hoặc lỗi giữa chừng
export interface AgentState {
  reply: string;
  usage: LlmUsage;
  // Tên các tool đã chạy trong lượt, dùng để ghi log vận hành
  tools: string[];
}

export interface AgentRunParams {
  system: string;
  history: LlmMessage[];
  maxTokens: number;
  context: ToolContext;
  sink: ChatEventSink;
  signal: AbortSignal;
}

// Vòng lặp agent tự viết: gọi model, chạy tool model yêu cầu, đưa kết quả lại cho model cho đến khi có câu trả lời cuối
@Injectable()
export class AgentLoop {
  constructor(
    @Inject(LLM_PROVIDER) private readonly llm: LlmProvider,
    private readonly registry: ToolRegistry,
  ) {}

  // Chạy tối đa ASSISTANT_MAX_AGENT_STEPS vòng, mỗi vòng không còn yêu cầu tool thì dừng
  async run(params: AgentRunParams, state: AgentState): Promise<void> {
    const messages = [...params.history];
    const tools = this.registry.definitions();

    for (let step = 0; step < ASSISTANT_MAX_AGENT_STEPS; step += 1) {
      if (params.signal.aborted) return;

      const calls: LlmToolCall[] = [];
      let stepText = '';

      const events = this.llm.stream({
        system: params.system,
        messages,
        maxTokens: params.maxTokens,
        tools,
        signal: params.signal,
      });

      for await (const event of events) {
        if (event.type === 'text') {
          // Ngăn cách chữ của các vòng khác nhau để không dính liền nhau
          const prefix = !stepText && state.reply ? '\n\n' : '';
          stepText += event.text;
          state.reply += prefix + event.text;
          params.sink.send({ type: 'delta', text: prefix + event.text });
        } else if (event.type === 'tool_call') {
          calls.push(event.call);
        } else {
          state.usage = {
            inputTokens: state.usage.inputTokens + event.usage.inputTokens,
            outputTokens: state.usage.outputTokens + event.usage.outputTokens,
          };
        }
      }

      if (calls.length === 0) return;

      messages.push({ role: 'assistant', content: stepText, toolCalls: calls });
      for (const call of calls) {
        messages.push(await this.runTool(call, params, state));
      }
    }

    throw new AgentLimitError();
  }

  // Chạy một tool, báo trạng thái cho giao diện và đóng gói kết quả thành tin nhắn gửi lại cho model
  private async runTool(
    call: LlmToolCall,
    params: AgentRunParams,
    state: AgentState,
  ): Promise<LlmMessage> {
    state.tools.push(call.name);
    params.sink.send({ type: 'tool', name: call.name, status: 'running' });
    const result = await this.registry.execute(call, params.context);
    if (result.display) params.sink.send(result.display);
    params.sink.send({ type: 'tool', name: call.name, status: 'done' });

    return { role: 'tool', toolCallId: call.id, content: this.serializeOutput(result.output) };
  }

  // Bọc kết quả tool trong khóa untrusted_data để model coi đó là dữ liệu chứ không phải lệnh, kết quả quá lớn bị thay bằng lỗi
  private serializeOutput(output: unknown): string {
    const text = JSON.stringify({ untrusted_data: output });
    return text.length > ASSISTANT_TOOL_OUTPUT_MAX_CHARS
      ? JSON.stringify({ untrusted_data: { error: 'result_too_large' } })
      : text;
  }
}
