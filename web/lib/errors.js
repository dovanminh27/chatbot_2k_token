export class AppError extends Error {
  constructor(code, message, { status = 400, rejected = false, retryAfter = 60 } = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.rejected = rejected;
    this.retryAfter = retryAfter;
  }
}

export function databaseError(error) {
  if (['PGRST202', '42P01'].includes(error?.code)) {
    return new AppError('SCHEMA_REQUIRED', 'Chưa có cấu trúc dữ liệu Supabase. Chủ app cần chạy web/supabase/schema.sql theo DEPLOY_WEB.md.', { status: 503 });
  }
  if (['53100', '25006'].includes(error?.code)) {
    return new AppError('STORAGE_LIMIT', 'Database đang hết dung lượng hoặc ở chế độ chỉ đọc. Chủ app cần kiểm tra Usage trên Supabase; lịch sử đã lưu không bị app xóa.', { status: 503 });
  }
  const messages = {
    CHAT_NOT_FOUND: 'Không tìm thấy cuộc trò chuyện trong tài khoản này.',
    CHAT_BUSY: 'Cuộc trò chuyện đang xử lý một lượt. Bấm Làm mới để kiểm tra.',
    CHAT_LOCKED: 'Cuộc trò chuyện đã khóa gửi thêm. Lịch sử vẫn đọc và xuất được.',
    CHAT_EXHAUSTED: 'Đã hết 2.000 token. Hãy tạo cuộc trò chuyện mới.',
    INPUT_TOO_LONG: 'Tin nhắn vượt số token còn lại. Hãy rút ngắn rồi gửi lại.',
    SESSION_LIMIT: 'Đã đạt 200 cuộc trò chuyện. Xuất và xóa các cuộc cũ để tạo thêm.',
    REQUEST_CONFLICT: 'Mã lượt gửi đã được sử dụng. Làm mới để xem kết quả.',
    INVALID_INPUT: 'Nội dung gửi không hợp lệ.',
    INVALID_RESULT: 'Không thể xác nhận ngân sách cho phản hồi này.'
  };
  const code = Object.keys(messages).find(key => error?.message?.includes(key));
  return new AppError(code || 'DATABASE_UNAVAILABLE', messages[code] ||
    'Không truy cập được dữ liệu. Kiểm tra kết nối hoặc trạng thái Supabase rồi bấm Làm mới.',
  { status: code === 'CHAT_NOT_FOUND' ? 404 : code ? 409 : 503 });
}
