# Đưa OLPAI Chat lên GitHub → Vercel + Supabase

Bản web ở `web/`: Next.js, Supabase Auth/Postgres, Gemini key do người dùng nhập.
Không cần giữ máy cá nhân bật. Bản Streamlit và dữ liệu SQLite vẫn dùng local.

## 1. Phân biệt các loại key

| Giá trị | Nơi đặt | Có được đưa vào frontend/GitHub? |
| --- | --- | --- |
| Gemini API key cá nhân | Người dùng nhập trong app | Không; không có key Gemini mặc định |
| Supabase project URL | Vercel environment variables | URL công khai, không phải mật khẩu |
| Supabase publishable/anon key | `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Công khai được; quyền dữ liệu do RLS bảo vệ |
| Supabase `service_role` key | Chỉ `SUPABASE_SERVICE_ROLE_KEY` trên server Vercel | Tuyệt đối không; không thêm tiền tố `NEXT_PUBLIC_` |

Không dán key thật vào source, ảnh hướng dẫn, issue GitHub hoặc tin nhắn công khai.
File cấu hình mẫu chỉ chứa placeholder. File `web/.env.local` thật được Git bỏ qua.

## 2. Tạo Supabase Free

1. Mở https://supabase.com/dashboard, tạo project trong organization **Free**.
   Chọn vùng gần người dùng, ví dụ Singapore. Không bật dịch vụ/add-on trả phí.
2. Vào **SQL Editor → New query**, dán toàn bộ `web/supabase/schema.sql` rồi Run.
   Script tạo các bảng `olpai_sessions`, `olpai_turns`, `olpai_messages`, policy RLS
   và transaction RPC. Không tạo bảng chứa Gemini key hoặc mật khẩu.
3. Trong **Authentication → Sign In / Providers → Email** (tên mục có thể thay đổi),
   bật Email và đăng ký mới; **tắt Confirm email** theo lựa chọn của dự án.
   Đăng ký dùng email + mật khẩu, không yêu cầu Google hoặc gửi email xác nhận.
   Email chưa được xác minh không phải bằng chứng sở hữu địa chỉ đó.
4. Không cấu hình tính năng quên mật khẩu qua email trong bản này. Người dùng
   cần giữ mật khẩu; admin có thể hỗ trợ qua dashboard khi cần.
5. Trong **Project Settings / Connect / API keys**, lấy:
   - Project URL.
   - Publishable key (hoặc legacy `anon` key).
   - Legacy `service_role` key: giữ kín, chỉ dùng cho server ở bước 4.
6. Chưa có Gemini key vẫn đăng ký, đăng nhập, xem và xuất lịch sử được.

Hướng dẫn chính thức:
- [Password auth](https://supabase.com/docs/guides/auth/passwords)
- [RLS](https://supabase.com/docs/guides/database/postgres/row-level-security)
- [Giới hạn email mặc định](https://supabase.com/docs/guides/auth/auth-smtp)

## 3. Push source lên GitHub

### Cách dùng Git

Cài Git for Windows nếu máy chưa có, tạo repository trống trên GitHub; không
chọn thêm README/license/gitignore để tránh xung đột ở lần push đầu.

Trong PowerShell:

```powershell
Set-Location -LiteralPath 'D:\challenge CLB CNTT\chatbot_2000token\olpai-chat'
git init -b main
git add .gitignore app.py check_api.py package_public.py prepare_github.py requirements.txt requirements.lock.txt README.md DEPLOY.md DEPLOY_WEB.md AUDIT.md run.ps1 olpai tests web .streamlit/config.toml .streamlit/secrets.toml.example
.\.venv\Scripts\python.exe prepare_github.py --staged
git diff --cached --stat
git status --short
```

Đọc danh sách trước khi commit: không có `.streamlit/secrets.toml`, `.env.local`,
`data`, `.venv`, `node_modules`, `.next`, `.vercel`, ZIP hoặc log cá nhân.
Kiểm tra nội dung với `git diff --cached` trên máy của bạn nếu cần.

Nếu Git yêu cầu danh tính cho commit, đặt tên/email bạn muốn hiển thị:

```powershell
git config user.name 'Ten cua ban'
git config user.email 'Email GitHub hoac email noreply cua ban'
```

Sau đó:

```powershell
git commit -m "Prepare OLPAI web app for Vercel and Supabase"
git remote add origin https://github.com/YOUR_USERNAME/YOUR_REPOSITORY.git
git push -u origin main
```

Thay URL bằng repository thật. Git có thể mở trình duyệt để đăng nhập GitHub;
không nhập mật khẩu GitHub trực tiếp làm mật khẩu Git HTTPS.

Những lần cập nhật sau:

```powershell
git add .
.\.venv\Scripts\python.exe prepare_github.py --staged
git diff --cached --stat
git commit -m "Update OLPAI chat"
git push
```

Nếu đã từng commit key thật, `.gitignore` không xóa nó khỏi lịch sử Git. Thu hồi
key đó trước; gỡ khỏi index với `git rm --cached <file>` nếu chỉ mới stage nhầm.

### Cách không dùng Git trên máy

Chạy `python prepare_github.py` bằng Python trong `.venv`, giải nén
`dist/olpai-chat-github.zip`, upload **các file bên trong** lên repo GitHub.
Gói này có `web/`, SQL, test và hướng dẫn; không chứa key/data/dependencies.
Không upload cả thư mục dự án từ Explorer vì có dữ liệu local.

## 4. Deploy Vercel Hobby

1. Mở https://vercel.com/new, dùng tài khoản **Hobby/Free** cho dự án cá nhân.
2. Import repo GitHub vừa tạo.
3. **Root Directory: `web`**. Framework: Next.js. Giữ build `npm run build` và
   install `npm ci` (có `package-lock.json`). Chọn Node 24.x hoặc Node được hỗ trợ
   từ 22 trở lên.
4. Thêm Environment Variables:

   ```text
   NEXT_PUBLIC_SUPABASE_URL=https://YOUR_PROJECT.supabase.co
   NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=YOUR_PUBLISHABLE_OR_ANON_KEY
   SUPABASE_SERVICE_ROLE_KEY=YOUR_PRIVATE_SERVICE_ROLE_KEY
   ```

   Không thêm `GEMINI_API_KEY`; không đưa service key vào biến `NEXT_PUBLIC_*`.
5. Giữ **Fluid Compute** bật. Route `/api/chat` đặt `maxDuration: 300` giây;
   lời gọi Gemini có deadline ngắn hơn để còn thời gian lưu kết quả.
6. Deploy. Chia sẻ URL miễn phí `https://YOUR_APP.vercel.app/`; không cần mua domain.
7. Trong Supabase Auth URL configuration, đặt Site URL thành URL Vercel vừa có.
8. Nếu đổi các biến `NEXT_PUBLIC_*`, redeploy để frontend được build với giá trị mới.

