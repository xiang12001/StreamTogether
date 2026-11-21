"""rooms_v1 的加法遷移、舊版本相容及每頻道投票唯一性。"""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, redirect_stdout
import io
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

import channel_migration as base
import room_migration as migration
from database import SQLiteStore
from interaction_store import InteractionError
from rooms import ScopedStore


ROOT = Path(__file__).resolve().parents[1]


class RoomMigrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "房間 空格 # %.sqlite3"
        self.store = SQLiteStore(self.path)
        self.store.initialize(ROOT / "schema.sql")
        self.host = self.store.create_user("主播", "host", "dummy-test-only-hash")
        self.other = self.store.create_user("主播B", "host-b", "dummy-test-only-hash")
        self.store.create_login_session(self.host["id"], "h" * 64, 9999999999)
        self.store.create_login_session(self.other["id"], "b" * 64, 9999999999)
        self.store.save_message("h" * 64, "保留原聊天")
        self.poll = self.store.create_poll("h" * 64, self.host["id"], "legacy-stream", "原始題目", ["A", "B"])
        base.apply(self.path, plan=base.check(self.path)["plan"], backup=Path(self.temp.name) / "before-v1.sqlite3")

    def original_digest(self):
        with closing(base._readonly(self.path)) as connection:
            return base._digest(connection)

    def apply(self):
        return migration.apply(self.path, plan=migration.check(self.path)["plan"],
                               backup=Path(self.temp.name) / "before-rooms.sqlite3")

    def test_check_dry_run_are_read_only_and_hide_original_data(self):
        before = self.original_digest()
        preview = migration.dry_run(self.path)
        self.assertTrue(preview["verified"])
        self.assertEqual(preview["status"], "migration_needed")
        self.assertEqual(self.original_digest(), before)
        text = json.dumps(preview, ensure_ascii=False)
        self.assertNotIn("原始題目", text)
        self.assertNotIn("dummy-test-only-hash", text)

    def test_apply_preserves_original_columns_and_active_poll_and_v1_check(self):
        before = self.original_digest()
        self.assertTrue(self.apply()["applied"])
        with closing(base._readonly(Path(self.temp.name) / "before-rooms.sqlite3")) as backup:
            self.assertEqual(base._digest(backup), before)
        self.assertEqual(base.check(self.path)["status"], "ready")
        self.assertEqual(migration.check(self.path)["status"], "ready")
        with closing(base._readonly(self.path)) as connection:
            self.assertEqual(connection.execute("SELECT active_slot, closed_at FROM polls WHERE id = ?", (self.poll,)).fetchone()[0], 1)
            self.assertEqual(connection.execute("SELECT poll_id FROM channel_active_polls").fetchone()[0], self.poll)
            self.assertEqual(connection.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_noop_reapply_does_not_make_backup(self):
        self.apply()
        result = migration.apply(self.path, plan=migration.check(self.path)["plan"], backup=Path(self.temp.name) / "unused.sqlite3")
        self.assertFalse(result["applied"])
        self.assertFalse((Path(self.temp.name) / "unused.sqlite3").exists())

    def test_stale_plan_and_backup_collision_refuse_before_schema_change(self):
        plan = migration.check(self.path)["plan"]
        self.store.save_message("h" * 64, "計畫後新資料")
        with self.assertRaises(base.MigrationRefused):
            migration.apply(self.path, plan=plan, backup=Path(self.temp.name) / "unused.sqlite3")
        backup = Path(self.temp.name) / "keep.sqlite3"
        backup.write_bytes(b"test-only-existing-backup")
        with self.assertRaises(FileExistsError):
            migration.apply(self.path, plan=migration.check(self.path)["plan"], backup=backup)
        self.assertEqual(backup.read_bytes(), b"test-only-existing-backup")
        self.assertEqual(migration.check(self.path)["status"], "migration_needed")

    def test_fault_after_ddl_rolls_back_all_changes(self):
        before = self.original_digest()
        upgrade = migration._upgrade

        def interrupted(connection, digest):
            upgrade(connection, digest)
            raise RuntimeError("test-only-simulated-interruption")

        with patch.object(migration, "_upgrade", side_effect=interrupted), self.assertRaises(RuntimeError):
            self.apply()
        self.assertEqual(self.original_digest(), before)
        self.assertEqual(migration.check(self.path)["status"], "migration_needed")

    def test_partial_or_tampered_schema_is_refused(self):
        self.apply()
        with closing(sqlite3.connect(self.path)) as connection:
            connection.execute("DROP TRIGGER room_active_poll_update")
        with self.assertRaises(base.MigrationRefused):
            migration.check(self.path)

    def test_parallel_apply_has_one_winner(self):
        plan = migration.check(self.path)["plan"]

        def run(i):
            try:
                return migration.apply(self.path, plan=plan, backup=Path(self.temp.name) / f"parallel-{i}.sqlite3")["applied"]
            except base.MigrationRefused:
                return False

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(run, range(2)))
        self.assertEqual(results.count(True), 1)

    def test_missing_source_and_missing_v1_refuse_without_creating_files(self):
        missing = Path(self.temp.name) / "missing.sqlite3"
        with self.assertRaises(FileNotFoundError):
            migration.check(missing)
        self.assertFalse(missing.exists())
        other_path = Path(self.temp.name) / "old-schema.sqlite3"
        SQLiteStore(other_path).initialize(ROOT / "schema.sql")
        with self.assertRaises(base.MigrationRefused):
            migration.dry_run(other_path)

    def test_two_channel_active_polls_and_old_close_cannot_clear_new_mapping(self):
        self.apply()
        a = self.store.own_channel("h" * 64)
        b = self.store.own_channel("b" * 64)
        with self.assertRaises(InteractionError):
            self.store.create_poll("h" * 64, self.host["id"], "stream-a", "重複", ["A", "B"], channel_id=a["id"])
        poll_b = self.store.create_poll("b" * 64, self.other["id"], "stream-b", "另一頻道", ["A", "B"], channel_id=b["id"])
        self.store.close_poll("h" * 64, self.host["id"], self.poll, "legacy-stream", channel_id=a["id"])
        new_poll = self.store.create_poll("h" * 64, self.host["id"], "new-stream", "新題", ["A", "B"], channel_id=a["id"])
        self.store.close_poll("h" * 64, self.host["id"], self.poll, "legacy-stream", channel_id=a["id"])
        with closing(base._readonly(self.path)) as connection:
            rows = {row[0]: row[1] for row in connection.execute("SELECT channel_id, poll_id FROM channel_active_polls")}
            self.assertEqual(rows, {a["id"]: new_poll, b["id"]: poll_b})
        with closing(sqlite3.connect(self.path)) as connection, self.assertRaises(sqlite3.IntegrityError):
            connection.execute("UPDATE channel_active_polls SET poll_id = ? WHERE channel_id = ?", (poll_b, a["id"]))

    def test_app_restart_closes_old_polls_and_clears_mappings_without_losing_votes(self):
        from app import create_app

        self.apply()
        a = self.store.own_channel("h" * 64)
        b = self.store.own_channel("b" * 64)
        poll_b = self.store.create_poll("b" * 64, self.other["id"], "stream-b", "另一頻道", ["A", "B"], channel_id=b["id"])
        self.store.vote_poll("b" * 64, self.poll, 1, "legacy-stream", channel_id=a["id"])
        create_app({"TESTING": True, "SECRET_KEY": "restart-test-only-dummy-key",
                    "DATABASE_BACKEND": "sqlite", "SQLITE_PATH": str(self.path),
                    "MULTIROOM_ENABLED": True, "WEBRTC_STUN_URLS": ""})
        with closing(base._readonly(self.path)) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM channel_active_polls").fetchone()[0], 0)
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM polls WHERE closed_at IS NOT NULL").fetchone()[0], 2)
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM poll_votes WHERE poll_id = ?", (self.poll,)).fetchone()[0], 1)
            self.assertIsNotNone(connection.execute("SELECT closed_at FROM polls WHERE id = ?", (poll_b,)).fetchone()[0])
        for channel, token, host in ((a, "h" * 64, self.host), (b, "b" * 64, self.other)):
            self.assertIsInstance(self.store.create_poll(token, host["id"], "after-restart", "重新開播", ["A", "B"], channel_id=channel["id"]), int)

    def test_scoped_store_requires_explicit_scope_contract(self):
        self.apply()
        view = ScopedStore(self.store, self.store.own_channel("h" * 64)["id"])
        with self.assertRaises(AttributeError):
            view.create_user("不應透過房間 view", "bad", "dummy-test-only-hash")
        with self.assertRaises(ValueError):
            view.recent_messages(channel_id=123)
        with self.assertRaises(ValueError):
            view.close_stale_polls(all_channels=True)

    def test_cli_requires_explicit_safeguards(self):
        with redirect_stdout(io.StringIO()) as output:
            self.assertEqual(migration.main(["--sqlite", str(self.path), "--apply"]), 1)
            self.assertEqual(json.loads(output.getvalue())["mode"], "refused")
