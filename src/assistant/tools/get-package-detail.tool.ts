import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { PackagesService } from '../../packages/packages.service';
import { toModelPackage } from './package-view';
import { AssistantTool, ToolContext, ToolResult } from './tool.types';

const argsSchema = z.object({
  packageId: z
    .string()
    .regex(/^[a-f\d]{24}$/i)
    .describe('Mã kiện hàng lấy từ kết quả getMyPackages'),
});

// Tool xem chi tiết một kiện hàng, chỉ trả được kiện thuộc về người dùng đang chat
@Injectable()
export class GetPackageDetailTool implements AssistantTool<typeof argsSchema> {
  readonly name = 'getPackageDetail';
  readonly description =
    'Xem chi tiết một kiện hàng của người dùng hiện tại theo packageId. Chỉ dùng packageId lấy được từ getMyPackages.';
  readonly argsSchema = argsSchema;

  constructor(private readonly packagesService: PackagesService) {}

  // Lấy kiện theo userId trong JWT nên kiện của người khác sẽ bị service từ chối, kết quả chỉ gồm trường an toàn
  async execute(args: z.infer<typeof argsSchema>, context: ToolContext): Promise<ToolResult> {
    const pkg = await this.packagesService.getPackageById(args.packageId, context.user.userId);
    const locker = pkg.lockerId as unknown as {
      name?: string;
      code?: string;
      locationDescription?: string;
    } | null;

    return {
      output: toModelPackage({
        id: String(pkg._id),
        lockerName: locker?.name,
        lockerCode: locker?.code,
        locationDescription: locker?.locationDescription,
        boxNumber: pkg.boxNumber,
        boxSize: pkg.boxSize,
        status: pkg.status,
        carrierName: pkg.carrierName,
        droppedOffAt: pkg.droppedOffAt,
        expiredAt: pkg.expiredAt,
        pickedUpAt: pkg.pickedUpAt,
        returnedAt: pkg.returnedAt,
      }),
    };
  }
}
