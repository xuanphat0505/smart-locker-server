import { ASSISTANT_TOOL_TEXT_MAX_LENGTH } from '../assistant.constants';

// Cắt chuỗi do người khác nhập về độ dài tối đa trước khi đưa cho model, giữ nguyên undefined khi không có
export function clipText(value: string | undefined | null, max = ASSISTANT_TOOL_TEXT_MAX_LENGTH) {
  if (value == null) return undefined;
  return value.length > max ? `${value.slice(0, max)}…` : value;
}
