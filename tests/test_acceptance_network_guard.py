"""驗收實例識別只用loopback直連，不能把nonce交給環境代理。"""
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from tools.joint_acceptance import NoRedirects, instance


class AcceptanceNetworkGuardTests(unittest.TestCase):
    def test_instance_uses_no_proxy_and_checks_run_and_pid(self):
        state = {"nonce": "synthetic-test-only-nonce", "run_id": "synthetic-run", "pid": 123, "port": 5051}
        class Opener:
            def open(self, request, timeout):
                self_request = request
                if self_request.full_url != "http://127.0.0.1:5051/_acceptance/instance":
                    raise AssertionError("Origin changed")
                return io.BytesIO(json.dumps({"run_id": state["run_id"], "pid": state["pid"]}).encode())
        with tempfile.TemporaryDirectory() as folder:
            with patch("tools.joint_acceptance.require_workspace", return_value={"port": 5051}), \
                    patch("urllib.request.build_opener", return_value=Opener()) as builder:
                self.assertEqual(instance(Path(folder), state)["pid"], 123)
            handlers = builder.call_args.args
            self.assertEqual(handlers[0].proxies, {})
            self.assertIsInstance(handlers[1], NoRedirects)

    def test_instance_mismatched_run_or_pid_is_rejected(self):
        state = {"nonce": "synthetic-test-only-nonce", "run_id": "expected", "pid": 123}
        for reply in ({"run_id": "other", "pid": 123}, {"run_id": "expected", "pid": 456}):
            class Opener:
                def open(self, *_args, **_kwargs):
                    return io.BytesIO(json.dumps(reply).encode())
            with patch("tools.joint_acceptance.require_workspace", return_value={}), \
                    patch("urllib.request.build_opener", return_value=Opener()):
                with self.assertRaisesRegex(RuntimeError, "another server"):
                    instance(Path("."), state)

    def test_redirect_is_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "redirect refused"):
            NoRedirects().redirect_request(None, None, None, None, None, "https://example.invalid/")
