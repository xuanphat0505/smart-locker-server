// Thời lượng một kỳ gói tháng, mỗi lần thanh toán được cộng thêm đúng khoảng này
export const SUBSCRIPTION_PERIOD_MS = 30 * 24 * 3600 * 1000;

// Thông tin gói tháng tối thiểu của cư dân cần để xét quyền lợi
export interface SubscriptionInfo {
  subscriptionStatus?: string | null;
  subscriptionExpiresAt?: Date | string | null;
}

// Kiểm tra cư dân còn gói tháng hiệu lực, cần trạng thái ACTIVE và hạn chưa qua thời điểm đang xét
export function isSubscriptionActive(
  info: SubscriptionInfo | null | undefined,
  now: Date = new Date(),
): boolean {
  return (
    info?.subscriptionStatus === 'ACTIVE' &&
    info.subscriptionExpiresAt != null &&
    now <= new Date(info.subscriptionExpiresAt)
  );
}

// Tính hạn mới khi gia hạn, cộng một kỳ vào hạn cũ nếu còn hiệu lực, ngược lại cộng từ thời điểm hiện tại
export function computeRenewedExpiry(
  currentExpiresAt: Date | string | null | undefined,
  now: number = Date.now(),
): Date {
  const currentExpiry = currentExpiresAt ? new Date(currentExpiresAt).getTime() : 0;
  const baseTime = currentExpiry > now ? currentExpiry : now;
  return new Date(baseTime + SUBSCRIPTION_PERIOD_MS);
}
