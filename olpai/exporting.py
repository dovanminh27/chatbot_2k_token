"""Export selected conversations from the current store, with no app secrets."""
from datetime import datetime, timezone
import json

from .models import ChatError, TOKEN_LIMIT
from .storage import Store


def export_conversations(store: Store, session_ids: list[str]) -> bytes:
    if not session_ids or any(not isinstance(value, str) for value in session_ids):
        raise ChatError("Chọn ít nhất một cuộc trò chuyện để xuất.")
    selected = list(dict.fromkeys(session_ids))
    conversations = []
    # One read transaction keeps counters and messages in the same snapshot,
    # even if another tab finishes a turn during the export.
    with store.connection() as db:
        db.execute("BEGIN")
        for session_id in selected:
            session = db.execute(
                "SELECT id,title,model,actual_model,status,input_tokens,output_tokens,"
                "thinking_tokens,used_tokens,created_at,updated_at FROM sessions WHERE id=?",
                (session_id,),
            ).fetchone()
            if session is None:
                raise ChatError("Cuộc trò chuyện đã chọn không có trong lịch sử của bạn.")
            conversation = dict(session)
            conversation["messages"] = [dict(row) for row in db.execute(
                "SELECT role,content,token_count,thinking_tokens,finish_reason,created_at "
                "FROM messages WHERE session_id=? ORDER BY id", (session_id,),
            )]
            conversations.append(conversation)
    payload = {
        "schema_version": 1,
        "exported_at": datetime.now(timezone.utc).isoformat(),
        "token_limit": TOKEN_LIMIT,
        "token_budget": "input_output",
        "conversations": conversations,
    }
    return json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
