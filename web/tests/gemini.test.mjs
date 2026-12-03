import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GeminiPool, parseResponse } from '../lib/gemini.js';
import { MODEL, SYSTEM_PROMPT } from '../lib/constants.js';
import { readKeys } from '../lib/server.js';

function response(text = 'OK', output = 2, thinking = 0) {
  return { candidates: [{ content: { parts: [{ text: 'hidden', thought: true }, { text }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: output, thoughtsTokenCount: thinking, totalTokenCount: 10 + output + thinking },
    modelVersion: MODEL };
}
const ok = body => new Response(JSON.stringify(body), { status: 200 });

test('server fixes model, system prompt, MINIMAL thinking; counts only new text', async () => {
  const requests = [];
  const pool = new GeminiPool(['key-A', 'key-B'], 0, { fetcher: async (url, options) => {
    requests.push({ url, options, body: JSON.parse(options.body) });
    return ok(url.endsWith(':countTokens') ? { totalTokens: 12 } : response());
  } });
  assert.equal(await pool.count('Tiếng Việt 🙂\n    code'), 12);
  assert.equal((await pool.generate([{ role: 'user', content: 'hello' }], 1988)).text, 'OK');
  assert.equal(requests[0].body.systemInstruction, undefined);
  const request = requests[1];
  assert.match(request.url, /gemini-3\.5-flash-lite:generateContent$/);
  assert.equal(request.body.systemInstruction.parts[0].text, SYSTEM_PROMPT);
  assert.equal(request.body.generationConfig.thinkingConfig.thinkingLevel, 'MINIMAL');
  assert.equal(request.body.generationConfig.maxOutputTokens, 1988 + 2048);
  assert.equal(request.body.tools, undefined);
  assert.equal(pool.metadata().nextKey, 1);
});

test('explicit 429 moves to next key, same content, bounded attempts when all exhausted', async () => {
  const requests = [];
  const pool = new GeminiPool(['key-A', 'key-B'], 0, { fetcher: async (_url, options) => {
    requests.push(options);
    return options.headers['x-goog-api-key'] === 'key-A' ? new Response('{}', { status: 429 }) : ok(response());
  } });
  await pool.generate([{ role: 'user', content: 'hello' }], 100);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].body, requests[1].body);
  assert.equal(pool.metadata().keyIndex, 1);
  assert.equal(pool.metadata().cooldowns[0].index, 0);
  let calls = 0;
  const exhausted = new GeminiPool(['a', 'b'], 0, { fetcher: async () => { calls++; return new Response('{}', { status: 429 }); } });
  await assert.rejects(exhausted.generate([{ role: 'user', content: 'hello' }], 100), error => error.code === 'ALL_KEYS_QUOTA' && error.rejected);
  assert.equal(calls, 2);
});

test('timeout and server errors never retry or expose provider key/message', async () => {
  for (const type of ['timeout', '503', '403']) {
    let calls = 0;
    const pool = new GeminiPool(['private-A', 'private-B'], 0, { fetcher: async () => {
      calls++;
      if (type === 'timeout') throw new DOMException('private-A', 'TimeoutError');
      return new Response(JSON.stringify({ error: { message: 'private-A' } }), { status: Number(type) });
    } });
    await assert.rejects(pool.generate([{ role: 'user', content: 'x' }], 100), error => {
      assert.ok(!error.message.includes('private-A'));
      assert.equal(error.rejected, type === '403');
      return true;
    });
    assert.equal(calls, 1);
  }
});

test('overflow clips only a verified Unicode prefix; failure after generation cannot fail over', async () => {
  let generated = 0;
  const pool = new GeminiPool(['A', 'B'], 0, { fetcher: async (url, options) => {
    if (url.endsWith(':generateContent')) { generated++; return ok(response('Việt🙂\n```python\nprint(1)', 30, 5)); }
    return ok({ totalTokens: Array.from(JSON.parse(options.body).contents[0].parts[0].text).length });
  } });
  const result = await pool.generate([{ role: 'user', content: 'x' }], 5);
  assert.equal(result.text, 'Việt🙂'); assert.equal(result.output, 5); assert.equal(result.thinking, 5);
  assert.equal(generated, 1);
  let failureCalls = 0;
  const failed = new GeminiPool(['A', 'B'], 0, { fetcher: async url => {
    failureCalls++; return url.endsWith(':generateContent') ? ok(response('long', 20)) : new Response('{}', { status: 429 });
  } });
  await assert.rejects(failed.generate([{ role: 'user', content: 'x' }], 1), error => error.code === 'OUTPUT_UNCONFIRMED' && !error.rejected);
  assert.equal(failureCalls, 2);
});

test('missing or inconsistent usage is never estimated; huge thinking alone is allowed', () => {
  assert.throws(() => parseResponse({}), error => error.code === 'USAGE_UNKNOWN');
  const bad = response(); bad.usageMetadata.totalTokenCount++;
  assert.throws(() => parseResponse(bad), error => error.code === 'USAGE_UNKNOWN');
  assert.equal(parseResponse(response('', 0, 5000)).thinking, 5000);
  assert.throws(() => readKeys(['bad key\nheader']), /API key/);
  assert.throws(() => readKeys([]), /API key/);
});
