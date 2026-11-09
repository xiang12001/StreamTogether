"""預設只讀 SQLite；--apply 才將帳號、訊息交易式匯入空白 MySQL。"""

import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys

from dotenv import dotenv_values

from database import MySQLStore, StorageError


USER_COLUMNS = ("id", "username", "username_key", "password_hash", "created_at")
MESSAGE_COLUMNS = ("id", "user_id", "nickname", "content", "created_at")
TABLE_COLUMNS = {"users": USER_COLUMNS, "messages": MESSAGE_COLUMNS}


class MigrationError(RuntimeError):
    """錯誤只說明欄位或步驟，不洩漏帳密及聊天內容。"""


def load_mysql_settings(env_file):
    if not env_file or not Path(env_file).is_file():
        raise MigrationError("請以 --env-file 指定已保護的 MySQL 環境檔。")
    # 與 systemd EnvironmentFile 相同：密碼中的 ${...} 必須保留原值。
    config = {**dotenv_values(env_file, interpolate=False), **os.environ}
    if str(config.get("DATABASE_BACKEND", "")).strip().lower() != "mysql":
        raise MigrationError("遷移環境的 DATABASE_BACKEND 必須明確設定為 mysql。")
    return config


def digest_rows(rows):
    return hashlib.sha256(json.dumps(
        rows, ensure_ascii=True, separators=(",", ":"), allow_nan=False,
    ).encode("utf-8")).hexdigest()


def summarize(snapshot):
    return {table: {"count": len(snapshot[table]), "sha256": digest_rows(snapshot[table])}
            for table in TABLE_COLUMNS}


def _text(value, minimum, maximum, label):
    if not isinstance(value, str) or not minimum <= len(value) <= maximum or "\x00" in value:
        raise MigrationError(f"來源 {label} 格式不相容；未修改資料。")
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        raise MigrationError(f"來源 {label} 含無效文字；未修改資料。") from None


def _validate(snapshot):
    users, keys = set(), set()
    for row in snapshot["users"]:
        identifier, username, key, password_hash, created_at = row
        if type(identifier) is not int or identifier <= 0 or identifier in users:
            raise MigrationError("來源 users.id 格式或唯一性不相容。")
        _text(username, 1, 30, "users.username")
        _text(key, 1, 120, "users.username_key")
        _text(password_hash, 1, 512, "users.password_hash")
        _text(created_at, 1, 40, "users.created_at")
        if key in keys:
            raise MigrationError("來源帳號索引重複；未自動合併或刪除帳號。")
        if not password_hash.startswith(("scrypt:", "pbkdf2:")) or password_hash.count("$") != 2:
            raise MigrationError("來源密碼格式不是支援的 Werkzeug 雜湊；拒絕搬移疑似明文。")
        users.add(identifier)
        keys.add(key)
    messages = set()
    for identifier, user_id, nickname, content, created_at in snapshot["messages"]:
        if type(identifier) is not int or identifier <= 0 or identifier in messages:
            raise MigrationError("來源 messages.id 格式或唯一性不相容。")
        if user_id is not None and (type(user_id) is not int or user_id not in users):
            raise MigrationError("來源訊息含無效 users 關聯；未自動修正資料。")
        _text(nickname, 1, 30, "messages.nickname")
        _text(content, 1, 200, "messages.content")
        _text(created_at, 1, 40, "messages.created_at")
        messages.add(identifier)


def read_snapshot(source):
    path = Path(source).resolve()
    if not path.is_file():
        raise MigrationError("來源 SQLite 不存在；不會建立新資料庫。")
    try:
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as connection:
            # 同一個讀取交易，避免 users 與 messages 取自不同時點。
            connection.execute("BEGIN")
            if connection.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                raise MigrationError("來源 SQLite 完整性檢查未通過。")
            tables = {row[0] for row in connection.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
            )}
            if "messages" not in tables:
                raise MigrationError("來源缺少 messages 資料表。")
            snapshot = {"users": [], "messages": []}
            if "users" in tables:
                snapshot["users"] = [tuple(row) for row in connection.execute(
                    "SELECT " + ", ".join(USER_COLUMNS) + " FROM users ORDER BY id"
                )]
            columns = {row[1] for row in connection.execute("PRAGMA table_info(messages)")}
            user_column = "user_id" if "user_id" in columns else "NULL AS user_id"
            snapshot["messages"] = [tuple(row) for row in connection.execute(
                "SELECT id, " + user_column + ", nickname, content, created_at "
                "FROM messages ORDER BY id"
            )]
            _validate(snapshot)
            return snapshot
    except sqlite3.Error:
        raise MigrationError("無法讀取相容的來源 SQLite；未修改來源。") from None


