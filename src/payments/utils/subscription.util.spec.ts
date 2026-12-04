import {
  SUBSCRIPTION_PERIOD_MS,
  computeRenewedExpiry,
  isSubscriptionActive,
} from './subscription.util';

describe('subscription.util', () => {
  const now = new Date('2026-12-01T00:00:00.000Z');

  describe('isSubscriptionActive', () => {
    it('trả true khi trạng thái ACTIVE và hạn chưa qua', () => {
      const info = { subscriptionStatus: 'ACTIVE', subscriptionExpiresAt: '2026-12-05' };
      expect(isSubscriptionActive(info, now)).toBe(true);
    });

    it('trả false khi đã hết hạn, chưa có hạn, trạng thái INACTIVE hoặc thiếu dữ liệu', () => {
      expect(
        isSubscriptionActive(
          { subscriptionStatus: 'ACTIVE', subscriptionExpiresAt: '2026-11-30' },
          now,
        ),
      ).toBe(false);
      expect(isSubscriptionActive({ subscriptionStatus: 'ACTIVE' }, now)).toBe(false);
      expect(
        isSubscriptionActive(
          { subscriptionStatus: 'INACTIVE', subscriptionExpiresAt: '2026-12-05' },
          now,
        ),
      ).toBe(false);
      expect(isSubscriptionActive(null, now)).toBe(false);
    });
  });

  describe('computeRenewedExpiry', () => {
    it('cộng một kỳ vào hạn cũ khi hạn cũ còn hiệu lực', () => {
      const current = new Date(now.getTime() + 1000);
      expect(computeRenewedExpiry(current, now.getTime()).getTime()).toBe(
        current.getTime() + SUBSCRIPTION_PERIOD_MS,
      );
    });

    it('cộng một kỳ từ hiện tại khi chưa có hạn hoặc hạn đã qua', () => {
      const expected = now.getTime() + SUBSCRIPTION_PERIOD_MS;
      expect(computeRenewedExpiry(undefined, now.getTime()).getTime()).toBe(expected);
      expect(computeRenewedExpiry(new Date('2026-01-01'), now.getTime()).getTime()).toBe(expected);
    });
  });
});
