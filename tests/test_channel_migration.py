"""隔離 SQLite：頻道預演、備份、回滾、資料保留、並行與舊功能相容性。"""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, redirect_stdout
import hashlib
import io
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

import channel_migration as migration
from channel_store import ChannelAccessError
from database import SQLiteStore, StorageError


ROOT = Path(__file__).resolve().parents[1]


class ChannelMigrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "test.sqlite3"
        self.store = SQLiteStore(self.path)
        self.store.initialize(ROOT / "schema.sql")
        self.host = self.store.create_user("主播 中文", "host", "dummy-test-only-hash")
        self.viewer = self.store.create_user("Viewer", "viewer", "dummy-test-only-hash")
        self.store.create_login_session(self.host["id"], "h" * 64, 9999999999)
        self.store.create_login_session(self.viewer["id"], "v" * 64, 9999999999)
        self.message = self.store.save_message("v" * 64, "歷史 <b>留言</b> 😀")
        with closing(sqlite3.connect(self.path)) as connection:
            connection.execute("INSERT INTO messages (nickname, content, created_at) "
                               "VALUES ('匿名', '不能猜測原主播', 'test-time')")
            connection.commit()
        self.store.send_gift("v" * 64, gift_code="rose", price=10, stream_id="old-stream",
                             receiver_id=self.host["id"], message="虛構測試斗內")
        self.store.claim_daily_points("v" * 64, claim_date="2026-11-21")
        self.poll_id = self.store.create_poll("h" * 64, self.host["id"], "old-stream", "問題", ["是", "否"])
        self.store.vote_poll("v" * 64, self.poll_id, 1, "old-stream")
        self.store.moderate_message("h" * 64, self.host["id"], self.message["id"])

    def snapshot(self, path=None):
        with closing(migration._readonly(path or self.path)) as connection:
            return {table: [tuple(row) for row in connection.execute(
                f'SELECT * FROM "{table}" ORDER BY 1')] for table in migration.BASE_TABLES}

    def apply(self):
        return migration.apply(self.path, plan=migration.check(self.path)["plan"],
                               backup=Path(self.temp.name) / "backup.sqlite3")

    def test_check_and_real_dry_run_preserve_source_and_do_not_leak_data(self):
        before = self.snapshot()
        fingerprint = hashlib.sha256(self.path.read_bytes()).hexdigest()
        report = migration.check(self.path)
        preview = migration.dry_run(self.path)
        self.assertEqual(report["status"], "migration_needed")
        self.assertEqual(report["plan"], preview["plan"])
        self.assertTrue(preview["verified"])
        self.assertEqual(preview["after_counts"]["channels"], 3)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(hashlib.sha256(self.path.read_bytes()).hexdigest(), fingerprint)
        for private in ["主播 中文", "dummy-test-only-hash", "h" * 64, "歷史", "虛構測試斗內"]:
            self.assertNotIn(private, json.dumps(preview, ensure_ascii=False))

    def test_apply_preserves_every_original_column_and_backup(self):
        before = self.snapshot()
        report = self.apply()
        self.assertTrue(report["applied"])
        self.assertTrue(report["original_columns_preserved"])
        self.assertEqual(self.snapshot(Path(self.temp.name) / "backup.sqlite3"), before)
        with closing(migration._readonly(self.path)) as connection:
            for table, expected in before.items():
                # 以原表欄位順序驗證所有值，包括餘額、帳密雜湊、軟刪除、選項與票。
                columns = migration._columns(connection, table)
                columns = [name for name in columns if name != "channel_id"]
                actual = [tuple(row) for row in connection.execute(
                    f'SELECT {", ".join(columns)} FROM "{table}" ORDER BY 1')]
                self.assertEqual(actual, expected, table)
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM messages WHERE channel_id = 1").fetchone()[0], 2)
            host_channel = self.store.own_channel("h" * 64)
            for table in ("gift_transactions", "polls"):
                self.assertEqual(connection.execute(f"SELECT channel_id FROM {table}").fetchone()[0], host_channel["id"])
            self.assertEqual(connection.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_repeated_apply_and_dry_run_are_noops(self):
        self.apply()
        plan = migration.check(self.path)
        with patch.object(migration, "_upgrade", side_effect=AssertionError("must not rerun")):
            second = migration.apply(self.path, plan=plan["plan"], backup=Path(self.temp.name) / "unused.sqlite3")
            self.assertFalse(second["applied"])
            self.assertTrue(migration.dry_run(self.path)["verified"])
        self.assertFalse((Path(self.temp.name) / "unused.sqlite3").exists())

    def test_stale_plan_refuses_before_backup_or_ddl(self):
        plan = migration.check(self.path)["plan"]
        self.store.save_message("v" * 64, "計畫之後的新訊息")
        before = self.snapshot()
        backup = Path(self.temp.name) / "unused.sqlite3"
        with self.assertRaises(migration.MigrationRefused):
            migration.apply(self.path, plan=plan, backup=backup)
        self.assertEqual(self.snapshot(), before)
        self.assertFalse(backup.exists())

    def test_failure_after_ddl_rolls_back_and_keeps_verified_backup(self):
        before = self.snapshot()
        upgrade = migration._upgrade

        def fail(connection, digest):
            upgrade(connection, digest)
            raise RuntimeError("simulated interruption")

        with patch.object(migration, "_upgrade", side_effect=fail), self.assertRaises(RuntimeError):
            self.apply()
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(migration.check(self.path)["status"], "migration_needed")
        self.assertEqual(self.snapshot(Path(self.temp.name) / "backup.sqlite3"), before)

    def test_existing_backup_and_source_as_backup_are_never_overwritten(self):
        backup = Path(self.temp.name) / "keep.sqlite3"
        backup.write_bytes(b"test-only-existing-file")
        plan = migration.check(self.path)["plan"]
        with self.assertRaises(FileExistsError):
            migration.apply(self.path, plan=plan, backup=backup)
        self.assertEqual(backup.read_bytes(), b"test-only-existing-file")
        with self.assertRaises(migration.MigrationRefused):
            migration.apply(self.path, plan=plan, backup=self.path)
        self.assertEqual(migration.check(self.path)["status"], "migration_needed")

    def test_missing_or_partial_database_is_refused_without_creation(self):
        missing = Path(self.temp.name) / "does-not-exist.sqlite3"
        with self.assertRaises(FileNotFoundError):
            migration.check(missing)
        self.assertFalse(missing.exists())
        with closing(sqlite3.connect(self.path)) as connection:
            connection.execute("ALTER TABLE messages ADD COLUMN channel_id INTEGER")
        with self.assertRaises(migration.MigrationRefused):
            migration.dry_run(self.path)

    def test_schema_tamper_or_foreign_key_orphan_is_refused(self):
        self.apply()
        with closing(sqlite3.connect(self.path)) as connection:
            connection.execute("DROP TRIGGER channels_scope_messages")
        with self.assertRaises(migration.MigrationRefused):
            migration.check(self.path)

    def test_orphans_are_refused_before_any_backfill(self):
        with closing(sqlite3.connect(self.path)) as connection:
            # 明確關閉外鍵只用來製造損壞的隔離測試庫。
            connection.execute("UPDATE gift_transactions SET receiver_id = 999999")
            connection.commit()
        before = self.snapshot()
        with self.assertRaises(migration.MigrationRefused):
            self.apply()
        self.assertEqual(self.snapshot(), before)
        self.assertFalse((Path(self.temp.name) / "backup.sqlite3").exists())

    def test_wal_committed_rows_are_in_verified_backup(self):
        # 另一條連線維持開啟，保證新提交資料仍在 WAL，不能只 copy 主檔。
        with closing(sqlite3.connect(self.path)) as writer:
            self.assertEqual(writer.execute("PRAGMA journal_mode").fetchone()[0], "wal")
            writer.execute("INSERT INTO messages (nickname, content, created_at) VALUES (?, ?, ?)",
                           ("WAL 測試", "只在 WAL 的留言", "test-time"))
            writer.commit()
            before = self.snapshot()
            self.apply()
            self.assertEqual(self.snapshot(Path(self.temp.name) / "backup.sqlite3"), before)

    def test_failed_backup_and_failed_preservation_check_leave_source_unchanged(self):
        before = self.snapshot()
        with patch.object(migration, "_backup_locked", side_effect=OSError("dummy backup failure")):
            with self.assertRaises(OSError):
                self.apply()
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(migration.check(self.path)["status"], "migration_needed")

        digest = migration._digest
        calls = 0

        def changed(connection, columns=None, include_schema=True):
            nonlocal calls
            if not include_schema:
                calls += 1
                if calls == 2:
                    return "simulated-original-data-change"
            return digest(connection, columns, include_schema)

        with patch.object(migration, "_digest", side_effect=changed):
            with self.assertRaises(migration.MigrationRefused):
                self.apply()
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(migration.check(self.path)["status"], "migration_needed")

    def test_two_accounts_register_concurrently_get_distinct_channels(self):
        self.apply()
        with ThreadPoolExecutor(max_workers=2) as pool:
            users = list(pool.map(lambda i: self.store.create_user(
                f"並行帳號{i}", f"concurrent-{i}", "dummy-test-only-hash"), range(2)))
        with closing(migration._readonly(self.path)) as connection:
            channels = [connection.execute("SELECT slug FROM channels WHERE owner_user_id = ?",
                                           (user["id"],)).fetchone()[0] for user in users]
            self.assertEqual(len(set(channels)), 2)
        self.assertEqual(migration.check(self.path)["status"], "ready")

    def test_flask_routes_chat_and_webrtc_still_work_after_explicit_migration(self):
        from app import create_app, socketio
        from tests.helpers import login_user

        self.apply()
        app = create_app({"TESTING": True, "SECRET_KEY": "channels-test-only-dummy-key",
                          "DATABASE_BACKEND": "sqlite", "SQLITE_PATH": str(self.path),
                          "WEBRTC_STUN_URLS": ""})
        host_http = login_user(app, "頻道整合主播")
        viewer_http = login_user(app, "頻道整合觀眾")
        guest_http = app.test_client()
        self.assertEqual(guest_http.get("/broadcast").status_code, 302)
        for route in ("/", "/watch", "/api/live", "/health"):
            self.assertEqual(guest_http.get(route).status_code, 200)
        self.assertEqual(host_http.get("/broadcast").status_code, 200)

        clients = []
        try:
            host = socketio.test_client(app, namespace="/webrtc", flask_test_client=host_http)
            clients.append((host, "/webrtc"))
            viewer = socketio.test_client(app, namespace="/webrtc", flask_test_client=guest_http)
            clients.append((viewer, "/webrtc"))
            state = host.emit("broadcast:start", {"camera_enabled": True, "mic_enabled": True},
                              namespace="/webrtc", callback=True)
            self.assertTrue(state["ok"])
            self.assertTrue(viewer.emit("viewer:join", namespace="/webrtc", callback=True)["ok"])
            # 訪客仍可觀看、不能冒充主播控制。
            self.assertFalse(viewer.emit("broadcast:start", {}, namespace="/webrtc", callback=True)["ok"])
            chat = socketio.test_client(app, namespace="/chat", flask_test_client=viewer_http)
            clients.append((chat, "/chat"))
            result = chat.emit("chat:send", {"content": "<script>純文字</script>"}, namespace="/chat", callback=True)
            self.assertTrue(result["ok"])
            public = guest_http.get("/api/live").get_json()
            self.assertNotIn("channel_id", public)
            self.assertNotIn("owner_user_id", public)
            self.assertEqual(migration.check(self.path)["status"], "ready")
        finally:
            for client, namespace in reversed(clients):
                if client.is_connected(namespace):
                    client.disconnect(namespace=namespace)

    def test_legacy_writes_and_new_users_have_scope_without_changing_old_api(self):
        self.apply()
        # 舊版 initialize 不會建立頻道，但對已升級資料庫不應破壞頻道。
        self.store.initialize(ROOT / "schema.sql")
        self.store.create_user("New User", "new-user", "dummy-test-only-hash")
        message = self.store.save_message("v" * 64, "相容單房間的新訊息")
        self.store.send_gift("v" * 64, gift_code="rose", price=10, stream_id="new-stream",
                             receiver_id=self.host["id"])
        self.store.close_stale_polls()
        self.store.create_poll("h" * 64, self.host["id"], "new-stream", "新題", ["A", "B"])
        with closing(migration._readonly(self.path)) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM channels").fetchone()[0], 4)
            self.assertEqual(connection.execute("SELECT channel_id FROM messages WHERE id = ?", (message["id"],)).fetchone()[0], 1)
        self.assertEqual(migration.check(self.path)["status"], "ready")

    def test_channel_profile_requires_owner_and_live_session(self):
        self.apply()
        host = self.store.own_channel("h" * 64)
        self.assertIsNone(self.store.own_channel(None))
        self.assertEqual(self.store.channel_by_slug(host["slug"].upper())["id"], host["id"])
        for token in (None, "v" * 64, "x" * 64):
            with self.subTest(token=token), self.assertRaises(ChannelAccessError):
                self.store.update_channel_profile(token, host["slug"], "越權改名")
        self.store.update_channel_profile("h" * 64, host["slug"], "改名 中文 Live", "<script>純文字</script>")
        renamed = self.store.own_channel("h" * 64)
        self.assertEqual(renamed["slug"], host["slug"])
        self.assertEqual(renamed["display_name"], "改名 中文 Live")
        self.store.revoke_login_session("h" * 64)
        self.assertIsNone(self.store.own_channel("h" * 64))
        with self.assertRaises(ChannelAccessError):
            self.store.update_channel_profile("h" * 64, host["slug"], "過期修改")

    def test_identity_unique_foreign_key_and_owner_constraints(self):
        self.apply()
        host = self.store.own_channel("h" * 64)
        viewer = self.store.own_channel("v" * 64)
        with closing(sqlite3.connect(self.path)) as connection:
            connection.execute("PRAGMA foreign_keys = ON")
            for sql, args in [
                ("UPDATE channels SET slug = 'new-url' WHERE id = ?", (host["id"],)),
                ("UPDATE channels SET owner_user_id = ? WHERE id = ?", (self.viewer["id"], host["id"])),
                ("DELETE FROM channels WHERE id = ?", (host["id"],)),
                ("UPDATE gift_transactions SET channel_id = ?", (viewer["id"],)),
                ("UPDATE polls SET channel_id = ?", (viewer["id"],)),
                ("UPDATE messages SET channel_id = 999999", ()),
                ("UPDATE messages SET channel_id = NULL", ()),
                ("INSERT OR REPLACE INTO channels (id, owner_user_id, slug, display_name, created_at) "
                 "VALUES (?, ?, 'replacement-channel', '取代頻道', 'test-time')", (viewer["id"], self.viewer["id"])),
                ("INSERT OR REPLACE INTO channels (owner_user_id, slug, display_name, created_at) "
                 "VALUES (?, 'replacement-channel', '取代頻道', 'test-time')", (self.viewer["id"],)),
            ]:
                with self.subTest(sql=sql), self.assertRaises(sqlite3.IntegrityError):
                    connection.execute(sql, args)
                connection.rollback()

    def test_existing_autoincrement_high_water_marks_are_preserved(self):
        with closing(sqlite3.connect(self.path)) as connection:
            connection.execute("INSERT INTO messages (id, nickname, content, created_at) "
                               "VALUES (900, '虛構', '提高流水號後刪除', 'test-time')")
            connection.execute("DELETE FROM messages WHERE id = 900")
            connection.commit()
        self.apply()
        message = self.store.save_message("v" * 64, "流水號不重用")
        self.assertGreater(message["id"], 900)

    def test_concurrent_applies_have_one_winner_without_data_loss(self):
        plan = migration.check(self.path)["plan"]

        def run(index):
            try:
                return migration.apply(self.path, plan=plan, backup=Path(self.temp.name) / f"backup-{index}.sqlite3")["applied"]
            except migration.MigrationRefused:
                return False

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(run, range(2)))
        self.assertEqual(results.count(True), 1)
        self.assertEqual(migration.check(self.path)["status"], "ready")
        self.assertEqual(len(list(Path(self.temp.name).glob("backup-*.sqlite3"))), 1)

    def test_cli_requires_explicit_source_and_apply_safeguards(self):
        for args in (["--sqlite", str(self.path), "--apply"],
                     ["--sqlite", str(self.path), "--check", "--backup", "not-used"]):
            with self.subTest(args=args), redirect_stdout(io.StringIO()) as output:
                self.assertEqual(migration.main(args), 1)
                self.assertEqual(json.loads(output.getvalue())["mode"], "refused")
        with redirect_stdout(io.StringIO()) as output:
            self.assertEqual(migration.main(["--sqlite", str(self.path), "--dry-run"]), 0)
            self.assertTrue(json.loads(output.getvalue())["verified"])

    def test_normal_initialize_does_not_apply_channels_implicitly(self):
        self.assertEqual(migration.check(self.path)["status"], "migration_needed")
        with self.assertRaises(StorageError):
            self.store.channel_by_slug("nonexistent-channel")
