// Token DI để inject nhà cung cấp LLM theo interface thay vì theo lớp cụ thể
export const LLM_PROVIDER = Symbol('LLM_PROVIDER');

// Một yêu cầu gọi tool do model sinh ra, arguments là chuỗi JSON chưa được kiểm tra
export interface LlmToolCall {
  id: string;
  name: string;
  arguments: string;
}

// Tin nhắn gửi cho model: người dùng, trợ lý (có thể kèm yêu cầu gọi tool) hoặc kết quả của một tool
export type LlmMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: LlmToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string };

// Mô tả một tool để model biết có thể gọi, parameters là JSON Schema
export interface LlmToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

// Tham số cho một lượt gọi model dạng stream
export interface LlmStreamParams {
  system: string;
  messages: LlmMessage[];
  maxTokens: number;
  tools?: LlmToolDefinition[];
  signal?: AbortSignal;
}

// Số token đã dùng của một lượt gọi, dùng để tính chi phí và hạn mức
export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
}

// Sự kiện provider phát ra: đoạn chữ, yêu cầu gọi tool đã đủ dữ liệu, hoặc thống kê token ở cuối luồng
export type LlmStreamEvent =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; call: LlmToolCall }
  | { type: 'usage'; usage: LlmUsage };

// Hợp đồng chung cho mọi nhà cung cấp LLM, service chỉ phụ thuộc vào interface này
export interface LlmProvider {
  stream(params: LlmStreamParams): AsyncIterable<LlmStreamEvent>;
}

// Lỗi đã được làm sạch, message an toàn để hiển thị cho người dùng cuối
export class LlmUnavailableError extends Error {
  constructor(message = 'Trợ lý tạm thời không khả dụng, vui lòng thử lại sau.') {
    super(message);
    this.name = 'LlmUnavailableError';
  }
}
