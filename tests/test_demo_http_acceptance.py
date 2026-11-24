"""新增live checker的來源／redirect／角色Cookie邊界；不代表產品或影音驗收。"""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from tools.demo_http_acceptance import CASE_IDS, LiveAcceptance, LocalSession, PollingClient, csrf


class ProbeHandler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/redirect":
            self.send_response(302)
            self.send_header("Location", "http://example.invalid/never-follow")
            body = b"redirect refused by client"
        else:
            self.send_response(200)
            if self.path == "/set":
                self.send_header("Set-Cookie", "acceptance_unit_only=1; Path=/; HttpOnly; SameSite=Lax")
            body = (b"present" if "acceptance_unit_only=1" in self.headers.get("Cookie", "") else b"absent")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class LocalSessionBoundaryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), ProbeHandler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = "http://127.0.0.1:" + str(cls.server.server_port)

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=2)

    def test_external_scheme_host_port_and_credentials_are_rejected_before_network(self):
        session = LocalSession(self.base)
        for target in ("https://127.0.0.1:1/", "http://example.invalid/", "http://127.0.0.1:1/",
                       self.base.replace("127.0.0.1", "localhost") + "/",
                       self.base.replace("127.0.0.1", "fixture@127.0.0.1") + "/"):
            with self.subTest(target=target), self.assertRaisesRegex(RuntimeError, "origin escape"):
                session.request("GET", target)

    def test_external_redirect_is_returned_without_following(self):
        session = LocalSession(self.base)
        response = session.request("GET", self.base + "/redirect")
        self.assertEqual(response.status_code, 302)
        self.assertEqual(response.headers["Location"], "http://example.invalid/never-follow")

    def test_automatic_redirect_opt_in_is_refused(self):
        with self.assertRaisesRegex(RuntimeError, "redirects are refused"):
            LocalSession(self.base).request("GET", self.base + "/redirect", allow_redirects=True)

    def test_role_cookie_jars_are_independent_and_close_erases_only_own_jar(self):
        actor_a, actor_b = LocalSession(self.base), LocalSession(self.base)
        actor_a.request("GET", self.base + "/set")
        self.assertEqual(actor_a.request("GET", self.base + "/echo").text, "present")
        self.assertEqual(actor_b.request("GET", self.base + "/echo").text, "absent")
        actor_b.request("GET", self.base + "/set")
        actor_a.close()
        self.assertEqual(actor_a.request("GET", self.base + "/echo").text, "absent")
        self.assertEqual(actor_b.request("GET", self.base + "/echo").text, "present")


class PollingAndFormBoundaryTests(unittest.TestCase):
    def test_csrf_requires_actual_hidden_named_field_and_decodes_html(self):
        token = "unit-only-" + "a" * 40
        self.assertEqual(csrf("<input value='" + token + "' name='csrf_token' type='hidden'>"), token)
        for markup in ("<input name='csrf_token' type='text' value='" + token + "'>",
                       "<input name='other' type='hidden' value='" + token + "'>",
                       "<input name='csrf_token' type='hidden' value='short'>"):
            with self.subTest(markup=markup), self.assertRaises(RuntimeError):
                csrf(markup)

    def test_ack_namespace_and_id_survive_engineio_combined_payload(self):
        from engineio.packet import Packet as EnginePacket
        from engineio.payload import Payload
        from socketio.packet import Packet as SocketPacket
        records = [SocketPacket(3, namespace="/chat", id=7, data=[{"ok": True}]),
                   SocketPacket(3, namespace="/webrtc", id=7, data=[{"ok": False}])]
        payload = Payload([EnginePacket(4, data=record.encode()) for record in records]).encode()
        decoded = [SocketPacket(encoded_packet=p.data) for p in Payload(encoded_payload=payload).packets]
        self.assertEqual([(p.namespace, p.id, p.data[0]["ok"]) for p in decoded],
                         [("/chat", 7, True), ("/webrtc", 7, False)])

    def test_missing_ack_has_bounded_wait(self):
        client = PollingClient(None, "http://127.0.0.1:5051", lambda *args: None)
        started = time.monotonic()
        with self.assertRaisesRegex(RuntimeError, "bounded wait"):
            client.wait(lambda: False, .02)
        self.assertLess(time.monotonic() - started, .5)

    def test_receiver_failure_interrupts_ack_wait(self):
        client = PollingClient(None, "http://127.0.0.1:5051", lambda *args: None)
        client.error = "unit-only-receiver-failure"
        with self.assertRaisesRegex(RuntimeError, "Polling receiver failed"):
            client.wait(lambda: False, 1)


class IdlePreflightTests(unittest.TestCase):
    def test_anonymous_idle_preflight_only_gets_live_directory_and_closes_own_jar(self):
        checker = LiveAcceptance.__new__(LiveAcceptance)
        checker.base = "http://127.0.0.1:5051"
        response = SimpleNamespace(status_code=200, headers={}, json=lambda: {"items": []})
        with patch("tools.demo_http_acceptance.LocalSession") as session:
            session.return_value.request.return_value = response
            checker.preflight()
            call = session.return_value.request.call_args
            self.assertEqual(call.args[:2], ("GET", checker.base + "/api/channels?view=live"))
            session.return_value.close.assert_called_once()

    def test_live_preflight_blocks_without_login_follow_socket_or_cleanup(self):
        checker = LiveAcceptance.__new__(LiveAcceptance)
        checker.base = "http://127.0.0.1:5051"
        checker.report = {"cases": {name: {"status": "NOT_TESTED"} for name in CASE_IDS}}
        checker.login, checker.follow, checker.connect, checker.cleanup = (Mock() for _ in range(4))
        checker.finish = Mock(return_value={"status": "BLOCKED"})
        response = SimpleNamespace(status_code=200, headers={}, json=lambda: {"items": [{"live": True}]})
        with patch("tools.demo_http_acceptance.LocalSession") as session:
            session.return_value.request.return_value = response
            self.assertEqual(checker.run_all()["status"], "BLOCKED")
            self.assertEqual(checker.report["preflight"]["status"], "BLOCKED")
            self.assertTrue(all(case["status"] == "BLOCKED" for case in checker.report["cases"].values()))
            for action in (checker.login, checker.follow, checker.connect, checker.cleanup):
                action.assert_not_called()
            session.return_value.request.assert_called_once()


if __name__ == "__main__":
    unittest.main()
