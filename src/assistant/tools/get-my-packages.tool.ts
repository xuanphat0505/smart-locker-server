import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { PackagesService } from '../../packages/packages.service';
import { PackageStatus } from '../../packages/enums/package.enums';
import { ASSISTANT_MAX_PARCELS } from '../assistant.constants';
import { toModelPackage } from './package-view';
import { AssistantTool, ToolContext, ToolResult } from './tool.types';

// Số kiện mới nhất lấy về để lọc kiện đang chờ, đủ rộng để không bỏ sót kiện cũ chưa lấy
const FETCH_WINDOW = 20;

// Trạng thái được coi là kiện đang chờ người dùng xử lý
const ACTIVE_STATUSES: string[] = [PackageStatus.WAITING_FOR_PICKUP, PackageStatus.OVERDUE];

const argsSchema = z.object({
  onlyActive: z
    .boolean()
    .default(true)
    .describe('true: chỉ kiện đang chờ lấy hoặc quá hạn. false: gồm cả kiện đã lấy'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(ASSISTANT_MAX_PARCELS)
    .default(5)
    .describe('Số kiện tối đa cần trả về'),
});

// Tool tra cứu kiện hàng của chính người dùng đang chat
@Injectable()
export class GetMyPackagesTool implements AssistantTool<typeof argsSchema> {
  readonly name = 'getMyPackages';
  readonly description =
    'Lấy danh sách kiện hàng của người dùng hiện tại kèm số lượng theo trạng thái. Dùng khi người dùng hỏi mình có kiện nào, kiện đang ở đâu, kiện nào sắp hết hạn.';
  readonly argsSchema = argsSchema;

  constructor(private readonly packagesService: PackagesService) {}

  // Lấy kiện theo userId trong JWT, lọc trường an toàn cho model và gửi thẻ kiện hàng cho giao diện
  async execute(args: z.infer<typeof argsSchema>, context: ToolContext): Promise<ToolResult> {
    const result = await this.packagesService.getMyPackages(context.user.userId, {
      page: 1,
      limit: FETCH_WINDOW,
    });

    const matched = result.data.filter(
      (pkg) => !args.onlyActive || ACTIVE_STATUSES.includes(pkg.status),
    );
    const packages = matched.slice(0, args.limit);

    const modelPackages = packages.map((pkg) =>
      toModelPackage({
        id: pkg._id,
        lockerName: pkg.lockerName,
        lockerCode: pkg.lockerCode,
        locationDescription: pkg.locationDescription,
        boxNumber: pkg.boxNumber,
        boxSize: pkg.boxSize,
        status: pkg.status,
        carrierName: pkg.carrierName,
        droppedOffAt: pkg.droppedOffAt,
        expiredAt: pkg.expiredAt,
        pickedUpAt: pkg.pickedUpAt,
        returnedAt: pkg.returnedAt,
      }),
    );

    return {
      output: { counts: result.counts, parcels: modelPackages },
      display: modelPackages.length
        ? {
            type: 'parcels',
            parcels: modelPackages.map((pkg) => ({
              id: pkg.id,
              lockerCode: pkg.lockerCode ?? '',
              boxNumber: pkg.boxNumber,
              carrierName: pkg.carrierName ?? '',
              status: pkg.status,
              expiredAt: pkg.expiredAt,
            })),
          }
        : undefined,
    };
  }
}
