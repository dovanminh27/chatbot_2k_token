// Local UI fixture only. Never used by the production app or deployed as an API.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
const db = new PGlite();
await db.exec(`create schema auth; create table auth.users(id uuid primary key);
  create role anon; create role authenticated; create role service_role bypassrls;
  create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;`);
await db.exec(await readFile(new URL('../supabase/schema.sql', import.meta.url), 'utf8'));
const profiles = new Map(), tokens = new Map();
const email = 'demo@example.com', password = 'Preview-Only-123!';
profiles.set(email, { id: randomUUID(), email, password });
await db.query('insert into auth.users values($1)', [profiles.get(email).id]);
async function rpc(name, body) {
  if (!/^olpai_(create|open|claim|input|finish|fail|delete|recover)$/.test(name) ||
      Object.keys(body).some(key => !/^p_[a-z_]+$/.test(key))) throw new Error('Unsupported fixture RPC');
  const args = Object.entries(body);
  const result = await db.query(`select public.${name}(${args.map(([key], i) => `${key} => $${i + 1}`).join(',')}) as result`, args.map(([, value]) => value));
  return result.rows[0].result;
}
for (const [question, answer, input, output] of [
  ['Giải thích validation và data leakage', 'Hãy chia dữ liệu trước khi fit scaler. Chỉ fit trên train; dùng cùng scaler để transform validation và test.', 28, 35],
  ['Viết hàm early stopping cho vòng lặp PyTorch', '```python\nbest_loss = float("inf")\npatience, bad_epochs = 5, 0\nfor epoch in range(epochs):\n    train_one_epoch(model, train_loader)\n    val_loss = evaluate(model, val_loader)\n    if val_loss < best_loss:\n        best_loss, bad_epochs = val_loss, 0\n        torch.save(model.state_dict(), "best.pt")\n    else:\n        bad_epochs += 1\n    if bad_epochs >= patience:\n        break\n```\n\nLưu checkpoint tốt nhất và nạp lại trước khi dự đoán.', 45, 156]
]) {
  const user = profiles.get(email).id;
  const id = await rpc('olpai_create', { p_user: user }), request = randomUUID();
  await rpc('olpai_claim', { p_user: user, p_session: id, p_request: request });
  await rpc('olpai_input', { p_user: user, p_session: id, p_request: request, p_text: question, p_count: input });
  await rpc('olpai_finish', { p_user: user, p_session: id, p_request: request, p_text: answer, p_output: output, p_thinking: 0, p_finish: 'STOP', p_model: 'gemini-3.5-flash-lite' });
}
function session(profile) {
  const now = Math.floor(Date.now() / 1000);
  const user = { id: profile.id, email: profile.email, aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() };
  const base = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const access_token = `${base({ alg: 'HS256', typ: 'JWT' })}.${base({ sub: profile.id, aud: 'authenticated', role: 'authenticated', exp: now + 3600, iat: now })}.previewOnlySignature`;
  tokens.set(access_token, user);
  return { access_token, refresh_token: randomUUID(), expires_in: 3600, expires_at: now + 3600, token_type: 'bearer', user };
}
const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', 'http://127.0.0.1:3000');
  res.setHeader('Access-Control-Allow-Headers', 'authorization,apikey,content-type,x-client-info,x-supabase-api-version');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Content-Type', 'application/json');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  const send = (status, value) => { res.writeHead(status); res.end(JSON.stringify(value)); };
  try {
    const url = new URL(req.url, 'http://localhost');
    let chunks = ''; for await (const part of req) chunks += part;
    const body = chunks ? JSON.parse(chunks) : {};
    if (url.pathname === '/auth/v1/token') {
      const profile = profiles.get(body.email);
      if (!profile || profile.password !== body.password) return send(400, { code: 'invalid_credentials', msg: 'Invalid credentials' });
      return send(200, session(profile));
    }
    if (url.pathname === '/auth/v1/signup') {
      if (profiles.has(body.email)) return send(400, { code: 'user_already_exists', msg: 'Already exists' });
      const profile = { id: randomUUID(), email: body.email, password: body.password }; profiles.set(body.email, profile);
      await db.query('insert into auth.users values($1)', [profile.id]); return send(200, session(profile));
    }
    if (url.pathname === '/auth/v1/user') {
      const user = tokens.get(req.headers.authorization?.replace('Bearer ', ''));
      return send(user ? 200 : 401, user || { code: 'bad_jwt', msg: 'Expired session' });
    }
    if (url.pathname === '/auth/v1/logout') return send(200, {});
    if (req.headers.apikey !== 'preview-service-only') return send(403, { message: 'Fixture server key required' });
    if (url.pathname.startsWith('/rest/v1/rpc/')) return send(200, await rpc(url.pathname.split('/').pop(), body));
    if (url.pathname === '/rest/v1/olpai_sessions') {
      const owner = url.searchParams.get('user_id')?.replace('eq.', '');
      const result = await db.query('select id,title,status,used_tokens,updated_at from public.olpai_sessions where user_id=$1 order by updated_at desc,id limit 200 offset $2', [owner, Number(url.searchParams.get('offset') || 0)]);
      return send(200, result.rows);
    }
    return send(404, {});
  } catch (error) { return send(400, { message: error.message }); }
});
server.listen(54329, '127.0.0.1', () => console.log('Local UI fixture ready on 127.0.0.1:54329 (demo@example.com / Preview-Only-123!)'));
process.on('SIGTERM', () => server.close(async () => { await db.close(); process.exit(0); }));
