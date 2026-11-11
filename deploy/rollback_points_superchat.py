"""每日領點與斗內留言結構回復：預設只讀；--apply 會刪除 daily_point_claims 與 gift_transactions.message。

這是破壞性操作：所有領點紀錄與斗內留言會消失，只能從回復前的備份還原。
已領取的點數仍留在 users.points，**不會扣回**；送禮紀錄的其他欄位與點數都不變。
首選回復方式是只把程式換回上一版（舊程式不讀寫這張表與欄位，資料不會遺失）；
只有組員確認要移除這些資料時才使用本工具。執行前必須停止 App。
若也要回復禮物功能，先執行本工具，再執行 deploy.rollback_gifts。

- SQLite：--apply --confirm-drop-points-superchat-data --backup-to 新檔名；先建立備份才刪除，單一交易。
- MySQL：--apply --confirm-drop-points-superchat-data --admin-socket /var/run/mysqld/mysqld.sock；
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
from deploy.migrate_points_superchat import CLAIM_TABLE, GIFT_TABLE, inspect_mysql, inspect_sqlite
from deploy.migrate_sqlite_to_mysql import MigrationError, load_mysql_settings
from deploy.rollback_gifts import MINIMUM_SQLITE, _admin_connect


MESSAGE_CHECK = "chk_gift_transactions_message"


def _will_drop(summary):
    targets = []
    if summary["daily_point_claims_table"]:
        targets.append(CLAIM_TABLE)
    if summary["gift_transactions_message_column"]:
        targets.append(f"{GIFT_TABLE}.message")
    return targets


def _plan(summary, points_claimed):
    # points_kept：已發出的點數留在 users.points，回復不會扣回。
    return {"mode": "check", **summary, "points_claimed": points_claimed, "points_kept": True,
            "will_drop": _will_drop(summary)}


def plan_sqlite(path):
    summary = inspect_sqlite(path)
    claimed = 0
    if summary["daily_point_claims_table"]:
        uri = Path(path).resolve().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True)) as connection:
            claimed = int(connection.execute(f"SELECT COALESCE(SUM(amount), 0) FROM {CLAIM_TABLE}").fetchone()[0])
    return _plan(summary, claimed)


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
            connection.execute(f"DROP TABLE IF EXISTS {CLAIM_TABLE}")
            if before["gift_transactions_message_column"]:
                connection.execute(f"ALTER TABLE {GIFT_TABLE} DROP COLUMN message")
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
            "points_kept": True, "after": inspect_sqlite(path)}


def plan_mysql(store):
    summary = inspect_mysql(store)
    claimed = 0
    if summary["daily_point_claims_table"]:
        connection = store.connect()
        try:
            with connection.cursor() as cursor:
                cursor.execute(f"SELECT COALESCE(SUM(amount), 0) AS claimed FROM {CLAIM_TABLE}")
                claimed = int(cursor.fetchone()["claimed"])
        finally:
            connection.close()
    return _plan(summary, claimed)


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
                "AND TABLE_NAME IN ('gift_transactions', 'daily_point_claims')", (database,),
            )
            columns = {}
            for row in cursor.fetchall():
                columns.setdefault(row["table_name"], set()).add(row["column_name"])
            cursor.execute(
                "SELECT CONSTRAINT_NAME AS constraint_name FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS "
                "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = 'gift_transactions' AND CONSTRAINT_TYPE = 'CHECK' "
                "AND CONSTRAINT_NAME = %s", (database, MESSAGE_CHECK),
            )
            has_check = cursor.fetchone() is not None
            dropped = []
            # 每一句都是可重跑的條件式 DDL；不碰 users.points 與送禮紀錄的其他欄位。
            if CLAIM_TABLE in columns:
                cursor.execute(f"DROP TABLE IF EXISTS {CLAIM_TABLE}")
                dropped.append(CLAIM_TABLE)
            if "message" in columns.get(GIFT_TABLE, set()):
                if has_check:
                    cursor.execute(f"ALTER TABLE {GIFT_TABLE} DROP CHECK {MESSAGE_CHECK}, DROP COLUMN message")
                else:
                    cursor.execute(f"ALTER TABLE {GIFT_TABLE} DROP COLUMN message")
                dropped.append(f"{GIFT_TABLE}.message")
        return {"mode": "apply", "backend": "mysql", "dropped": dropped, "points_kept": True,
                "data_deleted": bool(dropped)}
    finally:
        connection.close()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument("--sqlite", help="既有 SQLite 檔案路徑")
    target.add_argument("--env-file", help="MySQL 私有環境檔；不接受命令列密碼")
    parser.add_argument("--apply", action="store_true", help="刪除領點紀錄與斗內留言（破壞性）")
    parser.add_argument("--confirm-drop-points-superchat-data", action="store_true",
                        help="--apply 必須搭配此旗標，表示已確認會失去領點紀錄與斗內留言")
    parser.add_argument("--backup-to", help="SQLite：回復前建立的新備份檔（不可已存在）")
    parser.add_argument("--admin-socket", help="MySQL：root 本機 Unix socket，例如 /var/run/mysqld/mysqld.sock")
    args = parser.parse_args(argv)
    try:
        if args.apply and not args.confirm_drop_points_superchat_data:
            raise MigrationError(
                "--apply 會刪除領點紀錄與斗內留言；確認已備份後須加上 --confirm-drop-points-superchat-data。"
            )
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
        print("領點／留言結構回復未完成；請檢查備份、權限與環境設定，並確認目前結構後再處理。", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
