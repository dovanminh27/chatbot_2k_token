import math
import logging

import httpx

try:
    import httpx2
except ImportError:
    httpx2 = None

from google import genai
from google.genai import errors, types

from .models import (
    API_TIMEOUT_MS, TOKEN_LIMIT, THINKING_HEADROOM, CountingFailed, DefinitelyRejected,
    Generated, QuotaExceeded, UnknownUsage,
)
from .prompts import EXAM_SYSTEM_PROMPT

logger = logging.getLogger(__name__)
transports = [httpx] + ([httpx2] if httpx2 is not None else [])
CONNECT_FAILURES = tuple(cls for transport in transports
                         for cls in (transport.ConnectError, transport.ConnectTimeout, transport.PoolTimeout))
TIMEOUT_FAILURES = (TimeoutError,) + tuple(transport.TimeoutException for transport in transports)


def log_failure(category, exc):
    # Provider exception strings/tracebacks may contain URLs, keys or request
    # text. Log only the exception class and numeric HTTP status.
    status = getattr(exc, "code", None)
    logger.warning("Gemini failure: category=%s exception=%s http=%s",
                   category, type(exc).__name__, status if type(status) is int else "none")


def enum_name(value) -> str:
    return str(getattr(value, "value", value) or "UNKNOWN")


def quota_error(exc) -> QuotaExceeded:
    delay = 60.0
    body = getattr(exc, "details", None)
    if isinstance(body, dict):
        error = body.get("error", {})
        details = error.get("details", []) if isinstance(error, dict) else []
        for detail in details if isinstance(details, list) else []:
            if not isinstance(detail, dict) or not str(detail.get("@type", "")).endswith("/google.rpc.RetryInfo"):
                continue
            value = detail.get("retryDelay", "")
            try:
                seconds = float(value[:-1]) if isinstance(value, str) and value.endswith("s") else 0
                if math.isfinite(seconds):
                    delay = max(delay, seconds)
            except ValueError:
                pass
    return QuotaExceeded("Gemini báo hết quota hoặc giới hạn tốc độ (HTTP 429).", delay)


