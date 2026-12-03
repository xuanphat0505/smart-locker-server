import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { UsersService } from '../../users/users.service';
import { clipText } from '../utils/clip-text';
import { AssistantTool, ToolContext, ToolResult } from './tool.types';

const argsSchema = z.object({});

// Tool xem thông tin tòa nhà, tủ được gán, gói tháng và liên hệ ban quản lý của người dùng
@Injectable()
export class GetMyAccountTool implements AssistantTool<typeof argsSchema> {
  readonly name = 'getMyAccount';
  readonly description =
    'Xem tòa nhà, căn hộ, tủ khóa được gán, tình trạng gói tháng và hotline hoặc email ban quản lý của người dùng hiện tại. Dùng khi người dùng hỏi tủ của mình ở đâu, gói tháng còn hạn không, hoặc cần liên hệ ban quản lý.';
  readonly argsSchema = argsSchema;

  constructor(private readonly usersService: UsersService) {}

  // Lấy hồ sơ theo userId trong JWT rồi chọn đúng các trường cần, không đưa tên, số điện thoại, email cá nhân hay dữ liệu bảo mật
  async execute(_args: z.infer<typeof argsSchema>, context: ToolContext): Promise<ToolResult> {
    const profile = await this.usersService.getProfile(context.user.userId);
    const expiresAt = profile.subscriptionExpiresAt
      ? new Date(profile.subscriptionExpiresAt)
      : undefined;
    const subscriptionActive =
      profile.subscriptionStatus === 'ACTIVE' && !!expiresAt && expiresAt.getTime() >= Date.now();

    return {
      output: {
        buildingName: clipText(profile.buildingName),
        apartment: clipText(profile.apartment),
        assignedLocker: profile.assignedLocker && {
          name: clipText(profile.assignedLocker.name),
          code: clipText(profile.assignedLocker.code),
          status: profile.assignedLocker.status,
          locationDescription: clipText(profile.assignedLocker.locationDescription),
        },
        subscriptionActive,
        subscriptionExpiresAt: expiresAt?.toISOString(),
        buildingHotline: clipText(profile.buildingHotline),
        buildingEmail: clipText(profile.buildingEmail),
      },
    };
  }
}
