import { ForbiddenException } from '@nestjs/common';
import { Role } from '../../auth/enums/role.enum';
import { AuthenticatedUser } from '../../auth/interfaces/auth.interface';
import { canAccessBuilding, toIdString } from '../../common/utils/building-scope.util';

// Chỉ cho phép chủ sở hữu, Ban Quản Lý cùng tòa nhà hoặc System Admin truy cập dữ liệu thanh toán
export function assertPaymentAccess(
  user: AuthenticatedUser,
  ownerId: unknown,
  buildingId: unknown,
): void {
  if (canAccessBuilding(user, buildingId)) return;

  if (user.role === Role.RESIDENT && ownerId && toIdString(ownerId) === String(user.userId)) {
    return;
  }

  throw new ForbiddenException('Bạn không có quyền truy cập dữ liệu thanh toán này');
}
