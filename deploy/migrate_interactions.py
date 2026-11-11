"""主播管理／投票升級：預設只讀檢查；--apply 才只增不刪地補齊資料表。"""

import argparse
from contextlib import closing
import json
from pathlib import Path
import sqlite3

from database import MySQLStore, SQLiteStore, StorageError
from deploy.migrate_sqlite_to_mysql import load_mysql_settings, MigrationError


ROOT = Path(__file__).resolve().parents[1]
TABLES = {"message_moderations", "polls", "poll_options", "poll_votes"}
REQUIRED = {
    "message_moderations": {"message_id", "moderator_id", "deleted_at"},
    "polls": {"id", "stream_id", "host_user_id", "question", "created_at", "closed_at", "active_slot", "version"},
    "poll_options": {"poll_id", "option_id", "label"},
    "poll_votes": {"poll_id", "user_id", "option_id", "created_at"},
}
BASE = {"users", "messages", "auth_sessions"}


def inspect_sqlite(path):
    path = Path(path).resolve()
    if not path.is_file():
        raise ValueError("找不到既有 SQLite，未建立新資料庫。")
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as connection:
        names = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        columns = {name: {row[1] for row in connection.execute(f"PRAGMA table_info({name})")}
                   for name in TABLES if name in names}
    return summary(names, columns)


def summary(names, columns):
    incompatible = sorted(name for name in TABLES & names if not REQUIRED[name] <= columns.get(name, set()))
    return {"status": "incompatible" if incompatible else "ready" if TABLES <= names else "migration_needed",
            "missing_tables": sorted(TABLES - names), "missing_base_tables": sorted(BASE - names),
            "incompatible_tables": incompatible,
            "data_deleted": False}


def inspect_mysql(store):
    with store._connection() as connection, store._cursor(connection) as cursor:
        cursor.execute("SELECT TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = %s",
                       (store.options["database"],))
        names = {row["name"] for row in cursor.fetchall()}
        cursor.execute("SELECT TABLE_NAME AS name, COLUMN_NAME AS column_name FROM INFORMATION_SCHEMA.COLUMNS "
                       "WHERE TABLE_SCHEMA = %s", (store.options["database"],))
        columns = {}
        for row in cursor.fetchall():
            columns.setdefault(row["name"], set()).add(row["column_name"])
        return summary(names, columns)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument("--sqlite")
    target.add_argument("--env-file")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true")
    mode.add_argument("--check", action="store_true")
    args = parser.parse_args(argv)
    try:
        store = SQLiteStore(Path(args.sqlite).resolve()) if args.sqlite else MySQLStore(load_mysql_settings(args.env_file))
        inspect = (lambda: inspect_sqlite(args.sqlite)) if args.sqlite else (lambda: inspect_mysql(store))
        before = inspect()
        if before["missing_base_tables"]:
            raise ValueError("缺少既有帳號／聊天資料表；此工具只升級已建立的網站。")
        if before["incompatible_tables"]:
            raise ValueError("既有互動資料表結構不相容，未嘗試自動重建。")
        if args.apply:
            store.initialize(ROOT / ("schema.sql" if args.sqlite else "schema.mysql.sql"))
        print(json.dumps({"mode": "apply" if args.apply else "check", "before": before,
                          "after": inspect() if args.apply else before}, ensure_ascii=False))
        return 0
    except (ValueError, MigrationError, StorageError, sqlite3.Error, OSError, *MySQLStore.errors):
        print("主播管理／投票結構檢查未完成；請檢查既有資料庫、權限與設定。未顯示私人資料。")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
