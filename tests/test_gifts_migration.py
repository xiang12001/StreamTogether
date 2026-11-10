"""禮物結構遷移／回復工具：只用暫存 SQLite 與 MySQL 替身，不連線正式環境。"""

from contextlib import closing, redirect_stderr, redirect_stdout
import io
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import MagicMock, patch

import pymysql

from database import SQLiteStore
from deploy import migrate_gifts, package_release, rollback_gifts
from deploy.migrate_sqlite_to_mysql import MigrationError
from tests.helpers import STEP04_ROWS, create_step04_database, step04_rows


BASE_DIR = Path(__file__).resolve().parents[1]


def run(module, argv):
    output, errors = io.StringIO(), io.StringIO()
    with redirect_stdout(output), redirect_stderr(errors):
        code = module.main(argv)
    result = json.loads(output.getvalue()) if code == 0 else None
    return code, result, errors.getvalue()


def tables(path):
    with closing(sqlite3.connect(path)) as connection:
        return {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}


def user_columns(path):
    with closing(sqlite3.connect(path)) as connection:
        return [row[1] for row in connection.execute("PRAGMA table_info(users)")]


class SQLiteGiftMigrationTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.path = self.directory / "legacy.sqlite3"
        create_step04_database(self.path)

    def migrate(self):
        code, result, errors = run(migrate_gifts, ["--sqlite", str(self.path), "--apply"])
        self.assertEqual(code, 0, errors)
        return result

    def spend(self):
        # 既有登入工作階段（使用者 3）送兩筆禮物給使用者 8。
        store = SQLiteStore(self.path)
        for code, price in (("crown", 500), ("cake", 50)):
            store.send_gift("d" * 64, gift_code=code, price=price, stream_id="s", receiver_id=8)

    def test_check_is_readonly_and_reports_missing_structure(self):
        original = self.path.read_bytes()
        code, result, errors = run(migrate_gifts, ["--sqlite", str(self.path)])
        self.assertEqual(code, 0, errors)
        self.assertEqual(self.path.read_bytes(), original)
        self.assertEqual(result["mode"], "check")
        self.assertEqual(result["status"], "migration_needed")
        self.assertFalse(result["users_points_column"])
        self.assertFalse(result["gift_transactions_table"])
        self.assertEqual(result["counts"], {"users": 2, "messages": 2})
        self.assertNotIn("既有帳號", json.dumps(result, ensure_ascii=False), "輸出不含帳號或聊天內容")

    def test_missing_file_is_refused_without_creating_database(self):
        missing = self.directory / "missing.sqlite3"
        for argv in (["--sqlite", str(missing)], ["--sqlite", str(missing), "--apply"]):
            with self.subTest(argv=argv):
                code, _, errors = run(migrate_gifts, argv)
                self.assertEqual(code, 1)
                self.assertIn("不存在", errors)
                self.assertFalse(missing.exists())

    def test_apply_only_adds_points_and_gift_table_and_is_repeatable(self):
        result = self.migrate()
        self.assertEqual(result["before"]["status"], "migration_needed")
        self.assertEqual(result["after"]["status"], "ready")
        self.assertEqual(result["after"]["counts"], {
            "users": 2, "messages": 2, "gift_transactions": 0, "users_with_starting_points": 2,
        })
        self.assertEqual(step04_rows(self.path), STEP04_ROWS)
        self.assertEqual(user_columns(self.path)[-1], "points")
        again = self.migrate()
        self.assertEqual(again["before"]["status"], "ready")
        self.assertEqual(step04_rows(self.path), STEP04_ROWS)

    def test_apply_refuses_database_without_existing_tables(self):
        other = self.directory / "other.sqlite3"
        with closing(sqlite3.connect(other)) as connection:
            connection.execute("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)")
            connection.commit()
        code, _, errors = run(migrate_gifts, ["--sqlite", str(other), "--apply"])
        self.assertEqual(code, 1)
        self.assertIn("此工具只升級已部署的資料庫", errors)
        self.assertEqual(tables(other), {"unrelated"})

    def test_rollback_check_is_readonly_and_reports_data_to_be_lost(self):
        self.migrate()
        self.spend()
        original = self.path.read_bytes()
        code, result, errors = run(rollback_gifts, ["--sqlite", str(self.path)])
        self.assertEqual(code, 0, errors)
        self.assertEqual(self.path.read_bytes(), original)
        self.assertEqual(result["mode"], "check")
        self.assertEqual(result["counts"]["gift_transactions"], 2)
        self.assertEqual(result["points_spent"], 550)
        self.assertEqual(result["will_drop"], ["gift_transactions", "users.points"])

    def test_rollback_apply_requires_confirmation_and_new_backup(self):
        self.migrate()
        self.spend()
        existing = self.directory / "existing-backup.sqlite3"
        existing.write_bytes(b"keep-original")
        for argv, message in (
            (["--apply"], "--confirm-drop-gift-data"),
            (["--apply", "--confirm-drop-gift-data"], "--backup-to"),
            (["--apply", "--confirm-drop-gift-data", "--backup-to", str(existing)], "已存在"),
        ):
            with self.subTest(argv=argv):
                code, _, errors = run(rollback_gifts, ["--sqlite", str(self.path), *argv])
                self.assertEqual(code, 1)
                self.assertIn(message, errors)
                self.assertIn("gift_transactions", tables(self.path))
                self.assertIn("points", user_columns(self.path))
        self.assertEqual(existing.read_bytes(), b"keep-original")

    def test_rollback_apply_backs_up_then_removes_only_gift_structure(self):
        self.migrate()
        self.spend()
        backup = self.directory / "before-rollback.sqlite3"
        code, result, errors = run(rollback_gifts, [
            "--sqlite", str(self.path), "--apply", "--confirm-drop-gift-data", "--backup-to", str(backup),
        ])
        self.assertEqual(code, 0, errors)
        self.assertEqual(result["dropped"], ["gift_transactions", "users.points"])
        self.assertEqual(result["after"]["status"], "migration_needed")
        # 備份保留回復前的完整禮物資料；原資料庫只少禮物結構，其他列完全不變。
        with closing(sqlite3.connect(backup)) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM gift_transactions").fetchone()[0], 2)
            self.assertEqual(connection.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        self.assertNotIn("gift_transactions", tables(self.path))
        self.assertNotIn("points", user_columns(self.path))
        self.assertEqual(step04_rows(self.path), STEP04_ROWS)
        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            self.assertEqual(connection.execute("PRAGMA foreign_key_check").fetchall(), [])
        # 回復後可再次遷移，所有帳號重新取得預設點數。
        self.assertEqual(self.migrate()["after"]["counts"]["users_with_starting_points"], 2)


class FakeMySQLStore:
    def __init__(self, columns, counts=None):
        self.options = {"database": "dummy_test_database"}
        self.connection = MagicMock()
        self.cursor = self.connection.cursor.return_value.__enter__.return_value
        self.cursor.fetchall.return_value = [
            {"table_name": table, "column_name": column} for table, names in columns.items() for column in names
        ]
        self.cursor.fetchone.return_value = {"total": 3, "spent": 0}
        self.initialize = MagicMock()

    def connect(self):
        return self.connection

    def statements(self):
        return [call.args[0] for call in self.cursor.execute.call_args_list]


BASE_COLUMNS = {
    "users": ("id", "username", "username_key", "password_hash", "created_at"),
    "auth_sessions": ("token_hash", "user_id", "expires_at", "revoked_at", "created_at"),
    "messages": ("id", "user_id", "nickname", "content", "created_at"),
}
READY_COLUMNS = {**BASE_COLUMNS, "users": (*BASE_COLUMNS["users"], "points"),
                 "gift_transactions": ("id", "stream_id", "price")}


class MySQLGiftMigrationTests(unittest.TestCase):
    def run_with_store(self, module, argv, store, config=None):
        with patch(f"deploy.{module.__name__.split('.')[-1]}.load_mysql_settings",
                   return_value=config or {"MYSQL_DATABASE": "streamtogether"}), \
                patch(f"deploy.{module.__name__.split('.')[-1]}.MySQLStore", return_value=store):
            return run(module, ["--env-file", "dummy.env", *argv])

    def test_check_runs_only_select_and_never_initializes(self):
        store = FakeMySQLStore(BASE_COLUMNS)
        code, result, errors = self.run_with_store(migrate_gifts, [], store)
        self.assertEqual(code, 0, errors)
        self.assertEqual(result["status"], "migration_needed")
        self.assertTrue(all(sql.startswith("SELECT") for sql in store.statements()))
        store.initialize.assert_not_called()
        self.assertTrue(store.connection.close.called)

    def test_apply_uses_shared_initialize_and_verifies_counts(self):
        store = MagicMock()
        before = migrate_gifts.summarize("mysql", set(BASE_COLUMNS), set(BASE_COLUMNS["users"]),
                                         {"users": 4, "messages": 9})
        after = migrate_gifts.summarize("mysql", set(READY_COLUMNS), set(READY_COLUMNS["users"]),
                                        {"users": 4, "messages": 9, "gift_transactions": 0,
                                         "users_with_starting_points": 4})
        with patch("deploy.migrate_gifts.inspect_mysql", side_effect=[before, after]):
            result = migrate_gifts.apply_mysql(store)
        store.initialize.assert_called_once_with(BASE_DIR / "schema.mysql.sql")
        self.assertEqual(result["after"]["status"], "ready")
        changed = {**after, "counts": {**after["counts"], "users": 3}}
        with patch("deploy.migrate_gifts.inspect_mysql", side_effect=[before, changed]), \
                self.assertRaises(MigrationError):
            migrate_gifts.apply_mysql(MagicMock())

    def test_apply_refuses_database_without_existing_tables(self):
        store = MagicMock()
        empty = migrate_gifts.summarize("mysql", set(), set(), {})
        with patch("deploy.migrate_gifts.inspect_mysql", return_value=empty), self.assertRaises(MigrationError):
            migrate_gifts.apply_mysql(store)
        store.initialize.assert_not_called()

    def test_rollback_check_uses_app_account_read_only(self):
        store = FakeMySQLStore(READY_COLUMNS)
        store.cursor.fetchone.return_value = {"total": 2, "spent": 700}
        with patch("deploy.rollback_gifts.pymysql.connect") as admin:
            code, result, errors = self.run_with_store(rollback_gifts, [], store)
        self.assertEqual(code, 0, errors)
        self.assertEqual((result["points_spent"], result["will_drop"]), (700, ["gift_transactions", "users.points"]))
        self.assertTrue(all(sql.startswith("SELECT") for sql in store.statements()))
        admin.assert_not_called()

    def test_rollback_apply_requires_confirmation_and_admin_socket_before_connecting(self):
        for argv, message in ((["--apply"], "--confirm-drop-gift-data"),
                              (["--apply", "--confirm-drop-gift-data"], "--admin-socket")):
            with self.subTest(argv=argv), patch("deploy.rollback_gifts.pymysql.connect") as admin:
                code, _, errors = self.run_with_store(rollback_gifts, argv, FakeMySQLStore(READY_COLUMNS))
                self.assertEqual(code, 1)
                self.assertIn(message, errors)
                admin.assert_not_called()

    def test_rollback_apply_uses_root_socket_and_only_expected_ddl(self):
        connection = MagicMock()
        cursor = connection.cursor.return_value.__enter__.return_value
        cursor.fetchall.return_value = [
            {"table_name": "users", "column_name": "points"},
            {"table_name": "gift_transactions", "column_name": "id"},
        ]
        cursor.fetchone.return_value = {"constraint_name": "chk_users_points"}
        config = {"MYSQL_DATABASE": "streamtogether", "MYSQL_PASSWORD": "dummy_secret_value"}
        with patch("deploy.rollback_gifts.pymysql.connect", return_value=connection) as admin:
            code, result, errors = self.run_with_store(rollback_gifts, [
                "--apply", "--confirm-drop-gift-data", "--admin-socket", "/var/run/mysqld/mysqld.sock",
            ], FakeMySQLStore(READY_COLUMNS), config)
        self.assertEqual(code, 0, errors)
        options = admin.call_args.kwargs
        self.assertEqual((options["user"], options["unix_socket"], options["database"]),
                         ("root", "/var/run/mysqld/mysqld.sock", "streamtogether"))
        self.assertNotIn("password", options)
        ddl = [call.args[0] for call in cursor.execute.call_args_list if not call.args[0].startswith("SELECT")]
        self.assertEqual(ddl, ["DROP TABLE IF EXISTS gift_transactions",
                               "ALTER TABLE users DROP CHECK chk_users_points, DROP COLUMN points"])
        self.assertEqual(result["dropped"], ["gift_transactions", "users.points"])
        connection.close.assert_called_once()

    def test_rollback_rejects_invalid_database_name_and_hides_driver_errors(self):
        with patch("deploy.rollback_gifts.pymysql.connect") as admin:
            code, _, errors = self.run_with_store(rollback_gifts, [
                "--apply", "--confirm-drop-gift-data", "--admin-socket", "/tmp/mysql.sock",
            ], FakeMySQLStore(READY_COLUMNS), {"MYSQL_DATABASE": "bad`name"})
        self.assertEqual(code, 1)
        admin.assert_not_called()
        failure = pymysql.OperationalError(1045, "dummy_secret_value must not appear")
        with patch("deploy.rollback_gifts.pymysql.connect", side_effect=failure):
            code, _, errors = self.run_with_store(rollback_gifts, [
                "--apply", "--confirm-drop-gift-data", "--admin-socket", "/tmp/mysql.sock",
            ], FakeMySQLStore(READY_COLUMNS), {"MYSQL_DATABASE": "streamtogether"})
        self.assertEqual(code, 1)
        self.assertNotIn("dummy_secret_value", errors)

    def test_migrate_hides_driver_errors(self):
        store = FakeMySQLStore(BASE_COLUMNS)
        store.cursor.execute.side_effect = pymysql.OperationalError(2003, "dummy_secret_value must not appear")
        code, _, errors = self.run_with_store(migrate_gifts, [], store)
        self.assertEqual(code, 1)
        self.assertNotIn("dummy_secret_value", errors)


class GiftReleaseFileTests(unittest.TestCase):
    def test_gift_files_are_in_release_allowlists_and_exist(self):
        self.assertIn("gifts.py", package_release.PRODUCTION_ROOT_FILES)
        self.assertIn("static/js/gifts.js", package_release.PRODUCTION_ASSET_FILES)
        for name in ("migrate_gifts.py", "rollback_gifts.py"):
            self.assertIn(name, package_release.PRODUCTION_DEPLOY_FILES)
        for path in ("gifts.py", "static/js/gifts.js", "deploy/migrate_gifts.py", "deploy/rollback_gifts.py"):
            self.assertTrue((BASE_DIR / path).is_file(), path)


if __name__ == "__main__":
    unittest.main()
