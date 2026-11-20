"""主播管理／投票結構升級：預設只讀檢查，列出 --apply 會變更的每一張資料表與各表筆數。

--apply 走與 App 啟動相同的 store.initialize()。資料庫若還沒升級禮物／領點結構
（users.points、gift_transactions、gift_transactions.message、daily_point_claims）或缺少舊版索引，
initialize() 會連同四張互動表一起補上。因此檢查會列出所有會被變更的表（tables_to_change），
--apply 必須以 --confirm-tables 列出完全相同的清單才執行；清單不同就拒絕、不做任何變更，
不會默默變更清單以外的表。只新增資料表、欄位與索引，不 UPDATE／DELETE／DROP 任何既有資料。
SQLite 另與 App 啟動相同，會把日誌模式設為 WAL。
"""

import argparse
from contextlib import closing
import json
from pathlib import Path
import re
import sqlite3
import sys

from database import _REQUIRED_COLUMNS, MySQLStore, SQLiteStore, StorageError
from deploy.migrate_sqlite_to_mysql import MigrationError, load_mysql_settings


ROOT = Path(__file__).resolve().parents[1]
SQLITE_SCHEMA = ROOT / "schema.sql"
MYSQL_SCHEMA = ROOT / "schema.mysql.sql"
INTERACTION_TABLES = ("message_moderations", "polls", "poll_options", "poll_votes")
BASE = ("users", "auth_sessions", "messages")
# 以下與 database.py 的 initialize() 一致；測試會實際執行 initialize() 比對清單是否完整。
# 既有表缺少時以 ALTER TABLE 補上的欄位。
ADDED_COLUMNS = (("messages", "user_id"), ("users", "points"), ("gift_transactions", "message"))
# SQLite：schema.sql 之外，initialize() 另外補上的索引。
SQLITE_EXTRA_INDEXES = (("users", "idx_users_username_key"), ("auth_sessions", "idx_auth_sessions_token_hash"),
                        ("messages", "idx_messages_user_id"))
# MySQL：initialize() 會確認的單欄唯一索引。
MYSQL_UNIQUE_COLUMNS = (("users", "username_key"), ("auth_sessions", "token_hash"))
CREATE_TABLE = re.compile(r"CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+(\w+)", re.IGNORECASE)
CREATE_INDEX = re.compile(r"CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+(\w+)\s+ON\s+(\w+)", re.IGNORECASE)


def _schema_text(schema_path):
    # 略過註解行，只看實際會執行的 SQL。
    lines = Path(schema_path).read_text(encoding="utf-8").splitlines()
    return "\n".join(line for line in lines if not line.lstrip().startswith("--"))


def schema_tables(schema_path):
    """結構檔會建立的資料表，依檔案順序；表名只來自專案內的固定檔案。"""
    return CREATE_TABLE.findall(_schema_text(schema_path))


def _add(changes, table, action):
    changes.setdefault(table, []).append(action)


def _common_changes(schema_path, tables, columns):
    changes = {}
    for table in schema_tables(schema_path):
        if table not in tables:
            # 新表連同它的索引一起建立，只列一次。
            _add(changes, table, "create_table")
    for table, column in ADDED_COLUMNS:
        if table in tables and column not in columns.get(table, set()):
            _add(changes, table, f"add_column:{column}")
    return changes


def sqlite_changes(tables, columns, indexes):
    """initialize() 在 SQLite 上會做的結構變更：{表名: [變更]}；只讀不寫。"""
    changes = _common_changes(SQLITE_SCHEMA, tables, columns)
    expected = [(table, name) for name, table in CREATE_INDEX.findall(_schema_text(SQLITE_SCHEMA))]
    for table, name in expected + list(SQLITE_EXTRA_INDEXES):
        if table in tables and name not in indexes:
            _add(changes, table, f"add_index:{name}")
    return changes


def mysql_changes(tables, columns, unique_columns):
    """initialize() 在 MySQL 上會做的結構變更；既有表的 CREATE TABLE IF NOT EXISTS 不會改動索引。"""
    changes = _common_changes(MYSQL_SCHEMA, tables, columns)
    for table, column in MYSQL_UNIQUE_COLUMNS:
        if table in tables and (table, column) not in unique_columns:
            _add(changes, table, f"add_unique_index:{column}")
    return changes


def summary(backend, changes, tables, columns, counts):
    incompatible = sorted(table for table, required in _REQUIRED_COLUMNS.items()
                          if table in tables and not required <= columns.get(table, set()))
    to_change = sorted(changes)
    return {
        "backend": backend,
        "status": "incompatible" if incompatible else "migration_needed" if to_change else "ready",
        # --apply 會變更的每一張表；--confirm-tables 必須列出同一份清單。
        "tables_to_change": to_change,
        "changes": {table: changes[table] for table in to_change},
        # 四張互動表以外也會被變更的表（例如尚未升級禮物／領點的資料庫）。
        "other_tables_to_change": [table for table in to_change if table not in INTERACTION_TABLES],
        "missing_base_tables": [table for table in BASE if table not in tables],
        "incompatible_tables": incompatible,
        # 各既有表筆數；只計數，不讀取帳號、密碼雜湊或聊天內容。
        "counts": counts,
        "data_deleted": False,
    }