def inspect_target(cursor, database):
    cursor.execute(
        "SELECT TABLE_NAME AS table_name, ENGINE AS engine "
        "FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = %s "
        "AND TABLE_NAME IN ('users', 'messages', 'auth_sessions')", (database,),
    )
    engines = {row["table_name"]: row["engine"] for row in cursor.fetchall()}
    if set(engines) != {"users", "messages", "auth_sessions"}:
        raise MigrationError("目標缺少必要資料表；請先使用 init_mysql 初始化空白資料庫。")
    if any(str(engine).lower() != "innodb" for engine in engines.values()):
        raise MigrationError("目標資料表必須全部使用 InnoDB，才能交易式回復。")


def _try_rollback(connection):
    if connection is not None:
        try:
            connection.rollback()
        except MySQLStore.errors:
            # 網路中斷時無法確認回復狀態；對外要求人工確認，避免假稱已回復。
            pass


def apply_snapshot(snapshot, store):
    _validate(snapshot)
    expected = summarize(snapshot)
    connection = None
    try:
        connection = store.connect()
        with connection.cursor() as cursor:
            inspect_target(cursor, store.options["database"])
            connection.commit()
            cursor.execute("SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION'")
            cursor.execute("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE")
            connection.begin()
            # 鎖定空白範圍；部署流程還要求先停止 app，避免其他寫入者競爭。
            for table, primary_key in (("users", "id"), ("messages", "id"),
                                       ("auth_sessions", "token_hash")):
                cursor.execute(f"SELECT {primary_key} FROM {table} FOR UPDATE")
                if cursor.fetchone() is not None:
                    raise MigrationError("目標 users、messages 或 auth_sessions 非空；拒絕覆寫或合併。")
            for table, columns in TABLE_COLUMNS.items():
                if snapshot[table]:
                    placeholders = ", ".join(["%s"] * len(columns))
                    cursor.executemany(
                        f"INSERT INTO {table} ({', '.join(columns)}) VALUES ({placeholders})",
                        snapshot[table],
                    )
            actual = {}
            for table, columns in TABLE_COLUMNS.items():
                cursor.execute(f"SELECT {', '.join(columns)} FROM {table} ORDER BY id")
                actual[table] = [tuple(row[column] for column in columns) for row in cursor.fetchall()]
            if summarize(actual) != expected:
                raise MigrationError("目標逐列摘要與來源不一致；遷移中止，請確認目標狀態。")
            cursor.execute("SELECT token_hash FROM auth_sessions")
            if cursor.fetchone() is not None:
                raise MigrationError("目標登入狀態非空；遷移中止，請確認目標狀態。")
            connection.commit()
            return {"status": "committed", "tables": expected, "auth_sessions_migrated": False,
                    "source_preserved": True, "login_again_required": True}
    except (StorageError, *MySQLStore.errors):
        _try_rollback(connection)
        raise MigrationError(
            "MySQL 遷移操作失敗；已嘗試回復，請在重試前確認目標狀態。SQLite 未修改。"
        ) from None
    except BaseException:
        _try_rollback(connection)
        raise
    finally:
        if connection is not None:
            try:
                connection.close()
            except MySQLStore.errors:
                pass


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, help="建議指定 backup_sqlite 產生的唯讀快照")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--env-file", help="只有 --apply 需要；不接受命令列密碼")
    args = parser.parse_args(argv)
    try:
        snapshot = read_snapshot(args.source)
        if args.apply:
            result = apply_snapshot(snapshot, MySQLStore(load_mysql_settings(args.env_file)))
        else:
            result = {"status": "plan_only", "tables": summarize(snapshot),
                      "mysql_contacted": False, "source_preserved": True,
                      "auth_sessions_migrated": False, "login_again_required": True}
        print(json.dumps(result, ensure_ascii=False))
    except MigrationError as error:
        print(str(error), file=sys.stderr)
        return 1
    except (StorageError, OSError, ValueError):
        # 不輸出驅動程式原始 exception，以免連線資訊或資料值外洩。
        print("遷移未完成；請檢查來源結構、空白 InnoDB 目標與受保護的環境設定。", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
