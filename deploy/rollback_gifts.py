"""禮物功能結構回復：預設只讀；--apply 會刪除 gift_transactions 與 users.points。

這是破壞性操作：送禮紀錄與所有帳號的點數會消失，只能從回復前的備份還原。
首選回復方式是只把程式換回上一版（舊程式與新增的欄位／資料表相容，資料不會遺失）；
只有組員確認要移除禮物資料時才使用本工具。執行前必須停止 App。

- SQLite：--apply --confirm-drop-gift-data --backup-to 新檔名；先建立備份才刪除，單一交易。
- MySQL：--apply --confirm-drop-gift-data --admin-socket /var/run/mysqld/mysqld.sock；
  App 帳號沒有 DROP 權限，改以 root 透過本機 Unix socket 執行（同 DEPLOY.md §7）。
  MySQL DDL 會隱式 commit，無法整段回滾；語句可安全重跑。
"""

import argparse
from contextlib import closing
import json
from pathlib import Path
import re
import sqlite3
import sys

import pymysql

from database import MySQLStore, StorageError
from deploy.backup_sqlite import BackupError, backup_sqlite
from deploy.migrate_gifts import GIFT_TABLE, inspect_mysql, inspect_sqlite
from deploy.migrate_sqlite_to_mysql import MigrationError, load_mysql_settings


# SQLite 3.35 起才支援 ALTER TABLE DROP COLUMN。
MINIMUM_SQLITE = (3, 35, 0)
POINTS_CHECK = "chk_users_points"


