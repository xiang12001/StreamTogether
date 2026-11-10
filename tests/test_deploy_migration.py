"""部署資料工具：只用暫存 SQLite 與記憶體 MySQL 替身，無雲端連線。"""

from contextlib import closing, redirect_stdout, redirect_stderr
import copy
import hashlib
import io
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

import pymysql

from deploy.backup_sqlite import BackupError, backup_sqlite
from deploy import init_mysql
from deploy.migrate_sqlite_to_mysql import (
    MigrationError, TABLE_COLUMNS, apply_snapshot, load_mysql_settings,
    main, read_snapshot, summarize,
)


BASE_DIR = Path(__file__).resolve().parents[1]
HASH = "scrypt:32768:8:1$dummy_salt_for_tests$" + "a" * 128


class FakeCursor:
    def __init__(self, connection):
        self.connection = connection
        self.rows = []

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def execute(self, sql, parameters=()):
        connection = self.connection
        connection.statements.append((sql, parameters))
        if "INFORMATION_SCHEMA.TABLES" in sql:
            self.rows = [{"table_name": name, "engine": engine}
                         for name, engine in connection.engines.items()]
        elif "INFORMATION_SCHEMA.COLUMNS" in sql:
            self.rows = [{"table_name": table, "column_name": column}
                         for table, columns in connection.columns.items() for column in columns]
        elif sql.startswith("SELECT"):
            table = sql.split(" FROM ")[1].split()[0]
            if table == "auth_sessions":
                self.rows = [{"token_hash": row["token_hash"]} for row in connection.tables[table]]
            else:
                self.rows = copy.deepcopy(connection.tables[table])
                if connection.tamper and table == "messages" and "ORDER BY" in sql and self.rows:
                    self.rows[0]["content"] = "unexpected conversion"
        else:
            self.rows = []

    def executemany(self, sql, rows):
        connection = self.connection
        connection.statements.append((sql, rows))
        table = sql.split()[2]
        if table == connection.fail_table:
            raise pymysql.OperationalError(999, "dummy_password_must_not_leak")
        connection.tables[table].extend(dict(zip(TABLE_COLUMNS[table], row)) for row in rows)

    def fetchone(self):
        return self.rows.pop(0) if self.rows else None

    def fetchall(self):
        rows, self.rows = self.rows, []
        return rows


class FakeConnection:
    def __init__(self):
        self.tables = {"users": [], "messages": [], "auth_sessions": []}
        self.engines = {name: "InnoDB" for name in self.tables}
        self.columns = {**{name: set(columns) for name, columns in TABLE_COLUMNS.items()},
                        "auth_sessions": {"token_hash", "user_id", "expires_at", "revoked_at", "created_at"}}
        self.statements = []
        self.commits = 0
        self.rollbacks = 0
        self.closed = False
        self.before = None
        self.tamper = False
        self.fail_table = None

    def cursor(self):
        return FakeCursor(self)

    def begin(self):
        self.before = copy.deepcopy(self.tables)

    def commit(self):
        self.commits += 1
        self.before = None

    def rollback(self):
        self.rollbacks += 1
        if self.before is not None:
            self.tables = copy.deepcopy(self.before)
        self.before = None

    def close(self):
        self.closed = True


class FakeStore:
    def __init__(self, connection):
        self.options = {"database": "dummy_test_database"}
        self.connection = connection

    def connect(self):
        return self.connection


class DeploymentMigrationTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.source = self.directory / "source.sqlite3"
        with closing(sqlite3.connect(self.source)) as connection:
            connection.executescript((BASE_DIR / "schema.sql").read_text(encoding="utf-8"))
            # users 已多出禮物點數欄位，明確列出遷移工具搬移的五個欄位。
            connection.execute("INSERT INTO users (id, username, username_key, password_hash, created_at) "
                               "VALUES (?, ?, ?, ?, ?)",
                               (7, "測試帳號", "測試帳號", HASH, "2026-11-09T00:00:00+00:00"))
            connection.executemany("INSERT INTO messages VALUES (?, ?, ?, ?, ?)", [
                (3, None, "歷史匿名", "原始留言😀", "2026-11-08T10:00:00+00:00"),
                (11, 7, "測試帳號", "<script>純文字</script>", "2026-11-09T00:10:00+00:00"),
            ])
            connection.execute("INSERT INTO auth_sessions VALUES (?, ?, ?, ?, ?)",
                               ("b" * 64, 7, 9999999999, None, "2026-11-09T00:00:00+00:00"))
            connection.commit()
        self.snapshot = read_snapshot(self.source)

    def test_plan_is_readonly_and_never_constructs_mysql_store(self):
        original = self.source.read_bytes()
        output = io.StringIO()
        with patch("deploy.migrate_sqlite_to_mysql.MySQLStore") as store, redirect_stdout(output):
            self.assertEqual(main(["--source", str(self.source)]), 0)
        store.assert_not_called()
        plan = json.loads(output.getvalue())
        self.assertEqual(plan["status"], "plan_only")
        self.assertFalse(plan["mysql_contacted"])
        self.assertFalse(plan["auth_sessions_migrated"])
        self.assertEqual(plan["tables"]["users"]["count"], 1)
        self.assertEqual(plan["tables"]["messages"]["count"], 2)
        self.assertNotIn(HASH, output.getvalue())
        self.assertEqual(self.source.read_bytes(), original)

    def test_backup_exclusive_and_contents_match_source(self):
        destination = self.directory / "backup.sqlite3"
        self.assertTrue(backup_sqlite(self.source, destination)["source_preserved"])
        self.assertEqual(read_snapshot(destination), self.snapshot)
        original = destination.read_bytes()
        with self.assertRaises(BackupError):
            backup_sqlite(self.source, destination)
        self.assertEqual(destination.read_bytes(), original)
        with self.assertRaises(BackupError):
            backup_sqlite(self.source, self.source)

    def test_backup_reads_committed_wal_frames(self):
        destination = self.directory / "wal-backup.sqlite3"
        with closing(sqlite3.connect(self.source)) as connection:
            connection.execute("PRAGMA journal_mode=WAL")
            connection.execute("PRAGMA wal_autocheckpoint=0")
            connection.execute("INSERT INTO messages VALUES (15, NULL, 'WAL', 'committed', 'time')")
            connection.commit()
            self.assertTrue(Path(str(self.source) + "-wal").exists())
            backup_sqlite(self.source, destination)
            self.assertEqual(read_snapshot(destination)["messages"][-1][0], 15)

    def test_backup_missing_source_and_parent_do_not_create_database(self):
        missing = self.directory / "missing.sqlite3"
        for source, destination in ((missing, self.directory / "new.sqlite3"),
                                    (self.source, self.directory / "missing-dir" / "new.sqlite3")):
            with self.subTest(source=source), self.assertRaises(BackupError):
                backup_sqlite(source, destination)
            self.assertFalse(destination.exists())
        self.assertFalse(missing.exists())

    def test_backup_failure_cleans_only_new_destination(self):
        broken = self.directory / "broken.sqlite3"
        broken.write_text("dummy invalid database", encoding="utf-8")
        destination = self.directory / "broken-backup.sqlite3"
        with self.assertRaises(BackupError):
            backup_sqlite(broken, destination)
        self.assertFalse(destination.exists())
        self.assertTrue(broken.exists())

    def test_step02_legacy_messages_keep_null_account_link(self):
        source = self.directory / "legacy.sqlite3"
        with closing(sqlite3.connect(source)) as connection:
            connection.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, nickname TEXT, content TEXT, created_at TEXT)")
            connection.execute("INSERT INTO messages VALUES (9, '歷史匿名', '保留', 'old-time')")
            connection.commit()
        snapshot = read_snapshot(source)
        self.assertEqual(snapshot, {"users": [], "messages": [(9, None, "歷史匿名", "保留", "old-time")]})

    def test_incompatible_schema_and_missing_source_fail_without_creating_files(self):
        missing = self.directory / "missing.sqlite3"
        with self.assertRaises(MigrationError):
            read_snapshot(missing)
        self.assertFalse(missing.exists())
        malformed = self.directory / "malformed.sqlite3"
        with closing(sqlite3.connect(malformed)) as connection:
            connection.execute("CREATE TABLE messages (old_column TEXT)")
        with self.assertRaises(MigrationError):
            read_snapshot(malformed)

    def test_invalid_foreign_key_duplicate_key_or_plain_password_rejected(self):
        invalid = []
        foreign = copy.deepcopy(self.snapshot)
        foreign["messages"][0] = (3, 999, "歷史匿名", "保留", "time")
        invalid.append(foreign)
        duplicate = copy.deepcopy(self.snapshot)
        duplicate["users"].append((8, "其他名稱", "測試帳號", HASH, "time"))
        invalid.append(duplicate)
        password = copy.deepcopy(self.snapshot)
        password["users"][0] = (7, "測試帳號", "測試帳號", "dummy_plain_password", "time")
        invalid.append(password)
        for snapshot in invalid:
            connection = FakeConnection()
            with self.subTest(snapshot_type=len(snapshot["users"])), self.assertRaises(MigrationError):
                apply_snapshot(snapshot, FakeStore(connection))
            self.assertEqual(connection.statements, [])

    def test_apply_keeps_ids_hashes_legacy_names_and_excludes_sessions(self):
        original = self.source.read_bytes()
        connection = FakeConnection()
        result = apply_snapshot(self.snapshot, FakeStore(connection))
        self.assertEqual(result["status"], "committed")
        self.assertEqual(result["tables"], summarize(self.snapshot))
        self.assertEqual(connection.tables["users"][0]["id"], 7)
        self.assertEqual(connection.tables["users"][0]["password_hash"], HASH)
        self.assertEqual(connection.tables["messages"][0]["user_id"], None)
        self.assertEqual(connection.tables["messages"][0]["nickname"], "歷史匿名")
        self.assertEqual(connection.tables["auth_sessions"], [])
        self.assertEqual(connection.rollbacks, 0)
        self.assertTrue(connection.closed)
        self.assertEqual(self.source.read_bytes(), original)
        statements = [sql for sql, _ in connection.statements]
        self.assertTrue(any("SERIALIZABLE" in sql for sql in statements))
        self.assertTrue(any("FOR UPDATE" in sql for sql in statements))
        self.assertFalse(any(sql.split()[0].upper() in
                             {"DELETE", "DROP", "REPLACE", "CREATE", "ALTER", "TRUNCATE"}
                             for sql in statements))
        self.assertFalse(any(sql.upper().startswith("INSERT IGNORE") for sql in statements))

    def test_nonempty_target_any_table_refuses_without_insert(self):
        for table in ("users", "messages", "auth_sessions"):
            connection = FakeConnection()
            connection.tables[table] = [{"id": 4, "token_hash": "dummy-token"}]
            original = copy.deepcopy(connection.tables)
            with self.subTest(table=table), self.assertRaises(MigrationError):
                apply_snapshot(self.snapshot, FakeStore(connection))
            self.assertEqual(connection.tables, original)
            self.assertEqual(connection.rollbacks, 1)
            self.assertFalse(any(sql.startswith("INSERT") for sql, _ in connection.statements))

    def test_nontransactional_or_missing_target_rejected_before_begin(self):
        for missing in (False, True):
            connection = FakeConnection()
            if missing:
                del connection.engines["messages"]
            else:
                connection.engines["messages"] = "MyISAM"
            with self.subTest(missing=missing), self.assertRaises(MigrationError):
                apply_snapshot(self.snapshot, FakeStore(connection))
            self.assertFalse(any(sql.startswith("INSERT") for sql, _ in connection.statements))
            self.assertEqual(connection.tables["users"], [])

    def test_mid_insert_failure_rolls_back_users_and_hides_driver_error(self):
        connection = FakeConnection()
        connection.fail_table = "messages"
        with self.assertRaises(MigrationError) as caught:
            apply_snapshot(self.snapshot, FakeStore(connection))
        self.assertNotIn("dummy_password", str(caught.exception))
        self.assertEqual(connection.tables, {"users": [], "messages": [], "auth_sessions": []})
        self.assertEqual(connection.rollbacks, 1)

    def test_verification_mismatch_rolls_back_entire_migration(self):
        connection = FakeConnection()
        connection.tamper = True
        with self.assertRaisesRegex(MigrationError, "摘要"):
            apply_snapshot(self.snapshot, FakeStore(connection))
        self.assertEqual(connection.tables["users"], [])
        self.assertEqual(connection.tables["messages"], [])
        self.assertEqual(connection.rollbacks, 1)

    def test_network_failure_during_rollback_is_sanitized_without_claiming_success(self):
        connection = FakeConnection()
        connection.fail_table = "messages"
        with patch.object(connection, "rollback", side_effect=pymysql.OperationalError(
            2013, "dummy_password_must_not_leak"
        )), self.assertRaises(MigrationError) as caught:
            apply_snapshot(self.snapshot, FakeStore(connection))
        self.assertNotIn("dummy_password", str(caught.exception))
        self.assertIn("確認目標狀態", str(caught.exception))
        self.assertNotIn("交易已回復", str(caught.exception))
        self.assertTrue(connection.closed)

    def test_verification_error_and_rollback_network_failure_never_claim_recovery(self):
        connection = FakeConnection()
        connection.tamper = True
        with patch.object(connection, "rollback", side_effect=pymysql.OperationalError(
            2013, "dummy_password_must_not_leak"
        )), self.assertRaises(MigrationError) as caught:
            apply_snapshot(self.snapshot, FakeStore(connection))
        self.assertIn("確認目標狀態", str(caught.exception))
        self.assertNotIn("已回復", str(caught.exception))
        self.assertNotIn("dummy_password", str(caught.exception))

    def test_environment_requires_explicit_mysql_file_and_respects_environment(self):
        env = self.directory / "dummy.env"
        env.write_text("DATABASE_BACKEND=mysql\nMYSQL_USER=dummy_file_user\nMYSQL_PASSWORD=dummy_secret\n", encoding="utf-8")
        with patch.dict(os.environ, {"MYSQL_USER": "dummy_environment_user"}, clear=True):
            config = load_mysql_settings(env)
        self.assertEqual(config["MYSQL_USER"], "dummy_environment_user")
        with self.assertRaises(MigrationError):
            load_mysql_settings(None)
        env.write_text("DATABASE_BACKEND=sqlite\n", encoding="utf-8")
        with patch.dict(os.environ, {}, clear=True), self.assertRaises(MigrationError):
            load_mysql_settings(env)

    def test_environment_secret_dollar_syntax_remains_literal(self):
        env = self.directory / "literal.env"
        env.write_text("DATABASE_BACKEND=mysql\nMYSQL_PASSWORD='dummy_${UNSET}_password'\n", encoding="utf-8")
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(load_mysql_settings(env)["MYSQL_PASSWORD"], "dummy_${UNSET}_password")

    def test_apply_without_env_file_never_connects(self):
        errors = io.StringIO()
        with patch("deploy.migrate_sqlite_to_mysql.MySQLStore") as store, redirect_stderr(errors):
            self.assertEqual(main(["--source", str(self.source), "--apply"]), 1)
        store.assert_not_called()
        self.assertNotIn(HASH, errors.getvalue())

    def test_init_defaults_to_check_and_never_runs_ddl(self):
        connection = FakeConnection()
        store = FakeStore(connection)
        with patch("deploy.init_mysql.load_mysql_settings", return_value={}), \
                patch("deploy.init_mysql.MySQLStore", return_value=store), redirect_stdout(io.StringIO()):
            self.assertEqual(init_mysql.main(["--env-file", "dummy.env"]), 0)
        self.assertTrue(connection.closed)
        self.assertFalse(any(sql.startswith(("CREATE", "ALTER", "INSERT"))
                             for sql, _ in connection.statements))

    def test_init_schema_check_requires_user_id(self):
        connection = FakeConnection()
        connection.columns["messages"].remove("user_id")
        with self.assertRaises(MigrationError):
            init_mysql.inspect_schema(FakeStore(connection))


if __name__ == "__main__":
    unittest.main()
