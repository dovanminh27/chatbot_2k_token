import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

import streamlit as st
from streamlit.testing.v1 import AppTest

from olpai.models import DefinitelyRejected, Generated, QuotaExceeded, UnknownUsage
from olpai.storage import Store

APP = str(Path(__file__).resolve().parents[1] / "app.py")


class AppTests(unittest.TestCase):
    def setUp(self):
        self.tmp = TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.environment = patch.dict(os.environ, {
            "OLPAI_DATA_DIR": self.tmp.name,
            "GEMINI_API_KEY": "test-not-a-real-key",
            "OLPAI_PUBLIC_MODE": "false",
        })
        self.environment.start()
        self.addCleanup(self.environment.stop)
        self.count_patch = patch("olpai.gemini.GeminiGateway.count_text", side_effect=lambda model, text: len(text))
        self.generate_patch = patch("olpai.gemini.GeminiGateway.generate", return_value=Generated(
            "```python\nprint('xin chào')\n```", 10, 5, "STOP", "gemini-3.6-flash"
        ))
        self.counter = self.count_patch.start()
        self.generator = self.generate_patch.start()
        self.addCleanup(self.count_patch.stop)
        self.addCleanup(self.generate_patch.stop)
        self.addCleanup(st.cache_resource.clear)

    def app(self):
        return AppTest.from_file(APP, default_timeout=10).run()

    def test_start_and_send_then_new_chat(self):
        app = self.app()
        self.assertFalse(app.exception)
        self.assertFalse(app.chat_input[0].disabled)
        self.assertFalse(app.chat_input[0].proto.accept_file)
        self.assertFalse(app.chat_input[0].proto.accept_audio)
        session_id = app.radio[0].value
        app.chat_input[0].set_value("hello").run()
        self.assertFalse(app.exception)
        self.assertEqual(len(app.chat_message), 2)
        store = Store(Path(self.tmp.name) / "chat.sqlite3")
        self.assertEqual(store.get_session(session_id)["used_tokens"], 15)
        app.sidebar.button[0].click().run()
        self.assertFalse(app.exception)
        self.assertNotEqual(app.radio[0].value, session_id)
        self.assertEqual(len(app.chat_message), 0)
        app.radio[0].set_value(session_id).run()
        self.assertEqual(len(app.chat_message), 2)

    def test_overlong_input_restores_draft_without_saving(self):
        app = self.app()
        app.chat_input[0].set_value("x" * 2001).run()
        self.assertFalse(app.exception)
        self.assertTrue(app.error)
        self.assertEqual(len(app.chat_message), 0)
        self.assertFalse(self.generator.called)
        self.assertEqual(app.chat_input[0].proto.value, "x" * 2001)

    def test_exhaustion_disables_input(self):
        app = self.app()
        app.chat_input[0].set_value("x" * 2000).run()
        self.assertFalse(app.exception)
        self.assertTrue(app.chat_input[0].disabled)
        self.assertFalse(self.generator.called)

    def test_no_api_key_keeps_history_readable(self):
        os.environ["GEMINI_API_KEY"] = ""
        with patch("olpai.config.load_api_key", return_value=""):
            app = self.app()
        self.assertFalse(app.exception)
        self.assertTrue(app.chat_input[0].disabled)
        self.assertTrue(any("Nhập / đổi API key" in entry.value for entry in app.info))

    def test_rejected_request_restores_text_and_budget(self):
        self.generator.side_effect = DefinitelyRejected("API từ chối")
        app = self.app()
        app.chat_input[0].set_value("keep this draft").run()
        self.assertFalse(app.exception)
        self.assertTrue(app.error)
        self.assertFalse(app.chat_input[0].disabled)
        self.assertEqual(app.chat_input[0].proto.value, "keep this draft")
        self.assertEqual(len(app.chat_message), 0)

    def test_ambiguous_failure_locks_input_but_keeps_history(self):
        self.generator.side_effect = UnknownUsage("Không xác định được usage")
        app = self.app()
        app.chat_input[0].set_value("hello").run()
        self.assertFalse(app.exception)
        self.assertTrue(app.chat_input[0].disabled)
        self.assertEqual(len(app.chat_message), 1)
        self.assertTrue(app.error)

    def test_second_turn_timeout_keeps_previous_answer_on_screen_and_reload(self):
        app = self.app()
        session_id = app.session_state["session"]
        app.chat_input[0].set_value("Câu hỏi đầu tiên").run()
        first_messages = Store(Path(self.tmp.name) / "chat.sqlite3").messages(session_id)
        self.generator.side_effect = UnknownUsage("Mất kết nối; session đã bị khóa.")
        app.chat_input[0].set_value("Câu hỏi thứ hai").run()
        self.assertFalse(app.exception)
        self.assertEqual(app.session_state["session"], session_id)
        self.assertEqual(len(app.chat_message), 3)
        self.assertIn("Câu hỏi đầu tiên", app.chat_message[0].text[0].value)
        self.assertIn("print('xin chào')", app.chat_message[1].markdown[0].value)
        self.assertTrue(app.chat_input[0].disabled)
        store = Store(Path(self.tmp.name) / "chat.sqlite3")
        self.assertEqual(store.messages(session_id)[:2], first_messages)
        self.assertEqual(len(app.error), 1)
        self.assertTrue(any("3 tin nhắn đã lưu" in entry.value for entry in app.info))
        self.assertNotEqual(app.chat_input[0].proto.value, "Câu hỏi thứ hai")
        app.sidebar.button(key="open_export").click().run()
        self.assertFalse(app.exception)
        self.assertFalse(app.get("download_button")[0].proto.disabled)
        restored = AppTest.from_file(APP, default_timeout=10)
        restored.query_params.update(app.query_params)
        restored.run()
        self.assertFalse(restored.exception)
        self.assertEqual(len(restored.chat_message), 3)

    def test_second_turn_timeout_in_older_chat_keeps_same_selection(self):
        app = self.app()
        first = app.radio[0].value
        app.chat_input[0].set_value("First conversation").run()
        app.sidebar.button[0].click().run()
        second = app.radio[0].value
        app.chat_input[0].set_value("Second conversation").run()
        app.radio[0].set_value(first).run()
        self.generator.side_effect = UnknownUsage("Mất kết nối; session đã bị khóa.")
        app.chat_input[0].set_value("Failed second turn").run()
        self.assertFalse(app.exception)
        self.assertEqual(app.radio[0].value, first)
        self.assertEqual(len(app.chat_message), 3)
        app.radio[0].set_value(second).run()
        self.assertEqual(len(app.chat_message), 2)
        app.radio[0].set_value(first).run()
        self.assertEqual(len(app.chat_message), 3)

    def test_reload_restores_selected_session_and_budget(self):
        app = self.app()
        session_id = app.radio[0].value
        app.chat_input[0].set_value("hello").run()
        restored = AppTest.from_file(APP, default_timeout=10)
        restored.query_params["session"] = session_id
        restored.run()
        self.assertFalse(restored.exception)
        self.assertEqual(restored.radio[0].value, session_id)
        self.assertEqual(len(restored.chat_message), 2)

    def enter_key(self, app, key):
        app.menu_button[0].click("Nhập / đổi API key").run()
        self.assertFalse(app.exception)
        field = next(field for field in app.text_input if field.key == "api_key_entry")
        self.assertEqual(field.proto.type, 1)  # TextInput protobuf PASSWORD enum.
        field.set_value(key)
        next(button for button in app.button if button.label == "Dùng API key").click().run()
        self.assertFalse(app.exception)

    def test_manual_key_overrides_local_key_and_can_be_removed(self):
        app = self.app()
        self.enter_key(app, "visitor-test-key")
        self.assertEqual(app.session_state["visitor_api_key"], "visitor-test-key")
        self.assertFalse(app.chat_input[0].disabled)
        app.menu_button[0].click("Xóa API key khỏi phiên").run()
        self.assertFalse(app.exception)
        self.assertTrue(app.chat_input[0].disabled)
        self.assertEqual(app.session_state["visitor_api_key"], "")

    def add_key(self, app, key):
        app.menu_button[0].click("Thêm API key").run()
        app.text_input(key="api_key_entry").set_value(key)
        next(button for button in app.button if button.label == "Thêm API key").click().run()
        self.assertFalse(app.exception)

    def test_add_deduplicate_and_remove_keys_without_exposing_them(self):
        app = self.app()
        self.enter_key(app, "private-test-A")
        self.add_key(app, "private-test-B")
        self.assertEqual(app.session_state["visitor_api_keys"], ["private-test-A", "private-test-B"])
        self.add_key(app, "private-test-B")
        self.assertEqual(len(app.session_state["visitor_api_keys"]), 2)
        self.assertTrue(any("đã có" in entry.value for entry in app.error))
        visible = " ".join(entry.value for entry in app.markdown) + " ".join(entry.value for entry in app.caption)
        self.assertNotIn("private-test", visible)
        app.button(key="remove_api_key_1").click().run()
        self.assertFalse(app.exception)
        self.assertEqual(app.session_state["visitor_api_keys"], ["private-test-B"])
        app.button(key="remove_api_key_1").click().run()
        self.assertFalse(app.exception)
        self.assertEqual(app.session_state["visitor_api_keys"], [])
        self.assertTrue(app.chat_input[0].disabled)

    def test_adding_key_keeps_local_key_as_first_in_pool(self):
        app = self.app()
        self.add_key(app, "private-test-added")
        self.assertEqual(app.session_state["visitor_api_keys"], ["test-not-a-real-key", "private-test-added"])

    def test_ui_429_rotates_and_all_quota_restores_draft_without_losing_history(self):
        app = self.app()
        self.enter_key(app, "key-A")
        self.add_key(app, "key-B")
        self.generator.side_effect = [QuotaExceeded("quota"), Generated("Saved answer", 2, 0, "STOP")]
        app.chat_input[0].set_value("first").run()
        self.assertFalse(app.exception)
        self.assertEqual(len(app.chat_message), 2)
        self.assertEqual(self.generator.call_count, 2)
        self.generator.side_effect = QuotaExceeded("quota")
        app.chat_input[0].set_value("retry this draft").run()
        self.assertFalse(app.exception)
        self.assertEqual(len(app.chat_message), 2)
        self.assertFalse(app.chat_input[0].disabled)
        self.assertEqual(app.chat_input[0].proto.value, "retry this draft")
        self.assertTrue(any("Tất cả 2 API key" in entry.value for entry in app.error))

    def test_public_visitors_have_separate_keys_and_history(self):
        os.environ["OLPAI_PUBLIC_MODE"] = "true"
        first = self.app()
        self.assertTrue(first.chat_input[0].disabled)  # Never borrow the server key.
        self.enter_key(first, "visitor-A-test-key")
        first.chat_input[0].set_value("private conversation A").run()
        self.assertFalse(first.exception)
        second = self.app()
        self.assertTrue(second.chat_input[0].disabled)
        self.assertEqual(len(second.chat_message), 0)
        self.enter_key(second, "visitor-B-test-key")
        second.chat_input[0].set_value("private conversation B").run()
        self.assertFalse(second.exception)
        self.assertNotEqual(first.query_params["workspace"], second.query_params["workspace"])
        self.assertEqual(first.session_state["visitor_api_key"], "visitor-A-test-key")
        self.assertEqual(second.session_state["visitor_api_key"], "visitor-B-test-key")
        first.run()
        self.assertFalse(first.exception)
        visible = " ".join(entry.value for entry in first.text)
        self.assertIn("private conversation A", visible)
        self.assertNotIn("private conversation B", visible)
        for path in Path(self.tmp.name).rglob("*.sqlite3"):
            data = path.read_bytes()
            self.assertNotIn(b"visitor-A-test-key", data)
            self.assertNotIn(b"visitor-B-test-key", data)
        self.assertNotIn("visitor-A-test-key", str(first.query_params))

    def test_public_reload_preserves_history_but_requires_key_again(self):
        os.environ["OLPAI_PUBLIC_MODE"] = "true"
        app = self.app()
        self.enter_key(app, "visitor-test-key")
        app.chat_input[0].set_value("saved public history").run()
        restored = AppTest.from_file(APP, default_timeout=10)
        restored.query_params.update(app.query_params)
        restored.run()
        self.assertFalse(restored.exception)
        self.assertEqual(len(restored.chat_message), 2)
        self.assertTrue(restored.chat_input[0].disabled)
        self.assertEqual(restored.session_state["visitor_api_key"], "")

    def test_removing_one_visitors_key_does_not_close_another_client(self):
        os.environ["OLPAI_PUBLIC_MODE"] = "true"
        clients = {}
        def initialize(gateway, key):
            gateway.client = SimpleNamespace(close=Mock())
            clients[key] = gateway.client
        with patch("olpai.gemini.GeminiGateway.__init__", initialize):
            # AppTest hardcodes "test session id" for all runners. Supply two
            # actual cache scopes to simulate distinct browser connections.
            scope = "streamlit.runtime.caching.cache_resource_api.get_session_id_or_throw"
            with patch(scope, return_value="browser-A"):
                first = self.app()
                self.enter_key(first, "client-A-test-key")
                first.chat_input[0].set_value("hello A").run()
            first_client = clients["client-A-test-key"]
            first_close_count = first_client.close.call_count
            with patch(scope, return_value="browser-B"):
                second = self.app()
                self.enter_key(second, "client-B-test-key")
                second.chat_input[0].set_value("hello B").run()
            self.assertEqual(first_client.close.call_count, first_close_count)
            with patch(scope, return_value="browser-B"):
                second.menu_button[0].click("Xóa API key khỏi phiên").run()
            clients["client-B-test-key"].close.assert_called_once()
            self.assertEqual(first_client.close.call_count, first_close_count)
            with patch(scope, return_value="browser-A"):
                first.chat_input[0].set_value("still works A").run()
            self.assertFalse(first.exception)

    def test_public_workspace_cannot_escape_data_directory(self):
        os.environ["OLPAI_PUBLIC_MODE"] = "true"
        app = AppTest.from_file(APP, default_timeout=10)
        app.query_params["workspace"] = "../../outside"
        app.run()
        self.assertFalse(app.exception)
        self.assertRegex(str(app.query_params["workspace"]), r"[0-9a-f]{64}")

    def test_select_multiple_chats_for_export_without_api_calls(self):
        app = self.app()
        first = app.radio[0].value
        app.chat_input[0].set_value("first chat").run()
        app.sidebar.button[0].click().run()
        second = app.radio[0].value
        app.chat_input[0].set_value("second chat").run()
        count_calls, generate_calls = self.counter.call_count, self.generator.call_count
        app.sidebar.button(key="open_export").click().run()
        self.assertFalse(app.exception)
        self.assertEqual(app.multiselect[0].value, [second])
        app.multiselect[0].set_value([first, second]).run()
        self.assertFalse(app.exception)
        self.assertFalse(app.get("download_button")[0].proto.disabled)
        self.assertEqual(app.radio[0].value, second)
        self.assertEqual(self.counter.call_count, count_calls)
        self.assertEqual(self.generator.call_count, generate_calls)
        app.multiselect[0].set_value([]).run()
        self.assertTrue(app.get("download_button")[0].proto.disabled)

    def test_export_does_not_require_api_key(self):
        os.environ["GEMINI_API_KEY"] = ""
        with patch("olpai.config.load_api_key", return_value=""):
            app = self.app()
            app.sidebar.button(key="open_export").click().run()
        self.assertFalse(app.exception)
        self.assertTrue(app.chat_input[0].disabled)
        self.assertFalse(app.get("download_button")[0].proto.disabled)
        self.generator.assert_not_called()

    def test_search_does_not_switch_open_chat_or_reset_budget(self):
        app = self.app()
        first = app.radio[0].value
        app.chat_input[0].set_value("Python traceback").run()
        app.sidebar.button[0].click().run()
        second = app.radio[0].value
        app.chat_input[0].set_value("Tiếng Việt và emoji").run()
        store = Store(Path(self.tmp.name) / "chat.sqlite3")
        budget = store.get_session(second)["used_tokens"]
        calls = self.generator.call_count
        app.text_input(key="chat_search").set_value("PYTHON").run()
        self.assertFalse(app.exception)
        self.assertEqual(app.radio[0].options, ["Python traceback"])
        self.assertEqual(app.session_state["session"], second)
        self.assertEqual(app.query_params["session"], second)
        self.assertEqual(store.get_session(second)["used_tokens"], budget)
        self.assertEqual(self.generator.call_count, calls)
        self.assertIn("Tiếng Việt và emoji", " ".join(entry.value for entry in app.text))
        app.radio[0].set_value(first).run()
        self.assertEqual(app.session_state["session"], first)
        self.assertIn("Python traceback", " ".join(entry.value for entry in app.text))

    def test_no_search_results_preserves_open_chat_and_new_chat_clears_search(self):
        app = self.app()
        original = app.radio[0].value
        app.text_input(key="chat_search").set_value("no matching conversation").run()
        self.assertFalse(app.exception)
        self.assertEqual(len(app.radio), 0)
        self.assertEqual(app.session_state["session"], original)
        self.assertFalse(app.chat_input[0].disabled)
        app.sidebar.button[0].click().run()
        self.assertFalse(app.exception)
        self.assertEqual(app.text_input(key="chat_search").value, "")
        self.assertNotEqual(app.radio[0].value, original)


if __name__ == "__main__":
    unittest.main()
