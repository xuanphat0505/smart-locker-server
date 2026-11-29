import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { IssueCategory } from '../../issues/enums/issue.enums';
import { PendingActionsService } from '../actions/pending-actions.service';
import { AssistantTool, ToolContext, ToolResult } from './tool.types';
import { ASSISTANT_ISSUE_DESCRIPTION_MAX_LENGTH } from '../assistant.constants';

// Nhãn tiếng Anh của từng nhóm sự cố để hiện trên thẻ xác nhận
const CATEGORY_LABELS: Record<IssueCategory, string> = {
  [IssueCategory.LOCKER]: 'Locker',
  [IssueCategory.OTP]: 'Access code',
  [IssueCategory.PARCEL]: 'Parcel',
  [IssueCategory.APP]: 'App',
};

const argsSchema = z.object({
  title: z.string().min(5).max(120).describe('Tiêu đề ngắn gọn của sự cố'),
  description: z
    .string()
    .min(10)
    .max(ASSISTANT_ISSUE_DESCRIPTION_MAX_LENGTH)
    .describe('Mô tả chi tiết sự cố theo lời người dùng'),
  category: z
    .enum(Object.values(IssueCategory) as [IssueCategory, ...IssueCategory[]])
    .describe('LOCKER: tủ khóa, OTP: mã mở tủ, PARCEL: kiện hàng, APP: ứng dụng'),
  lockerCode: z.string().max(50).optional().describe('Mã trạm tủ nếu người dùng nhắc tới'),
});

// Tool đề xuất tạo phiếu sự cố, chỉ lưu bản nháp chờ người dùng bấm xác nhận chứ không tự tạo phiếu
@Injectable()
export class CreateIssueTool implements AssistantTool<typeof argsSchema> {
  readonly name = 'createIssue';
  readonly description =
    'Đề xuất tạo phiếu báo sự cố gửi ban quản lý. Phiếu CHƯA được tạo cho đến khi người dùng bấm xác nhận trên ứng dụng. Chỉ gọi khi người dùng đã mô tả rõ sự cố.';
  readonly argsSchema = argsSchema;

  constructor(private readonly actions: PendingActionsService) {}

  // Lưu bản nháp gắn với userId trong JWT và gửi thẻ xác nhận cho giao diện, model chỉ biết là đang chờ người dùng
  async execute(args: z.infer<typeof argsSchema>, context: ToolContext): Promise<ToolResult> {
    const actionId = await this.actions.createIssueAction(context.user.userId, args);

    return {
      output: {
        status: 'awaiting_user_confirmation',
        note: 'Phiếu chưa được tạo. Hãy nói người dùng kiểm tra lại thông tin và bấm Gửi trên thẻ xác nhận.',
      },
      display: {
        type: 'confirm',
        actionId,
        title: 'Report a problem',
        lines: this.buildLines(args),
      },
    };
  }

  // Thẻ xác nhận hiện đủ mọi trường sẽ được gửi đi, để người dùng thấy đúng nội dung phiếu trước khi bấm Gửi
  private buildLines(args: z.infer<typeof argsSchema>): string[] {
    return [
      args.title,
      `Category: ${CATEGORY_LABELS[args.category]}`,
      ...(args.lockerCode ? [`Locker: ${args.lockerCode}`] : []),
      args.description,
    ];
  }
}
