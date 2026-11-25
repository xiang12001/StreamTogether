"""TURN 帳密與設定（#32）：只檢查計算、設定與回應，不連線任何 TURN 伺服器，也不使用真實密鑰。"""

import base64
import hashlib
import hmac
import json
from pathlib import Path
import re
import tempfile
import unittest

from app import create_app
from deploy import check_config, package_release
from turn import (
    DEFAULT_TTL_SECONDS, MAX_URLS, TurnSettings, ice_response, turn_credentials, turn_from_settings, turn_password,
    turn_urls_from_setting, valid_turn_secret, valid_turn_ttl,
)


ROOT = Path(__file__).resolve().parents[1]
# 測試專用的虛構值，不是可供部署的憑證。
TEST_SECRET = "test-only-turn-key-0123456789abcdef"
URLS = "turn:stream.course.edu.tw:3478?transport=udp,turn:stream.course.edu.tw:3478?transport=tcp,turns:stream.course.edu.tw:5349?transport=tcp"


class TurnCredentialTests(unittest.TestCase):
    def settings(self, **changes):
        return turn_from_settings({"TURN_ENABLED": "1", "TURN_URLS": URLS, "TURN_SHARED_SECRET": TEST_SECRET, **changes})

    def test_password_matches_the_turn_rest_api_fixed_vector(self):
        # base64(HMAC-SHA1(密鑰, 帳號))；固定向量，避免日後不小心改掉演算法而與 coturn 不合。
        self.assertEqual(turn_password("test-only-turn-secret-0123456789abcdef", "1700000000:abcdef0123456789"),
                         "amx2RFliHBjlJqL5lqjUZaARXvU=")

    def test_credentials_expire_and_are_different_every_time(self):
        settings = self.settings(TURN_TTL_SECONDS="3600")
        first = turn_credentials(settings, now=lambda: 1_700_000_000.9)
        second = turn_credentials(settings, now=lambda: 1_700_000_000.9)
        self.assertNotEqual(first["username"], second["username"])
        self.assertNotEqual(first["credential"], second["credential"])
        for item in (first, second):
            expiry, token = item["username"].split(":")
            self.assertEqual(int(expiry), 1_700_003_600)
            self.assertRegex(token, r"^[0-9a-f]{16}$")
            expected = base64.b64encode(hmac.new(TEST_SECRET.encode(), item["username"].encode(), hashlib.sha1).digest()).decode()
            self.assertEqual(item["credential"], expected)

    def test_secret_never_appears_in_repr_or_response(self):
        settings = self.settings()
        self.assertNotIn(TEST_SECRET, repr(settings))
        self.assertNotIn(TEST_SECRET, json.dumps(ice_response([], settings)))

    def test_disabled_response_is_exactly_the_stun_only_response(self):
        stun = [{"urls": ["stun:stun.example.test:19302"]}]
        expected = {"iceServers": stun, "iceTransportPolicy": "all"}
        self.assertEqual(ice_response(stun, None), expected)
        for values in ({}, {"TURN_ENABLED": "0"}, {"TURN_ENABLED": ""}, {"TURN_ENABLED": None},
                       {"TURN_ENABLED": "0", "TURN_URLS": URLS, "TURN_SHARED_SECRET": TEST_SECRET, "TURN_RELAY_ONLY": "1"}):
            with self.subTest(values=list(values)):
                self.assertIsNone(turn_from_settings(values))

    def test_enabled_response_keeps_stun_and_adds_one_turn_entry(self):
        stun = [{"urls": ["stun:stun.example.test:19302"]}]
        response = ice_response(stun, self.settings(), now=lambda: 100, token=lambda size: "0" * (size * 2))
        self.assertEqual(response["iceServers"][0], stun[0])
        self.assertEqual(response["iceServers"][1]["urls"], URLS.split(","))
        self.assertEqual(response["iceServers"][1]["username"], f"{100 + DEFAULT_TTL_SECONDS}:{'0' * 16}")
        self.assertEqual(response["iceTransportPolicy"], "all")
        self.assertEqual(response["credentialTtl"], DEFAULT_TTL_SECONDS)
        self.assertEqual(stun, [{"urls": ["stun:stun.example.test:19302"]}], "不改到共用的 STUN 設定")

    def test_relay_only_is_off_by_default_and_needs_turn(self):
        self.assertFalse(self.settings().relay_only)
        relay = ice_response([], self.settings(TURN_RELAY_ONLY="1"))
        self.assertEqual(relay["iceTransportPolicy"], "relay")
        for value in ("0", "", None, "yes", "true"):
            with self.subTest(value=value):
                self.assertFalse(self.settings(TURN_RELAY_ONLY=value).relay_only)

    def test_url_validation_rejects_credentials_paths_and_wrong_transports(self):
        self.assertEqual(turn_urls_from_setting(" turn:a.example.test , ,turn:a.example.test"), ["turn:a.example.test"])
        self.assertEqual(turn_urls_from_setting("turns:[2001:db8::1]:5349?transport=tcp"), ["turns:[2001:db8::1]:5349?transport=tcp"])
        self.assertEqual(turn_urls_from_setting(""), [])
        for value in (None, [], "stun:a.example.test", "https://a.example.test", "turn:user:hidden@a.example.test", "turn:a.example.test:0",
                      "turn:a.example.test:65536", "turn:a.example.test/path", "turn:a.example.test?transport=sctp", "turn:a b.example.test",
                      "turn:a.example.test?transport=udp&x=hidden", "turn:[:::]:3478", "turns:a.example.test:5349?transport=udp",
                      ",".join(f"turn:h{index}.example.test" for index in range(MAX_URLS + 1))):
            with self.subTest(value=value):
                with self.assertRaisesRegex(RuntimeError, "TURN_URLS") as caught:
                    turn_urls_from_setting(value)
                self.assertNotIn("hidden", str(caught.exception))

    def test_incomplete_settings_fail_without_exposing_values(self):
        for values in ({"TURN_URLS": ""}, {"TURN_URLS": "turn:user:hidden-url@x.example.test"}, {"TURN_SHARED_SECRET": ""},
                       {"TURN_SHARED_SECRET": "hidden-short"}, {"TURN_SHARED_SECRET": "change-me-" + "h" * 40},
                       {"TURN_SHARED_SECRET": "hidden with spaces " + "h" * 40}, {"TURN_SHARED_SECRET": TEST_SECRET + "\n"},
                       {"TURN_TTL_SECONDS": "5"}, {"TURN_TTL_SECONDS": "999999"}, {"TURN_TTL_SECONDS": "hidden"}):
            with self.subTest(fields=list(values)):
                with self.assertRaises(RuntimeError) as caught:
                    self.settings(**values)
                self.assertIn("TURN_", str(caught.exception))
                for secret in ("hidden", "change-me", TEST_SECRET):
                    self.assertNotIn(secret, str(caught.exception))

    def test_secret_and_ttl_rules(self):
        self.assertTrue(valid_turn_secret(TEST_SECRET))
        for value in (None, 5, "", "short", " " + TEST_SECRET, "example" + "x" * 40, "password" + "x" * 40, "x" * 31):
            self.assertFalse(valid_turn_secret(value))
        self.assertEqual([valid_turn_ttl(value) for value in ("600", 86400, "599", "86401", "x", None)], [600, 86400, None, None, None, None])


