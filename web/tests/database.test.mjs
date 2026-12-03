import { before, after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';

let db;
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
async function run(name, values) {
  const { rows } = await db.query(`select public.${name}(${values.map((_, i) => `$${i + 1}`).join(',')}) as result`, values);
  return rows[0].result;
}
async function start(text = 'hello', count = 5) {
  const id = await run('olpai_create', [A]), request = randomUUID();
  await run('olpai_claim', [A, id, request]);
  await run('olpai_input', [A, id, request, text, count]);
  return { id, request };
}
before(async () => {
  db = new PGlite();
  await db.exec(`create schema auth; create table auth.users(id uuid primary key);
    create role anon; create role authenticated; create role service_role bypassrls;
    create function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('request.jwt.claim.sub', true),'')::uuid $$;
    grant usage on schema auth to authenticated;
    grant execute on function auth.uid() to authenticated;`);
  await db.exec(await readFile(new URL('../supabase/schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  await db.exec('reset role; truncate auth.users cascade;');
  await db.query('insert into auth.users values ($1),($2)', [A, B]);
});
after(async () => { await db.close(); });

test('an account with 200 sessions can create another', async () => {
  await db.query('insert into public.olpai_sessions(user_id) select $1 from generate_series(1,200)', [A]);
  assert.ok(await run('olpai_create', [A]));
});

test('real PostgreSQL RLS isolates users and denies forged writes and RPC calls', async () => {
  const a = await run('olpai_create', [A]), b = await run('olpai_create', [B]);
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [A]);
  await db.exec('set role authenticated');
  const { rows } = await db.query('select id from public.olpai_sessions');
  assert.deepEqual(rows.map(row => row.id), [a]);
  await assert.rejects(db.query('update public.olpai_sessions set input_tokens=0 where id=$1', [a]), /permission denied/);
  await assert.rejects(run('olpai_create', [B]), /permission denied/);
  await assert.rejects(run('olpai_open', [A, b]), /permission denied/);
  await db.exec('reset role');
  await assert.rejects(run('olpai_open', [A, b]), /CHAT_NOT_FOUND/);
});

test('1999 + one output exhausts, thinking is excluded, repeated completion is idempotent', async () => {
  const { id, request } = await start('input', 1999);
  await run('olpai_finish', [A, id, request, 'x', 1, 5000, 'MAX_TOKENS', 'gemini-3.5-flash-lite']);
  await run('olpai_finish', [A, id, request, 'x', 1, 5000, 'MAX_TOKENS', 'gemini-3.5-flash-lite']);
  const record = await run('olpai_open', [A, id]);
  assert.equal(record.session.used_tokens, 2000);
  assert.equal(record.session.thinking_tokens, 5000);
  assert.equal(record.session.status, 'exhausted');
  assert.equal(record.messages.length, 2);
  assert.equal(await run('olpai_claim', [A, id, request]), 'completed');
  await assert.rejects(run('olpai_claim', [A, id, randomUUID()]), /CHAT_EXHAUSTED/);
});

test('2000 input can finish with no AI output; 2001 input rolls back without spending', async () => {
  const { id, request } = await start('input', 2000);
  await run('olpai_finish', [A, id, request, '', 0, 0, 'INPUT_EXHAUSTED', null]);
  assert.equal((await run('olpai_open', [A, id])).session.status, 'exhausted');
  const other = await run('olpai_create', [A]), turn = randomUUID();
  await run('olpai_claim', [A, other, turn]);
  await assert.rejects(run('olpai_input', [A, other, turn, 'too long', 2001]), /INPUT_TOO_LONG/);
  await run('olpai_fail', [A, other, turn, true, 'too long']);
  const record = await run('olpai_open', [A, other]);
  assert.equal(record.session.used_tokens, 0);
  assert.equal(record.session.status, 'active');
  assert.deepEqual(record.messages, []);
});

test('quota rejection removes only failed turn; timeout locks and preserves older answer', async () => {
  const { id, request } = await start('Tiếng Việt 🙂\n```python\nprint(1)\n```', 20);
  await run('olpai_finish', [A, id, request, 'Đáp án', 5, 2, 'STOP', 'gemini-3.5-flash-lite']);
  const before = await run('olpai_open', [A, id]);
  const rejected = randomUUID();
  await run('olpai_claim', [A, id, rejected]);
  await run('olpai_input', [A, id, rejected, 'quota', 3]);
  await run('olpai_fail', [A, id, rejected, true, 'quota']);
  assert.deepEqual((await run('olpai_open', [A, id])).messages, before.messages);
  const failed = randomUUID();
  await run('olpai_claim', [A, id, failed]);
  await run('olpai_input', [A, id, failed, 'timeout', 3]);
  await run('olpai_fail', [A, id, failed, false, 'timeout']);
  const record = await run('olpai_open', [A, id]);
  assert.equal(record.session.used_tokens, 28);
  assert.equal(record.session.status, 'locked');
  assert.equal(record.messages.length, 3);
  assert.deepEqual(record.messages.slice(0, 2), before.messages);
});

test('concurrent claims accept exactly one request; output overflow is rejected', async () => {
  const id = await run('olpai_create', [A]);
  const first = randomUUID(), second = randomUUID();
  const results = await Promise.allSettled([run('olpai_claim', [A, id, first]), run('olpai_claim', [A, id, second])]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.match(results.find(result => result.status === 'rejected').reason.message, /CHAT_BUSY/);
  const successful = results[0].status === 'fulfilled' ? first : second;
  await run('olpai_input', [A, id, successful, 'hello', 1]);
  await assert.rejects(run('olpai_finish', [A, id, successful, 'overflow', 2000, 0, 'STOP', null]), /INVALID_RESULT/);
});

test('stale pending generation locks on access; stale count stage can be rolled back', async () => {
  const { id } = await start();
  await db.query("update public.olpai_sessions set started_at=now()-interval '7 minutes' where id=$1", [id]);
  assert.equal((await run('olpai_open', [A, id])).session.status, 'locked');
  const empty = await run('olpai_create', [A]), turn = randomUUID();
  await run('olpai_claim', [A, empty, turn]);
  await db.query("update public.olpai_sessions set started_at=now()-interval '7 minutes' where id=$1", [empty]);
  assert.equal((await run('olpai_open', [A, empty])).session.status, 'active');
});

test('own history can be deleted; other account cannot delete it', async () => {
  const { id, request } = await start();
  await run('olpai_finish', [A, id, request, 'OK', 2, 0, 'STOP', null]);
  await assert.rejects(run('olpai_delete', [B, id]), /CHAT_NOT_FOUND/);
  await run('olpai_delete', [A, id]);
  assert.equal((await db.query('select count(*)::int as n from public.olpai_messages')).rows[0].n, 0);
  await assert.rejects(run('olpai_open', [A, id]), /CHAT_NOT_FOUND/);
});
