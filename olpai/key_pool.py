"""Per-browser round robin; fail over only on explicit pre-generation 429s."""
import math
from threading import RLock
from time import monotonic

from .gemini import GeminiGateway
from .models import ChatError, QuotaExceeded


class KeyPool:
    def __init__(self, api_keys, *, factory=GeminiGateway, clock=monotonic):
        self._keys = tuple(dict.fromkeys(key.strip() for key in api_keys if key.strip()))
        if not self._keys:
            raise ChatError("Hãy nhập ít nhất một API key.")
        self._factory, self._clock = factory, clock
        self._clients = {}
        self._cooldowns = {}
        self._next = 0
        self.last_key = None
        self._lock = RLock()
        self._closed = False

    def _call(self, operation, *args):
        with self._lock:
            if self._closed:
                raise ChatError("Danh sách API key đã thay đổi. Hãy gửi lại.")
            for offset in range(len(self._keys)):
                index = (self._next + offset) % len(self._keys)
                if self._cooldowns.get(index, 0) > self._clock():
                    continue
                if index not in self._clients:
                    self._clients[index] = self._factory(self._keys[index])
                try:
                    result = getattr(self._clients[index], operation)(*args)
                except QuotaExceeded as exc:
                    self._cooldowns[index] = self._clock() + max(60, exc.retry_after)
                    continue
                if operation == "generate":
                    self.last_key = index + 1
                    self._next = (index + 1) % len(self._keys)
                else:
                    self._next = index  # Count and generate use the same key.
                return result
            wait = min((seconds for _, seconds in self.statuses() if seconds > 0), default=1)
            raise QuotaExceeded(
                f"Tất cả {len(self._keys)} API key đang hết quota hoặc chờ giới hạn tốc độ. "
                f"Thử lại sau ít nhất {wait} giây hoặc thêm key khác. Lượt này chưa sinh câu trả lời.",
                wait,
            )

    def count_text(self, model, text):
        return self._call("count_text", model, text)

    def generate(self, model, history, remaining):
        return self._call("generate", model, history, remaining)

    def statuses(self):
        with self._lock:
            now = self._clock()
            return [(i + 1, max(0, math.ceil(self._cooldowns.get(i, 0) - now)))
                    for i in range(len(self._keys))]

    def close(self):
        with self._lock:
            self._closed = True
            for gateway in self._clients.values():
                gateway.client.close()
            self._clients.clear()
