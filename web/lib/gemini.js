import { MODEL, SYSTEM_PROMPT, TOKEN_LIMIT } from './constants.js';
import { AppError } from './errors.js';

const integer = value => Number.isSafeInteger(value) && value >= 0;

export function parseResponse(body) {
  const usage = body.usageMetadata;
  const output = usage?.candidatesTokenCount ?? 0;
  const thinking = usage?.thoughtsTokenCount ?? 0;
  if (!usage || ![usage.promptTokenCount, usage.totalTokenCount, output, thinking].every(integer) ||
      usage.totalTokenCount !== usage.promptTokenCount + output + thinking) {
    throw new AppError('USAGE_UNKNOWN', 'Gemini không trả usage đầy đủ. Đã khóa gửi thêm và giữ lịch sử.', { status: 502 });
  }
  if ((body.candidates?.length ?? 0) > 1) {
    throw new AppError('USAGE_UNKNOWN', 'Gemini trả nhiều câu trả lời, chưa xác nhận được ngân sách.', { status: 502 });
  }
  const candidate = body.candidates?.[0];
  const text = (candidate?.content?.parts || []).filter(part => !part.thought && typeof part.text === 'string')
    .map(part => part.text).join('');
  if (text && output === 0) {
    throw new AppError('USAGE_UNKNOWN', 'Gemini có văn bản nhưng thiếu số token đầu ra.', { status: 502 });
  }
  return { text, output, thinking, finish: candidate?.finishReason || 'BLOCKED', actualModel: body.modelVersion || null };
}

export class GeminiPool {
  constructor(keys, start = 0, { fetcher = fetch, deadline = Date.now() + 230_000 } = {}) {
    this.keys = keys;
    this.next = Number.isInteger(start) && start >= 0 && start < keys.length ? start : 0;
    this.fetcher = fetcher;
    this.deadline = deadline;
    this.cooldowns = [];
    this.keyIndex = null;
  }

  async call(index, method, payload) {
    const left = this.deadline - Date.now();
    if (left <= 0) throw new AppError('GEMINI_TIMEOUT', 'Đã hết thời gian chờ Gemini. Lịch sử vẫn được giữ.', { status: 504 });
    let response;
    try {
      response = await this.fetcher(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:${method}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.keys[index] },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(Math.min(left, method === 'countTokens' ? 15_000 : 200_000)),
        redirect: 'error', cache: 'no-store'
      });
    } catch (error) {
      const timeout = ['TimeoutError', 'AbortError'].includes(error?.name);
      throw new AppError(timeout ? 'GEMINI_TIMEOUT' : 'GEMINI_NETWORK', timeout ?
        'Gemini không phản hồi trong thời gian chờ. Lịch sử vẫn được giữ.' :
        'Mất kết nối khi gọi Gemini. Lịch sử vẫn được giữ.', { status: timeout ? 504 : 502 });
    }
    const body = await response.json().catch(() => null);
    if (response.status === 429) {
      const details = body?.error?.details;
      const delay = Array.isArray(details) ? details.find(item => item['@type']?.endsWith('/google.rpc.RetryInfo'))?.retryDelay : null;
      const parsed = typeof delay === 'string' && delay.endsWith('s') ? Number(delay.slice(0, -1)) : 60;
      throw new AppError('KEY_QUOTA', 'Key đang hết quota hoặc chạm giới hạn tốc độ.', {
        status: 429, rejected: true, retryAfter: Number.isFinite(parsed) ? Math.max(60, parsed) : 60
      });
    }
    if (!response.ok) {
      const rejected = [400, 401, 403, 404, 413, 422].includes(response.status);
      const message = response.status === 404 ? 'Không tìm thấy model Flash-Lite hoặc key chưa được cấp quyền dùng model.' :
        [401, 403].includes(response.status) ? 'Gemini từ chối API key. Hãy kiểm tra key và quyền của project.' :
        rejected ? `Gemini từ chối yêu cầu (HTTP ${response.status}). Kiểm tra key, model hoặc cấu hình.` :
          `Gemini gặp lỗi HTTP ${response.status}; chưa xác định được token đã dùng.`;
      throw new AppError(rejected ? 'GEMINI_REJECTED' : 'GEMINI_UNAVAILABLE', message,
        { status: rejected ? 400 : 502, rejected });
    }
    if (!body) throw new AppError('GEMINI_RESPONSE', 'Gemini trả phản hồi không hợp lệ.', { status: 502 });
    return body;
  }

  async rotate(method, payload) {
    for (let offset = 0; offset < this.keys.length; offset++) {
      const index = (this.next + offset) % this.keys.length;
      if (this.cooldowns.some(item => item.index === index)) continue;
      try {
        const body = await this.call(index, method, payload);
        this.next = index;
        return { body, index };
      } catch (error) {
        if (error.code !== 'KEY_QUOTA') throw error;
        this.cooldowns.push({ index, retryAfter: error.retryAfter });
      }
    }
    throw new AppError('ALL_KEYS_QUOTA', 'Tất cả key đều đang hết quota. Lượt chưa sinh câu trả lời được hoàn lại; hãy thử sau hoặc thêm key.',
      { status: 429, rejected: true });
  }

  async count(text) {
    const { body } = await this.rotate('countTokens', { contents: [{ role: 'user', parts: [{ text }] }] });
    if (!integer(body.totalTokens)) throw new AppError('COUNT_FAILED', 'Không đếm được input. Nội dung chưa được gửi tới AI.', { status: 502 });
    return body.totalTokens;
  }

  async generate(messages, remaining) {
    if (!Number.isInteger(remaining) || remaining < 1 || remaining > TOKEN_LIMIT) throw new Error('Invalid budget');
    const { body, index } = await this.rotate('generateContent', {
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: messages.filter(message => message.content).map(message => ({
        role: message.role === 'assistant' ? 'model' : 'user', parts: [{ text: message.content }]
      })),
      generationConfig: { candidateCount: 1, maxOutputTokens: remaining + 2048,
        responseModalities: ['TEXT'], thinkingConfig: { includeThoughts: false, thinkingLevel: 'MINIMAL' } }
    });
    // Any error after generation is ambiguous and must not rotate/regenerate.
    const result = parseResponse(body);
    this.keyIndex = index;
    this.next = (index + 1) % this.keys.length;
    if (result.output <= remaining) return result;
    try {
      const chars = Array.from(result.text);
      let low = 0, high = chars.length, kept = '', tokens = 0;
      while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        const prefix = chars.slice(0, middle).join('');
        const countBody = prefix ? await this.call(index, 'countTokens', { contents: [{ role: 'user', parts: [{ text: prefix }] }] }) : { totalTokens: 0 };
        if (!integer(countBody.totalTokens)) throw new Error('Invalid prefix usage');
        if (countBody.totalTokens <= remaining) {
          kept = prefix; tokens = countBody.totalTokens; low = middle + 1;
        } else high = middle - 1;
      }
      return { ...result, text: kept, output: tokens, finish: 'LOCAL_TOKEN_LIMIT' };
    } catch {
      throw new AppError('OUTPUT_UNCONFIRMED', 'AI đã trả lời nhưng chưa xác nhận được phần output trong hạn mức. Đã giữ lịch sử và khóa gửi thêm.', { status: 502 });
    }
  }

  metadata() { return { nextKey: this.next, keyIndex: this.keyIndex, cooldowns: this.cooldowns }; }
}