class TurnEndpointTests(unittest.TestCase):
    def app(self, **changes):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        return create_app({
            "TESTING": True, "SECRET_KEY": "turn-endpoint-test-only-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "turn.sqlite3"), "MULTIROOM_ENABLED": False,
            "WEBRTC_STUN_URLS": "stun:stun.example.test:19302", "TURN_ENABLED": "0", "TURN_URLS": "", "TURN_SHARED_SECRET": "", **changes,
        })

    def enabled(self, **changes):
        return self.app(TURN_ENABLED="1", TURN_URLS=URLS, TURN_SHARED_SECRET=TEST_SECRET, **changes)

    def test_disabled_endpoint_is_unchanged(self):
        response = self.app().test_client().get("/api/ice")
        self.assertEqual(response.get_json(), {"iceServers": [{"urls": ["stun:stun.example.test:19302"]}], "iceTransportPolicy": "all"})
        self.assertEqual(response.headers["Cache-Control"], "no-store")

    def test_guests_get_fresh_credentials_that_are_not_cached(self):
        client = self.enabled().test_client()
        first, second = client.get("/api/ice"), client.get("/api/ice")
        self.assertEqual(first.headers["Cache-Control"], "no-store")
        for response in (first, second):
            body = response.get_data(as_text=True)
            self.assertNotIn(TEST_SECRET, body)
            self.assertNotIn("TURN_", body)
        turn = [response.get_json()["iceServers"][-1] for response in (first, second)]
        self.assertEqual(turn[0]["urls"], URLS.split(","))
        self.assertNotEqual(turn[0]["username"], turn[1]["username"])
        self.assertEqual(turn[0]["credential"], turn_password(TEST_SECRET, turn[0]["username"]))

    def test_relay_only_switch_changes_the_policy_only(self):
        data = self.enabled(TURN_RELAY_ONLY="1").test_client().get("/api/ice").get_json()
        self.assertEqual(data["iceTransportPolicy"], "relay")
        self.assertEqual(len(data["iceServers"]), 2)

    def test_incomplete_settings_stop_the_application(self):
        with self.assertRaisesRegex(RuntimeError, "TURN_URLS"):
            self.app(TURN_ENABLED="1", TURN_SHARED_SECRET=TEST_SECRET)
        with self.assertRaisesRegex(RuntimeError, "TURN_SHARED_SECRET") as caught:
            self.app(TURN_ENABLED="1", TURN_URLS=URLS, TURN_SHARED_SECRET="hidden-short")
        self.assertNotIn("hidden-short", str(caught.exception))