GitHub lưu source. GitHub Pages chỉ host nội dung tĩnh, không chạy route server
kiểm soát token của bản này, nên **không dùng Pages cho bản web đầy đủ**.

## 5. Kiểm tra sau deploy

1. Đăng ký tài khoản A bằng email + mật khẩu. Nếu app yêu cầu xác minh email,
   kiểm tra bước tắt Confirm email trong Supabase.
2. Đăng nhập, thêm Gemini key trong menu, tạo chat và gửi một câu ngắn.
3. Tải lại: lịch sử/budget vẫn còn, key cần nhập lại. Đăng nhập A trên thiết bị
   khác vẫn có lịch sử của A.
4. Dùng trình duyệt/phiên riêng đăng ký B: B phải không thấy lịch sử A.
5. Thử xuất JSON. Khi xóa chat, xuất trước nếu muốn giữ bản sao.
6. Thử key sai: báo lỗi, không tự xóa lịch sử cũ. Quota 429 chỉ thử tối đa mỗi
   key một lần; timeout/usage thiếu không tự sinh thêm.

## 6. Chạy và kiểm thử local bản web

```powershell
Set-Location -LiteralPath 'D:\challenge CLB CNTT\chatbot_2000token\olpai-chat\web'
Copy-Item -LiteralPath '.env.example' -Destination '.env.local'
# Mở .env.local và thay 3 placeholder bằng cấu hình Supabase thật.
npm ci
npm test
npm run dev
```

Mở http://127.0.0.1:3000. Không có biến môi trường: UI hiện hướng dẫn thiết lập,
không thử dùng key hoặc DB local. Mật khẩu do Supabase Auth quản lý, không ghi
vào bảng chat hoặc code.

`npm test` chạy PostgreSQL trong PGlite để kiểm tra schema/RLS, ngân sách,
rollback, restart và API giả lập; không gọi Gemini tính phí. Kết nối thật cần
kiểm tra bằng project/key của bạn sau khi hoàn thành bước 2–4.

## 7. Giữ chi phí duy trì ở mức 0

- GitHub Free + Vercel Hobby + Supabase Free, domain mặc định, không add-on,
  không dịch vụ email, không cron chống ngủ, không upload file hay realtime.
- Supabase Free hiện công bố 500 MB database, 50.000 MAU, 5 GB egress; project
  có thể pause sau 1 tuần không hoạt động. Restore từ dashboard khi cần.
- Vercel Hobby có usage cap và điều kiện sử dụng; khi chạm hạn mức cần chờ hoặc
  giảm tải, không cam kết app luôn online không giới hạn.
- App giới hạn 200 chat/tài khoản, danh sách tải tối đa 200 chat; chỉ tải tin
  nhắn khi mở chat; không polling liên tục. Xuất JSON và xóa chat cũ để tiết kiệm DB.
- Gemini là chi phí/quota của người nhập key, độc lập với phí hosting. Dùng key
  project có billing có thể phát sinh tiền cho chính họ; app không cấp key chung.
- Không dùng số thẻ/gói trial để mặc định nâng Pro. Kiểm tra trang Usage của các
  nhà cung cấp; hạn mức và điều kiện có thể thay đổi.
- SQLite local cũ chưa được tự đưa lên tài khoản Supabase. Xuất JSON nếu cần giữ;
  bản đầu không có nhập lịch sử để tránh gán nhầm dữ liệu cá nhân.

Nguồn kiểm tra ngày 02/12/2026:
[Supabase Free](https://supabase.com/pricing),
[Vercel Hobby](https://vercel.com/docs/plans/hobby),
[Function duration](https://vercel.com/docs/functions/configuring-functions/duration),
[GitHub Pages](https://docs.github.com/en/pages/getting-started-with-github-pages/creating-a-github-pages-site).
