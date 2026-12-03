import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { PaymentsService } from '../../payments/payments.service';
import { AssistantTool, ToolContext, ToolResult } from './tool.types';

const argsSchema = z.object({
  packageId: z
    .string()
    .regex(/^[a-f\d]{24}$/i)
    .describe('Mã kiện hàng lấy từ kết quả getMyPackages'),
});

// Tool xem phí lưu kho hiện tại của một kiện hàng, chỉ trả được kiện thuộc về người dùng đang chat
@Injectable()
export class GetPackageFeeTool implements AssistantTool<typeof argsSchema> {
  readonly name = 'getPackageFee';
  readonly description =
    'Xem phí lưu kho hiện tại của một kiện hàng của người dùng theo packageId: đã quá hạn miễn phí chưa, phải trả bao nhiêu VND, đang ở chặng nào. Chỉ dùng packageId lấy được từ getMyPackages.';
  readonly argsSchema = argsSchema;

  constructor(private readonly paymentsService: PaymentsService) {}

  // Service kiểm tra chủ kiện theo userId trong JWT; chỉ đưa cho model các con số phí, bỏ biểu phí và thông tin tòa nhà
  async execute(args: z.infer<typeof argsSchema>, context: ToolContext): Promise<ToolResult> {
    const fee = await this.paymentsService.checkFeeForUser(args.packageId, context.user);

    return {
      output: {
        isOverdue: fee.isOverdue,
        feeDue: fee.feeDue,
        baseFee: fee.baseFee,
        overdueFee: fee.overdueFee,
        totalFeePaid: fee.totalFeePaid,
        hoursElapsed: fee.hoursElapsed,
        freeUntilHours: fee.freeUntilHours,
        currentTier: fee.currentTier,
        isPendingRetrieval: fee.isPendingRetrieval,
        canExtend: fee.canExtend,
        paidUntil: fee.paidUntil ? new Date(fee.paidUntil).toISOString() : undefined,
      },
    };
  }
}
