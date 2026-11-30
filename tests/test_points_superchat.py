"""每日領點與斗內留言：只使用暫存 SQLite 與 MySQL 替身；不連線正式資料庫，也不碰本機 instance/。"""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timezone
import hashlib
import os
from pathlib import Path
import sqlite3
import tempfile
from threading import Barrier
import time
import unittest
from unittest.mock import MagicMock, patch
import uuid

import pymysql

from app import create_app, socketio
from database import (
    DAILY_CLAIM_POINTS, GIFT_MESSAGE_MAX_LENGTH, MYSQL_ADD_GIFT_MESSAGE, SQLITE_ADD_GIFT_MESSAGE,
    STARTING_POINTS, MySQLStore, PointsClaimError, SQLiteStore, StorageError, create_store,
)
from gifts import GIFTS, daily_status, gift_message, seconds_until_taiwan_midnight, taiwan_today
from tests.helpers import (
    GIFT_ERA_ROWS, STEP04_ROWS, create_gift_era_database, csrf_from, gift_era_rows, login_user,
)


BASE_DIR = Path(__file__).resolve().parents[1]
WEBRTC = "/webrtc"
CHAT = "/chat"
GIFT_ERA_EXPECTED = {**STEP04_ROWS, **GIFT_ERA_ROWS}


def utc(*parts):
    return datetime(*parts, tzinfo=timezone.utc).timestamp()


class TaiwanDateTests(unittest.TestCase):
    def test_taiwan_day_starts_at_utc_sixteen(self):
        # 台灣 UTC+8：UTC 15:59:59 仍是 11/11 23:59:59，16:00:00 起是 11/12。
        self.assertEqual(taiwan_today(utc(2026, 11, 11, 15, 59, 59)), "2026-11-11")
        self.assertEqual(taiwan_today(utc(2026, 11, 11, 16, 0, 0)), "2026-11-12")
        self.assertEqual(taiwan_today(utc(2026, 12, 31, 16, 0, 0)), "2027-01-01")
        self.assertRegex(taiwan_today(), r"^\d{4}-\d{2}-\d{2}$")

    def test_seconds_until_taiwan_midnight(self):
        self.assertEqual(seconds_until_taiwan_midnight(utc(2026, 11, 11, 15, 59, 59)), 1)
        self.assertEqual(seconds_until_taiwan_midnight(utc(2026, 11, 11, 16, 0, 0)), 86400)
        # 台灣中午 12:00 距午夜 12 小時；不足一秒時無條件進位，至少 1 秒。
        self.assertEqual(seconds_until_taiwan_midnight(utc(2026, 11, 11, 4, 0, 0)), 43200)
        self.assertEqual(seconds_until_taiwan_midnight(utc(2026, 11, 11, 15, 59, 59) + 0.5), 1)

    def test_daily_status_shape(self):
        now = utc(2026, 11, 11, 4, 0, 0)
        self.assertEqual(daily_status(True, now), {
            "date": "2026-11-11", "amount": DAILY_CLAIM_POINTS, "claimed": True, "reset_in": 43200,
        })
        self.assertEqual(DAILY_CLAIM_POINTS, 500)


class GiftMessageValidationTests(unittest.TestCase):
    def test_optional_message_follows_chat_rules(self):
        for data in (None, {}, {"gift": "rose"}, {"message": None}, {"message": ""}, {"message": "  \n "}):
            with self.subTest(data=data):
                self.assertIsNone(gift_message(data))
        self.assertEqual(gift_message({"message": "  加油！  "}), "加油！")
        self.assertEqual(gift_message({"message": "😀" * GIFT_MESSAGE_MAX_LENGTH}), "😀" * 50)
        self.assertEqual(gift_message({"message": "<b>原文</b>"}), "<b>原文</b>")
        for value in ("字" * 51, "a\x00b", "\ud800", 123, ["x"], {"text": "x"}, True):
            with self.subTest(value=repr(value)[:20]), self.assertRaises(ValueError):
                gift_message({"message": value})


