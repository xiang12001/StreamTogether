"""每日領點與斗內留言的遷移／回復工具：只用暫存 SQLite 與 MySQL 替身，不連線正式環境。"""

from contextlib import closing
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import MagicMock, patch

import pymysql

from database import SQLiteStore
from deploy import migrate_points_superchat as migrate, package_release, rollback_points_superchat as rollback
from deploy.migrate_sqlite_to_mysql import MigrationError
from tests.helpers import (
    GIFT_ERA_ROWS, STEP04_ROWS, create_gift_era_database, create_step04_database, gift_era_rows, step04_rows,
)
from tests.test_gifts_migration import BASE_COLUMNS, FakeMySQLStore, run


BASE_DIR = Path(__file__).resolve().parents[1]
GIFT_ERA_EXPECTED = {**STEP04_ROWS, **GIFT_ERA_ROWS}


def tables(path):
    with closing(sqlite3.connect(path)) as connection:
        return {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}


def gift_columns(path):
    with closing(sqlite3.connect(path)) as connection:
        return [row[1] for row in connection.execute("PRAGMA table_info(gift_transactions)")]


class SQLitePointsSuperchatMigrationTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.path = self.directory / "gift-era.sqlite3"
        create_gift_era_database(self.path)

    def migrate(self, path=None):
        code, result, errors = run(migrate, ["--sqlite", str(path or self.path), "--apply"])
        self.assertEqual(code, 0, errors)
        return result

    def use(self):
        # 既有登入工作階段（使用者 3）領一次點，再送一筆附留言的玫瑰給使用者 8。
        store = SQLiteStore(self.path)
        store.claim_daily_points("d" * 64, claim_date="2026-11-11")
        store.send_gift("d" * 64, gift_code="rose", price=10, stream_id="s", receiver_id=8, message="加油")

    def test_check_is_readonly_and_reports_missing_structure(self):
        original = self.path.read_bytes()
        code, result, errors = run(migrate, ["--sqlite", str(self.path)])
        self.assertEqual(code, 0, errors)
        self.assertEqual(self.path.read_bytes(), original)
        self.assertEqual((result["mode"], result["status"]), ("check", "migration_needed"))
        self.assertTrue(result["users_points_column"] and result["gift_transactions_table"])
        self.assertFalse(result["gift_transactions_message_column"])
        self.assertFalse(result["daily_point_claims_table"])
        self.assertEqual(result["counts"], {"users": 2, "messages": 2, "gift_transactions": 2})
        self.assertNotIn("既有帳號", json.dumps(result, ensure_ascii=False), "輸出不含帳號或聊天內容")

    def test_missing_file_is_refused_without_creating_database(self):
        missing = self.directory / "missing.sqlite3"
        for module, argv in ((migrate, ["--sqlite", str(missing)]), (migrate, ["--sqlite", str(missing), "--apply"]),
                             (rollback, ["--sqlite", str(missing)])):
            with self.subTest(module=module.__name__, argv=argv):
                code, _, errors = run(module, argv)
                self.assertEqual(code, 1)
                self.assertIn("不存在", errors)
                self.assertFalse(missing.exists())

    def test_apply_only_adds_new_structure_and_is_repeatable(self):
        result = self.migrate()
        self.assertEqual((result["before"]["status"], result["after"]["status"]), ("migration_needed", "ready"))
        self.assertEqual(result["after"]["counts"], {
            "users": 2, "messages": 2, "gift_transactions": 2, "daily_point_claims": 0, "gift_messages": 0,
        })
        self.assertEqual(gift_era_rows(self.path), GIFT_ERA_EXPECTED)
        self.assertEqual(gift_columns(self.path)[-1], "message")
        again = self.migrate()
        self.assertEqual(again["before"]["status"], "ready")
        self.assertEqual(gift_era_rows(self.path), GIFT_ERA_EXPECTED)

    def test_apply_on_pre_gift_database_also_adds_gift_structure(self):
        # 正式環境若還沒做禮物升級（DEPLOY §14），同一個 initialize 會一併補齊。
        legacy = self.directory / "step04.sqlite3"
        create_step04_database(legacy)
        result = self.migrate(legacy)
        self.assertEqual(result["after"]["status"], "ready")
        self.assertEqual(step04_rows(legacy), STEP04_ROWS)

    def test_apply_refuses_database_without_existing_tables(self):
        other = self.directory / "other.sqlite3"
        with closing(sqlite3.connect(other)) as connection:
            connection.execute("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)")
            connection.commit()
        code, _, errors = run(migrate, ["--sqlite", str(other), "--apply"])
        self.assertEqual(code, 1)
        self.assertIn("此工具只升級已部署的資料庫", errors)
        self.assertEqual(tables(other), {"unrelated"})

    def test_rollback_check_is_readonly_and_reports_data_to_be_lost(self):
        self.migrate()
        self.use()
        original = self.path.read_bytes()
        code, result, errors = run(rollback, ["--sqlite", str(self.path)])
        self.assertEqual(code, 0, errors)
        self.assertEqual(self.path.read_bytes(), original)
        self.assertEqual(result["mode"], "check")
        self.assertEqual((result["counts"]["daily_point_claims"], result["counts"]["gift_messages"]), (1, 1))
        self.assertEqual((result["points_claimed"], result["points_kept"]), (500, True))
        self.assertEqual(result["will_drop"], ["daily_point_claims", "gift_transactions.message"])
        self.assertNotIn("加油", json.dumps(result, ensure_ascii=False), "輸出不含留言內容")

    def test_rollback_apply_requires_confirmation_and_new_backup(self):
        self.migrate()
        self.use()
        existing = self.directory / "existing-backup.sqlite3"
        existing.write_bytes(b"keep-original")
        for argv, message in (
            (["--apply"], "--confirm-drop-points-superchat-data"),
            (["--apply", "--confirm-drop-points-superchat-data"], "--backup-to"),
            (["--apply", "--confirm-drop-points-superchat-data", "--backup-to", str(existing)], "已存在"),
        ):
            with self.subTest(argv=argv):
                code, _, errors = run(rollback, ["--sqlite", str(self.path), *argv])
                self.assertEqual(code, 1)
                self.assertIn(message, errors)
                self.assertIn("daily_point_claims", tables(self.path))
                self.assertIn("message", gift_columns(self.path))
        self.assertEqual(existing.read_bytes(), b"keep-original")

    def test_rollback_apply_backs_up_then_removes_only_new_structure_and_keeps_points(self):
        self.migrate()
        self.use()
        backup = self.directory / "before-rollback.sqlite3"
        code, result, errors = run(rollback, [
            "--sqlite", str(self.path), "--apply", "--confirm-drop-points-superchat-data", "--backup-to", str(backup),
        ])
        self.assertEqual(code, 0, errors)
        self.assertEqual(result["dropped"], ["daily_point_claims", "gift_transactions.message"])
        self.assertTrue(result["points_kept"])
        self.assertEqual(result["after"]["status"], "migration_needed")
        # 備份保留回復前的領點紀錄與留言。
        with closing(sqlite3.connect(backup)) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM daily_point_claims").fetchone()[0], 1)
            self.assertEqual(connection.execute("SELECT COUNT(message) FROM gift_transactions").fetchone()[0], 1)
            self.assertEqual(connection.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        self.assertNotIn("daily_point_claims", tables(self.path))
        self.assertNotIn("message", gift_columns(self.path))
        rows = gift_era_rows(self.path)
        # 舊表與舊送禮紀錄不變；新增的那筆玫瑰留下（只少留言），已領的 500 點不扣回：490 + 500 - 10。
        self.assertEqual({key: rows[key] for key in STEP04_ROWS}, STEP04_ROWS)
        self.assertEqual(rows["gift_transactions"][:2], GIFT_ERA_ROWS["gift_transactions"])
        self.assertEqual(len(rows["gift_transactions"]), 3)
        self.assertEqual(rows["points"], [(3, 980), (8, 1000)])
        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            self.assertEqual(connection.execute("PRAGMA foreign_key_check").fetchall(), [])
        # 回復後可再次遷移。
        self.assertEqual(self.migrate()["after"]["status"], "ready")


GIFT_ERA_COLUMNS = {**BASE_COLUMNS, "users": (*BASE_COLUMNS["users"], "points"),
                    "gift_transactions": ("id", "stream_id", "price")}
READY_COLUMNS = {**GIFT_ERA_COLUMNS, "gift_transactions": ("id", "stream_id", "price", "message"),
                 "daily_point_claims": ("id", "user_id", "claim_date", "amount")}


class MySQLPointsSuperchatMigrationTests(unittest.TestCase):
    def run_with_store(self, module, argv, store, config=None):
        name = module.__name__.split(".")[-1]
        with patch(f"deploy.{name}.load_mysql_settings", return_value=config or {"MYSQL_DATABASE": "streamtogether"}), \
                patch(f"deploy.{name}.MySQLStore", return_value=store):
            return run(module, ["--env-file", "dummy.env", *argv])

    def test_check_runs_only_select_and_never_initializes(self):
        store = FakeMySQLStore(GIFT_ERA_COLUMNS)
        code, result, errors = self.run_with_store(migrate, [], store)
        self.assertEqual(code, 0, errors)
        self.assertEqual(result["status"], "migration_needed")
        self.assertFalse(result["gift_transactions_message_column"])
        self.assertTrue(all(sql.startswith("SELECT") for sql in store.statements()))
        store.initialize.assert_not_called()
        self.assertTrue(store.connection.close.called)

    def test_apply_uses_shared_initialize_and_verifies_counts(self):
        store = MagicMock()
        counts = {"users": 4, "messages": 9, "gift_transactions": 3}
        before = migrate.summarize("mysql", set(GIFT_ERA_COLUMNS), {k: set(v) for k, v in GIFT_ERA_COLUMNS.items()},
                                   counts)
        after = migrate.summarize("mysql", set(READY_COLUMNS), {k: set(v) for k, v in READY_COLUMNS.items()},
                                  {**counts, "daily_point_claims": 0, "gift_messages": 0})
        with patch("deploy.migrate_points_superchat.inspect_mysql", side_effect=[before, after]):
            result = migrate.apply_mysql(store)
        store.initialize.assert_called_once_with(BASE_DIR / "schema.mysql.sql")
        self.assertEqual(result["after"]["status"], "ready")
        for changed_counts in ({**after["counts"], "gift_transactions": 2}, {**after["counts"], "gift_messages": 1}):
            changed = {**after, "counts": changed_counts}
            with self.subTest(counts=changed_counts), \
                    patch("deploy.migrate_points_superchat.inspect_mysql", side_effect=[before, changed]), \
                    self.assertRaises(MigrationError):
                migrate.apply_mysql(MagicMock())

    def test_apply_refuses_database_without_existing_tables(self):
        store = MagicMock()
        empty = migrate.summarize("mysql", set(), {}, {})
        with patch("deploy.migrate_points_superchat.inspect_mysql", return_value=empty), \
                self.assertRaises(MigrationError):
            migrate.apply_mysql(store)
        store.initialize.assert_not_called()

    def test_rollback_check_uses_app_account_read_only(self):
        store = FakeMySQLStore(READY_COLUMNS)
        store.cursor.fetchone.return_value = {"total": 2, "claimed": 1500}
        with patch("deploy.rollback_gifts.pymysql.connect") as admin:
            code, result, errors = self.run_with_store(rollback, [], store)
        self.assertEqual(code, 0, errors)
        self.assertEqual((result["points_claimed"], result["will_drop"]),
                         (1500, ["daily_point_claims", "gift_transactions.message"]))
        self.assertTrue(all(sql.startswith("SELECT") for sql in store.statements()))
        admin.assert_not_called()

    def test_rollback_apply_requires_confirmation_and_admin_socket_before_connecting(self):
        for argv, message in ((["--apply"], "--confirm-drop-points-superchat-data"),
                              (["--apply", "--confirm-drop-points-superchat-data"], "--admin-socket")):
            with self.subTest(argv=argv), patch("deploy.rollback_gifts.pymysql.connect") as admin:
                code, _, errors = self.run_with_store(rollback, argv, FakeMySQLStore(READY_COLUMNS))
                self.assertEqual(code, 1)
                self.assertIn(message, errors)
                admin.assert_not_called()

    def test_rollback_apply_uses_root_socket_and_only_expected_ddl(self):
        connection = MagicMock()
        cursor = connection.cursor.return_value.__enter__.return_value
        cursor.fetchall.return_value = [
            {"table_name": "gift_transactions", "column_name": "message"},
            {"table_name": "daily_point_claims", "column_name": "id"},
        ]
        cursor.fetchone.return_value = {"constraint_name": "chk_gift_transactions_message"}
        config = {"MYSQL_DATABASE": "streamtogether", "MYSQL_PASSWORD": "dummy_secret_value"}
        with patch("deploy.rollback_gifts.pymysql.connect", return_value=connection) as admin:
            code, result, errors = self.run_with_store(rollback, [
                "--apply", "--confirm-drop-points-superchat-data", "--admin-socket", "/var/run/mysqld/mysqld.sock",
            ], FakeMySQLStore(READY_COLUMNS), config)
        self.assertEqual(code, 0, errors)
        options = admin.call_args.kwargs
        self.assertEqual((options["user"], options["unix_socket"], options["database"]),
                         ("root", "/var/run/mysqld/mysqld.sock", "streamtogether"))
        self.assertNotIn("password", options)
        ddl = [call.args[0] for call in cursor.execute.call_args_list if not call.args[0].startswith("SELECT")]
        self.assertEqual(ddl, [
            "DROP TABLE IF EXISTS daily_point_claims",
            "ALTER TABLE gift_transactions DROP CHECK chk_gift_transactions_message, DROP COLUMN message",
        ])
        self.assertEqual(result["dropped"], ["daily_point_claims", "gift_transactions.message"])
        self.assertTrue(result["points_kept"])
        for sql in ddl:
            self.assertNotIn("users", sql, "回復不碰 users（點數保留）")
        connection.close.assert_called_once()

    def test_rollback_rejects_invalid_database_name_and_hides_driver_errors(self):
        with patch("deploy.rollback_gifts.pymysql.connect") as admin:
            code, _, _ = self.run_with_store(rollback, [
                "--apply", "--confirm-drop-points-superchat-data", "--admin-socket", "/tmp/mysql.sock",
            ], FakeMySQLStore(READY_COLUMNS), {"MYSQL_DATABASE": "bad`name"})
        self.assertEqual(code, 1)
        admin.assert_not_called()
        failure = pymysql.OperationalError(1045, "dummy_secret_value must not appear")
        with patch("deploy.rollback_gifts.pymysql.connect", side_effect=failure):
            code, _, errors = self.run_with_store(rollback, [
                "--apply", "--confirm-drop-points-superchat-data", "--admin-socket", "/tmp/mysql.sock",
            ], FakeMySQLStore(READY_COLUMNS), {"MYSQL_DATABASE": "streamtogether"})
        self.assertEqual(code, 1)
        self.assertNotIn("dummy_secret_value", errors)

    def test_migrate_hides_driver_errors(self):
        store = FakeMySQLStore(GIFT_ERA_COLUMNS)
        store.cursor.execute.side_effect = pymysql.OperationalError(2003, "dummy_secret_value must not appear")
        code, _, errors = self.run_with_store(migrate, [], store)
        self.assertEqual(code, 1)
        self.assertNotIn("dummy_secret_value", errors)


class PointsSuperchatReleaseFileTests(unittest.TestCase):
    def test_new_files_are_in_release_allowlists_and_exist(self):
        self.assertIn("static/js/speech.js", package_release.PRODUCTION_ASSET_FILES)
        for name in ("migrate_points_superchat.py", "rollback_points_superchat.py"):
            self.assertIn(name, package_release.PRODUCTION_DEPLOY_FILES)
        for path in ("static/js/speech.js", "deploy/migrate_points_superchat.py",
                     "deploy/rollback_points_superchat.py"):
            self.assertTrue((BASE_DIR / path).is_file(), path)


if __name__ == "__main__":
    unittest.main()
