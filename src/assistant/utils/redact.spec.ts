import { redactSensitive } from './redact';

describe('redactSensitive', () => {
  // Mỗi loại dữ liệu nhạy cảm đều phải bị che
  it.each([
    ['Email a.b+c@gmail.com lỗi', 'Email [email] lỗi'],
    ['Gọi 0987654321 gấp', 'Gọi [phone] gấp'],
    ['Gọi +84 987 654 321 gấp', 'Gọi [phone] gấp'],
    ['Mã mở tủ 482913', 'Mã mở tủ [otp]'],
    ['Authorization: Bearer abc.def-123', 'Authorization: Bearer [token]'],
    ['key sk-proj-AbCdEfGh1234567890', 'key [api-key]'],
  ])('che %s', (input, expected) => {
    expect(redactSensitive(input)).toBe(expected);
  });

  // JWT ba đoạn bị che toàn bộ
  it('che JWT', () => {
    expect(redactSensitive('token eyJhbGciOi.eyJzdWIiOiIx.SflKxwRJSMeKKF2QT4')).toBe('token [jwt]');
  });

  // Chuỗi sạch giữ nguyên
  it('giữ nguyên nội dung không nhạy cảm', () => {
    expect(redactSensitive('HTTP 400 - Bad request')).toBe('HTTP 400 - Bad request');
  });
});
