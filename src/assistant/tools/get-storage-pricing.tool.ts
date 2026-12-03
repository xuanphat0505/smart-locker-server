import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { PaymentsService } from '../../payments/payments.service';
import { clipText } from '../utils/clip-text';
import { AssistantTool, ToolContext, ToolResult } from './tool.types';

const argsSchema = z.object({});

// Tool xem biểu phí lưu kho của tòa nhà mà người dùng đang ở
@Injectable()
export class GetStoragePricingTool implements AssistantTool<typeof argsSchema> {
  readonly name = 'getStoragePricing';
  readonly description =
    'Xem biểu phí lưu kho của tòa nhà người dùng: thời gian miễn phí, mức phí từng chặng cho khách thường và gói tháng, giá gói tháng. Số tiền tính bằng VND. Dùng khi người dùng hỏi về phí, quá hạn hay gói tháng.';
  readonly argsSchema = argsSchema;

  constructor(private readonly paymentsService: PaymentsService) {}

  // Lấy biểu phí theo buildingId trong JWT, kết quả không chứa thông tin tài khoản ngân hàng
  async execute(_args: z.infer<typeof argsSchema>, context: ToolContext): Promise<ToolResult> {
    const pricing = await this.paymentsService.getResidentPricing(context.user.buildingId);

    return {
      output: {
        buildingName: clipText(pricing.buildingName),
        monthlySubscriptionFee: pricing.policy.monthlySubscriptionFee,
        maxOverdueFeeCap: pricing.policy.maxOverdueFeeCap,
        tiers: pricing.tiers,
      },
    };
  }
}
