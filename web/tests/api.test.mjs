import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../pages/api/chat.js';
import { AppError, databaseError } from '../lib/errors.js';

const user = '11111111-1111-4111-8111-111111111111';
const id = '22222222-2222-4222-8222-222222222222';
const requestId = '33333333-3333-4333-8333-333333333333';
function fixture({ rpcError, generationError, authError = false, remaining = 100, claim = 'reserved' } = {}) {
  const calls = [], generated = [];
  const db = { async rpc(name, args) {
    calls.push({ name, args });
    if (rpcError?.(name)) return { data: null, error: { message: 'database details must not leak' } };
    return { error: null, data: name === 'olpai_claim' ? claim : name === 'olpai_input' ? remaining :
      name === 'olpai_open' ? { session: { id, status: 'active' }, messages: [{ role: 'user', content: 'from database' }] } : null };
  } };
  const getClients = () => ({ db, auth: { auth: { getUser: async token => ({
    data: { user: !authError && token === 'good-token' ? { id: user } : null }, error: authError
  }) } } });
  class Pool {
    async count() { return 5; }
    async generate(history, budget) {
      generated.push({ history, budget });
      if (generationError) throw generationError;
      return { text: 'OK', output: 2, thinking: 1, finish: 'STOP', actualModel: 'gemini-3.5-flash-lite' };
    }
    metadata() { return { nextKey: 0, keyIndex: 0, cooldowns: [] }; }
  }
  const handler = makeHandler({ getClients, Pool });
  return { calls, generated, async invoke(body = {}, headers = {}) {
    const result = { status: 200, headers: {} };
    const res = { setHeader(key, value) { result.headers[key] = value; },
      status(value) { result.status = value; return this; }, json(value) { result.body = value; return this; } };
    await handler({ method: 'POST', headers: { authorization: 'Bearer good-token', host: 'localhost:3000', ...headers }, body }, res);
    return result;
  } };
}
const send = { action: 'send', sessionId: id, requestId, text: 'hello', keys: ['fake-key-A-12345678901234567890'] };

test('missing schema and database capacity failures provide safe actionable messages', () => {
  assert.equal(databaseError({ code: 'PGRST202', message: 'private' }).code, 'SCHEMA_REQUIRED');
  assert.equal(databaseError({ code: '53100', message: 'private' }).code, 'STORAGE_LIMIT');
  assert.ok(!databaseError({ code: '53100', message: 'private' }).message.includes('private'));
});

test('API validates actual bearer user and rejects cross-origin before using service credentials', async () => {
  const f = fixture();
  assert.equal((await f.invoke(send, { authorization: 'Bearer bad-token' })).status, 401);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.invoke(send, { origin: 'https://evil.example' })).status, 403);
  assert.equal(f.calls.length, 0);
});

test('forged user, history, budget, model and thinking from client are ignored', async () => {
  const f = fixture();
  const response = await f.invoke({ ...send, userId: id, history: ['forged'], remaining: 999999, thinking: 'HIGH', model: 'other' });
  assert.equal(response.status, 200);
  assert.equal(f.calls.find(call => call.name === 'olpai_claim').args.p_user, user);
  assert.deepEqual(f.generated[0], { history: [{ role: 'user', content: 'from database' }], budget: 100 });
  assert.ok(!JSON.stringify(response.body).includes(send.keys[0]));
});

test('input consuming exact remaining budget does not generate', async () => {
  const f = fixture({ remaining: 0 });
  const response = await f.invoke(send);
  assert.equal(response.status, 200);
  assert.equal(f.generated.length, 0);
  assert.equal(f.calls.find(call => call.name === 'olpai_finish').args.p_finish, 'INPUT_EXHAUSTED');
});

test('replay returns stored history without count or generation', async () => {
  const f = fixture({ claim: 'completed' });
  assert.equal((await f.invoke(send)).body.replay, true);
  assert.equal(f.generated.length, 0);
  assert.equal(f.calls.some(call => call.name === 'olpai_input'), false);
});

test('all-quota rejection rolls back and restores draft; ambiguous failure locks', async () => {
  for (const rejected of [true, false]) {
    const f = fixture({ generationError: new AppError('FAILED', 'safe reason', { rejected, status: 502 }) });
    const response = await f.invoke(send);
    assert.equal(f.calls.find(call => call.name === 'olpai_fail').args.p_rejected, rejected);
    assert.equal(response.body.restoreDraft, rejected);
    assert.equal(response.body.checkHistory, !rejected);
    assert.equal(f.generated.length, 1);
  }
});

test('lost DB commit acknowledgement retries only commit and never regeneration', async () => {
  let finishes = 0;
  const f = fixture({ rpcError: name => name === 'olpai_finish' && ++finishes === 1 });
  assert.equal((await f.invoke(send)).status, 200);
  assert.equal(f.generated.length, 1);
  assert.equal(finishes, 2);
});

test('unavailable DB never reports successful rollback or leaks internal details', async () => {
  const f = fixture({ rpcError: name => ['olpai_finish', 'olpai_fail'].includes(name) });
  const response = await f.invoke(send);
  assert.equal(response.status, 503);
  assert.equal(response.body.checkHistory, true);
  assert.equal(response.body.restoreDraft, false);
  assert.ok(!JSON.stringify(response.body).includes('database details'));
});