def inspect_sqlite(path):
    """以唯讀模式開啟；檔案不存在時拒絕，不會建立新的空白資料庫。"""
    path = Path(path).resolve()
    if not path.is_file():
        raise MigrationError("找不到既有 SQLite，未建立新資料庫。")
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as connection:
        rows = connection.execute("SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index')").fetchall()
        tables = {name for kind, name in rows if kind == "table"}
        indexes = {name for kind, name in rows if kind == "index"}
        known = [table for table in schema_tables(SQLITE_SCHEMA) if table in tables]
        # 表名只來自 schema.sql 的固定清單。
        columns = {table: {row[1] for row in connection.execute(f"PRAGMA table_info({table})")} for table in known}
        counts = {table: connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0] for table in known}
    return summary("sqlite", sqlite_changes(tables, columns, indexes), tables, columns, counts)


def inspect_mysql(store):
    """只執行 SELECT；不執行 DDL。"""
    connection = store.connect()
    try:
        with connection.cursor() as cursor:
            database = store.options["database"]
            cursor.execute("SELECT TABLE_NAME AS table_name, COLUMN_NAME AS column_name "
                           "FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = %s", (database,))
            columns = {}
            for row in cursor.fetchall():
                columns.setdefault(row["table_name"], set()).add(row["column_name"])
            tables = set(columns)
            cursor.execute("SELECT TABLE_NAME AS table_name, INDEX_NAME AS index_name, COLUMN_NAME AS column_name "
                           "FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = %s AND NON_UNIQUE = 0 "
                           "ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX", (database,))
            unique = {}
            for row in cursor.fetchall():
                unique.setdefault((row["table_name"], row["index_name"]), []).append(row["column_name"])
            unique_columns = {(table, names[0]) for (table, _), names in unique.items() if len(names) == 1}
            counts = {}
            for table in schema_tables(MYSQL_SCHEMA):
                if table in tables:
                    # 表名只來自 schema.mysql.sql 的固定清單。
                    cursor.execute(f"SELECT COUNT(*) AS total FROM {table}")
                    counts[table] = int(cursor.fetchone()["total"])
        return summary("mysql", mysql_changes(tables, columns, unique_columns), tables, columns, counts)
    finally:
        connection.close()


def confirmed_tables(value):
    return {name.strip() for name in (value or "").split(",") if name.strip()}


def verify(before, after):
    # 只新增結構：遷移前已存在的表筆數不能改變，新建的表沒有資料，且已沒有待補的結構。
    unchanged = all(after["counts"].get(table) == total for table, total in before["counts"].items())
    new_empty = all(total == 0 for table, total in after["counts"].items() if table not in before["counts"])
    if after["status"] != "ready" or not unchanged or not new_empty:
        raise MigrationError("遷移後檢查未通過；請保留備份並人工確認結構與筆數。")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument("--sqlite", help="既有 SQLite 檔案路徑；不存在時拒絕")
    target.add_argument("--env-file", help="MySQL 私有環境檔；不接受命令列密碼")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true", help="補齊結構；須搭配 --confirm-tables")
    mode.add_argument("--check", action="store_true", help="預設模式：只讀檢查，不執行 DDL")
    parser.add_argument("--confirm-tables", metavar="TABLE,TABLE",
                        help="以逗號列出檢查結果 tables_to_change 的每一張表，須完全相同才執行 --apply")
    args = parser.parse_args(argv)
    if args.confirm_tables is not None and not args.apply:
        parser.error("--confirm-tables 只能搭配 --apply 使用。")
    try:
        if args.sqlite:
            store, schema = SQLiteStore(Path(args.sqlite).resolve()), SQLITE_SCHEMA
        else:
            store, schema = MySQLStore(load_mysql_settings(args.env_file)), MYSQL_SCHEMA

        def inspect():
            return inspect_sqlite(args.sqlite) if args.sqlite else inspect_mysql(store)

        before = inspect()
        if before["missing_base_tables"]:
            raise MigrationError("缺少既有帳號／聊天資料表；此工具只升級已建立的網站。")
        if before["incompatible_tables"]:
            raise MigrationError("既有資料表結構不相容，未嘗試自動重建："
                                 + ", ".join(before["incompatible_tables"]))
        if not args.apply:
            print(json.dumps({"mode": "check", **before}, ensure_ascii=False))
            return 0
        planned = before["tables_to_change"]
        if confirmed_tables(args.confirm_tables) != set(planned):
            # 先列出完整變更清單，再拒絕；資料庫維持原狀。
            print(json.dumps({"mode": "refused", **before}, ensure_ascii=False))
            print("未執行任何變更：--confirm-tables 與這次會變更的資料表不同。"
                  "會變更的表：" + (",".join(planned) or "（無）")
                  + "。請先備份，確認後以 --confirm-tables 列出同一份清單。", file=sys.stderr)
            return 1
        if planned:
            # MySQL DDL 會隱式 commit；正式環境須先依 DEPLOY.md 以 mysqldump 備份。
            store.initialize(schema)
        after = inspect()
        verify(before, after)
        print(json.dumps({"mode": "apply", "before": before, "after": after}, ensure_ascii=False))
        return 0
    except MigrationError as error:
        print(str(error), file=sys.stderr)
        return 1
    except (StorageError, sqlite3.Error, OSError, ValueError, *MySQLStore.errors):
        # 不輸出驅動程式原始錯誤，以免洩漏連線資訊。
        print("主播管理／投票結構檢查未完成；請檢查既有資料庫、權限與設定。未顯示私人資料。", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
