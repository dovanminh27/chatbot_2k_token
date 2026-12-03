from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

from olpai.key_pool import KeyPool
from olpai.models import DEFAULT_MODEL, DefinitelyRejected, Generated, QuotaExceeded, UnknownUsage
from olpai.service import ChatService
from olpai.storage import Store


class KeyPoolTests(unittest.TestCase):
    def setUp(self):
        self.tmp = TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = Store(Path(self.tmp.name) / "chat.sqlite3")
        self.session = self.store.create_session(DEFAULT_MODEL)
        self.now = [100.0]
        self.clients = {}
        for key in ("key-A", "key-B", "key-C"):
            self.clients[key] = SimpleNamespace(
                client=SimpleNamespace(close=Mock()),
                count_text=Mock(side_effect=lambda model, text: len(text)),
                generate=Mock(return_value=Generated("OK", 2, 1, "STOP")),
            )
        self.factory = Mock(side_effect=self.clients.__getitem__)

    def pool(self, *keys):
        pool = KeyPool(keys or ("key-A", "key-B"), factory=self.factory, clock=lambda: self.now[0])
        self.addCleanup(pool.close)
        return pool

    def test_round_robin_keeps_history_and_counts_input_once(self):
        pool = self.pool("key-A", "key-B", "key-A", "key-C")
        service = ChatService(self.store, pool)
        for text in ("a", "bb", "ccc", "dddd"):
            service.send_turn(self.session, text)
        self.assertEqual([self.clients[key].generate.call_count for key in self.clients], [2, 1, 1])
        history = self.clients["key-B"].generate.call_args.args[1]
        self.assertEqual([message["content"] for message in history], ["a", "OK", "bb"])
        session = self.store.get_session(self.session)
        self.assertEqual(session["used_tokens"], 18)
        self.assertEqual(session["thinking_tokens"], 4)
        self.assertEqual(pool.last_key, 1)
        self.assertNotIn(b"key-A", self.store.path.read_bytes())

    def test_429_during_generation_uses_next_key_without_duplicate_messages(self):
        self.clients["key-A"].generate.side_effect = QuotaExceeded("quota", 120)
        pool = self.pool()
        ChatService(self.store, pool).send_turn(self.session, "hello")
        self.assertEqual(len(self.store.messages(self.session)), 2)
        self.assertEqual(self.store.get_session(self.session)["used_tokens"], 7)
        self.assertEqual(pool.last_key, 2)
        self.assertEqual(pool.statuses(), [(1, 120), (2, 0)])
        a = self.clients["key-A"].generate.call_args.args
        b = self.clients["key-B"].generate.call_args.args
        self.assertEqual(a, b)

    def test_count_quota_moves_to_next_key_before_reserving_input(self):
        self.clients["key-A"].count_text.side_effect = QuotaExceeded("quota")
        pool = self.pool()
        ChatService(self.store, pool).send_turn(self.session, "hello")
        self.clients["key-A"].generate.assert_not_called()
        self.assertEqual(self.clients["key-B"].generate.call_count, 1)
        self.assertEqual(self.store.get_session(self.session)["used_tokens"], 7)

    def test_all_keys_exhausted_rolls_back_only_failed_turn_and_preserves_history(self):
        pool = self.pool()
        service = ChatService(self.store, pool)
        service.send_turn(self.session, "saved")
        before = self.store.messages(self.session)
        for client in self.clients.values():
            client.generate.side_effect = QuotaExceeded("quota")
        with self.assertRaises(QuotaExceeded):
            service.send_turn(self.session, "failed")
        self.assertEqual(self.store.messages(self.session), before)
        self.assertEqual(self.store.get_session(self.session)["status"], "active")
        self.assertEqual(self.store.get_session(self.session)["used_tokens"], 7)
        calls = sum(client.generate.call_count for client in self.clients.values())
        with self.assertRaises(QuotaExceeded):
            service.send_turn(self.session, "wait")
        self.assertEqual(sum(c.generate.call_count for c in self.clients.values()), calls)
        self.assertEqual(self.store.messages(self.session), before)

    def test_cooldown_is_honored_then_key_can_be_used_again(self):
        pool = self.pool()
        self.clients["key-A"].generate.side_effect = QuotaExceeded("quota", 120)
        service = ChatService(self.store, pool)
        service.send_turn(self.session, "first")
        service.send_turn(self.session, "second")
        self.assertEqual(self.clients["key-A"].generate.call_count, 1)
        self.now[0] += 121
        self.clients["key-A"].generate.side_effect = None
        service.send_turn(self.session, "third")
        self.assertEqual(self.clients["key-A"].generate.call_count, 2)
        self.assertEqual(pool.last_key, 1)

    def test_timeout_never_tries_another_key_and_keeps_old_answer(self):
        pool = self.pool()
        service = ChatService(self.store, pool)
        service.send_turn(self.session, "saved")
        self.clients["key-B"].generate.side_effect = UnknownUsage("timeout")
        before = self.store.messages(self.session)
        with self.assertRaises(UnknownUsage):
            service.send_turn(self.session, "failed")
        self.assertEqual(self.store.get_session(self.session)["status"], "locked")
        self.assertEqual(self.store.messages(self.session)[:2], before)
        self.assertEqual(self.clients["key-A"].generate.call_count, 1)
        self.assertEqual(self.clients["key-B"].generate.call_count, 1)

    def test_other_rejections_do_not_rotate_or_lock_session(self):
        self.clients["key-A"].generate.side_effect = DefinitelyRejected("HTTP 403")
        with self.assertRaises(DefinitelyRejected):
            ChatService(self.store, self.pool()).send_turn(self.session, "hello")
        self.clients["key-B"].generate.assert_not_called()
        self.assertEqual(self.store.messages(self.session), [])
        self.assertEqual(self.store.get_session(self.session)["used_tokens"], 0)
        self.assertEqual(self.store.get_session(self.session)["status"], "active")

    def test_single_key_429_is_bounded_and_closes_client(self):
        pool = self.pool("key-A")
        self.clients["key-A"].generate.side_effect = QuotaExceeded("quota")
        with self.assertRaises(QuotaExceeded):
            ChatService(self.store, pool).send_turn(self.session, "hello")
        self.assertEqual(self.clients["key-A"].generate.call_count, 1)
        pool.close()
        pool.close()
        self.clients["key-A"].client.close.assert_called_once()