class GeminiGateway:
    def __init__(self, api_key: str):
        # One network attempt, including the original request. Never regenerate
        # silently: a retry could spend an unknown amount of the session budget.
        self.client = genai.Client(
            api_key=api_key,
            http_options=types.HttpOptions(
                timeout=API_TIMEOUT_MS,
                retry_options=types.HttpRetryOptions(attempts=1),
            ),
        )

    def count_text(self, model: str, text: str) -> int:
        try:
            count = self.client.models.count_tokens(model=model, contents=text).total_tokens
        except errors.ClientError as exc:
            if exc.code == 429:
                raise quota_error(exc) from None
            raise CountingFailed(
                "Không đếm được token. Kiểm tra API key, kết nối hoặc quota rồi gửi lại."
            ) from None
        except Exception:
            # Don't expose provider exceptions: they can include request data.
            raise CountingFailed(
                "Không đếm được token. Kiểm tra API key, kết nối hoặc quota rồi gửi lại."
            ) from None
        if type(count) is not int or count < 0:
            raise CountingFailed("API không trả số token hợp lệ; chưa gửi tin nhắn.")
        return count

    def generate(self, model: str, history: list[dict], remaining: int) -> Generated:
        if not 1 <= remaining <= TOKEN_LIMIT:
            raise ValueError("Invalid visible output budget")
        contents = [
            types.Content(
                role="model" if message["role"] == "assistant" else "user",
                parts=[types.Part(text=message["content"])],
            )
            for message in history if message["content"]
        ]
        try:
            response = self.client.models.generate_content(
                model=model,
                contents=contents,
                config=types.GenerateContentConfig(
                    system_instruction=EXAM_SYSTEM_PROMPT,
                    candidate_count=1,
                    max_output_tokens=remaining + THINKING_HEADROOM,
                    response_modalities=["TEXT"],
                    thinking_config=types.ThinkingConfig(
                        include_thoughts=False,
                        thinking_level=types.ThinkingLevel.MINIMAL,
                    ),
                    automatic_function_calling=types.AutomaticFunctionCallingConfig(disable=True),
                    automatic_continuation=False,
                ),
            )
        except errors.ClientError as exc:
            # 408/499 and every unrecognized failure are ambiguous. Only explicit
            # validation/auth/quota rejections are safe to roll back.
            if exc.code == 429:
                raise quota_error(exc) from None
            if exc.code in {400, 401, 403, 404, 413, 422}:
                raise DefinitelyRejected(
                    f"Gemini từ chối yêu cầu (HTTP {exc.code}). "
                    "Lượt này đã được hoàn tác; kiểm tra API key, model hoặc quota."
                ) from None
            log_failure("http_client", exc)
            raise UnknownUsage(
                f"Gemini trả HTTP {exc.code}; không xác định được token đã tiêu. Session đã bị khóa."
            ) from None
        except errors.ServerError as exc:
            log_failure("http_server", exc)
            raise UnknownUsage(
                f"Gemini trả lỗi máy chủ HTTP {exc.code}. "
                "Không xác định được token đã tiêu; session đã bị khóa."
            ) from None
        except CONNECT_FAILURES as exc:
            log_failure("connection_before_send", exc)
            raise DefinitelyRejected(
                "Không thiết lập được kết nối tới Gemini; yêu cầu chưa được gửi. "
                "Lượt này đã được hoàn tác, bạn có thể kiểm tra mạng rồi gửi lại."
            ) from None
        except TIMEOUT_FAILURES as exc:
            log_failure("timeout", exc)
            raise UnknownUsage(
                f"Hết thời gian chờ Gemini (mức chờ {API_TIMEOUT_MS // 1000} giây; "
                f"{type(exc).__name__}). Không xác định được token đã tiêu; session đã bị khóa."
            ) from None
        except Exception as exc:
            log_failure("sdk_or_transport", exc)
            raise UnknownUsage(
                f"Lỗi khi nhận phản hồi Gemini ({type(exc).__name__}). "
                "Không xác định được token đã tiêu; session đã bị khóa."
            ) from None
        result = self.parse_response(response)
        try:
            return self.limit_visible_output(model, result, remaining)
        except (CountingFailed, QuotaExceeded):
            # Generation already succeeded. A failed clipping count must never
            # look like a rejection that permits regenerating on another key.
            raise UnknownUsage(
                "Không xác nhận được phần đầu ra trong hạn mức sau khi AI đã trả lời; session đã bị khóa."
            ) from None

    def limit_visible_output(self, model: str, result: Generated, remaining: int) -> Generated:
        if result.output_tokens <= remaining:
            return result
        # Gemini does not return token IDs. Count Unicode-safe text prefixes
        # with the actual model; retain only a prefix verified to fit. BPE token
        # counts need not be monotonic, so this promises a safe prefix rather
        # than claiming it is the longest possible prefix or always exactly N.
        low, high = 0, len(result.text)
        kept, kept_tokens = "", 0
        while low <= high:
            middle = (low + high) // 2
            prefix = result.text[:middle]
            count = self.count_text(model, prefix) if prefix else 0
            if count <= remaining:
                kept, kept_tokens = prefix, count
                low = middle + 1
            else:
                high = middle - 1
        return Generated(
            kept, kept_tokens, result.thinking_tokens, "LOCAL_TOKEN_LIMIT", result.actual_model,
        )

    @staticmethod
    def parse_response(response) -> Generated:
        usage = response.usage_metadata
        if usage is None:
            raise UnknownUsage("API thiếu usage metadata; session đã bị khóa.")
        prompt = usage.prompt_token_count
        total = usage.total_token_count
        output = usage.candidates_token_count if usage.candidates_token_count is not None else 0
        thinking = usage.thoughts_token_count if usage.thoughts_token_count is not None else 0
        if (any(type(n) is not int or n < 0 for n in (prompt, total, output, thinking))
                or total != prompt + output + thinking):
            raise UnknownUsage("Usage metadata không đầy đủ hoặc không nhất quán; session đã bị khóa.")
        candidates = response.candidates or []
        if len(candidates) > 1:
            raise UnknownUsage("API trả nhiều hơn một câu trả lời; session đã bị khóa.")
        candidate = candidates[0] if candidates else None
        text = ""
        if candidate and candidate.content:
            # Thought summaries, signatures, function calls and binary parts are
            # never displayed, persisted or included in subsequent context.
            text = "".join(
                part.text for part in candidate.content.parts or []
                if part.text is not None and not part.thought
            )
        if text and output == 0:
            raise UnknownUsage("API thiếu số token cho câu trả lời; session đã bị khóa.")
        finish = enum_name(candidate.finish_reason) if candidate else "BLOCKED"
        return Generated(text, output, thinking, finish, response.model_version)
