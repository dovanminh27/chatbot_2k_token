import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from olpai.exporting import export_conversations
from olpai.models import ChatError, DEFAULT_MODEL, Generated
from olpai.service import ChatService
from olpai.storage import Store


class ExportTests(unittest.TestCase):
    def setUp(self):
        self.tmp = TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = Store(Path(self.tmp.name) / "chat.sqlite3")

    def conversation(self, text="Tiếng Việt 🙂\n    print('xin chào')\n"):
        session_id = self.store.create_session(DEFAULT_MODEL)
        class Gateway:
            def count_text(self, model, content):
                return 20
            def generate(self, model, history, remaining):
                return Generated("```python\nprint('chào 🧠')\n```", 30, 100, "STOP", "actual-model")
        ChatService(self.store, Gateway()).send_turn(session_id, text)
        return session_id

    def test_exports_only_selected_conversations_with_original_text(self):
        first = self.conversation()
        second = self.conversation("Second chat")
        third = self.conversation("Not selected")
        before = [self.store.get_session(sid) for sid in (first, second, third)]
        data = export_conversations(self.store, [second, first])
        payload = json.loads(data)
        self.assertEqual([chat["id"] for chat in payload["conversations"]], [second, first])
        self.assertEqual(payload["token_budget"], "input_output")
        self.assertEqual(payload["token_limit"], 2000)
        conversation = payload["conversations"][1]
        self.assertEqual(conversation["messages"][0]["content"], "Tiếng Việt 🙂\n    print('xin chào')\n")
        self.assertEqual(conversation["messages"][1]["content"], "```python\nprint('chào 🧠')\n```")
        self.assertEqual([message["role"] for message in conversation["messages"]], ["user", "assistant"])
        self.assertEqual(conversation["used_tokens"], 50)
        self.assertEqual(conversation["thinking_tokens"], 100)
        self.assertIn("Tiếng Việt".encode(), data)
        self.assertNotIn(b"Not selected", data)
        self.assertEqual(before, [self.store.get_session(sid) for sid in (first, second, third)])

    def test_private_config_and_internal_fields_are_not_exported(self):
        session_id = self.conversation()
        secret = "PRIVATE-CONFIG-KEY-SENTINEL"
        (Path(self.tmp.name) / "secrets.toml").write_text(secret)
        with self.store.connection(write=True) as db:
            db.execute("UPDATE sessions SET lock_reason=? WHERE id=?", (secret, session_id))
        data = export_conversations(self.store, [session_id])
        self.assertNotIn(secret.encode(), data)
        self.assertNotIn(b"lock_reason", data)
        self.assertNotIn(b"turn_id", data)
        self.assertNotIn(b"workspace", data)

    def test_other_workspace_cannot_be_exported(self):
        other = Store(Path(self.tmp.name) / "other-workspace.sqlite3")
        foreign_id = other.create_session(DEFAULT_MODEL)
        with self.assertRaises(ChatError):
            export_conversations(self.store, [foreign_id])

    def test_empty_selection_is_rejected_and_empty_chat_is_valid(self):
        with self.assertRaises(ChatError):
            export_conversations(self.store, [])
        session_id = self.store.create_session(DEFAULT_MODEL)
        payload = json.loads(export_conversations(self.store, [session_id, session_id]))
        self.assertEqual(len(payload["conversations"]), 1)
        self.assertEqual(payload["conversations"][0]["messages"], [])


if __name__ == "__main__":
    unittest.main()
