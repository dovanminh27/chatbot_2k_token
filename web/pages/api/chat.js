import { AppError, databaseError } from '../../lib/errors.js';
import { GeminiPool } from '../../lib/gemini.js';
import { authenticate, clients, readKeys, rpc, uuid } from '../../lib/server.js';

export const config = { api: { bodyParser: { sizeLimit: '512kb' } }, maxDuration: 300 };

// Dependency injection keeps auth and transaction failure cases testable offline.
export function makeHandler({ getClients = clients, Pool = GeminiPool } = {}) {
  return async function handler(req, res) {
    const deadline = Date.now() + 230_000;
    res.setHeader('Cache-Control', 'no-store, private');
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return res.status(405).json({ code: 'METHOD_NOT_ALLOWED', message: 'Hãy dùng giao diện ứng dụng.' });
    }
    // Requests from the UI carry a Bearer token, never ambient cookies.
    if (req.headers.origin && req.headers.origin !== `https://${req.headers.host}` &&
        req.headers.origin !== `http://${req.headers.host}`) {
      return res.status(403).json({ code: 'ORIGIN_REJECTED', message: 'Nguồn gửi yêu cầu không hợp lệ.' });
    }
    let db, user, sessionId, requestId, claimed = false, generationStarted = false, pool;
    try {
      const connections = getClients(); db = connections.db;
      user = await authenticate(req, connections.auth);
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AppError('INVALID_INPUT', 'Nội dung gửi không hợp lệ.');
      if (body.action === 'list') {
        const offset = body.offset ?? 0;
        if (!Number.isSafeInteger(offset) || offset < 0) throw new AppError('INVALID_INPUT', 'Trang không hợp lệ.');
        const { data, error } = await db.from('olpai_sessions').select('id,title,status,used_tokens,updated_at')
          .eq('user_id', user).order('updated_at', { ascending: false }).order('id').range(offset, offset + 199);
        if (error) throw databaseError(error);
        return res.json({ sessions: data });
      }
      if (body.action === 'create') {
        return res.json({ id: await rpc(db, 'olpai_create', { p_user: user }) });
      }
      if (body.action === 'export') {
        if (!Array.isArray(body.ids) || !body.ids.length || body.ids.length > 200) throw new AppError('INVALID_INPUT', 'Chọn ít nhất một cuộc trò chuyện để xuất.');
        const conversations = [];
        for (const id of new Set(body.ids)) {
          const record = await rpc(db, 'olpai_open', { p_user: user, p_session: uuid(id) });
          conversations.push({ ...record.session, messages: record.messages });
        }
        return res.json({ schema_version: 1, exported_at: new Date().toISOString(), token_limit: 2000,
          token_budget: 'input_output', conversations });
      }
      sessionId = uuid(body.sessionId);
      const identity = { p_user: user, p_session: sessionId };
      if (body.action === 'open') return res.json(await rpc(db, 'olpai_open', identity));
      if (body.action === 'delete') {
        await rpc(db, 'olpai_delete', identity); return res.json({ deleted: true });
      }
      if (body.action !== 'send') throw new AppError('INVALID_INPUT', 'Thao tác không hợp lệ.');
      const keys = readKeys(body.keys);
      if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 100000) throw new AppError('INVALID_INPUT', 'Nhập text từ 1 đến 100.000 ký tự.');
      requestId = uuid(body.requestId);
      const turn = { ...identity, p_request: requestId };
      const state = await rpc(db, 'olpai_claim', turn);
      if (state === 'completed') return res.json({ ...await rpc(db, 'olpai_open', identity), replay: true });
      claimed = true;
      pool = new Pool(keys, body.nextKey, { deadline });
      const count = await pool.count(body.text);
      const remaining = await rpc(db, 'olpai_input', { ...turn, p_text: body.text, p_count: count });
      let result = { text: '', output: 0, thinking: 0, finish: 'INPUT_EXHAUSTED', actualModel: null };
      if (remaining > 0) {
        const record = await rpc(db, 'olpai_open', identity);
        generationStarted = true;
        result = await pool.generate(record.messages, remaining);
      }
      const finish = { ...turn, p_text: result.text, p_output: result.output,
        p_thinking: result.thinking, p_finish: result.finish, p_model: result.actualModel };
      // Retrying only the idempotent DB commit can recover a lost acknowledgement
      // without issuing a second generation request.
      try { await rpc(db, 'olpai_finish', finish); }
      catch { await rpc(db, 'olpai_finish', finish); }
      claimed = false;
      return res.json({ ...await rpc(db, 'olpai_open', identity), ...pool.metadata() });
    } catch (error) {
      const safe = error instanceof AppError ? error : new AppError('REQUEST_FAILED',
        'Không hoàn tất được yêu cầu. Bấm Làm mới để kiểm tra lịch sử; không tự gửi lại lượt chưa rõ kết quả.', { status: 503 });
      const rejected = !generationStarted || safe.rejected;
      let reconciled = !claimed;
      if (claimed) {
        try {
          await rpc(db, 'olpai_fail', { p_user: user, p_session: sessionId, p_request: requestId,
            p_rejected: rejected, p_reason: safe.message });
          reconciled = true;
        } catch { /* A stale pending turn locks on next access; never pretend rollback succeeded. */ }
      }
      return res.status(safe.status).json({ code: safe.code, message: safe.message,
        restoreDraft: rejected && reconciled, checkHistory: !rejected || !reconciled,
        ...(pool ? pool.metadata() : {}) });
    }
  };
}
export default makeHandler();
