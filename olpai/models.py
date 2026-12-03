from dataclasses import dataclass

TOKEN_LIMIT = 2000
# Provider limits include thinking; reserve separate headroom, then enforce the
# visible answer budget before anything is persisted or displayed.
THINKING_HEADROOM = 2048
DEFAULT_MODEL = "gemini-3.5-flash-lite"
API_TIMEOUT_MS = 300_000


class ChatError(Exception):
    """An error whose message is safe to display to the user."""


class BudgetExceeded(ChatError):
    pass


class SessionUnavailable(ChatError):
    pass


class DefinitelyRejected(ChatError):
    """The provider explicitly rejected the request before generation."""


class QuotaExceeded(DefinitelyRejected):
    def __init__(self, message: str, retry_after: float = 60):
        super().__init__(message)
        self.retry_after = retry_after


class UnknownUsage(ChatError):
    """Generation may have happened, but its usage cannot be established."""


class CountingFailed(ChatError):
    pass


@dataclass(frozen=True)
class Generated:
    text: str
    output_tokens: int
    thinking_tokens: int
    finish_reason: str
    actual_model: str | None = None


@dataclass(frozen=True)
class TurnResult:
    request_id: str
    text: str
    finish_reason: str
    exhausted: bool
