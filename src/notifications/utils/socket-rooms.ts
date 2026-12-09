import { normalizeCode } from '../../common/utils/text.util';

// Phòng nhận tín hiệu nhật ký thao tác của toàn hệ thống, chỉ dành cho quản trị hệ thống
export const ACTIVITY_LOG_SYSTEM_ROOM = 'activity_system';

// Tên phòng của một tòa nhà, gồm quản trị tòa và cư dân đã được duyệt
export function buildingRoomName(buildingId: string): string {
  return `building_${buildingId}`;
}

// Tên phòng cá nhân của một cư dân
export function residentRoomName(residentId: string): string {
  return `resident_${residentId}`;
}

// Tên phòng theo dõi một trạm tủ, mã trạm được chuẩn hóa để client gửi hoa hay thường đều vào cùng phòng
export function lockerRoomName(lockerCode: string): string {
  return `locker_${normalizeCode(lockerCode)}`;
}

// Tên phòng nhận tín hiệu nhật ký thao tác của một tòa nhà, tách khỏi phòng tòa nhà vì cư dân cũng ở phòng đó
export function activityLogBuildingRoomName(buildingId: string): string {
  return `activity_building_${buildingId}`;
}
