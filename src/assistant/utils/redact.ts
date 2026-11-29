// Các mẫu dữ liệu nhạy cảm cần che, thứ tự quan trọng vì token và số điện thoại phải được xử lý trước mã 6 số
const REDACT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [token]'],
  [/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[jwt]'],
  [/sk-[A-Za-z0-9_-]{10,}/g, '[api-key]'],
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[email]'],
  [/(?:\+?84|0)(?:[\s.-]?\d){9}/g, '[phone]'],
  [/\b\d{6}\b/g, '[otp]'],
];

// Che email, số điện thoại, mã 6 số, JWT và khóa API trước khi ghi nội dung vào log
export const redactSensitive = (text: string): string =>
  REDACT_RULES.reduce((result, [pattern, label]) => result.replace(pattern, label), text);
