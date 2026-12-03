import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { IssuesService } from '../../issues/issues.service';
import { clipText } from '../utils/clip-text';
import { AssistantTool, ToolContext, ToolResult } from './tool.types';

const argsSchema = z.object({
  issueId: z
    .string()
    .regex(/^[a-f\d]{24}$/i)
    .describe('Mã phiếu lấy từ kết quả getMyIssues'),
});

// Tool xem chi tiết một phiếu sự cố, chỉ trả được phiếu do chính người dùng đang chat gửi
@Injectable()
export class GetIssueDetailTool implements AssistantTool<typeof argsSchema> {
  readonly name = 'getIssueDetail';
  readonly description =
    'Xem chi tiết một phiếu sự cố của người dùng hiện tại theo issueId, gồm mô tả và tiến trình xử lý. Chỉ dùng issueId lấy được từ getMyIssues.';
  readonly argsSchema = argsSchema;

  constructor(private readonly issuesService: IssuesService) {}

  // Phiếu của người khác bị service báo không tìm thấy; dòng thời gian bỏ tên người xử lý để không lộ thông tin nhân sự
  async execute(args: z.infer<typeof argsSchema>, context: ToolContext): Promise<ToolResult> {
    const issue = await this.issuesService.findMineOne(args.issueId, context.user);
    const locker = issue.lockerId as unknown as { code?: string; name?: string } | undefined;

    return {
      output: {
        id: String(issue._id),
        ticketCode: issue.ticketCode,
        title: clipText(issue.title),
        description: clipText(issue.description),
        category: issue.category,
        status: issue.status,
        lockerCode: locker?.code,
        resolutionNote: clipText(issue.resolutionNote),
        createdAt: issue.createdAt?.toISOString?.(),
        timeline: (issue.timeline ?? []).map((entry) => ({
          at: new Date(entry.at).toISOString(),
          note: clipText(entry.note),
          toStatus: entry.toStatus,
        })),
      },
    };
  }
}
