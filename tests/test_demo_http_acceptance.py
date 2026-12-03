"""新增live checker的來源／redirect／角色Cookie邊界；不代表產品或影音驗收。"""

import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import subprocess
import tempfile
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from tools import demo_http_acceptance as http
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
        checker.report = {"cases": http.initial_cases()}
        checker.login, checker.follow, checker.connect, checker.cleanup = (Mock() for _ in range(4))
        checker.preflight_fixtures = Mock()
        checker.finish = Mock(return_value={"status": "BLOCKED"})
        response = SimpleNamespace(status_code=200, headers={}, json=lambda: {"items": [{"live": True}]})
        with patch("tools.demo_http_acceptance.LocalSession") as session:
            session.return_value.request.return_value = response
            self.assertEqual(checker.run_all()["status"], "BLOCKED")
            self.assertEqual(checker.report["preflight"]["status"], "BLOCKED")
            self.assertTrue(all(case["status"] == "BLOCKED" for case in checker.report["cases"].values()))
            for action in (checker.preflight_fixtures, checker.login, checker.follow, checker.connect, checker.cleanup):
                action.assert_not_called()
            session.return_value.request.assert_called_once()


class FixtureAndEvidenceTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        (self.root / "audit").mkdir()
        self.run = "b" * 32
        self.checker = LiveAcceptance.__new__(LiveAcceptance)
        self.checker.root = self.root
        self.checker.run = self.run
        self.checker.base = "http://127.0.0.1:5051"
        self.checker.state = {"run_id": "isolated-server-run"}
        self.checker.slugs = {"A": "demo-0", "B": "demo-1"}
        self.checker.by_name = {}
        accounts, channels = {}, {}
        for index, name in enumerate(http.NAMES):
            room = name[-1] if index < 2 else name[-2]
            owned = "demo-" + str(index)
            self.checker.by_name[name] = {"user_id": index + 1, "room": room, "owned_slug": owned,
                                         "watch_slug": self.checker.slugs[room],
                                         "test_role": "host" if index < 2 else "viewer"}
            accounts[name] = (index + 1, 100)
            channels[owned] = (index + 7, index + 1)
        self.ledger = {"transactions": [], "accounts": accounts, "channels": channels,
                       "owners": {slug: owner for slug, (_, owner) in channels.items()}}
        self.price = 37
        self.catalog = {"ok": True, "catalog": [{"code": http.GIFT_CODE, "price": self.price}]}
        self.provenance = {"git_commit": "a" * 40, "git_dirty": False, "source_manifest_sha256": "e" * 64}

    def test_preflight_blocks_low_balance_before_claim_or_login(self):
        self.ledger["accounts"]["JointB2"] = (6, self.price - 1)
        self.checker.preflight = Mock()
        self.checker.report = {"cases": http.initial_cases()}
        self.checker.finish = Mock(return_value={"status": "BLOCKED"})
        self.checker.login = Mock()
        with patch.object(http, "ledger", return_value=self.ledger), patch.object(http, "PollingClient") as client, \
                patch.object(http, "LocalSession") as session:
            client.return_value.call.return_value = self.catalog
            self.assertEqual(self.checker.run_all()["status"], "BLOCKED")
        self.assertIn("JointB2", self.checker.report["preflight"]["reason"])
        self.checker.login.assert_not_called()
        client.return_value.call.assert_called_once_with("gift:sync")
        client.return_value.disconnect.assert_called_once()
        session.return_value.close.assert_called_once()
        self.assertFalse((self.root / "audit" / http.CLAIM_NAME).exists())

    def test_live_catalog_price_and_exclusive_attempt_claim(self):
        with patch.object(http, "ledger", return_value=self.ledger) as ledger, \
                patch.object(http, "PollingClient") as client, patch.object(http, "LocalSession"), \
                patch.object(http, "instance") as instance:
            client.return_value.call.return_value = self.catalog
            self.assertEqual(self.checker.preflight_fixtures()["required_viewer_points_each"], self.price)
            claim = http.read(self.root / "audit" / http.CLAIM_NAME)
            self.assertEqual(claim["run_id"], self.run)
            with self.assertRaisesRegex(RuntimeError, "already attempted"):
                self.checker.preflight_fixtures()
        ledger.assert_called_once()
        client.assert_called_once()
        instance.assert_called_once_with(self.root, self.checker.state)
        self.assertNotIn("nonce", claim)

    def test_existing_ledger_refuses_reuse_before_polling(self):
        self.ledger["transactions"] = [("old-stream", 3, 1, 7, http.GIFT_CODE, 10, 90)]
        with patch.object(http, "ledger", return_value=self.ledger), patch.object(http, "PollingClient") as client:
            with self.assertRaisesRegex(RuntimeError, "Existing gift transactions"):
                self.checker.preflight_fixtures()
        client.assert_not_called()

    def test_gift_rechecks_balances_for_every_viewer_before_first_send(self):
        self.checker.price = self.price
        self.checker.started = {"A": {"stream_id": "stream-a"}, "B": {"stream_id": "stream-b"}}
        self.checker.call = Mock(side_effect=lambda name, event: {
            **self.catalog, "balance": 99 if name == "JointB2" else 100})
        with patch.object(http, "ledger", return_value=self.ledger):
            with self.assertRaisesRegex(RuntimeError, "no gifts sent"):
                self.checker.gifts()
        self.assertEqual([call.args[1] for call in self.checker.call.call_args_list], ["gift:sync"] * 4)

    def test_report_hash_and_failure_artifact_omit_raw_exception_values(self):
        with patch.object(http, "source_provenance", return_value=self.provenance):
            self.checker.report = {**http.metadata(self.root, self.run, "unit-operator"), "cases": http.initial_cases()}
        operation = Mock(side_effect=RuntimeError("Cookie=fixture-do-not-record"))
        with self.assertRaises(RuntimeError):
            self.checker.case(CASE_IDS[0], operation)
        record = self.checker.report["cases"][CASE_IDS[0]]
        evidence = record["artifacts"][0]
        raw = (self.root / evidence["path"]).read_bytes()
        self.assertEqual(evidence["sha256"], hashlib.sha256(raw).hexdigest())
        self.assertNotIn(b"fixture-do-not-record", raw)
        parsed = json.loads(raw)
        self.assertEqual(parsed["git_commit"], self.provenance["git_commit"])
        self.assertEqual(parsed["operator"], "unit-operator")
        self.assertEqual(parsed["status"], "FAIL")
        self.assertEqual(parsed["actual"], {"reason": "RuntimeError"})

    def test_worker_timeout_keeps_checkpoint_and_stops_exact_claimed_instance(self):
        source = self.root / "source" / "tools"
        source.mkdir(parents=True)
        (source / Path(http.__file__).name).write_bytes(Path(http.__file__).read_bytes())
        http.save(self.root / "audit" / http.CLAIM_NAME,
                  {"run_id": self.run, "server_run_id": "isolated-server-run"}, new=True)
        http.save(self.root / "audit" / ("http-current-" + self.run + ".json"),
                  {"case": CASE_IDS[0]}, new=True)
        error = subprocess.TimeoutExpired("unit-mock", http.WORKER_TIMEOUT, output=b"SECRET-Cookie")
        with patch.object(http, "check_ready"), patch.object(http, "source_provenance", return_value=self.provenance), \
                patch.object(http.uuid, "uuid4", return_value=SimpleNamespace(hex=self.run)), \
                patch.object(http.subprocess, "run", side_effect=error) as command, \
                patch.object(http, "stop", return_value={"stopped": True}) as stop:
            result = http.supervise(self.root, "unit-operator")
        stop.assert_called_once_with(self.root, expected_run_id="isolated-server-run")
        self.assertEqual(command.call_args.kwargs["timeout"], http.WORKER_TIMEOUT)
        self.assertEqual(result["status"], "FAIL")
        self.assertEqual(result["execution_status"], "TIMEOUT")
        raw = Path(result["report"]).read_bytes()
        self.assertNotIn(b"SECRET-Cookie", raw)
        report = json.loads(raw)
        self.assertTrue(report["worker_reaped"])
        self.assertEqual(report["timed_out_server_cleanup"], "PASS")
        self.assertEqual(report["cases"][CASE_IDS[0]]["status"], "UNKNOWN")
        self.assertEqual(report["cases"][CASE_IDS[0]]["execution_status"], "TIMEOUT")
        self.assertEqual(report["cases"][CASE_IDS[1]]["status"], "NOT_RUN")

    def test_timeout_does_not_stop_another_attempts_instance(self):
        http.save(self.root / "audit" / http.CLAIM_NAME,
                  {"run_id": "c" * 32, "server_run_id": "another-server-run"}, new=True)
        with patch.object(http, "stop") as stop:
            self.assertEqual(http.stop_timed_out_run(self.root, self.run), "NOT_RUN")
        stop.assert_not_called()


if __name__ == "__main__":
    unittest.main()