class TurnDeploymentTests(unittest.TestCase):
    def turn_errors(self, **values):
        return check_config.validate_turn({"TURN_ENABLED": "1", "TURN_URLS": URLS, "TURN_SHARED_SECRET": TEST_SECRET, **values})

    def test_config_check_requires_complete_settings_when_enabled(self):
        self.assertEqual(self.turn_errors(), [])
        self.assertEqual(self.turn_errors(TURN_TTL_SECONDS="7200", TURN_RELAY_ONLY="1"), [])
        for values in ({"TURN_ENABLED": "yes"}, {"TURN_URLS": ""}, {"TURN_URLS": "stun:x.example.test"}, {"TURN_SHARED_SECRET": "hidden-short"},
                       {"TURN_SHARED_SECRET": ""}, {"TURN_TTL_SECONDS": "1"}, {"TURN_RELAY_ONLY": "2"}, {"SECRET_KEY": TEST_SECRET}):
            with self.subTest(fields=list(values)):
                errors = self.turn_errors(**values)
                self.assertTrue(errors)
                self.assertNotIn("hidden-short", " ".join(errors))
                self.assertNotIn(TEST_SECRET, " ".join(errors))

    def test_config_check_requires_blank_settings_when_disabled(self):
        blank = {"TURN_ENABLED": "0", "TURN_URLS": "", "TURN_SHARED_SECRET": "", "TURN_RELAY_ONLY": "0"}
        self.assertEqual(check_config.validate_turn(blank), [])
        self.assertEqual(check_config.validate_turn({}), [])
        for values in ({"TURN_URLS": URLS}, {"TURN_SHARED_SECRET": TEST_SECRET}, {"TURN_RELAY_ONLY": "1"}):
            with self.subTest(fields=list(values)):
                self.assertEqual(len(check_config.validate_turn({**blank, **values})), 1)

    def test_templates_are_blank_and_disabled(self):
        for name in (".env.example", "deploy/.env.example"):
            text = (ROOT / name).read_text(encoding="utf-8")
            with self.subTest(name=name):
                self.assertIn("\nTURN_ENABLED=0\n", text)
                self.assertIn("\nTURN_RELAY_ONLY=0\n", text.rstrip("\n") + "\n")
                for field in ("TURN_URLS", "TURN_SHARED_SECRET", "TURN_TTL_SECONDS"):
                    self.assertIn(f"\n{field}=\n", text)

    def test_coturn_template_has_no_secret_and_matches_the_port_list(self):
        conf = (ROOT / "deploy/coturn/turnserver.conf.example").read_text(encoding="utf-8")
        ports = (ROOT / "deploy/coturn/PORTS.md").read_text(encoding="utf-8")
        guide = (ROOT / "deploy/DEPLOY.md").read_text(encoding="utf-8")
        directives = [line for line in conf.splitlines() if line and not line.startswith("#")]
        self.assertFalse([line for line in directives if line.startswith(("static-auth-secret", "user=", "lt-cred-mech"))])
        for required in ("use-auth-secret", "fingerprint", "no-cli", "no-multicast-peers", "listening-port=3478", "tls-listening-port=5349",
                         "allowed-peer-ip=<VM_PRIVATE_IP>", "denied-peer-ip=10.0.0.0-10.255.255.255", "denied-peer-ip=127.0.0.0-127.255.255.255"):
            self.assertIn(required, directives)
        low, high = (re.search(rf"^{name}-port=(\d+)$", conf, re.M).group(1) for name in ("min", "max"))
        for text in (ports, guide):
            self.assertIn(f"{low}–{high}", text)
            for port in ("3478", "5349"):
                self.assertIn(port, text)
        self.assertNotRegex(conf, r"\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b(?!-)(?<!255)", "範本不含真實 IP")

    def test_release_package_includes_turn_and_the_template(self):
        self.assertIn("turn.py", package_release.ROOT_FILES)
        self.assertIn("turn.py", package_release.PRODUCTION_ROOT_FILES)
        self.assertIn("coturn/turnserver.conf.example", package_release.PRODUCTION_DEPLOY_FILES)
        self.assertNotIn("coturn/PORTS.md", package_release.PRODUCTION_DEPLOY_FILES)

    def test_settings_object_is_immutable(self):
        settings = TurnSettings(urls=("turn:x.example.test",), secret=TEST_SECRET)
        with self.assertRaises(AttributeError):
            settings.secret = "other"


if __name__ == "__main__":
    unittest.main()
