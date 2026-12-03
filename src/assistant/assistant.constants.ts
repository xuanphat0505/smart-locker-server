// Độ dài tối đa của một tin nhắn người dùng gửi lên
export const ASSISTANT_MESSAGE_MAX_LENGTH = 1000;

// Số tin nhắn gần nhất đưa vào ngữ cảnh mỗi lượt, cắt tin cũ để tiết kiệm token
export const ASSISTANT_CONTEXT_MAX_MESSAGES = 20;

// Độ dài tối đa của tiêu đề hội thoại lấy từ câu hỏi đầu tiên
export const ASSISTANT_TITLE_MAX_LENGTH = 60;

// Trần token đầu ra mặc định, với model có suy luận thì đã gồm cả token suy nghĩ
export const ASSISTANT_DEFAULT_MAX_OUTPUT_TOKENS = 2048;

// Số lần SDK tự thử lại khi gặp lỗi tạm thời (429, 5xx, mất kết nối)
export const ASSISTANT_LLM_MAX_RETRIES = 2;

// Số vòng tối đa của vòng lặp agent trong một lượt chat, chặn việc model gọi tool lặp vô hạn
export const ASSISTANT_MAX_AGENT_STEPS = 5;

// Số kiện hàng tối đa mà tool được phép trả về cho model
export const ASSISTANT_MAX_PARCELS = 10;

// Số phần tử tối đa mà một tool dạng danh sách (phiếu sự cố...) được trả về cho model
export const ASSISTANT_MAX_LIST_ITEMS = 10;

// Độ dài tối đa của một trường chữ do người khác nhập (tên hãng, ghi chú xử lý...) khi đưa cho model
export const ASSISTANT_TOOL_TEXT_MAX_LENGTH = 300;

// Kích thước tối đa (ký tự) của kết quả một tool khi đưa lại cho model, vượt thì thay bằng thông báo lỗi
export const ASSISTANT_TOOL_OUTPUT_MAX_CHARS = 16000;

// Thời gian một hành động chờ xác nhận còn hiệu lực
export const ASSISTANT_ACTION_TTL_MS = 10 * 60 * 1000;

// Thông điệp khi model từ chối trả lời vì lý do an toàn
export const ASSISTANT_REFUSAL_TEXT =
  'Mình không thể hỗ trợ yêu cầu này. Bạn thử hỏi về kiện hàng hoặc cách dùng tủ nhé.';

// Số lượt hỏi tối đa mỗi người dùng mỗi ngày khi chưa cấu hình ASSISTANT_DAILY_LIMIT
export const ASSISTANT_DEFAULT_DAILY_LIMIT = 30;

// Bộ đếm lượt dùng được giữ thêm một thời gian rồi MongoDB tự xóa bằng TTL index
export const ASSISTANT_USAGE_RETENTION_MS = 48 * 60 * 60 * 1000;

// Múi giờ dùng để chia ngày cho hạn mức: giờ Việt Nam (UTC+7)
export const ASSISTANT_USAGE_UTC_OFFSET_MS = 7 * 60 * 60 * 1000;

// Chặn gửi dồn dập: tối đa 10 lượt chat mỗi phút cho mỗi tài khoản
export const ASSISTANT_CHAT_THROTTLE = { default: { ttl: 60_000, limit: 10 } };

// Chặn bấm xác nhận dồn dập: tối đa 10 lượt mỗi phút cho mỗi tài khoản
export const ASSISTANT_CONFIRM_THROTTLE = { default: { ttl: 60_000, limit: 10 } };

// Số hành động chờ xác nhận còn hạn tối đa của mỗi người dùng, vượt thì hành động cũ nhất bị bỏ
export const ASSISTANT_MAX_PENDING_ACTIONS = 3;

// Thời gian chờ tối đa cho một lời gọi LLM, quá hạn thì báo lỗi thay vì treo luồng
export const ASSISTANT_LLM_TIMEOUT_MS = 60_000;

// Mã lỗi MongoDB khi vi phạm unique index
export const MONGO_DUPLICATE_KEY_CODE = 11000;

// Độ dài tối đa phần mô tả phiếu do trợ lý soạn, đủ ngắn để hiện trọn trên thẻ xác nhận
export const ASSISTANT_ISSUE_DESCRIPTION_MAX_LENGTH = 500;

// Số tin nhắn tối đa giữ lại trong một hội thoại, tin cũ hơn bị cắt bỏ khi ghi
export const ASSISTANT_CONVERSATION_MAX_MESSAGES = 100;

// Hội thoại không hoạt động quá thời gian này thì MongoDB tự xóa
export const ASSISTANT_CONVERSATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
