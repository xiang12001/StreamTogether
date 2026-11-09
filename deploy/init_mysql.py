"""檢查 MySQL 結構；只有明確 --apply 才執行既有安全補表流程。"""

import argparse
import json
from pathlib import Path
import sys

from database import MySQLStore, StorageError
from deploy.migrate_sqlite_to_mysql import MigrationError, inspect_target, load_mysql_settings


def inspect_schema(store):
    connection = store.connect()
    try:
        with connection.cursor() as cursor:
            inspect_target(cursor, store.options["database"])
            required = {
                "users": {"id", "username", "username_key", "password_hash", "created_at"},
                "messages": {"id", "user_id", "nickname", "content", "created_at"},
                "auth_sessions": {"token_hash", "user_id", "expires_at", "revoked_at", "created_at"},
            }
            cursor.execute(
                "SELECT TABLE_NAME AS table_name, COLUMN_NAME AS column_name "
                "FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = %s", (store.options["database"],),
            )
            actual = {}
            for row in cursor.fetchall():
                actual.setdefault(row["table_name"], set()).add(row["column_name"])
            if any(not columns.issubset(actual.get(table, set())) for table, columns in required.items()):
                raise MigrationError("MySQL 必要欄位不完整。")
        return {"status": "schema_ok", "tables": sorted(required), "data_deleted": False}
    finally:
        connection.close()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true")
    mode.add_argument("--check", action="store_true", help="預設模式：只檢查，不執行 DDL")
    args = parser.parse_args(argv)
    try:
        store = MySQLStore(load_mysql_settings(args.env_file))
        if args.apply:
            store.initialize(Path(__file__).resolve().parents[1] / "schema.mysql.sql")
        print(json.dumps(inspect_schema(store), ensure_ascii=False))
    except (MigrationError, StorageError, *MySQLStore.errors, OSError, ValueError):
        print("MySQL 結構檢查／初始化未完成；請檢查權限、既有結構及環境設定。", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
