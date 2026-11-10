"""禮物功能結構遷移：預設只讀檢查；--apply 才新增 users.points 與 gift_transactions。

只新增欄位與資料表，不 UPDATE／DELETE／DROP 任何既有資料。既有帳號由欄位 DEFAULT
直接取得 1000 點。--apply 走與 App 啟動相同的 store.initialize()，可安全重複執行。
"""

import argparse
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys

import pymysql

from database import STARTING_POINTS, MySQLStore, SQLiteStore, StorageError
from deploy.migrate_sqlite_to_mysql import MigrationError, load_mysql_settings


PROJECT_ROOT = Path(__file__).resolve().parents[1]
GIFT_TABLE = "gift_transactions"
BASE_TABLES = ("users", "auth_sessions", "messages")
# 只對固定表名計數；不讀取帳號、密碼雜湊或聊天內容。
COUNTED_TABLES = ("users", "messages", GIFT_TABLE)


def summarize(backend, tables, user_columns, counts):
    points_column = "points" in user_columns
    gift_table = GIFT_TABLE in tables
    return {
        "backend": backend,
        "status": "ready" if points_column and gift_table else "migration_needed",
        "users_points_column": points_column,
        "gift_transactions_table": gift_table,
        "missing_base_tables": [table for table in BASE_TABLES if table not in tables],
        "counts": counts,
        "data_deleted": False,
    }


def inspect_sqlite(path):
    """以唯讀模式開啟；檔案不存在時拒絕，不會建立新的空白資料庫。"""
    path = Path(path).resolve()
    if not path.is_file():
        raise MigrationError("SQLite 檔案不存在；不會建立新資料庫。")
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as connection:
        tables = {row[0] for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table'"
        )}
        user_columns = set()
        if "users" in tables:
            user_columns = {row[1] for row in connection.execute("PRAGMA table_info(users)")}
        counts = {}
        for table in COUNTED_TABLES:
            if table in tables:
                # 表名只來自上方固定常數。
                counts[table] = connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
        if "points" in user_columns:
            counts["users_with_starting_points"] = connection.execute(
                "SELECT COUNT(*) FROM users WHERE points = ?", (STARTING_POINTS,)
            ).fetchone()[0]
    return summarize("sqlite", tables, user_columns, counts)


def inspect_mysql(store):
    """只執行 SELECT；不執行 DDL。"""
    connection = store.connect()
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT TABLE_NAME AS table_name, COLUMN_NAME AS column_name "
                "FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = %s",
                (store.options["database"],),
            )
            columns = {}
            for row in cursor.fetchall():
                columns.setdefault(row["table_name"], set()).add(row["column_name"])
            counts = {}
            for table in COUNTED_TABLES:
                if table in columns:
                    cursor.execute(f"SELECT COUNT(*) AS total FROM {table}")
                    counts[table] = int(cursor.fetchone()["total"])
            if "points" in columns.get("users", set()):
                cursor.execute("SELECT COUNT(*) AS total FROM users WHERE points = %s", (STARTING_POINTS,))
                counts["users_with_starting_points"] = int(cursor.fetchone()["total"])
        return summarize("mysql", set(columns), columns.get("users", set()), counts)
    finally:
        connection.close()


def _verify(before, after):
    # 遷移只新增結構：帳號與訊息筆數不能改變，且所有欄位與表都已存在。
    unchanged = all(before["counts"].get(table) == after["counts"].get(table)
                    for table in ("users", "messages"))
    if after["status"] != "ready" or not unchanged:
        raise MigrationError("遷移後檢查未通過；請保留備份並人工確認結構與筆數。")


def _require_base(summary):
    if summary["missing_base_tables"]:
        raise MigrationError("目標缺少既有的 users／auth_sessions／messages；此工具只升級已部署的資料庫。")


def apply_sqlite(path):
    before = inspect_sqlite(path)
    _require_base(before)
    SQLiteStore(Path(path).resolve()).initialize(PROJECT_ROOT / "schema.sql")
    after = inspect_sqlite(path)
    _verify(before, after)
    return {"mode": "apply", "before": before, "after": after}


def apply_mysql(store):
    before = inspect_mysql(store)
    _require_base(before)
    # MySQL DDL 會隱式 commit；正式環境須先依 DEPLOY.md 以 mysqldump 備份。
    store.initialize(PROJECT_ROOT / "schema.mysql.sql")
    after = inspect_mysql(store)
    _verify(before, after)
    return {"mode": "apply", "before": before, "after": after}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument("--sqlite", help="既有 SQLite 檔案路徑；不存在時拒絕")
    target.add_argument("--env-file", help="MySQL 私有環境檔；不接受命令列密碼")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true", help="只新增禮物欄位與資料表")
    mode.add_argument("--check", action="store_true", help="預設模式：只讀檢查，不執行 DDL")
    args = parser.parse_args(argv)
    try:
        if args.sqlite:
            result = apply_sqlite(args.sqlite) if args.apply else {"mode": "check", **inspect_sqlite(args.sqlite)}
        else:
            store = MySQLStore(load_mysql_settings(args.env_file))
            result = apply_mysql(store) if args.apply else {"mode": "check", **inspect_mysql(store)}
        print(json.dumps(result, ensure_ascii=False))
    except MigrationError as error:
        print(str(error), file=sys.stderr)
        return 1
    except (StorageError, pymysql.MySQLError, sqlite3.Error, OSError, ValueError):
        # 不輸出驅動程式原始錯誤，以免洩漏連線資訊。
        print("禮物結構檢查／遷移未完成；請檢查資料庫路徑、權限與環境設定。", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
