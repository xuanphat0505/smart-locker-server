import { LlmUsage } from '../llm/llm-provider.interface';

// Các sự kiện server gửi xuống mobile qua SSE, mỗi loại có một trường type riêng
export type ChatEvent =
  | { type: 'meta'; conversationId: string }
  | { type: 'delta'; text: string }
  | { type: 'tool'; name: string; status: 'running' | 'done' }
  | { type: 'confirm'; actionId: string; title: string; lines: string[] }
  | { type: 'error'; code: string; message: string }
  | { type: 'done'; usage: LlmUsage };

// Nơi nhận sự kiện, tách khỏi Express để service dễ kiểm thử bằng bản giả
export interface ChatEventSink {
  send(event: ChatEvent): void;
}