def _sqlite_points_spent(path):
    with closing(sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro", uri=True)) as connection:
        tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        if GIFT_TABLE not in tables:
            return 0
        return int(connection.execute(f"SELECT COALESCE(SUM(price), 0) FROM {GIFT_TABLE}").fetchone()[0])


def plan_sqlite(path):
    summary = inspect_sqlite(path)
    return {"mode": "check", **summary, "points_spent": _sqlite_points_spent(path),
            "will_drop": _will_drop(summary)}


def _will_drop(summary):
    targets = []
    if summary["gift_transactions_table"]:
        targets.append(GIFT_TABLE)
    if summary["users_points_column"]:
        targets.append("users.points")
    return targets


def rollback_sqlite(path, backup_to):
    if sqlite3.sqlite_version_info < MINIMUM_SQLITE:
        raise MigrationError("SQLite 版本低於 3.35，不支援刪除欄位；未修改資料。")
    if not backup_to:
        raise MigrationError("SQLite 回復必須以 --backup-to 指定尚未存在的備份檔。")
    before = inspect_sqlite(path)
    # 先建立一致快照（目的檔已存在就停止），失敗時完全不動原資料庫。
    backup = backup_sqlite(path, backup_to)
    with closing(sqlite3.connect(Path(path).resolve(), timeout=10, isolation_level=None)) as connection:
        connection.execute("PRAGMA foreign_keys = ON")
        connection.execute("BEGIN IMMEDIATE")
        try:
            connection.execute(f"DROP TABLE IF EXISTS {GIFT_TABLE}")
            if before["users_points_column"]:
                connection.execute("ALTER TABLE users DROP COLUMN points")
            if connection.execute("PRAGMA foreign_key_check").fetchone() is not None:
                raise MigrationError("回復後外鍵檢查未通過；已取消，資料未變更。")
            if connection.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                raise MigrationError("回復後完整性檢查未通過；已取消，資料未變更。")
            connection.execute("COMMIT")
        except BaseException:
            # 部分錯誤會讓 SQLite 自動結束交易；只在交易仍存在時回滾，避免蓋掉原本的錯誤。
            if connection.in_transaction:
                connection.execute("ROLLBACK")
            raise
    return {"mode": "apply", "dropped": _will_drop(before), "backup": backup["backup"],
            "after": inspect_sqlite(path)}


def plan_mysql(store):
    summary = inspect_mysql(store)
    spent = 0
    if summary["gift_transactions_table"]:
        connection = store.connect()
        try:
            with connection.cursor() as cursor:
                cursor.execute(f"SELECT COALESCE(SUM(price), 0) AS spent FROM {GIFT_TABLE}")
                spent = int(cursor.fetchone()["spent"])
        finally:
            connection.close()
    return {"mode": "check", **summary, "points_spent": spent, "will_drop": _will_drop(summary)}


def _admin_connect(socket_path, database):
    # 與 DEPLOY.md §7 相同：root 經本機 Unix socket 驗證，不使用密碼參數。
    return pymysql.connect(
        user="root", unix_socket=socket_path, database=database, charset="utf8mb4",
        cursorclass=pymysql.cursors.DictCursor, autocommit=True, connect_timeout=5,
    )


def rollback_mysql(config, socket_path):
    database = str(config.get("MYSQL_DATABASE", "")).strip()
    if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,63}", database):
        raise MigrationError("MYSQL_DATABASE 名稱無效；未連線資料庫。")
    if not socket_path:
        raise MigrationError("MySQL 回復必須以 --admin-socket 指定本機管理 socket。")
    connection = _admin_connect(socket_path, database)
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT TABLE_NAME AS table_name, COLUMN_NAME AS column_name "
                "FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = %s "
                "AND TABLE_NAME IN ('users', 'gift_transactions')", (database,),
            )
            columns = {}
            for row in cursor.fetchall():
                columns.setdefault(row["table_name"], set()).add(row["column_name"])
            cursor.execute(
                "SELECT CONSTRAINT_NAME AS constraint_name FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS "
                "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = 'users' AND CONSTRAINT_TYPE = 'CHECK' "
                "AND CONSTRAINT_NAME = %s", (database, POINTS_CHECK),
            )
            has_check = cursor.fetchone() is not None
            dropped = []
            # 先刪參照 users 的子表，再刪欄位；每一句都是可重跑的條件式 DDL。
            if GIFT_TABLE in columns:
                cursor.execute(f"DROP TABLE IF EXISTS {GIFT_TABLE}")
                dropped.append(GIFT_TABLE)
            if "points" in columns.get("users", set()):
                if has_check:
                    cursor.execute(f"ALTER TABLE users DROP CHECK {POINTS_CHECK}, DROP COLUMN points")
                else:
                    cursor.execute("ALTER TABLE users DROP COLUMN points")
                dropped.append("users.points")
        return {"mode": "apply", "backend": "mysql", "dropped": dropped, "data_deleted": bool(dropped)}
    finally:
        connection.close()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument("--sqlite", help="既有 SQLite 檔案路徑")
    target.add_argument("--env-file", help="MySQL 私有環境檔；不接受命令列密碼")
    parser.add_argument("--apply", action="store_true", help="刪除禮物紀錄與點數欄位（破壞性）")
    parser.add_argument("--confirm-drop-gift-data", action="store_true",
                        help="--apply 必須搭配此旗標，表示已確認會失去送禮紀錄與點數")
    parser.add_argument("--backup-to", help="SQLite：回復前建立的新備份檔（不可已存在）")
    parser.add_argument("--admin-socket", help="MySQL：root 本機 Unix socket，例如 /var/run/mysqld/mysqld.sock")
    args = parser.parse_args(argv)
    try:
        if args.apply and not args.confirm_drop_gift_data:
            raise MigrationError("--apply 會刪除送禮紀錄與點數；確認已備份後須加上 --confirm-drop-gift-data。")
        if args.sqlite:
            result = rollback_sqlite(args.sqlite, args.backup_to) if args.apply else plan_sqlite(args.sqlite)
        else:
            config = load_mysql_settings(args.env_file)
            if args.apply:
                result = rollback_mysql(config, args.admin_socket)
            else:
                result = plan_mysql(MySQLStore(config))
        print(json.dumps(result, ensure_ascii=False))
    except (MigrationError, BackupError) as error:
        print(str(error), file=sys.stderr)
        return 1
    except (StorageError, pymysql.MySQLError, sqlite3.Error, OSError, ValueError):
        print("禮物結構回復未完成；請檢查備份、權限與環境設定，並確認目前結構後再處理。", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
