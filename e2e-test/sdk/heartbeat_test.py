import threading
import unittest
from unittest.mock import patch, MagicMock
from urllib.error import HTTPError, URLError
from auth_client import AuthClient, AuthError


class HeartbeatTests(unittest.TestCase):
    def setUp(self):
        self.client = AuthClient("http://127.0.0.1", "0" * 18)
        self.client.token = "first"
        self.client.HEARTBEAT_INTERVAL = 0.01
        self.addCleanup(self.client.stop_heartbeat)

    def test_transient_recovery_then_revocation(self):
        good = MagicMock()
        good.__enter__.return_value.read.return_value = b'{"result":"1"}'
        expired = MagicMock()
        expired.__enter__.return_value.read.return_value = b'{"errcode":"-1005"}'
        outcomes = [TimeoutError(), URLError("network"), HTTPError("", 503, "", {}, None),
                    HTTPError("", 429, "", {"Retry-After": "0"}, None), good, expired]
        events = []
        finished = threading.Event()

        def revoked(error):
            events.append(error.errcode)
            finished.set()

        with patch("urllib.request.urlopen", side_effect=outcomes):
            self.client.start_heartbeat("test", revoked, retry_base=.002,
                                        on_network_error=lambda e, wait: events.append(e.errcode),
                                        on_recovered=lambda: events.append("recovered"))
            self.assertTrue(finished.wait(3))
        self.assertEqual(events, ["-1009"] * 4 + ["recovered", "-1005"])
        self.assertFalse(self.client.heartbeat_available)
        self.assertIsNone(self.client.token)

    def test_retry_after_respects_grace(self):
        unavailable = threading.Event()
        expired = []
        error = HTTPError("", 429, "", {"Retry-After":"60"}, None)
        with patch("urllib.request.urlopen",side_effect=error) as send:
            self.client.start_heartbeat("test", expired.append, retry_base=.001, grace_seconds=.05,
                                        on_unavailable=lambda e: unavailable.set())
            self.assertTrue(unavailable.wait(2))
            self.assertEqual(send.call_count, 1)
        self.assertFalse(expired)
        self.assertFalse(self.client.heartbeat_available)
        self.assertEqual(self.client.last_heartbeat_error.retry_after,60)

    def test_same_token_late_response_is_ignored(self):
        started, release, recovered = threading.Event(), threading.Event(), threading.Event()
        def response(path, payload):
            if payload["Card"]=="old":
                started.set()
                release.wait(2)
                return {"errcode":"-1002"}
            recovered.set()
            return {"result":"1"}

        late = []
        with patch.object(self.client,"_post",side_effect=response):
            self.client.start_heartbeat("old", late.append)
            worker = self.client._heartbeat_thread
            self.assertTrue(started.wait(2))
            self.client.start_heartbeat("new", late.append)
            release.set()
            worker.join(2)
            self.assertTrue(recovered.wait(2))
            self.assertFalse(late)
            self.assertTrue(self.client.heartbeat_available)
            self.assertEqual(self.client.token,"first")

    def test_retry_budget(self):
        unavailable = threading.Event()
        with patch.object(self.client, "_post", side_effect=AuthError("-1009")) as send:
            self.client.start_heartbeat("test", retry_base=.002, max_retries=2,
                                        on_unavailable=lambda e:unavailable.set())
            self.assertTrue(unavailable.wait(2))
            self.assertEqual(send.call_count, 3)
        self.assertEqual(self.client.token,"first")


if __name__=="__main__":
    unittest.main()
