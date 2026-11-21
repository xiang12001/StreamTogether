"""pages_v1 只對隔離 SQLite 驗證預演、備份、回滾與相依版本。"""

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
import channel_page_migration as migration
import room_migration
from database import SQLiteStore


ROOT = Path(__file__).resolve().parents[1]


class ChannelPageMigrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "頻道 # 空格 %.sqlite3"
        self.store = SQLiteStore(self.path)
        self.store.initialize(ROOT / "schema.sql")
        self.host = self.store.create_user("保留帳號", "host", "dummy-test-only-hash")
        self.store.create_login_session(self.host["id"], "h" * 64, 9999999999)
        self.store.save_message("h" * 64, "保留聊天與點數")
        for index, dependency in enumerate((base, room_migration)):
            dependency.apply(self.path, plan=dependency.check(self.path)["plan"],
                             backup=Path(self.temp.name) / f"dependency-{index}.sqlite3")

    def digest(self):
        with closing(base._readonly(self.path)) as connection:
            return base._digest(connection)

    def apply(self):
        return migration.apply(self.path, plan=migration.check(self.path)["plan"],
                               backup=Path(self.temp.name) / "before-pages.sqlite3")

    def test_check_dry_run_do_not_write_or_reveal_data(self):
        before = self.digest()
        result = migration.dry_run(self.path)
        self.assertEqual(result["status"], "migration_needed")
        self.assertTrue(result["verified"])
        self.assertEqual(self.digest(), before)
        text = json.dumps(result, ensure_ascii=False)
        for private in ("保留帳號", "保留聊天與點數", "dummy-test-only-hash", "h" * 64):
            self.assertNotIn(private, text)
        self.assertEqual(migration.check(self.path)["status"], "migration_needed")

    def test_apply_preserves_original_columns_backup_and_dependency_readiness(self):
        before = self.digest()
        with closing(base._readonly(self.path)) as connection:
            columns = {table: base._columns(connection, table) for table in base._tables(connection)}
            columns["sqlite_sequence"] = ["name", "seq"]
            data_before = base._digest(connection, columns, False)
        result = self.apply()
        self.assertTrue(result["applied"])
        self.assertTrue(result["original_columns_preserved"])
        with closing(base._readonly(Path(self.temp.name) / "before-pages.sqlite3")) as backup:
            self.assertEqual(base._digest(backup), before)
        with closing(base._readonly(self.path)) as connection:
            self.assertEqual(base._digest(connection, columns, False), data_before)
            self.assertEqual(connection.execute("PRAGMA foreign_key_check").fetchall(), [])
        for dependency in (base, room_migration, migration):
            self.assertEqual(dependency.check(self.path)["status"], "ready")

    def test_noop_reapply_preserves_source_and_does_not_create_new_backup(self):
        self.apply()
        before = self.digest()
        unused = Path(self.temp.name) / "unused.sqlite3"
        result = migration.apply(self.path, plan=migration.check(self.path)["plan"], backup=unused)
        self.assertFalse(result["applied"])
        self.assertFalse(unused.exists())
        self.assertEqual(self.digest(), before)
        self.assertTrue(migration.dry_run(self.path)["verified"])

    def test_stale_plan_and_existing_backup_refuse_without_changes(self):
        plan = migration.check(self.path)["plan"]
        self.store.save_message("h" * 64, "計畫後新增")
        before = self.digest()
        unused = Path(self.temp.name) / "unused.sqlite3"
        with self.assertRaises(base.MigrationRefused):
            migration.apply(self.path, plan=plan, backup=unused)
        self.assertFalse(unused.exists())
        unused.write_bytes(b"test-only-existing-backup")
        with self.assertRaises(FileExistsError):
            migration.apply(self.path, plan=migration.check(self.path)["plan"], backup=unused)
        self.assertEqual(unused.read_bytes(), b"test-only-existing-backup")
        self.assertEqual(self.digest(), before)

    def test_fault_after_ddl_rolls_back_and_keeps_backup(self):
        before = self.digest()
        upgrade = migration._upgrade

        def interrupted(connection, digest):
            upgrade(connection, digest)
            raise RuntimeError("test-only-simulated-interruption")

        with patch.object(migration, "_upgrade", side_effect=interrupted), self.assertRaises(RuntimeError):
            self.apply()
        self.assertEqual(self.digest(), before)
        self.assertTrue((Path(self.temp.name) / "before-pages.sqlite3").is_file())
        self.assertEqual(migration.check(self.path)["status"], "migration_needed")

    def test_parallel_apply_has_one_winner(self):
        plan = migration.check(self.path)["plan"]

        def run(index):
            try:
                return migration.apply(self.path, plan=plan,
                                       backup=Path(self.temp.name) / f"parallel-{index}.sqlite3")["applied"]
            except base.MigrationRefused:
                return False

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(run, range(2)))
        self.assertEqual(results.count(True), 1)
        self.assertEqual(migration.check(self.path)["status"], "ready")

    def test_partial_and_tampered_schema_refuse_instead_of_overwriting(self):
        self.apply()
        with closing(sqlite3.connect(self.path)) as connection:
            connection.execute("DROP INDEX idx_channel_follows_channel")
        with self.assertRaises(base.MigrationRefused):
            migration.check(self.path)

    def test_unknown_migration_version_refused(self):
        self.apply()
        with closing(sqlite3.connect(self.path)) as connection:
            connection.execute("UPDATE page_schema_migrations SET version = 'future-test-only-version'")
            connection.commit()
        with self.assertRaises(base.MigrationRefused):
            migration.check(self.path)

    def test_missing_file_no_creation_and_room_dependency_required(self):
        missing = Path(self.temp.name) / "missing.sqlite3"
        with self.assertRaises(FileNotFoundError):
            migration.check(missing)
        self.assertFalse(missing.exists())
        without_rooms = Path(self.temp.name) / "only-channels.sqlite3"
        with closing(base._readonly(Path(self.temp.name) / "dependency-1.sqlite3")) as original, closing(sqlite3.connect(without_rooms)) as clone:
            original.backup(clone)
        self.assertEqual(base.check(without_rooms)["status"], "ready")
        with self.assertRaises(base.MigrationRefused):
            migration.dry_run(without_rooms)

    def test_cli_requires_explicit_plan_and_backup_and_defaults_to_check(self):
        for args, mode in (([], "check"), (["--dry-run"], "dry-run"),
                           (["--apply"], "refused"), (["--plan", "wrong"], "refused")):
            with self.subTest(args=args), redirect_stdout(io.StringIO()) as output:
                code = migration.main(["--sqlite", str(self.path), *args])
                self.assertEqual(code, 1 if mode == "refused" else 0)
                self.assertEqual(json.loads(output.getvalue())["mode"], mode)

    def test_applied_page_data_does_not_invalidate_prior_migration_checks(self):
        self.apply()
        channel = self.store.own_channel("h" * 64)
        self.store.update_channel_details("h" * 64, channel["slug"], "新名稱", "新介紹", "直播", "內容", "music", ["音樂"])
        viewer = self.store.create_user("觀眾", "viewer", "dummy-test-only-hash")
        self.store.create_login_session(viewer["id"], "v" * 64, 9999999999)
        self.store.set_channel_follow("v" * 64, channel["slug"], True)
        for dependency in (base, room_migration, migration):
            self.assertEqual(dependency.check(self.path)["status"], "ready")
