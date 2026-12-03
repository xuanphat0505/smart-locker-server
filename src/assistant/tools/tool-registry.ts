import { HttpException, Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { LlmToolCall, LlmToolDefinition } from '../llm/llm-provider.interface';
import { CreateIssueTool } from './create-issue.tool';
import { GetMyPackagesTool } from './get-my-packages.tool';
import { GetPackageDetailTool } from './get-package-detail.tool';
import { GetMyIssuesTool } from './get-my-issues.tool';
import { GetIssueDetailTool } from './get-issue-detail.tool';
import { GetStoragePricingTool } from './get-storage-pricing.tool';
import { GetPackageFeeTool } from './get-package-fee.tool';
import { GetMyAccountTool } from './get-my-account.tool';
import { AssistantTool, ToolContext, ToolResult } from './tool.types';
import { redactSensitive } from '../utils/redact';

// Mã trạng thái HTTP của service được coi là "không tìm thấy hoặc không có quyền" khi tool bị từ chối
const DENIED_STATUSES = [400, 403, 404];

// Danh sách tool của trợ lý và cổng duy nhất để chạy tool an toàn
@Injectable()
export class ToolRegistry {
  private readonly logger = new Logger(ToolRegistry.name);
  private readonly tools: Map<string, AssistantTool>;

  constructor(
    getMyPackages: GetMyPackagesTool,
    getPackageDetail: GetPackageDetailTool,
    createIssue: CreateIssueTool,
    getMyIssues: GetMyIssuesTool,
    getIssueDetail: GetIssueDetailTool,
    getStoragePricing: GetStoragePricingTool,
    getPackageFee: GetPackageFeeTool,
    getMyAccount: GetMyAccountTool,
  ) {
    const all: AssistantTool[] = [
      getMyPackages,
      getPackageDetail,
      createIssue,
      getMyIssues,
      getIssueDetail,
      getStoragePricing,
      getPackageFee,
      getMyAccount,
    ];
    this.tools = new Map(all.map((tool) => [tool.name, tool]));
  }

  // Mô tả các tool cho model, JSON Schema được sinh từ chính schema Zod dùng để kiểm tra
  definitions(): LlmToolDefinition[] {
    return [...this.tools.values()].map((tool) => {
      const { $schema, ...parameters } = z.toJSONSchema(tool.argsSchema, { io: 'input' });
      void $schema;
      return { name: tool.name, description: tool.description, parameters };
    });
  }

  // Chạy một yêu cầu tool của model, mọi lỗi đều đổi thành kết quả có kiểm soát thay vì làm hỏng lượt chat
  async execute(call: LlmToolCall, context: ToolContext): Promise<ToolResult> {
    const tool = this.tools.get(call.name);
    if (!tool) return { output: { error: 'unknown_tool' } };

    let rawArgs: unknown;
    try {
      rawArgs = JSON.parse(call.arguments || '{}');
    } catch {
      return { output: { error: 'invalid_json_arguments' } };
    }

    // safeParse bỏ các khóa lạ nên userId do model tự thêm vào không bao giờ đến được tool
    const parsed = tool.argsSchema.safeParse(rawArgs);
    if (!parsed.success) {
      const issues = parsed.error.issues.map(
        (issue) => `${issue.path.join('.')}: ${issue.message}`,
      );
      return { output: { error: 'invalid_arguments', issues } };
    }

    try {
      return await tool.execute(parsed.data, context);
    } catch (error) {
      // Kiện không tồn tại và kiện của người khác trả cùng một thông điệp để không lộ việc kiện có tồn tại
      if (error instanceof HttpException && DENIED_STATUSES.includes(error.getStatus())) {
        return { output: { error: 'not_found_or_not_allowed' } };
      }
      this.logger.error(
        `Tool ${call.name} thất bại`,
        redactSensitive(error instanceof Error ? (error.stack ?? error.message) : String(error)),
      );
      return { output: { error: 'tool_failed' } };
    }
  }
}
