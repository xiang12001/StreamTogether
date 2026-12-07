"""多房間 MySQL 遷移（deploy.migrate_multiroom）在真的 MySQL 8.0 上的驗收；只在 CI 的 MySQL job 執行。

每個測試建立全新的 streamtogether_test_ 資料庫（tests/room_db.py），以權限與正式環境相同的 app 帳號執行；
測試資料都是虛構的，不使用任何正式資料。
"""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import re
import tempfile
from threading import Barrier
import unittest

import pymysql

from app import create_app
from deploy import migrate_multiroom as tool
from deploy.migrate_sqlite_to_mysql import MigrationError
from tests.room_db import RoomDatabase, admin_connection, requires_mysql
from tests.test_pinned_thumbnail import DHT, DQT, frame, scan_header
from thumbnail import clean_jpeg


HASH = "dummy-test-only-hash"
STREAM = "stream-old"
BASE = {"TESTING": True, "SECRET_KEY": "multiroom-mysql-test-only-dummy-key", "WEBRTC_STUN_URLS": "",
        "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None}
ALL_STEPS = [step.name for step in tool.STEPS]
RANDOM_SLUG = re.compile(r"^ch-[0-9a-f]{16}$")


def big_jpeg(size=250_000):
    """接近 256 KB 上限的 JPEG（掃描資料不含 0xFF）；MySQL 的 BLOB 只有 64 KB，要 MEDIUMBLOB 才裝得下。"""
    return b"".join([b"\xff\xd8", DQT, frame(64, 36), DHT, scan_header(), b"\x12" * size, b"\xff\xd9"])


@requires_mysql
class MultiroomMySQLMigrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.db = RoomDatabase(self, self.temp.name)
        self.settings = self.db.settings
        self.config = self.db.config(BASE)
        create_app({**self.config, "MULTIROOM_ENABLED": False})  # 與網站相同的基礎結構
        self.store = self.db.store()
        self.seed()

    def seed(self):
        """遷移前的單房間資料：三個帳號、聊天、刪留言、禮物、一題已結束與一題進行中的投票、每日領點。"""
        store = self.store
        self.host = store.create_user("主播甲", "主播甲", HASH)
        self.other = store.create_user("HostB", "hostb", HASH)
        self.viewer = store.create_user("觀眾乙", "觀眾乙", HASH)
        for key, user in (("a", self.host), ("b", self.other), ("v", self.viewer)):
            store.create_login_session(user["id"], key * 64, 9999999999)
        viewer_message = store.save_message("v" * 64, "舊聊天😀")
        store.save_message("a" * 64, "主播的話")
        store.moderate_message("a" * 64, self.host["id"], viewer_message["id"])
        store.send_gift("v" * 64, gift_code="rose", price=10, stream_id=STREAM, receiver_id=self.host["id"])
        closed = store.create_poll("a" * 64, self.host["id"], STREAM, "上一題", ["是", "否"])
        store.close_poll("a" * 64, self.host["id"], closed, STREAM)
        self.open_poll = store.create_poll("a" * 64, self.host["id"], STREAM, "還沒結束", ["A", "B"])
        store.vote_poll("v" * 64, self.open_poll, 1, STREAM)
        store.claim_daily_points("v" * 64, claim_date="2026-12-07")

    def original_rows(self):
        return {
            "users": self.db.rows("SELECT id, username, username_key, password_hash, created_at, points FROM users ORDER BY id"),
            "messages": self.db.rows("SELECT id, user_id, nickname, content, created_at FROM messages ORDER BY id"),
            "gifts": self.db.rows("SELECT id, stream_id, sender_id, receiver_id, gift_code, price, balance_after, "
                                  "created_at, message FROM gift_transactions ORDER BY id"),
            "polls": self.db.rows("SELECT id, stream_id, host_user_id, question, created_at, closed_at, active_slot, "
                                  "version FROM polls ORDER BY id"),
            "claims": self.db.rows("SELECT * FROM daily_point_claims ORDER BY id"),
            "moderations": self.db.rows("SELECT * FROM message_moderations ORDER BY message_id"),
            "votes": self.db.rows("SELECT * FROM poll_votes ORDER BY poll_id, user_id"),
        }

    def apply(self, **extra):
        report = tool.check(self.settings)
        return tool.apply(self.settings, plan=report["plan"], confirm_steps=report["pending_steps"],
                          confirm_database=self.db.database, **extra)

    def channel_of(self, user):
        return self.db.rows("SELECT id FROM channels WHERE owner_user_id = ?", (user["id"],))[0][0]

    def test_check_and_dry_run_list_every_step_and_write_nothing(self):
        before = self.db.table_counts()
        report = tool.check(self.settings)
        self.assertEqual(report["status"], "migration_needed")
        self.assertEqual(report["pending_steps"], ALL_STEPS)
        self.assertEqual(set(report["steps"].values()), {"pending"})
        self.assertEqual(report["versions"], {"channels_v1": "absent", "rooms_v1": "absent", "pages_v1": "absent"})
        self.assertEqual(report["base_problems"], [])
        self.assertTrue(report["server"]["strict"])
        self.assertEqual(report["other_connections"], 0)
        self.assertRegex(report["plan"], r"^[0-9a-f]{64}$")
        self.assertEqual(tool.check(self.settings)["plan"], report["plan"], "沒有寫入時摘要固定")
        dry = tool.dry_run(self.settings, slugs=["主播甲=demo-host"])
        self.assertEqual(dry["plan"], report["plan"])
        self.assertEqual([item["step"] for item in dry["sql"]], ALL_STEPS)
        self.assertEqual(dry["custom_slugs"], ["demo-host"])
        self.assertEqual(dry["estimates"], {"legacy_channel_to_create": 1, "channels_to_create": 3,
                                            "gift_rows_to_fill": 1, "poll_rows_to_fill": 2, "open_polls_to_map": 1})
        self.assertNotIn("主播甲", str(dry), "輸出不含帳號名稱")
        self.assertEqual(self.db.table_counts(), before)

    def test_apply_attributes_existing_data_without_changing_it(self):
        originals = self.original_rows()
        result = self.apply(slugs=["主播甲=demo-host"])
        self.assertEqual([item["step"] for item in result["applied"]], ALL_STEPS)
        self.assertEqual(result["versions"], {"channels_v1": "ready", "rooms_v1": "ready", "pages_v1": "ready"})
        self.assertEqual(result["status"], "needs_grant", "DELETE 由 root 另外授權")
        self.assertEqual(result["custom_slugs"], ["demo-host"])
        self.assertEqual(self.original_rows(), originals, "原有欄位與資料不變")
        channels = self.db.rows("SELECT id, owner_user_id, slug FROM channels ORDER BY id")
        self.assertEqual(channels[0], (1, None, "legacy-room"))
        self.assertEqual([row[1] for row in channels[1:]], [self.host["id"], self.other["id"], self.viewer["id"]])
        self.assertEqual(channels[1][2], "demo-host")
        self.assertTrue(all(RANDOM_SLUG.match(row[2]) for row in channels[2:]))
        self.assertEqual(self.db.rows("SELECT DISTINCT channel_id FROM messages"), [(1,)], "既有聊天全部歸 legacy")
        host_channel = self.channel_of(self.host)
        self.assertEqual(self.db.rows("SELECT DISTINCT channel_id FROM gift_transactions"), [(host_channel,)])
        self.assertEqual(self.db.rows("SELECT DISTINCT channel_id FROM polls"), [(host_channel,)])
        self.assertEqual(self.db.rows("SELECT channel_id, poll_id FROM channel_active_polls"), [(host_channel, self.open_poll)])
        self.assertEqual(self.db.rows("SELECT COUNT(*) FROM channel_profiles")[0][0], 0)
        self.assertEqual(self.db.rows("SELECT COUNT(*) FROM channel_follows")[0][0], 0)
        ledger = self.db.rows("SELECT step, version, checksum FROM multiroom_schema_steps ORDER BY step")
        self.assertEqual(sorted(row[0] for row in ledger), sorted(ALL_STEPS))
        checksums = {step.name: step.checksum for step in tool.STEPS}
        self.assertTrue(all(checksums[name] == checksum for name, _, checksum in ledger))
        # 再跑一次是 no-op；授權後狀態為 ready。
        again = tool.check(self.settings)
        self.assertEqual(again["pending_steps"], [])
        self.assertEqual(tool.apply(self.settings, plan=again["plan"], confirm_steps=[],
                                    confirm_database=self.db.database)["applied"], [])
        self.db.grant_deletes()
        self.assertEqual(tool.check(self.settings)["status"], "ready")

    def test_stale_plan_wrong_steps_wrong_database_and_running_site_are_refused(self):
        report = tool.check(self.settings)
        cases = {
            "計畫已過期": dict(plan="0" * 64, confirm_steps=report["pending_steps"], confirm_database=self.db.database),
            "--confirm-steps": dict(plan=report["plan"], confirm_steps=report["pending_steps"][1:],
                                    confirm_database=self.db.database),
            "--confirm-database": dict(plan=report["plan"], confirm_steps=report["pending_steps"],
                                       confirm_database="streamtogether"),
        }
        for message, arguments in cases.items():
            with self.subTest(message=message), self.assertRaisesRegex(MigrationError, message):
                tool.apply(self.settings, **arguments)
        with closing(self.db._app_connection()):  # 網站還開著的連線
            with self.assertRaisesRegex(MigrationError, "其他連線"):
                tool.apply(self.settings, plan=report["plan"], confirm_steps=report["pending_steps"],
                           confirm_database=self.db.database)
        self.store.save_message("v" * 64, "check 之後的新留言")
        with self.assertRaisesRegex(MigrationError, "計畫已過期"):
            tool.apply(self.settings, plan=report["plan"], confirm_steps=report["pending_steps"],
                       confirm_database=self.db.database)
        self.assertNotIn("channels", self.db.table_counts(), "拒絕時沒有任何變更")

    def test_interrupted_apply_resumes_and_adopts_finished_ddl(self):
        report = tool.check(self.settings)

        def crash(step_name):
            if step_name == "channels_v1.messages":
                raise RuntimeError("模擬在 DDL 完成、帳本寫入前中斷")

        with self.assertRaises(RuntimeError):
            tool.apply(self.settings, plan=report["plan"], confirm_steps=report["pending_steps"],
                       confirm_database=self.db.database, after_ddl=crash)
        resumed = tool.check(self.settings)
        self.assertEqual(resumed["steps"]["channels_v1.channel_rows"], "done")
        self.assertEqual(resumed["steps"]["channels_v1.messages"], "adopt")
        self.assertEqual(resumed["versions"]["channels_v1"], "partial")
        self.assertEqual(resumed["pending_steps"], ALL_STEPS[3:])
        result = tool.apply(self.settings, plan=resumed["plan"], confirm_steps=resumed["pending_steps"],
                            confirm_database=self.db.database)
        self.assertEqual(result["applied"][0], {"step": "channels_v1.messages", "result": "adopted"})
        self.assertEqual(result["versions"]["pages_v1"], "ready")
        self.assertEqual(self.db.rows("SELECT COUNT(*) FROM channels")[0][0], 4, "沒有重複建立頻道")

    def test_existing_object_with_a_different_structure_is_not_overwritten(self):
        self.db.execute_as_app("CREATE TABLE channels (id BIGINT UNSIGNED NOT NULL PRIMARY KEY)")
        report = tool.check(self.settings)
        self.assertEqual(report["status"], "conflict")
        self.assertEqual(report["steps"]["channels_v1.channels"], "conflict")
        with self.assertRaisesRegex(MigrationError, "結構和預期不同"):
            tool.apply(self.settings, plan=report["plan"], confirm_steps=report["pending_steps"],
                       confirm_database=self.db.database)
        self.assertEqual(self.db.rows("SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() "
                                      "AND TABLE_NAME = 'channels'")[0][0], 1)

    def test_custom_slugs_follow_channel_url_rules(self):
        report = tool.check(self.settings)
        for slugs, message in ((["主播甲=Demo-Host"], "小寫"), (["主播甲=watch"], "保留"),
                               (["不存在的帳號=demo-host"], "不存在"), (["主播甲=demo", "HostB=demo"], "重複"),
                               (["主播甲=demo-a", "主播甲=demo-b"], "重複"), (["主播甲"], "格式")):
            with self.subTest(slugs=slugs), self.assertRaisesRegex(MigrationError, message):
                tool.apply(self.settings, plan=report["plan"], confirm_steps=report["pending_steps"],
                           confirm_database=self.db.database, slugs=slugs)
        self.apply(slugs=["hostb=b-room"])  # 帳號比對與註冊相同：不分大小寫
        self.assertEqual(self.db.rows("SELECT slug FROM channels WHERE owner_user_id = ?", (self.other["id"],)), [("b-room",)])
        again = tool.check(self.settings)
        with self.assertRaisesRegex(MigrationError, "不能更改"):
            tool.apply(self.settings, plan=again["plan"], confirm_steps=[], confirm_database=self.db.database,
                       slugs=["HostB=another-room"])

    def test_startup_requires_migration_delete_grant_and_reconcile(self):
        multiroom = {**self.config, "MULTIROOM_ENABLED": True}
        with self.assertRaisesRegex(RuntimeError, "channels_v1 與 rooms_v1"):
            create_app(multiroom)
        self.apply()
        with self.assertRaisesRegex(RuntimeError, "DELETE"):
            create_app(multiroom)
        self.db.grant_deletes()
        app = create_app(multiroom)
        self.assertTrue(app.config["CHANNEL_PAGES_ENABLED"])
        # 換回舊版程式期間的寫入：新帳號沒有頻道、禮物沒有 channel_id。
        self.db.execute_as_app("INSERT INTO users (username, username_key, password_hash, created_at) "
                               "VALUES ('舊程式帳號', '舊程式帳號', ?, '2026-12-08T00:00:00.000+00:00')", (HASH,))
        self.db.execute_as_app("INSERT INTO gift_transactions (stream_id, sender_id, receiver_id, gift_code, price, "
                               "balance_after, created_at) VALUES ('old-code', ?, ?, 'rose', 10, 980, "
                               "'2026-12-08T00:00:00.000+00:00')", (self.viewer["id"], self.host["id"]))
        with self.assertRaisesRegex(RuntimeError, "reconcile"):
            create_app(multiroom)
        report = tool.check(self.settings)
        self.assertEqual(report["status"], "needs_reconcile")
        result = tool.reconcile(self.settings, plan=report["plan"], confirm_database=self.db.database)
        self.assertEqual((result["channels_created"], result["gift_rows_filled"], result["poll_rows_filled"]), (1, 1, 0))
        self.assertEqual(result["status"], "ready")
        self.assertEqual(self.db.rows("SELECT channel_id FROM gift_transactions WHERE stream_id = 'old-code'"),
                         [(self.channel_of(self.host),)])
        create_app(multiroom)

    def test_privileges_match_production_and_no_trigger_is_created(self):
        self.apply()
        self.db.grant_deletes()
        with closing(self.db._app_connection()) as connection, connection.cursor() as cursor:
            for table in ("channels", "messages", "gift_transactions", "users"):
                with self.subTest(table=table), self.assertRaises(pymysql.MySQLError) as caught:
                    cursor.execute(f"DELETE FROM {table} WHERE FALSE")
                self.assertEqual(caught.exception.args[0], 1142, "app 帳號沒有這張表的 DELETE")
            for table in ("channel_active_polls", "channel_follows"):
                cursor.execute(f"DELETE FROM {table} WHERE FALSE")
            with self.assertRaises(pymysql.MySQLError) as caught:
                cursor.execute("CREATE TRIGGER t_test BEFORE INSERT ON channels FOR EACH ROW SET NEW.slug = NEW.slug")
            # 1142：沒有 TRIGGER 權限；1419：binlog 開著時還需要 SUPER（docs/MULTIROOM-MYSQL.md 3.4）。
            self.assertIn(caught.exception.args[0], (1142, 1419), "app 帳號不能建立 trigger")
            connection.rollback()
        with closing(admin_connection()) as connection, connection.cursor() as cursor:
            cursor.execute("SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TRIGGERS WHERE TRIGGER_SCHEMA = %s",
                           (self.db.database,))
            self.assertEqual(cursor.fetchone()["n"], 0)

    def test_two_channels_open_polls_at_the_same_time_without_errors(self):
        self.apply()
        self.db.grant_deletes()
        store = self.db.store()
        hosts = [("a" * 64, self.host["id"], self.channel_of(self.host)),
                 ("b" * 64, self.other["id"], self.channel_of(self.other))]
        store.close_stale_polls(all_channels=True)
        for round_number in range(12):
            barrier = Barrier(len(hosts))

            def create(host, stream=f"stream-{round_number}"):
                token, user_id, channel_id = host
                barrier.wait(timeout=10)
                return store.create_poll(token, user_id, stream, "同時開投票", ["A", "B"], channel_id=channel_id)

            with ThreadPoolExecutor(max_workers=len(hosts)) as pool:
                poll_ids = list(pool.map(create, hosts))
            self.assertEqual(len(set(poll_ids)), 2)
            for (token, user_id, channel_id), poll_id in zip(hosts, poll_ids):
                store.close_poll(token, user_id, poll_id, f"stream-{round_number}", channel_id=channel_id)
        self.assertEqual(self.db.rows("SELECT COUNT(*) FROM channel_active_polls")[0][0], 0)

    def test_unicode_text_length_limits_and_largest_image(self):
        self.apply()
        self.db.grant_deletes()
        store = self.db.store()
        slug = self.db.rows("SELECT slug FROM channels WHERE owner_user_id = ?", (self.host["id"],))[0][0]
        details = store.update_channel_details("a" * 64, slug, "直播間🎮 Demo", "簡介😀\n第二行", "標題" * 20, "介紹",
                                               "gaming", ["中文", "Emoji😀"])
        self.assertEqual((details["display_name"], details["stream_title"], details["tags"]),
                         ("直播間🎮 Demo", "標題" * 20, ["中文", "Emoji😀"]))
        image = big_jpeg()
        store.set_channel_image("a" * 64, slug, "avatar", image, "image/jpeg")
        self.assertEqual(store.channel_image(slug, "avatar"), (clean_jpeg(image)[0], "image/jpeg"))
        for sql in ("UPDATE channels SET display_name = REPEAT('名', 81) WHERE id = 2",
                    "UPDATE channel_profiles SET stream_title = REPEAT('a', 41)",
                    "UPDATE channels SET slug = 'Bad Slug' WHERE id = 2",
                    "UPDATE channels SET owner_user_id = NULL WHERE id = 2",
                    "UPDATE channel_profiles SET category = 'unknown'",
                    # CHECK 遇到 NULL 會放行：有圖片沒有 MIME、沒有圖片卻有 MIME 都要被擋下。
                    "UPDATE channel_profiles SET avatar_mime = NULL",
                    "UPDATE channel_profiles SET cover_mime = 'image/jpeg'",
                    "UPDATE channel_profiles SET avatar_mime = 'image/png'"):
            with self.subTest(sql=sql), self.assertRaises(pymysql.MySQLError):
                self.db.execute_as_app(sql)

    def test_cli_check_and_refusal_print_only_status(self):
        import io
        from contextlib import redirect_stdout
        from unittest.mock import patch
        output = io.StringIO()
        with patch("deploy.migrate_multiroom.load_mysql_settings", return_value=self.settings), redirect_stdout(output):
            self.assertEqual(tool.main(["--env-file", "dummy.env", "--check"]), 0)
            self.assertEqual(tool.main(["--env-file", "dummy.env", "--apply", "--plan", "0" * 64,
                                        "--confirm-steps", ",".join(ALL_STEPS),
                                        "--confirm-database", self.db.database]), 1)
        text = output.getvalue()
        self.assertIn('"status": "migration_needed"', text)
        self.assertIn('"mode": "refused"', text)
        for secret in (self.settings["MYSQL_PASSWORD"], "主播甲", "觀眾乙", HASH):
            self.assertNotIn(secret, text)


if __name__ == "__main__":
    unittest.main()
