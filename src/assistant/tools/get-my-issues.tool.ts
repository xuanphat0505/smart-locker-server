import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { IssueStatus } from '../../issues/enums/issue.enums';
import { QueryMyIssuesDto } from '../../issues/dto/issue.dto';
import { IssuesService } from '../../issues/issues.service';
import { ASSISTANT_MAX_LIST_ITEMS } from '../assistant.constants';
import { clipText } from '../utils/clip-text';
import { AssistantTool, ToolContext, ToolResult } from './tool.types';

const argsSchema = z.object({
  status: z
    .enum(Object.values(IssueStatus) as [IssueStatus, ...IssueStatus[]])
    .optional()
    .describe('Lọc theo trạng thái phiếu, bỏ trống để lấy mọi trạng thái'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(ASSISTANT_MAX_LIST_ITEMS)
    .default(5)
    .describe('Số phiếu tối đa cần trả về'),
});

// Tool tra cứu các phiếu báo sự cố do chính người dùng đang chat đã gửi
@Injectable()
export class GetMyIssuesTool implements AssistantTool<typeof argsSchema> {
  readonly name = 'getMyIssues';
  readonly description =
    'Lấy danh sách phiếu báo sự cố mà người dùng hiện tại đã gửi, mới nhất trước, kèm trạng thái xử lý. Dùng khi người dùng hỏi phiếu của mình đã được xử lý chưa.';
  readonly argsSchema = argsSchema;

  constructor(private readonly issuesService: IssuesService) {}

  // Lấy phiếu theo userId trong JWT, chỉ đưa cho model các trường cần để trả lời, không có thông tin người báo
  async execute(args: z.infer<typeof argsSchema>, context: ToolContext): Promise<ToolResult> {
    const query = Object.assign(new QueryMyIssuesDto(), {
      page: 1,
      limit: args.limit,
      status: args.status,
    });
    const result = await this.issuesService.findMine(context.user, query);

    return {
      output: {
        total: result.total,
        issues: result.data.map((issue) => {
          const locker = issue.lockerId as unknown as { code?: string; name?: string } | undefined;
          return {
            id: String(issue._id),
            ticketCode: issue.ticketCode,
            title: clipText(issue.title),
            category: issue.category,
            status: issue.status,
            lockerCode: locker?.code,
            resolutionNote: clipText(issue.resolutionNote),
            createdAt: issue.createdAt?.toISOString?.(),
          };
        }),
      },
    };
  }
}
