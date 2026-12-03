# Audit bản web public — 02/12/2026

## Phạm vi

`web/` là bản deploy Vercel + Supabase. Bản Python/SQLite được giữ để chạy local;
không dùng mã workspace trong URL của bản cũ làm cơ chế tài khoản cho bản mới.

## Các kiểm soát đã có

| Tình huống | Hành vi |
| --- | --- |
| Chưa cấu hình Supabase | Hiện hướng dẫn thiết lập, không dùng DB/key cá nhân làm dự phòng |
| Chưa chạy SQL / database hết dung lượng, chỉ đọc | Nêu rõ cần chạy schema hoặc kiểm tra Usage; không xóa lịch sử để giả thành công |
| Chưa đăng nhập / JWT sai hoặc hết hạn | API trả 401; xác minh bằng Supabase `getUser`, không tin userId từ client |
| Đọc cuộc trò chuyện người khác | API kiểm tra chủ sở hữu; Postgres RLS chặn truy cập trực tiếp |
| Sửa token/model/thinking từ DevTools | Bỏ qua các trường này của client; server đếm lại, model/prompt cố định; DB kiểm tra <= 2000 |
| Thiếu key / key sai | Chặn gửi hoặc hoàn tác nếu Gemini từ chối trước khi sinh; lịch sử cũ giữ nguyên |
| API key bị lộ khi upload source | Ignore `.env*`, secrets, DB, log; gói source allow-list; kiểm tra nội dung staged trước commit |
| Quota 429 | Thử key tiếp theo, tối đa 1 lần/key; nếu tất cả hết quota, hoàn lại lượt chưa sinh và giữ draft |
| Timeout / HTTP 5xx sau khi gửi | Không sinh lại; giữ tin nhắn cũ, khóa lượt không biết usage |
| Input vượt hạn mức | Hoàn lại reservation, không gọi generate |
| Input dùng đúng token còn lại | Lưu user input, không gọi AI, chuyển read-only |
| Output vượt hạn mức | Đếm prefix bằng model thật, chỉ lưu/hiện prefix đã xác nhận; không lưu phản hồi thô |
| Không đếm được output sau generate | Không gọi model lại; giữ lịch sử và khóa gửi thêm |
| Hai tab gửi cùng session | Row lock + reservation; tối đa 1 lượt đang chạy |
| Gửi trùng request ID hoàn tất | Trả lịch sử đã lưu; không đếm/generate lại |
| Mất ACK khi lưu phản hồi | Chỉ thử lại RPC commit idempotent; không generate lại |
| Server dừng giữa lượt | Sau 6 phút, lần truy cập tới sẽ đối chiếu: trước generate thì hoàn tác, pending thì khóa |
| Đăng xuất/chuyển tài khoản | Xóa key/draft/UI cũ khỏi bộ nhớ; response cũ không ghi vào UI tài khoản mới |
| Markdown độc hại | React Markdown không chạy HTML/JS thô; không tải ảnh tracking; link mở với noopener/noreferrer |
| Mất kết nối DB | Giữ UI/draft hiện có, báo Làm mới; không giả vờ đã rollback thành công |
| Bản public không có Gemini key | Không dùng biến key local; khách tự nhập key vào tab |

## Dữ liệu và secret

- Gemini key: bộ nhớ React của tab và body HTTPS tới route API cùng site. Key được giữ trong sessionStorage qua reload và xóa khi đăng xuất. App không ghi key vào Supabase hoặc log.
  Chủ của trình duyệt vẫn xem được key chính họ nhập bằng DevTools.
- Supabase session được SDK giữ trong browser để duy trì đăng nhập. Đây là token
  đăng nhập của chính người dùng, không phải Gemini key hay service_role key.
- Service role chỉ được import ở server API. Nó có quyền cao nên không gắn
  `NEXT_PUBLIC_`, không đưa lên repo. Browser chỉ có public Supabase config.
- Server không log body, Authorization hoặc nội dung lỗi thô của Google/DB.
- RPC ghi dữ liệu chỉ grant cho service_role. Authenticated có SELECT theo RLS,
  không có INSERT/UPDATE/DELETE hoặc quyền gọi RPC để giả token.

## Giới hạn cần biết

Kiểm tra bản phát hành: build production thành công; bộ kiểm thử Python (84
trường hợp) và web (20 trường hợp); UI fixture xác nhận đăng ký/đăng nhập,
hai tài khoản tách lịch sử, thêm key, reload xóa key giữ lịch sử, tải JSON thật.

- Email được dùng làm tên đăng nhập, chưa xác minh sở hữu. Không có luồng khôi
  phục mật khẩu qua email theo lựa chọn không dùng SMTP.
- Gói free có quota/pause và không phải dịch vụ lưu trữ/backup bảo đảm vĩnh viễn.
  JSON export là cách giữ bản sao do người dùng chủ động tải.
- Key cùng Google project chung quota; nhiều key không làm tăng quota project.
- Đây là công cụ luyện tập. Người dùng có thể tạo chat/tài khoản mới; chưa có
  danh sách thí sinh hoặc hạn mức chung toàn bài thi.
- Chưa import SQLite lịch sử local lên cloud để tránh tự công khai dữ liệu.
- Kiểm thử auth/mạng/Google dùng fixture giả lập và PostgreSQL thật chạy trong
  PGlite. Chưa xác nhận dịch vụ Supabase/Vercel thật khi chưa có project cấu hình.
- Scanner secret là lớp bảo vệ phụ, không thể nhận diện mọi mật khẩu tùy ý.
  Luôn xem danh sách staged; nếu key đã public, phải thu hồi/đổi key.
