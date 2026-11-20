"""禮物斗內：只使用暫存 SQLite 與 MySQL 替身；不連線正式資料庫，也不碰本機 instance/。"""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from decimal import Decimal
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import time
import unittest
from unittest.mock import MagicMock, patch
import uuid

from app import create_app, socketio
from chat import author_fields
from database import (
    LEADERBOARD_LIMIT, MYSQL_ADD_POINTS, SQLITE_ADD_POINTS, STARTING_POINTS,
    GiftError, MySQLStore, SQLiteStore, StorageError, create_store,
)
from gifts import GIFT_CATALOG, GIFTS, catalog
from tests.helpers import (
    STEP04_ROWS, create_step04_database, csrf_from, login_user, step04_rows,
)


BASE_DIR = Path(__file__).resolve().parents[1]
WEBRTC = "/webrtc"
CHAT = "/chat"


class GiftCatalogTests(unittest.TestCase):
    def test_catalog_has_three_to_four_gifts_with_distinct_server_prices(self):
        self.assertTrue(3 <= len(GIFT_CATALOG) <= 4)
        prices = [gift.price for gift in GIFT_CATALOG]
        self.assertEqual(len(set(prices)), len(prices), "每種禮物的點數都不同")
        for gift in GIFT_CATALOG:
            with self.subTest(gift=gift.code):
                self.assertIs(type(gift.price), int)
                self.assertGreater(gift.price, 0)
                self.assertLessEqual(gift.price, STARTING_POINTS)
                self.assertRegex(gift.code, r"^[a-z]{1,20}$")
                self.assertTrue(gift.name and gift.emoji)
        self.assertEqual(set(GIFTS), {gift.code for gift in GIFT_CATALOG})
        self.assertEqual(catalog(), [gift.public() for gift in GIFT_CATALOG])

    def test_schema_defaults_match_starting_points(self):
        for name in ("schema.sql", "schema.mysql.sql"):
            with self.subTest(schema=name):
                text = (BASE_DIR / name).read_text(encoding="utf-8")
                self.assertIn(f"points INT", text.replace("INTEGER", "INT"))
                self.assertIn(f"DEFAULT {STARTING_POINTS}", text)
                self.assertIn("CREATE TABLE IF NOT EXISTS gift_transactions", text)
                self.assertNotRegex(text, r"(?i)\b(DROP|DELETE|TRUNCATE|UPDATE)\b")
        for statement in (SQLITE_ADD_POINTS, MYSQL_ADD_POINTS):
            self.assertIn(f"DEFAULT {STARTING_POINTS}", statement)
            self.assertTrue(statement.startswith("ALTER TABLE users ADD COLUMN points"))


class SQLiteGiftStoreTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.path = self.directory / "gifts.sqlite3"
        self.store = create_store({"DATABASE_BACKEND": "sqlite", "SQLITE_PATH": str(self.path)}, BASE_DIR)
        self.receiver = self.store.create_user("主播", "主播", "dummy-test-hash")

    def login(self, username="觀眾", store=None):
        store = store or self.store
        user = store.create_user(username, username.casefold(), "dummy-test-hash")
        token = hashlib.sha256(uuid.uuid4().bytes).hexdigest()
        store.create_login_session(user["id"], token, int(time.time()) + 600)
        return user, token

    def gift(self, token, code="rocket", stream_id="stream-one", store=None):
        gift = GIFTS[code]
        return (store or self.store).send_gift(
            token, gift_code=gift.code, price=gift.price, stream_id=stream_id,
            receiver_id=self.receiver["id"],
        )

    def points(self, user_id, path=None):
        with closing(sqlite3.connect(path or self.path)) as connection:
            return connection.execute("SELECT points FROM users WHERE id = ?", (user_id,)).fetchone()[0]

    def transactions(self, path=None):
        with closing(sqlite3.connect(path or self.path)) as connection:
            connection.row_factory = sqlite3.Row
            return [dict(row) for row in connection.execute("SELECT * FROM gift_transactions ORDER BY id")]

    def test_new_account_starts_with_starting_points(self):
        user, token = self.login()
        self.assertEqual(self.points(user["id"]), STARTING_POINTS)
        self.assertEqual(self.store.get_points(token), STARTING_POINTS)
        self.assertIsNone(self.store.get_points(None))
        self.assertIsNone(self.store.get_points("unknown-hash"))

    def test_existing_accounts_get_starting_points_without_changing_rows(self):
        legacy = self.directory / "legacy.sqlite3"
        create_step04_database(legacy)
        store = SQLiteStore(legacy)
        store.initialize(BASE_DIR / "schema.sql")
        self.assertEqual(step04_rows(legacy), STEP04_ROWS, "既有欄位與資料完全不變")
        with closing(sqlite3.connect(legacy)) as connection:
            self.assertEqual(connection.execute("SELECT id, points FROM users ORDER BY id").fetchall(),
                             [(3, STARTING_POINTS), (8, STARTING_POINTS)])
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM gift_transactions").fetchone()[0], 0)
            self.assertEqual(connection.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            self.assertEqual(connection.execute("PRAGMA foreign_key_check").fetchall(), [])
        # 重複初始化（每次 App 啟動）不再修改任何資料。
        store.initialize(BASE_DIR / "schema.sql")
        self.assertEqual(step04_rows(legacy), STEP04_ROWS)
        self.assertEqual(self.points(3, legacy), STARTING_POINTS)
        # 既有登入工作階段可以直接送禮。
        record = store.send_gift("d" * 64, gift_code="rose", price=10, stream_id="s", receiver_id=8)
        self.assertEqual(record["balance"], STARTING_POINTS - 10)

    def test_send_gift_deducts_price_and_writes_record_in_one_transaction(self):
        user, token = self.login()
        record = self.gift(token, "rocket")
        self.assertEqual(record["balance"], STARTING_POINTS - 200)
        self.assertEqual(record["username"], "觀眾")
        self.assertEqual(self.points(user["id"]), STARTING_POINTS - 200)
        [row] = self.transactions()
        self.assertEqual({key: row[key] for key in (
            "id", "stream_id", "sender_id", "receiver_id", "gift_code", "price", "balance_after",
        )}, {
            "id": record["id"], "stream_id": "stream-one", "sender_id": user["id"],
            "receiver_id": self.receiver["id"], "gift_code": "rocket", "price": 200,
            "balance_after": STARTING_POINTS - 200,
        })
        self.assertEqual(row["created_at"], record["created_at"])

    def test_insufficient_points_rolls_back_and_reports_balance(self):
        user, token = self.login()
        self.gift(token, "crown")
        self.gift(token, "crown")
        with self.assertRaises(GiftError) as caught:
            self.gift(token, "rose")
        self.assertEqual(caught.exception.code, "INSUFFICIENT_POINTS")
        self.assertEqual(caught.exception.balance, 0)
        self.assertEqual(self.points(user["id"]), 0)
        self.assertEqual(len(self.transactions()), 2)

    def test_self_gift_is_rejected_without_deduction(self):
        token = hashlib.sha256(uuid.uuid4().bytes).hexdigest()
        self.store.create_login_session(self.receiver["id"], token, int(time.time()) + 600)
        with self.assertRaises(GiftError) as caught:
            self.gift(token)
        self.assertEqual(caught.exception.code, "SELF_GIFT")
        self.assertEqual(self.points(self.receiver["id"]), STARTING_POINTS)
        self.assertEqual(self.transactions(), [])

    def test_revoked_expired_or_missing_sessions_cannot_send(self):
        user, token = self.login()
        self.store.revoke_login_session(token)
        self.assertIsNone(self.gift(token))
        self.assertIsNone(self.gift(None))
        self.assertIsNone(self.gift("unknown-hash"))
        expired = self.store.create_user("過期", "過期", "dummy-test-hash")
        self.store.create_login_session(expired["id"], "e" * 64, int(time.time()) - 1)
        self.assertIsNone(self.gift("e" * 64))
        self.assertEqual(self.points(user["id"]), STARTING_POINTS)
        self.assertEqual(self.points(expired["id"]), STARTING_POINTS)
        self.assertEqual(self.transactions(), [])

    def test_invalid_price_is_rejected_before_touching_database(self):
        _, token = self.login()
        for price in (0, -10, 1.5, "10", True, None):
            with self.subTest(price=price), self.assertRaises(ValueError):
                self.store.send_gift(token, gift_code="rose", price=price, stream_id="s",
                                     receiver_id=self.receiver["id"])
        self.assertEqual(self.transactions(), [])

    def test_failed_record_insert_rolls_back_the_deduction(self):
        user, token = self.login()
        with closing(sqlite3.connect(self.path)) as connection:
            # 只在暫存測試庫建立 trigger，模擬扣點後寫紀錄失敗。
            connection.execute(
                "CREATE TRIGGER test_only_fail BEFORE INSERT ON gift_transactions "
                "BEGIN SELECT RAISE(ABORT, 'test-only failure'); END"
            )
            connection.commit()
        with self.assertRaises(StorageError):
            self.gift(token)
        self.assertEqual(self.points(user["id"]), STARTING_POINTS, "紀錄寫入失敗時不得扣點")
        self.assertEqual(self.transactions(), [])

    def test_concurrent_gifts_never_overspend(self):
        user, token = self.login()

        def attempt(_):
            try:
                return self.gift(token, "crown")["balance"]
            except GiftError as error:
                return error.code

        with ThreadPoolExecutor(max_workers=8) as executor:
            results = list(executor.map(attempt, range(8)))
        self.assertEqual(sorted(result for result in results if isinstance(result, int)), [0, 500])
        self.assertEqual(results.count("INSUFFICIENT_POINTS"), 6)
        self.assertEqual(self.points(user["id"]), 0)
        self.assertEqual([row["balance_after"] for row in self.transactions()], [500, 0])

    def test_leaderboard_is_per_stream_top_five_with_earliest_tie_first(self):
        self.assertEqual(LEADERBOARD_LIMIT, 5)
        tokens = {name: self.login(name)[1] for name in ("甲", "乙", "丙", "丁", "戊", "己")}
        for name, code in (("甲", "rocket"), ("乙", "cake"), ("丙", "rocket"), ("丁", "rose"),
                           ("戊", "rose"), ("己", "rose"), ("乙", "cake"), ("乙", "cake"), ("乙", "cake")):
            last = self.gift(tokens[name], code, "stream-a")
        # 其他場次的禮物不計入本場排行榜。
        self.gift(tokens["丁"], "crown", "stream-b")
        board = self.store.gift_leaderboard("stream-a")
        self.assertEqual(board["stream_id"], "stream-a")
        self.assertEqual(board["version"], last["id"])
        # 甲、乙、丙都是 200：甲最早達到，乙最後一筆最晚；丁、戊、己都是 10，只列到第 5 名。
        self.assertEqual(board["entries"], [
            {"rank": 1, "username": "甲", "total": 200},
            {"rank": 2, "username": "丙", "total": 200},
            {"rank": 3, "username": "乙", "total": 200},
            {"rank": 4, "username": "丁", "total": 10},
            {"rank": 5, "username": "戊", "total": 10},
        ])
        self.assertEqual(self.store.gift_leaderboard("stream-b")["entries"],
                         [{"rank": 1, "username": "丁", "total": 500}])
        self.assertEqual(self.store.gift_leaderboard("empty-stream"),
                         {"stream_id": "empty-stream", "version": 0, "entries": []})
        self.assertEqual(self.store.gift_leaderboard(None), {"stream_id": None, "version": 0, "entries": []})


class MySQLGiftStoreTests(unittest.TestCase):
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

    def send(self):
        with patch.object(self.store, "connect", return_value=self.connection):
            return self.store.send_gift("c" * 64, gift_code="rocket", price=200, stream_id="s", receiver_id=9)

    def test_send_gift_locks_rows_and_uses_conditional_parameterized_update(self):
        self.cursor.fetchone.side_effect = [{"id": 5, "username": "帳號", "points": 1000}, {"points": 800}]
        self.cursor.rowcount = 1
        self.cursor.lastrowid = 77
        record = self.send()
        statements = self.executed()
        self.assertTrue(statements[0][0].endswith("FOR UPDATE"))
        self.assertIn("s.revoked_at IS NULL AND s.expires_at > %s", statements[0][0])
        self.assertEqual(statements[1], (
            "UPDATE users SET points = points - %s WHERE id = %s AND points >= %s", (200, 5, 200),
        ))
        self.assertTrue(statements[3][0].startswith("INSERT INTO gift_transactions"))
        self.assertEqual(statements[3][1][:6], ("s", 5, 9, "rocket", 200, 800))
        self.assertTrue(all("?" not in sql for sql, _ in statements))
        self.assertEqual((record["id"], record["balance"]), (77, 800))
        self.connection.begin.assert_called_once()
        self.connection.commit.assert_called_once()
        self.connection.rollback.assert_not_called()

    def test_insufficient_points_rolls_back_without_insert(self):
        self.cursor.fetchone.side_effect = [{"id": 5, "username": "帳號", "points": 100}]
        self.cursor.rowcount = 0
        with self.assertRaises(GiftError) as caught:
            self.send()
        self.assertEqual((caught.exception.code, caught.exception.balance), ("INSUFFICIENT_POINTS", 100))
        self.assertFalse(any("INSERT" in sql for sql, _ in self.executed()))
        self.connection.rollback.assert_called_once()
        self.connection.commit.assert_not_called()

    def test_leaderboard_converts_decimal_totals_for_json(self):
        self.cursor.fetchall.return_value = [{"username": "甲", "gift_total": Decimal("700"), "last_id": 3}]
        self.cursor.fetchone.return_value = {"version": 3}
        with patch.object(self.store, "connect", return_value=self.connection):
            board = self.store.gift_leaderboard("s")
        self.assertEqual(board, {"stream_id": "s", "version": 3,
                                 "entries": [{"rank": 1, "username": "甲", "total": 700}]})
        self.assertIs(type(board["entries"][0]["total"]), int)
        json.dumps(board)
        self.assertEqual(self.executed()[0][1], ("s", LEADERBOARD_LIMIT))

    def test_existing_users_only_gain_points_column(self):
        columns = [{"table_name": table, "column_name": column} for table, names in {
            "users": ("id", "username", "username_key", "password_hash", "created_at"),
            "auth_sessions": ("token_hash", "user_id", "expires_at", "revoked_at", "created_at"),
            "messages": ("id", "user_id", "nickname", "content", "created_at"),
        }.items() for column in names]
        self.cursor.fetchall.side_effect = [
            columns,
            [{"index_name": "username_key", "column_name": "username_key", "sequence_number": 1}],
            [{"index_name": "PRIMARY", "column_name": "token_hash", "sequence_number": 1}],
        ]
        with patch("database.pymysql.connect", return_value=self.connection):
            create_store(self.config, BASE_DIR)
        statements = [sql for sql, *_ in self.executed()]
        self.assertEqual([sql for sql in statements if sql.startswith("ALTER TABLE")], [MYSQL_ADD_POINTS])
        self.assertTrue(any("CREATE TABLE IF NOT EXISTS gift_transactions" in sql for sql in statements))
        for sql in statements:
            self.assertNotRegex(sql, r"(?i)\b(UPDATE|DELETE|DROP|TRUNCATE)\b")
        self.connection.commit.assert_called_once()


class GiftSocketTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "gift-socket.sqlite3"
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "gift-test-only-dummy-key",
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
        return host, host_http, result["state"]

    def query(self, sql, parameters=()):
        with closing(sqlite3.connect(self.path)) as connection:
            return connection.execute(sql, parameters).fetchall()

    def points(self, username):
        return self.query("SELECT points FROM users WHERE username = ?", (username,))[0][0]

    def flush(self, *clients):
        for client in clients:
            client.get_received(WEBRTC)

    def test_viewer_gift_uses_server_price_and_reaches_host_viewers_and_chat(self):
        host, _, state = self.live()
        viewer, viewer_http = self.viewer("觀眾甲")
        guest, _ = self.viewer()
        chat = self.socket(viewer_http, CHAT)
        chat.get_received(CHAT)
        self.flush(host, viewer, guest)
        # 前端多送的 price／quantity 一律忽略，只扣伺服器目錄的 200 點。
        result = self.send(viewer, "gift:send", {"gift": "rocket", "price": 0, "quantity": 99})
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["balance"], STARTING_POINTS - 200)
        self.assertEqual(self.points("觀眾甲"), STARTING_POINTS - 200)
        show = result["gift"]
        self.assertEqual({key: show[key] for key in ("stream_id", "sender", "gift")}, {
            "stream_id": state["stream_id"], "sender": "觀眾甲",
            "gift": {"code": "rocket", "name": "火箭", "emoji": "🚀", "price": 200},
        })
        for client in (host, viewer, guest):
            events = client.get_received(WEBRTC)
            self.assertEqual([item["args"][0] for item in events if item["name"] == "gift:show"], [show])
            self.assertEqual([item["args"][0] for item in events if item["name"] == "gift:leaderboard"], [{
                "stream_id": state["stream_id"], "version": show["id"],
                "entries": [{"rank": 1, "username": "觀眾甲", "total": 200}],
            }])
        # 送禮者的徽章代號與名字顏色和聊天訊息相同（依帳號算出、不存資料庫），不帶帳號 id。
        sender_id = self.query("SELECT id FROM users WHERE username = '觀眾甲'")[0][0]
        with self.app.app_context():
            identity = author_fields(sender_id)
        self.assertEqual(show["color"], identity["color"])
        self.assertEqual(self.received(chat, "chat:gift", CHAT), [{
            "id": show["id"], "nickname": "觀眾甲", "gift_code": "rocket", "gift_name": "火箭",
            "emoji": "🚀", "price": 200, "message": None, "created_at": show["created_at"], **identity,
        }])
        host_id = self.query("SELECT id FROM users WHERE username = '主播甲'")[0][0]
        self.assertEqual(self.query(
            "SELECT stream_id, receiver_id, gift_code, price, balance_after FROM gift_transactions"
        ), [(state["stream_id"], host_id, "rocket", 200, STARTING_POINTS - 200)])
        # 禮物紀錄不寫進聊天訊息表。
        self.assertEqual(self.query("SELECT COUNT(*) FROM messages")[0][0], 0)

    def test_insufficient_points_are_rejected_without_record_or_broadcast(self):
        host, _, _ = self.live()
        viewer, _ = self.viewer("觀眾甲")
        self.assertEqual(self.send(viewer, "gift:send", {"gift": "crown"})["balance"], 500)
        self.assertEqual(self.send(viewer, "gift:send", {"gift": "crown"})["balance"], 0)
        self.flush(host, viewer)
        result = self.send(viewer, "gift:send", {"gift": "rose"})
        self.assertEqual((result["ok"], result["code"], result["balance"]), (False, "INSUFFICIENT_POINTS", 0))
        self.assertEqual(self.query("SELECT COUNT(*) FROM gift_transactions")[0][0], 2)
        self.assertEqual(self.points("觀眾甲"), 0)
        for client in (host, viewer):
            self.assertEqual(self.received(client, "gift:show"), [])

    def test_guest_and_logged_out_socket_cannot_send(self):
        host, _, _ = self.live()
        guest, _ = self.viewer()
        self.assertEqual(self.send(guest, "gift:send", {"gift": "rose"})["code"], "AUTH_REQUIRED")
        viewer, viewer_http = self.viewer("觀眾甲")
        response = viewer_http.post("/logout", data={"csrf_token": csrf_from(viewer_http, "/logout")})
        self.assertEqual(response.status_code, 302)
        # 舊 socket 仍保有 session 副本，但交易內重新驗證登入，已撤銷就不能扣點。
        result = self.send(viewer, "gift:send", {"gift": "rose"})
        self.assertEqual(result["code"], "AUTH_REQUIRED")
        self.assertEqual(self.points("觀眾甲"), STARTING_POINTS)
        self.assertEqual(self.query("SELECT COUNT(*) FROM gift_transactions")[0][0], 0)
        self.assertEqual(self.received(host, "gift:show"), [])

    def test_requires_live_stream_joined_viewer_and_rejects_self_gift(self):
        viewer, _ = self.viewer("觀眾甲")
        self.assertEqual(self.send(viewer, "gift:send", {"gift": "rose"})["code"], "NOT_LIVE")
        host, host_http, state = self.live()
        stranger = self.socket(login_user(self.app, username="未加入"))
        self.assertEqual(self.send(stranger, "gift:send", {"gift": "rose"})["code"], "NOT_VIEWER")
        self.assertEqual(self.send(host, "gift:send", {"gift": "rose"})["code"], "NOT_VIEWER")
        # 主播用同一帳號開觀眾頁也不能送禮給自己。
        own_watch = self.socket(host_http)
        self.assertTrue(self.send(own_watch, "viewer:join")["ok"])
        result = self.send(own_watch, "gift:send", {"gift": "rose"})
        self.assertEqual((result["code"], result["balance"]), ("SELF_GIFT", STARTING_POINTS))
        self.assertEqual(self.points("主播甲"), STARTING_POINTS)
        self.assertTrue(self.send(host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])
        self.assertEqual(self.send(viewer, "gift:send", {"gift": "rose"})["code"], "NOT_LIVE")
        self.assertEqual(self.query("SELECT COUNT(*) FROM gift_transactions")[0][0], 0)

    def test_invalid_gift_payloads_are_rejected(self):
        host, _, _ = self.live()
        viewer, _ = self.viewer("觀眾甲")
        self.flush(host, viewer)
        invalid = [None, [], "rocket", {}, {"gift": None}, {"gift": 1}, {"gift": ["rose"]},
                   {"gift": "ROSE"}, {"gift": " rose"}, {"gift": "__proto__"}, {"gift": "diamond"},
                   {"gift": "r" * 10000}, {"price": 10}, {"gift": {"code": "rose"}}]
        for data in invalid:
            with self.subTest(data=repr(data)[:60]):
                result = self.send(viewer, "gift:send", data)
                self.assertEqual((result["ok"], result["code"]), (False, "INVALID_GIFT"))
        self.assertEqual(self.points("觀眾甲"), STARTING_POINTS)
        for client in (host, viewer):
            self.assertEqual(self.received(client, "gift:show"), [])

    def test_sync_reports_catalog_balance_and_current_stream_leaderboard(self):
        guest, _ = self.viewer()
        idle = self.send(guest, "gift:sync")
        self.assertEqual(idle, {"ok": True, "catalog": catalog(), "balance": None, "daily": None,
                                "leaderboard": {"stream_id": None, "version": 0, "entries": []}})
        host, _, state = self.live()
        viewer, _ = self.viewer("觀眾甲")
        gift = self.send(viewer, "gift:send", {"gift": "cake"})["gift"]
        self.assertEqual(self.send(viewer, "gift:sync")["balance"], STARTING_POINTS - 50)
        board = self.send(guest, "gift:sync")["leaderboard"]
        self.assertEqual(board, {"stream_id": state["stream_id"], "version": gift["id"],
                                 "entries": [{"rank": 1, "username": "觀眾甲", "total": 50}]})
        # 停播後重開是新的一場，排行榜從零開始；點數保留。
        self.assertTrue(self.send(host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])
        restarted = self.send(host, "broadcast:start", {"camera_enabled": True, "mic_enabled": True})["state"]
        self.assertNotEqual(restarted["stream_id"], state["stream_id"])
        board = self.send(viewer, "gift:sync")
        self.assertEqual(board["leaderboard"], {"stream_id": restarted["stream_id"], "version": 0, "entries": []})
        self.assertEqual(board["balance"], STARTING_POINTS - 50)

    def test_broadcaster_account_is_cleared_when_stream_stops(self):
        host, _, state = self.live()
        room = self.app.extensions["webrtc_room"]
        host_id = self.query("SELECT id FROM users WHERE username = '主播甲'")[0][0]
        self.assertEqual(room.broadcaster_user_id, host_id)
        self.assertNotIn("broadcaster_user_id", room.state(), "主播帳號 id 不廣播給觀眾")
        host.disconnect(namespace=WEBRTC)
        self.assertIsNone(room.broadcaster_user_id)

    def test_pages_render_gift_panel_and_leaderboard(self):
        guest_page = self.app.test_client().get("/watch").get_data(as_text=True)
        for marker in ('id="gift-bar"', 'id="gift-balance"', 'id="gift-layer"', 'id="gift-leaderboard"',
                       "後即可用 Demo 點數送禮"):
            self.assertIn(marker, guest_page)
        user_page = login_user(self.app, username="觀眾甲").get("/watch").get_data(as_text=True)
        self.assertIn('id="gift-bar"', user_page)
        self.assertNotIn("後即可用 Demo 點數送禮", user_page)
        broadcast_page = login_user(self.app, username="主播甲").get("/broadcast").get_data(as_text=True)
        for marker in ('id="gift-layer"', 'id="gift-leaderboard"'):
            self.assertIn(marker, broadcast_page)
        self.assertNotIn('id="gift-bar"', broadcast_page)
        response = self.app.test_client().get("/static/js/gifts.js")
        self.addCleanup(response.close)
        self.assertEqual(response.status_code, 200)

    def test_new_registration_gets_starting_points(self):
        login_user(self.app, username="新帳號")
        self.assertEqual(self.points("新帳號"), STARTING_POINTS)


@unittest.skipUnless(os.environ.get("STREAMTOGETHER_TEST_MYSQL") == "1",
                     "未設定獨立 MySQL 測試服務；禮物交易的實際引擎整合未驗收")
class OptionalMySQLGiftIntegrationTests(unittest.TestCase):
    def test_dedicated_mysql_gift_transaction_and_leaderboard(self):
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
        self.assertEqual(store.get_points(token), STARTING_POINTS)
        stream = "test-" + suffix
        for code in ("crown", "crown"):
            store.send_gift(token, gift_code=code, price=GIFTS[code].price, stream_id=stream,
                            receiver_id=receiver["id"])
        with self.assertRaises(GiftError):
            store.send_gift(token, gift_code="rose", price=10, stream_id=stream, receiver_id=receiver["id"])
        self.assertEqual(store.get_points(token), 0)
        self.assertEqual(store.gift_leaderboard(stream)["entries"],
                         [{"rank": 1, "username": "fan_" + suffix, "total": 1000}])
        # 保留獨立測試庫內的測試紀錄，不執行刪表或清空資料。


if __name__ == "__main__":
    unittest.main()