class SchemaTests(unittest.TestCase):
    def test_both_schemas_define_unique_daily_claim_and_message_limit(self):
        for name in ("schema.sql", "schema.mysql.sql"):
            with self.subTest(schema=name):
                text = (BASE_DIR / name).read_text(encoding="utf-8")
                self.assertIn("CREATE TABLE IF NOT EXISTS daily_point_claims", text)
                self.assertIn("CONSTRAINT uq_daily_point_claims_user_date UNIQUE (user_id, claim_date)", text)
                self.assertRegex(text, r"message IS NULL OR (CHAR_)?(?i:length)\(message\) BETWEEN 1 AND 50")
                self.assertNotRegex(text, r"(?i)\b(DROP|DELETE|TRUNCATE|UPDATE)\b")
        self.assertEqual(GIFT_MESSAGE_MAX_LENGTH, 50)
        for statement in (SQLITE_ADD_GIFT_MESSAGE, MYSQL_ADD_GIFT_MESSAGE):
            self.assertTrue(statement.startswith("ALTER TABLE gift_transactions ADD COLUMN message"))
            self.assertIn("BETWEEN 1 AND 50", statement)
            self.assertNotIn("NOT NULL", statement)


class SQLiteStoreTestCase(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.path = self.directory / "points.sqlite3"
        self.store = create_store({"DATABASE_BACKEND": "sqlite", "SQLITE_PATH": str(self.path)}, BASE_DIR)
        self.receiver = self.store.create_user("主播", "主播", "dummy-test-hash")

    def login(self, username="觀眾", user=None, expires_in=600):
        user = user or self.store.create_user(username, username.casefold(), "dummy-test-hash")
        token = hashlib.sha256(uuid.uuid4().bytes).hexdigest()
        self.store.create_login_session(user["id"], token, int(time.time()) + expires_in)
        return user, token

    def query(self, sql, parameters=()):
        with closing(sqlite3.connect(self.path)) as connection:
            return connection.execute(sql, parameters).fetchall()

    def points(self, user_id):
        return self.query("SELECT points FROM users WHERE id = ?", (user_id,))[0][0]

    def claims(self):
        return self.query("SELECT user_id, claim_date, amount, balance_after FROM daily_point_claims ORDER BY id")


class SQLiteDailyClaimTests(SQLiteStoreTestCase):
    def test_claim_adds_points_and_keeps_record(self):
        user, token = self.login()
        record = self.store.claim_daily_points(token, claim_date="2026-11-11")
        self.assertEqual((record["amount"], record["balance"], record["claim_date"]),
                         (DAILY_CLAIM_POINTS, STARTING_POINTS + 500, "2026-11-11"))
        self.assertEqual(self.points(user["id"]), STARTING_POINTS + 500)
        self.assertEqual(self.claims(), [(user["id"], "2026-11-11", 500, STARTING_POINTS + 500)])
        created = self.query("SELECT created_at FROM daily_point_claims")[0][0]
        self.assertEqual(created, record["created_at"])

    def test_second_claim_same_day_is_rejected_without_changes(self):
        user, token = self.login()
        self.store.claim_daily_points(token, claim_date="2026-11-11")
        with self.assertRaises(PointsClaimError) as caught:
            self.store.claim_daily_points(token, claim_date="2026-11-11")
        self.assertEqual((caught.exception.code, caught.exception.balance), ("ALREADY_CLAIMED", 1500))
        self.assertEqual(self.points(user["id"]), 1500)
        self.assertEqual(len(self.claims()), 1)

    def test_next_day_claims_again_and_history_is_kept(self):
        user, token = self.login()
        self.store.claim_daily_points(token, claim_date="2026-11-11")
        record = self.store.claim_daily_points(token, claim_date="2026-11-12")
        self.assertEqual(record["balance"], 2000)
        self.assertEqual(self.claims(), [(user["id"], "2026-11-11", 500, 1500),
                                         (user["id"], "2026-11-12", 500, 2000)])
        # 不同帳號同一天各自可領。
        other, other_token = self.login("另一位")
        self.assertEqual(self.store.claim_daily_points(other_token, claim_date="2026-11-12")["balance"], 1500)

    def test_unique_constraint_blocks_duplicates_inside_the_database(self):
        # 繞過程式直接寫入：同帳號同一天第二列一定被資料庫拒絕，不依賴前端或程式先查詢。
        user, token = self.login()
        self.store.claim_daily_points(token, claim_date="2026-11-11")
        with closing(sqlite3.connect(self.path)) as connection, self.assertRaises(sqlite3.IntegrityError) as caught:
            connection.execute(
                "INSERT INTO daily_point_claims (user_id, claim_date, amount, balance_after, created_at) "
                "VALUES (?, '2026-11-11', 500, 2000, 'test')", (user["id"],),
            )
        self.assertIn("UNIQUE", str(caught.exception))
        self.assertEqual(len(self.claims()), 1)

    def test_concurrent_claims_with_same_token_succeed_once(self):
        user, token = self.login()
        barrier = Barrier(8, timeout=10)

        def attempt(_):
            barrier.wait()
            try:
                return self.store.claim_daily_points(token, claim_date="2026-11-11")["balance"]
            except PointsClaimError as error:
                return error.code

        with ThreadPoolExecutor(max_workers=8) as executor:
            results = list(executor.map(attempt, range(8)))
        self.assertEqual([result for result in results if isinstance(result, int)], [1500])
        self.assertEqual(results.count("ALREADY_CLAIMED"), 7)
        self.assertEqual(self.points(user["id"]), 1500)
        self.assertEqual(len(self.claims()), 1)

    def test_concurrent_claims_from_two_sessions_and_store_instances_succeed_once(self):
        # 模擬同一帳號開兩個分頁（兩個登入工作階段），每個請求各自建立連線。
        user, first = self.login()
        _, second = self.login(user=user)
        barrier = Barrier(8, timeout=10)

        def attempt(index):
            store = SQLiteStore(self.path)
            barrier.wait()
            try:
                store.claim_daily_points(first if index % 2 else second, claim_date="2026-11-11")
                return "OK"
            except PointsClaimError as error:
                return error.code

        with ThreadPoolExecutor(max_workers=8) as executor:
            results = list(executor.map(attempt, range(8)))
        self.assertEqual(results.count("OK"), 1)
        self.assertEqual(results.count("ALREADY_CLAIMED"), 7)
        self.assertEqual(self.points(user["id"]), 1500)
        self.assertEqual(len(self.claims()), 1)

    def test_revoked_expired_or_missing_sessions_cannot_claim(self):
        user, token = self.login()
        self.store.revoke_login_session(token)
        _, expired = self.login("過期", expires_in=-1)
        for value in (token, expired, None, "unknown-hash"):
            with self.subTest(token=str(value)[:8]):
                self.assertIsNone(self.store.claim_daily_points(value, claim_date="2026-11-11"))
        self.assertEqual(self.points(user["id"]), STARTING_POINTS)
        self.assertEqual(self.claims(), [])

    def test_invalid_amount_or_date_is_rejected_without_changes(self):
        user, token = self.login()
        for amount in (0, -500, 1.5, "500", True, None):
            with self.subTest(amount=amount), self.assertRaises(ValueError):
                self.store.claim_daily_points(token, claim_date="2026-11-11", amount=amount)
        # claim_date 由 schema 的 CHECK 限制為 YYYY-MM-DD。
        for claim_date in ("2026/11/11", "today", ""):
            with self.subTest(claim_date=claim_date), self.assertRaises(StorageError):
                self.store.claim_daily_points(token, claim_date=claim_date)
        self.assertEqual(self.points(user["id"]), STARTING_POINTS)
        self.assertEqual(self.claims(), [])

    def test_points_status_reports_balance_and_today_claim(self):
        user, token = self.login()
        self.assertEqual(self.store.get_points_status(token, "2026-11-11"),
                         {"balance": STARTING_POINTS, "claimed_today": False})
        self.store.claim_daily_points(token, claim_date="2026-11-11")
        self.assertEqual(self.store.get_points_status(token, "2026-11-11"),
                         {"balance": 1500, "claimed_today": True})
        self.assertEqual(self.store.get_points_status(token, "2026-11-12"),
                         {"balance": 1500, "claimed_today": False})
        self.assertIsNone(self.store.get_points_status(None, "2026-11-11"))
        self.assertIsNone(self.store.get_points_status("unknown-hash", "2026-11-11"))


class SQLiteGiftMessageTests(SQLiteStoreTestCase):
    def send(self, token, message=None):
        gift = GIFTS["rose"]
        return self.store.send_gift(token, gift_code=gift.code, price=gift.price, stream_id="s",
                                    receiver_id=self.receiver["id"], message=message)

    def test_message_is_stored_with_the_gift_and_optional(self):
        _, token = self.login()
        record = self.send(token, "<img src=x onerror=alert(1)> 加油😀")
        self.assertEqual(record["message"], "<img src=x onerror=alert(1)> 加油😀")
        self.assertIsNone(self.send(token)["message"])
        self.assertEqual(self.query("SELECT message FROM gift_transactions ORDER BY id"),
                         [("<img src=x onerror=alert(1)> 加油😀",), (None,)])

    def test_invalid_message_is_rejected_before_any_deduction(self):
        user, token = self.login()
        for message in ("", "字" * 51, 123, ["x"]):
            with self.subTest(message=repr(message)[:20]), self.assertRaises(ValueError):
                self.send(token, message)
        # 50 個字（emoji 算 1 字）剛好可以存。
        self.assertEqual(self.send(token, "😀" * 50)["message"], "😀" * 50)
        self.assertEqual(self.points(user["id"]), STARTING_POINTS - 10)
        self.assertEqual(self.query("SELECT COUNT(*) FROM gift_transactions")[0][0], 1)


class SQLiteGiftEraUpgradeTests(unittest.TestCase):
    def test_upgrade_only_adds_message_column_and_claim_table(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        path = Path(directory.name) / "gift-era.sqlite3"
        create_gift_era_database(path)
        store = SQLiteStore(path)
        store.initialize(BASE_DIR / "schema.sql")
        self.assertEqual(gift_era_rows(path), GIFT_ERA_EXPECTED, "既有帳號、點數、訊息與送禮紀錄完全不變")
        with closing(sqlite3.connect(path)) as connection:
            columns = [row[1] for row in connection.execute("PRAGMA table_info(gift_transactions)")]
            self.assertEqual(columns[-1], "message")
            self.assertEqual(connection.execute("SELECT message FROM gift_transactions").fetchall(), [(None,), (None,)])
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM daily_point_claims").fetchone()[0], 0)
            self.assertEqual(connection.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            self.assertEqual(connection.execute("PRAGMA foreign_key_check").fetchall(), [])
        # 每次 App 啟動都會重跑；不再改動資料。
        store.initialize(BASE_DIR / "schema.sql")
        self.assertEqual(gift_era_rows(path), GIFT_ERA_EXPECTED)
        # 既有登入工作階段可以直接領點，並送出附留言的禮物。
        self.assertEqual(store.claim_daily_points("d" * 64, claim_date="2026-11-11")["balance"], 990)
        record = store.send_gift("d" * 64, gift_code="rose", price=10, stream_id="s", receiver_id=8, message="嗨")
        self.assertEqual((record["balance"], record["message"]), (980, "嗨"))


class MySQLDailyClaimTests(unittest.TestCase):
    def setUp(self):
        self.config = {
            "DATABASE_BACKEND": "mysql", "MYSQL_HOST": "test.invalid", "MYSQL_PORT": "3307",
            "MYSQL_DATABASE": "dummy_test_database", "MYSQL_USER": "dummy_test_user",
            "MYSQL_PASSWORD": "dummy_test_password",
        }
        self.store = MySQLStore(self.config)
        self.connection = MagicMock()
        self.cursor = self.connection.cursor.return_value

    def executed(self):
        return [call.args for call in self.cursor.execute.call_args_list]

    def claim(self):
        with patch.object(self.store, "connect", return_value=self.connection):
            return self.store.claim_daily_points("c" * 64, claim_date="2026-11-11", now=1000)

    def test_claim_locks_session_then_inserts_before_adding_points(self):
        self.cursor.fetchone.side_effect = [{"id": 5, "username": "帳號", "points": 1000}]
        self.cursor.rowcount = 1
        self.cursor.lastrowid = 31
        record = self.claim()
        statements = self.executed()
        self.assertTrue(statements[0][0].endswith("FOR UPDATE"))
        self.assertEqual(statements[0][1], ("c" * 64, 1000))
        self.assertTrue(statements[1][0].startswith("INSERT INTO daily_point_claims"))
        self.assertEqual(statements[1][1][:4], (5, "2026-11-11", 500, 1500))
        self.assertEqual(statements[2], ("UPDATE users SET points = points + %s WHERE id = %s", (500, 5)))
        self.assertTrue(all("?" not in sql for sql, _ in statements))
        self.assertEqual((record["id"], record["balance"]), (31, 1500))
        self.connection.begin.assert_called_once()
        self.connection.commit.assert_called_once()
        self.connection.rollback.assert_not_called()

    def test_duplicate_key_becomes_already_claimed_and_rolls_back(self):
        self.cursor.fetchone.side_effect = [{"id": 5, "username": "帳號", "points": 1500}]
        self.cursor.execute.side_effect = [None, pymysql.IntegrityError(1062, "dummy duplicate entry")]
        with self.assertRaises(PointsClaimError) as caught:
            self.claim()
        self.assertEqual((caught.exception.code, caught.exception.balance), ("ALREADY_CLAIMED", 1500))
        self.assertFalse(any(sql.startswith("UPDATE") for sql, _ in self.executed()), "重複時不得加點")
        self.connection.rollback.assert_called_once()
        self.connection.commit.assert_not_called()

    def test_other_integrity_errors_are_hidden_storage_errors(self):
        self.cursor.fetchone.side_effect = [{"id": 5, "username": "帳號", "points": 1000}]
        self.cursor.execute.side_effect = [None, pymysql.IntegrityError(1452, "dummy_secret_value")]
        with self.assertRaises(StorageError) as caught:
            self.claim()
        self.assertNotIn("dummy_secret_value", str(caught.exception))
        self.connection.rollback.assert_called_once()

    def test_points_status_uses_one_parameterized_query(self):
        self.cursor.fetchone.return_value = {"points": 700, "claims": 1}
        with patch.object(self.store, "connect", return_value=self.connection):
            status = self.store.get_points_status("c" * 64, "2026-11-11", now=1000)
        self.assertEqual(status, {"balance": 700, "claimed_today": True})
        [(sql, parameters)] = self.executed()
        self.assertIn("daily_point_claims", sql)
        self.assertEqual(parameters, ("2026-11-11", "c" * 64, 1000))

    def test_gift_era_tables_only_gain_message_column(self):
        columns = [{"table_name": table, "column_name": column} for table, names in {
            "users": ("id", "username", "username_key", "password_hash", "created_at", "points"),
            "auth_sessions": ("token_hash", "user_id", "expires_at", "revoked_at", "created_at"),
            "messages": ("id", "user_id", "nickname", "content", "created_at"),
            "gift_transactions": ("id", "stream_id", "sender_id", "receiver_id", "gift_code", "price",
                                  "balance_after", "created_at"),
        }.items() for column in names]
        self.cursor.fetchall.side_effect = [
            columns,
            [{"index_name": "username_key", "column_name": "username_key", "sequence_number": 1}],
            [{"index_name": "PRIMARY", "column_name": "token_hash", "sequence_number": 1}],
        ]
        with patch("database.pymysql.connect", return_value=self.connection):
            create_store(self.config, BASE_DIR)
        statements = [sql for sql, *_ in self.executed()]
        self.assertEqual([sql for sql in statements if sql.startswith("ALTER TABLE")], [MYSQL_ADD_GIFT_MESSAGE])
        self.assertTrue(any("CREATE TABLE IF NOT EXISTS daily_point_claims" in sql for sql in statements))
        for sql in statements:
            self.assertNotRegex(sql, r"(?i)\b(UPDATE|DELETE|DROP|TRUNCATE)\b")
        self.connection.commit.assert_called_once()


class PointsSocketTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "points-socket.sqlite3"
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "points-test-only-dummy-key",
            "DATABASE_BACKEND": "sqlite", "SQLITE_PATH": str(self.path),
        })
        self.clients = []
        self.addCleanup(self.disconnect_clients)

    def disconnect_clients(self):
        for client, namespace in self.clients:
            if client.is_connected(namespace):
                client.disconnect(namespace=namespace)

    def socket(self, http_client=None, namespace=WEBRTC):
        client = socketio.test_client(self.app, namespace=namespace,
                                      flask_test_client=http_client or self.app.test_client())
        self.assertTrue(client.is_connected(namespace))
        self.clients.append((client, namespace))
        return client

    def send(self, client, event, data=None):
        return client.emit(event, data, namespace=WEBRTC, callback=True)

    def received(self, client, event, namespace=WEBRTC):
        return [item["args"][0] for item in client.get_received(namespace) if item["name"] == event]

    def viewer(self, username=None):
        http_client = login_user(self.app, username=username) if username else None
        client = self.socket(http_client)
        self.assertTrue(self.send(client, "viewer:join")["ok"])
        return client, http_client

    def live(self):
        host_http = login_user(self.app, username="主播甲")
        host = self.socket(host_http)
        result = self.send(host, "broadcast:start", {"camera_enabled": True, "mic_enabled": True})
        self.assertTrue(result["ok"], result)
        return host, result["state"]

    def query(self, sql, parameters=()):
        with closing(sqlite3.connect(self.path)) as connection:
            return connection.execute(sql, parameters).fetchall()

    def points(self, username):
        return self.query("SELECT points FROM users WHERE username = ?", (username,))[0][0]

    # ===== 每日領點 =====
    def test_claim_works_without_live_stream_and_only_once_per_day(self):
        client = self.socket(login_user(self.app, username="觀眾甲"))
        result = self.send(client, "points:claim")
        self.assertTrue(result["ok"], result)
        self.assertEqual((result["balance"], result["amount"]), (STARTING_POINTS + 500, 500))
        self.assertEqual(result["daily"]["claimed"], True)
        self.assertEqual(result["daily"]["date"], taiwan_today())
        again = self.send(client, "points:claim")
        self.assertEqual((again["ok"], again["code"], again["balance"]), (False, "ALREADY_CLAIMED", 1500))
        self.assertTrue(again["daily"]["claimed"])
        self.assertEqual(self.points("觀眾甲"), 1500)
        self.assertEqual(self.query("SELECT claim_date, amount, balance_after FROM daily_point_claims"),
                         [(taiwan_today(), 500, 1500)])
        # 領點不廣播給其他連線。
        self.assertEqual([item["name"] for item in client.get_received(WEBRTC) if "points" in item["name"]], [])

    def test_claim_payload_cannot_choose_amount_or_date(self):
        client = self.socket(login_user(self.app, username="觀眾甲"))
        result = self.send(client, "points:claim", {"amount": 999999, "claim_date": "2000-01-01"})
        self.assertEqual(result["balance"], 1500)
        self.assertEqual(self.query("SELECT claim_date, amount FROM daily_point_claims"), [(taiwan_today(), 500)])

    def test_new_taiwan_day_allows_another_claim(self):
        client = self.socket(login_user(self.app, username="觀眾甲"))
        with patch("gifts.taiwan_today", return_value="2026-11-11"):
            self.assertTrue(self.send(client, "points:claim")["ok"])
            self.assertEqual(self.send(client, "points:claim")["code"], "ALREADY_CLAIMED")
        with patch("gifts.taiwan_today", return_value="2026-11-12"):
            self.assertEqual(self.send(client, "points:claim")["balance"], 2000)
        self.assertEqual(self.query("SELECT claim_date FROM daily_point_claims ORDER BY id"),
                         [("2026-11-11",), ("2026-11-12",)])

    def test_guest_and_logged_out_socket_cannot_claim(self):
        guest = self.socket()
        self.assertEqual(self.send(guest, "points:claim")["code"], "AUTH_REQUIRED")
        http_client = login_user(self.app, username="觀眾甲")
        client = self.socket(http_client)
        response = http_client.post("/logout", data={"csrf_token": csrf_from(http_client, "/logout")})
        self.assertEqual(response.status_code, 302)
        # 舊 socket 仍保有 session 副本，但交易內重新驗證登入，已撤銷就不能領。
        self.assertEqual(self.send(client, "points:claim")["code"], "AUTH_REQUIRED")
        self.assertEqual(self.points("觀眾甲"), STARTING_POINTS)
        self.assertEqual(self.query("SELECT COUNT(*) FROM daily_point_claims")[0][0], 0)

    def test_sync_reports_daily_status(self):
        guest = self.socket()
        self.assertIsNone(self.send(guest, "gift:sync")["daily"])
        client = self.socket(login_user(self.app, username="觀眾甲"))
        before = self.send(client, "gift:sync")
        self.assertEqual(before["balance"], STARTING_POINTS)
        self.assertEqual({key: before["daily"][key] for key in ("date", "amount", "claimed")},
                         {"date": taiwan_today(), "amount": 500, "claimed": False})
        self.assertTrue(1 <= before["daily"]["reset_in"] <= 86400)
        self.send(client, "points:claim")
        after = self.send(client, "gift:sync")
        self.assertEqual((after["balance"], after["daily"]["claimed"]), (1500, True))

    # ===== 斗內留言 =====
    def test_gift_message_is_stored_and_reaches_host_viewers_and_chat(self):
        host, state = self.live()
        viewer, viewer_http = self.viewer("觀眾甲")
        guest, _ = self.viewer()
        chat = self.socket(viewer_http, CHAT)
        chat.get_received(CHAT)
        for client in (host, viewer, guest):
            client.get_received(WEBRTC)
        text = "<img src=x onerror=alert(1)> 加油😀"
        result = self.send(viewer, "gift:send", {"gift": "rocket", "message": f"  {text}  "})
        self.assertTrue(result["ok"], result)
        show = result["gift"]
        self.assertEqual((show["message"], show["sender"], show["stream_id"]), (text, "觀眾甲", state["stream_id"]))
        for client in (host, viewer, guest):
            self.assertEqual(self.received(client, "gift:show"), [show])
        [line] = self.received(chat, "chat:gift", CHAT)
        self.assertEqual((line["message"], line["gift_name"], line["id"]), (text, "火箭", show["id"]))
        self.assertEqual(self.query("SELECT message, price FROM gift_transactions"), [(text, 200)])
        # 留言只存在送禮紀錄，不寫進聊天訊息表。
        self.assertEqual(self.query("SELECT COUNT(*) FROM messages")[0][0], 0)

    def test_blank_or_missing_message_is_stored_as_null(self):
        self.live()
        viewer, _ = self.viewer("觀眾甲")
        for data in ({"gift": "rose"}, {"gift": "rose", "message": None}, {"gift": "rose", "message": "  \n  "}):
            with self.subTest(data=data):
                result = self.send(viewer, "gift:send", data)
                self.assertTrue(result["ok"], result)
                self.assertIsNone(result["gift"]["message"])
        self.assertEqual(self.query("SELECT message FROM gift_transactions"), [(None,)] * 3)

    def test_invalid_messages_are_rejected_without_deduction_or_broadcast(self):
        host, _ = self.live()
        viewer, _ = self.viewer("觀眾甲")
        host.get_received(WEBRTC)
        self.assertTrue(self.send(viewer, "gift:send", {"gift": "rose", "message": "字" * 50})["ok"])
        host.get_received(WEBRTC)
        for message in ("字" * 51, "a\x00b", "\ud800", 123, ["x"], {"text": "x"}, True):
            with self.subTest(message=repr(message)[:20]):
                result = self.send(viewer, "gift:send", {"gift": "rose", "message": message})
                self.assertEqual((result["ok"], result["code"]), (False, "INVALID_MESSAGE"))
        self.assertEqual(self.points("觀眾甲"), STARTING_POINTS - 10)
        self.assertEqual(self.query("SELECT COUNT(*) FROM gift_transactions")[0][0], 1)
        self.assertEqual(self.received(host, "gift:show"), [])

    def test_pages_render_claim_message_voice_and_superchat_controls(self):
        watch = login_user(self.app, username="觀眾甲").get("/watch").get_data(as_text=True)
        for marker in ('id="daily-claim"', "每日領 NT$500", 'id="gift-message"', 'id="gift-message-count"',
                       'id="tts-toggle"', 'id="tts-unlock"', "點一下啟用語音"):
            self.assertIn(marker, watch)
        studio = login_user(self.app, username="主播甲").get("/broadcast").get_data(as_text=True)
        for marker in ('id="superchat-stage"', 'id="superchat-empty"', 'id="superchat-queue"',
                       'id="tts-toggle"', 'id="tts-unlock"'):
            self.assertIn(marker, studio)
        self.assertNotIn('id="daily-claim"', studio)
        response = self.app.test_client().get("/static/js/speech.js")
        self.addCleanup(response.close)
        self.assertEqual(response.status_code, 200)


@unittest.skipUnless(os.environ.get("STREAMTOGETHER_TEST_MYSQL") == "1",
                     "未設定獨立 MySQL 測試服務；每日領點與斗內留言的實際引擎整合未驗收")
class OptionalMySQLPointsSuperchatIntegrationTests(unittest.TestCase):
    def test_dedicated_mysql_daily_claim_unique_and_gift_message(self):
        name = os.environ.get("TEST_MYSQL_DATABASE", "")
        if not name.startswith("streamtogether_test_"):
            self.fail("TEST_MYSQL_DATABASE 必須以 streamtogether_test_ 開頭。")
        config = {"DATABASE_BACKEND": "mysql", **{
            key: os.environ.get("TEST_" + key, default)
            for key, default in {"MYSQL_HOST": "127.0.0.1", "MYSQL_PORT": "3306",
                                 "MYSQL_DATABASE": "", "MYSQL_USER": "", "MYSQL_PASSWORD": ""}.items()
        }}
        store = create_store(config, BASE_DIR)
        suffix = uuid.uuid4().hex[:20]
        receiver = store.create_user("host_" + suffix, "host_" + suffix, "dummy-test-hash")
        sender = store.create_user("fan_" + suffix, "fan_" + suffix, "dummy-test-hash")
        token = hashlib.sha256(uuid.uuid4().bytes).hexdigest()
        store.create_login_session(sender["id"], token, int(time.time()) + 120)
        barrier = Barrier(6, timeout=10)

        def attempt(_):
            barrier.wait()
            try:
                store.claim_daily_points(token, claim_date="2026-11-11")
                return "OK"
            except PointsClaimError as error:
                return error.code

        with ThreadPoolExecutor(max_workers=6) as executor:
            results = list(executor.map(attempt, range(6)))
        self.assertEqual((results.count("OK"), results.count("ALREADY_CLAIMED")), (1, 5))
        self.assertEqual(store.get_points_status(token, "2026-11-11"),
                         {"balance": STARTING_POINTS + 500, "claimed_today": True})
        record = store.send_gift(token, gift_code="rose", price=10, stream_id="test-" + suffix,
                                 receiver_id=receiver["id"], message="整合測試😀")
        self.assertEqual(record["message"], "整合測試😀")
        # 保留獨立測試庫內的測試紀錄，不執行刪表或清空資料。


if __name__ == "__main__":
    unittest.main()
