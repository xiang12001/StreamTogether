"""Step 04：帳號安全與權限測試；只使用獨立的暫存 SQLite。"""

from contextlib import closing
import hashlib
from pathlib import Path
import sqlite3
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

from werkzeug.security import check_password_hash

from app import create_app
from auth import get_current_user, session_token_hash
from database import StorageError


class AccountTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.database_path = Path(directory.name) / "accounts.sqlite3"
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "account-test-dummy-key",
            "DATABASE_BACKEND": "sqlite", "SQLITE_PATH": str(self.database_path),
            "SESSION_HOURS": 12,
        })
        self.client = self.app.test_client()

    def token(self, client=None, page="/login"):
        client = client or self.client
        client.get(page)
        with client.session_transaction() as state:
            return state["csrf_token"]

    def register(self, client=None, username="測試用戶", password="dummy-password-123", **overrides):
        client = client or self.client
        data = {
            "username": username, "password": password, "password_confirm": password,
            "csrf_token": self.token(client, "/register"),
        }
        data.update(overrides)
        return client.post("/register", data=data)

    def login(self, client=None, username="測試用戶", password="dummy-password-123", **overrides):
        client = client or self.client
        data = {"username": username, "password": password, "csrf_token": self.token(client)}
        data.update(overrides)
        return client.post("/login", data=data)

    def logout(self, client=None):
        client = client or self.client
        return client.post("/logout", data={"csrf_token": self.token(client, "/logout")})

    def current_user(self, client=None):
        client = client or self.client
        with client.session_transaction() as state:
            state_copy = dict(state)
        with self.app.test_request_context():
            from flask import session
            session.update(state_copy)
            return get_current_user()

    def test_account_pages_and_assets_are_available(self):
        for path in ("/register", "/login", "/logout", "/static/css/auth.css"):
            with self.subTest(path=path):
                response = self.client.get(path)
                self.addCleanup(response.close)
                self.assertEqual(response.status_code, 200)
        self.assertIn('name="csrf_token"', self.client.get("/register").get_data(as_text=True))

    def test_registration_hashes_password_and_logs_in(self):
        response = self.register()
        self.assertEqual(response.status_code, 302)
        self.assertEqual(self.current_user()["username"], "測試用戶")
        row = self.app.extensions["db_store"].find_user_by_key("測試用戶")
        self.assertTrue(row["password_hash"].startswith("scrypt:"))
        self.assertNotEqual(row["password_hash"], "dummy-password-123")
        self.assertTrue(check_password_hash(row["password_hash"], "dummy-password-123"))
        with self.client.session_transaction() as state:
            self.assertNotIn("password", state)
            self.assertNotIn("password_hash", state)
            self.assertTrue(state.permanent)

    def test_unicode_normalization_and_casefold_prevent_duplicate_accounts(self):
        self.assertEqual(self.register(username=" Ａlice_中文 ").status_code, 302)
        self.assertEqual(self.current_user()["username"], "Alice_中文")
        other = self.app.test_client()
        response = self.register(other, username="alice_中文")
        self.assertEqual(response.status_code, 409)
        self.assertIsNone(self.current_user(other))

    def test_registration_rejects_invalid_names_passwords_and_mismatch(self):
        cases = [
            {"username": ""}, {"username": "  "}, {"username": "名" * 31},
            {"username": "<script>"}, {"username": "two words"},
            {"username": "nul\x00user"},
            {"password": "short", "password_confirm": "short"},
            {"password": " " * 8, "password_confirm": " " * 8},
            {"password": "x" * 129, "password_confirm": "x" * 129},
            {"password_confirm": "different-password"},
            {"password": "invalid\x00password", "password_confirm": "invalid\x00password"},
        ]
        for values in cases:
            with self.subTest(values=repr(values)):
                self.assertEqual(self.register(**values).status_code, 400)
                self.assertIsNone(self.current_user())
        with closing(sqlite3.connect(self.database_path)) as connection:
            self.assertEqual(connection.execute("SELECT count(*) FROM users").fetchone()[0], 0)

    def test_all_state_changing_forms_require_csrf(self):
        self.token()
        for path, data in (
            ("/register", {"username": "forged", "password": "dummy-password", "password_confirm": "dummy-password"}),
            ("/login", {"username": "forged", "password": "dummy-password"}),
            ("/logout", {}),
        ):
            with self.subTest(path=path):
                self.assertEqual(self.client.post(path, data=data).status_code, 400)
                data["csrf_token"] = "forged-token"
                self.assertEqual(self.client.post(path, data=data).status_code, 400)
        self.assertIsNone(self.current_user())

    def test_login_accepts_canonical_name_and_rejects_wrong_credentials(self):
        self.register(username="Alice")
        self.logout()
        for username, password in (("Alice", "incorrect-password"), ("unknown", "dummy-password-123"), ("<bad>", "dummy-password-123")):
            with self.subTest(username=username):
                self.assertEqual(self.login(username=username, password=password).status_code, 401)
                self.assertIsNone(self.current_user())
        self.assertEqual(self.login(username="ａｌｉｃｅ").status_code, 302)
        self.assertEqual(self.current_user()["username"], "Alice")

    def test_logout_get_is_confirmation_post_revokes_database_session(self):
        self.register()
        with self.client.session_transaction() as state:
            old_state = dict(state)
        self.assertEqual(self.client.get("/logout").status_code, 200)
        self.assertIsNotNone(self.current_user())
        callback = Mock()
        self.app.extensions["auth_revoked_callback"] = callback
        self.assertEqual(self.logout().status_code, 302)
        self.assertIsNone(self.current_user())
        token_hash = hashlib.sha256(old_state["login_token"].encode("ascii")).hexdigest()
        callback.assert_called_once_with(token_hash)
        self.assertIsNone(self.app.extensions["db_store"].resolve_login_session(token_hash))
        # 模擬已建立 WebSocket 留存的 Flask session；DB 撤銷後仍必須失效。
        with self.app.test_request_context():
            from flask import session
            session.update(old_state)
            self.assertIsNone(get_current_user())

    def test_new_login_rotates_csrf_token_and_revokes_previous_login(self):
        self.register()
        with self.client.session_transaction() as state:
            old_csrf, old_token = state["csrf_token"], state["login_token"]
        callback = Mock()
        self.app.extensions["auth_revoked_callback"] = callback
        self.assertEqual(self.login().status_code, 302)
        with self.client.session_transaction() as state:
            self.assertNotEqual(state["login_token"], old_token)
            self.assertNotEqual(state["csrf_token"], old_csrf)
        token_hash = hashlib.sha256(old_token.encode("ascii")).hexdigest()
        self.assertIsNone(self.app.extensions["db_store"].resolve_login_session(token_hash))
        callback.assert_called_once_with(token_hash)

    def test_expired_login_is_not_authorized(self):
        self.register()
        with patch("database.time.time", return_value=time.time() + 13 * 3600):
            self.assertIsNone(self.current_user())
            self.assertEqual(self.client.get("/broadcast").status_code, 302)

    def test_login_redirect_only_accepts_local_paths(self):
        self.register()
        values = ["https://example.com", "//example.com", "/\\example.com", "/%2fexample.com", "/%252fexample.com", "/%0d%0aLocation:bad", "/logout"]
        for value in values:
            with self.subTest(next=value):
                response = self.login(next=value)
                self.assertEqual(response.status_code, 302)
                self.assertEqual(response.headers["Location"], "/")
        response = self.login(next="/watch?test=1")
        self.assertEqual(response.headers["Location"], "/watch?test=1")

    def test_guest_routes_and_authenticated_broadcast(self):
        for route in ("/", "/watch", "/health"):
            self.assertEqual(self.client.get(route).status_code, 200)
        for route in ("/broadcast", "/chat"):
            response = self.client.get(route)
            self.assertEqual(response.status_code, 302)
            self.assertIn("/login?next=", response.headers["Location"])
        self.register()
        self.assertEqual(self.client.get("/broadcast").status_code, 200)
        self.assertEqual(self.client.get("/chat").status_code, 200)

    def test_session_cookie_has_security_flags_and_no_password(self):
        response = self.register()
        cookie = response.headers["Set-Cookie"]
        self.assertIn("HttpOnly", cookie)
        self.assertIn("SameSite=Lax", cookie)
        self.assertNotIn("dummy-password-123", cookie)

    def test_passwords_are_not_redisplayed_and_names_are_html_escaped(self):
        response = self.register(username='<img src=x onerror="alert(1)">')
        page = response.get_data(as_text=True)
        self.assertNotIn("dummy-password-123", page)
        self.assertNotIn('<img src=x onerror="alert(1)">', page)
        self.assertIn("&lt;img", page)

    def test_database_failure_returns_503_without_exposing_details(self):
        self.token(page="/register")
        store = self.app.extensions["db_store"]
        with patch.object(store, "create_user", side_effect=StorageError("dummy-private-db-password")):
            with self.assertLogs(self.app.logger, level="ERROR") as logs:
                response = self.register()
        self.assertEqual(response.status_code, 503)
        self.assertNotIn("dummy-private-db-password", response.get_data(as_text=True))
        self.assertNotIn("dummy-private-db-password", " ".join(logs.output))

    def test_only_hash_of_random_login_token_is_sent_to_store(self):
        store = self.app.extensions["db_store"]
        with patch.object(store, "create_login_session", wraps=store.create_login_session) as create_session:
            self.register()
        with self.client.session_transaction() as state:
            raw = state["login_token"]
        args = create_session.call_args.args
        self.assertEqual(args[1], hashlib.sha256(raw.encode("ascii")).hexdigest())
        self.assertNotEqual(args[1], raw)
        with self.app.test_request_context():
            from flask import session
            session["login_token"] = raw
            self.assertEqual(session_token_hash(), args[1])
            session["login_token"] = "invalid"
            self.assertIsNone(session_token_hash())


if __name__ == "__main__":
    unittest.main()
