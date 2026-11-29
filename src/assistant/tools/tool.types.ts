import { z } from 'zod';
import { AuthenticatedUser } from '../../auth/interfaces/auth.interface';
import { ChatEvent } from '../types/chat-event';

// Ngữ cảnh chạy tool, user lấy từ JWT và không bao giờ đến từ tham số do model sinh ra
export interface ToolContext {
  user: AuthenticatedUser;
}

// Kết quả của tool: output đưa cho model, display chỉ để vẽ giao diện và không đi qua model
export interface ToolResult {
  output: unknown;
  display?: ChatEvent;
}

// Một tool mà trợ lý được phép gọi
export interface AssistantTool<TSchema extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  argsSchema: TSchema;
  execute(args: z.infer<TSchema>, context: ToolContext): Promise<ToolResult>;
}
