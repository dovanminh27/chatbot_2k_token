import { createClient } from '@supabase/supabase-js';
import { AppError, databaseError } from './errors.js';

export function clients() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publicKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  const privateKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !publicKey || !privateKey || url.includes('your-project')) {
    throw new AppError('SETUP_REQUIRED', 'Ứng dụng chưa được cấu hình Supabase. Chủ app cần làm theo DEPLOY_WEB.md.', { status: 503 });
  }
  const options = { auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (url, options = {}) => fetch(url, { ...options, signal: AbortSignal.timeout(12_000) }) } };
  return { auth: createClient(url, publicKey, options), db: createClient(url, privateKey, options) };
}

export async function authenticate(req, auth) {
  const match = /^Bearer ([^\s]+)$/.exec(req.headers.authorization || '');
  if (!match) throw new AppError('AUTH_REQUIRED', 'Hãy đăng nhập để xem và lưu cuộc trò chuyện.', { status: 401 });
  const { data, error } = await auth.auth.getUser(match[1]);
  if (error || !data?.user) throw new AppError('AUTH_REQUIRED', 'Phiên đăng nhập đã hết hạn. Hãy đăng nhập lại; lịch sử vẫn được lưu.', { status: 401 });
  return data.user.id;
}

export async function rpc(db, name, args) {
  const { data, error } = await db.rpc(name, args);
  if (error) throw databaseError(error);
  return data;
}

export function uuid(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new AppError('INVALID_INPUT', 'Mã cuộc trò chuyện hoặc lượt gửi không hợp lệ.');
  }
  return value;
}

export function readKeys(value) {
  if (!Array.isArray(value) || !value.length || value.length > 10 || value.some(key =>
    typeof key !== 'string' || !/^[A-Za-z0-9._-]{20,512}$/.test(key))) {
    throw new AppError('KEY_REQUIRED', 'Nhập API key Gemini hợp lệ trong menu Cài đặt (tối đa 10 key).');
  }
  return [...new Set(value)];
}
