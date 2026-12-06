// Phiên chọn kiện của một trạm sau khi khuôn mặt cư dân đã được nhận diện
export interface FacePickupSelection {
  residentId: string;
  packageIds: string[];
  expiresAt: number;
}

// Lưu phiên chọn kiện trong bộ nhớ, mỗi trạm giữ tối đa một phiên và phiên chỉ dùng được một lần
export class FacePickupSelectionStore {
  private readonly sessions = new Map<string, FacePickupSelection>();

  constructor(private readonly ttlMs: number) {}

  // Mở phiên mới cho trạm, ghi đè phiên cũ nếu còn để trạm chỉ có một lựa chọn đang chờ
  open(lockerCode: string, residentId: string, packageIds: string[], now = Date.now()): void {
    this.sessions.set(lockerCode, { residentId, packageIds, expiresAt: now + this.ttlMs });
  }

  // Lấy và xóa ngay phiên của trạm, chỉ trả về phiên khi còn hạn và kiện được chọn nằm trong danh sách đã gửi xuống tủ
  consume(lockerCode: string, packageId: string, now = Date.now()): FacePickupSelection | null {
    const session = this.sessions.get(lockerCode);
    if (!session) return null;

    this.sessions.delete(lockerCode);
    const isValid = session.expiresAt > now && session.packageIds.includes(packageId);
    return isValid ? session : null;
  }
}
