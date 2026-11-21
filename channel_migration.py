"""channels_v1：僅 SQLite 的明確、可預演、可回滾之本機加法遷移。

不讀 .env、不建立 Flask app、不匯入既有部署遷移、不連線 MySQL。
check／dry-run 僅唯讀來源；apply 先鎖定、核對計畫、備份，再於單一交易內完成。
"""

import argparse
from contextlib import closing
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import sqlite3

from channel_identity import LEGACY_SLUG, new_channel_slug, validate_display_name


VERSION = "channels_v1"
SCOPED_TABLES = ("messages", "gift_transactions", "polls")
BASE_TABLES = {
    "users": {"id", "username", "username_key", "password_hash", "created_at", "points"},
    "auth_sessions": {"token_hash", "user_id", "expires_at", "revoked_at", "created_at"},
    "messages": {"id", "user_id", "nickname", "content", "created_at"},
    "gift_transactions": {"id", "stream_id", "sender_id", "receiver_id", "gift_code", "price",
                          "balance_after", "created_at", "message"},
    "daily_point_claims": {"id", "user_id", "claim_date", "amount", "balance_after", "created_at"},
    "message_moderations": {"message_id", "moderator_id", "deleted_at"},
    "polls": {"id", "stream_id", "host_user_id", "question", "created_at", "closed_at",
              "active_slot", "version"},
    "poll_options": {"poll_id", "option_id", "label"},
    "poll_votes": {"poll_id", "user_id", "option_id", "created_at"},
}
OBJECTS = [
    ("channels", """CREATE TABLE channels (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_user_id INTEGER UNIQUE REFERENCES users(id) ON DELETE RESTRICT,
        slug TEXT NOT NULL UNIQUE COLLATE BINARY
            CHECK (length(slug) BETWEEN 3 AND 48 AND slug NOT GLOB '*[^a-z0-9-]*'
                   AND slug NOT LIKE '-%' AND slug NOT LIKE '%-' AND slug NOT LIKE '%--%'),
        display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 80),
        description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 2000),
        created_at TEXT NOT NULL,
        CHECK (owner_user_id IS NOT NULL OR (id = 1 AND slug = 'legacy-room'))
    )"""),
    ("channel_schema_migrations", """CREATE TABLE channel_schema_migrations (
        version TEXT PRIMARY KEY,
        schema_digest TEXT NOT NULL,
        source_digest TEXT NOT NULL,
        applied_at TEXT NOT NULL
    )"""),
    ("channels_provision_user", """CREATE TRIGGER channels_provision_user AFTER INSERT ON users
        BEGIN
            INSERT INTO channels (owner_user_id, slug, display_name, created_at)
            VALUES (NEW.id, 'ch-' || lower(hex(randomblob(8))), NEW.username, NEW.created_at);
        END"""),
    ("channels_identity_immutable", """CREATE TRIGGER channels_identity_immutable
        BEFORE UPDATE OF id, owner_user_id, slug ON channels
        WHEN NEW.id IS NOT OLD.id OR NEW.owner_user_id IS NOT OLD.owner_user_id OR NEW.slug IS NOT OLD.slug
        BEGIN SELECT RAISE(ABORT, 'channel identity is immutable'); END"""),
    ("channels_no_replacement", """CREATE TRIGGER channels_no_replacement BEFORE INSERT ON channels
        WHEN EXISTS (SELECT 1 FROM channels WHERE id = NEW.id OR slug = NEW.slug
                     OR owner_user_id = NEW.owner_user_id)
        BEGIN SELECT RAISE(ABORT, 'channel replacement is forbidden'); END"""),
    ("channels_keep_history", """CREATE TRIGGER channels_keep_history BEFORE DELETE ON channels
        BEGIN SELECT RAISE(ABORT, 'channel history must be retained'); END"""),
]
for _table, _lookup in (
    ("messages", "1"),
    ("gift_transactions", "(SELECT id FROM channels WHERE owner_user_id = NEW.receiver_id)"),
    ("polls", "(SELECT id FROM channels WHERE owner_user_id = NEW.host_user_id)"),
):
    OBJECTS.extend([
        (f"idx_{_table}_channel", f"CREATE INDEX idx_{_table}_channel ON {_table}(channel_id, id)"),
        (f"channels_scope_{_table}", f"""CREATE TRIGGER channels_scope_{_table} AFTER INSERT ON {_table}
            WHEN NEW.channel_id IS NULL
            BEGIN UPDATE {_table} SET channel_id = {_lookup} WHERE id = NEW.id; END"""),
        (f"channels_require_{_table}", f"""CREATE TRIGGER channels_require_{_table}
            BEFORE UPDATE OF channel_id ON {_table} WHEN NEW.channel_id IS NULL
            BEGIN SELECT RAISE(ABORT, 'channel scope required'); END"""),
    ])
# 禮物、投票的主播有可靠來源；不接受與頻道擁有者不符的關聯。
for _table, _owner in (("gift_transactions", "receiver_id"), ("polls", "host_user_id")):
    for _event, _suffix in (("INSERT", "insert"), (f"UPDATE OF channel_id, {_owner}", "update")):
        _name = f"channels_owner_{_table}_{_suffix}"
        OBJECTS.append((_name, f"""CREATE TRIGGER {_name} BEFORE {_event} ON {_table}
            WHEN NEW.channel_id IS NOT NULL AND NOT EXISTS
                (SELECT 1 FROM channels WHERE id = NEW.channel_id AND owner_user_id = NEW.{_owner})
            BEGIN SELECT RAISE(ABORT, 'channel owner mismatch'); END"""))

COLUMN_SQL = {table: f"ALTER TABLE {table} ADD COLUMN channel_id INTEGER REFERENCES channels(id)"
              for table in SCOPED_TABLES}
SCHEMA_DIGEST = hashlib.sha256(json.dumps({
    "version": VERSION, "objects": OBJECTS, "columns": COLUMN_SQL,
    "backfill": "messages:legacy-1;gifts:receiver;polls:host;points:global;original-columns-preserved",
}, ensure_ascii=True, sort_keys=True).encode()).hexdigest()


class MigrationRefused(ValueError):
    """拒絕不完整、過期或未經備份的計畫；訊息不包含資料內容。"""


def _identifier(name):
    # 名稱只取自 SQLite 自己的 schema，不把名稱當成 SQL 片段使用。
    return '"' + name.replace('"', '""') + '"'


def _source_path(value):
    path = Path(value).resolve(strict=True)
    if not path.is_file():
        raise MigrationRefused("請明確指定已存在的 SQLite 檔案。")
    return path


def _readonly(path):
    connection = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=10)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    return connection


def _tables(connection):
    return [row[0] for row in connection.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]


def _columns(connection, table):
    return [row[1] for row in connection.execute(f"PRAGMA table_info({_identifier(table)})")]


def _digest(connection, columns=None, include_schema=True):
    """逐列摘要，不在報告印出帳號、聊天、登入雜湊、密碼雜湊或交易內容。"""
    digest = hashlib.sha256()

    def add(value):
        encoded = json.dumps(value, ensure_ascii=True, separators=(",", ":"),
                             default=lambda v: {"blob": v.hex()}).encode()
        digest.update(str(len(encoded)).encode() + b":" + encoded)

    if include_schema:
        for row in connection.execute("SELECT type, name, sql FROM sqlite_master "
                                      "WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name"):
            add(tuple(row))
    if columns is None:
        columns = {table: _columns(connection, table) for table in _tables(connection)}
        # AUTOINCREMENT 的高水位也屬於來源狀態，防止重用已刪除的 id。
        if connection.execute("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'").fetchone():
            columns["sqlite_sequence"] = ["name", "seq"]
    for table, names in sorted(columns.items()):
        add([table, names])
        selected = ", ".join(map(_identifier, names))
        # 以所有原始欄位排序，無主鍵的額外資料表仍能取得穩定摘要。
        for row in connection.execute(f"SELECT {selected} FROM {_identifier(table)} ORDER BY {selected}"):
            add(tuple(row))
    return digest.hexdigest()


def _validate_ready(connection):
    row = connection.execute("SELECT schema_digest FROM channel_schema_migrations WHERE version = ?",
                             (VERSION,)).fetchone()
    if row is None or row[0] != SCHEMA_DIGEST:
        raise MigrationRefused("遷移版本或結構摘要不符；請人工檢查，不能重跑覆蓋。")
    for name, sql in OBJECTS:
        actual = connection.execute("SELECT sql FROM sqlite_master WHERE name = ?", (name,)).fetchone()
        if actual is None or " ".join(actual[0].split()) != " ".join(sql.split()):
            raise MigrationRefused("頻道結構或相容觸發器不完整；拒絕重跑。")
    if connection.execute("SELECT COUNT(*) FROM channel_schema_migrations").fetchone()[0] != 1:
        raise MigrationRefused("發現其他頻道遷移版本；拒絕使用舊工具。")
    for table in SCOPED_TABLES:
        if "channel_id" not in _columns(connection, table):
            raise MigrationRefused("缺少頻道欄位。")
        fks = connection.execute(f"PRAGMA foreign_key_list({table})").fetchall()
        if not any(row[2] == "channels" and row[3] == "channel_id" and row[4] == "id" for row in fks):
            raise MigrationRefused("缺少頻道外鍵。")
        if connection.execute(f"SELECT 1 FROM {table} WHERE channel_id IS NULL LIMIT 1").fetchone():
            raise MigrationRefused("發現沒有頻道關聯的資料。")
    legacy = connection.execute("SELECT owner_user_id, slug FROM channels WHERE id = 1").fetchone()
    if legacy is None or tuple(legacy) != (None, LEGACY_SLUG):
        raise MigrationRefused("歷史保留頻道不完整。")
    if connection.execute("SELECT 1 FROM users u LEFT JOIN channels c ON c.owner_user_id = u.id "
                          "WHERE c.id IS NULL LIMIT 1").fetchone():
        raise MigrationRefused("帳號缺少頻道。")
    for table, owner in (("gift_transactions", "receiver_id"), ("polls", "host_user_id")):
        if connection.execute(f"SELECT 1 FROM {table} t JOIN channels c ON c.id = t.channel_id "
                              f"WHERE c.owner_user_id IS NOT t.{owner} LIMIT 1").fetchone():
            raise MigrationRefused("歷史交易或投票的頻道關聯不符。")


def _inspect(connection):
    tables = _tables(connection)
    for table, required in BASE_TABLES.items():
        if table not in tables or not required.issubset(_columns(connection, table)):
            raise MigrationRefused("需要 PR #16 的完整基礎結構；本工具不執行其他舊版遷移。")
    if connection.execute("PRAGMA quick_check").fetchone()[0] != "ok":
        raise MigrationRefused("SQLite 完整性檢查未通過。")
    if connection.execute("PRAGMA foreign_key_check").fetchone() is not None:
        raise MigrationRefused("既有外鍵關聯不完整；不猜測或刪除資料。")
    if "channel_schema_migrations" in tables:
        _validate_ready(connection)
        status = "ready"
    else:
        names = {row[0] for row in connection.execute("SELECT name FROM sqlite_master")}
        if any(name in names for name, _ in OBJECTS) or any(
                "channel_id" in _columns(connection, table) for table in SCOPED_TABLES):
            raise MigrationRefused("發現部分頻道結構但沒有完成紀錄；請人工檢查。")
        status = "migration_needed"
    return {
        "version": VERSION, "status": status, "schema_digest": SCHEMA_DIGEST,
        "plan": _digest(connection),
        "counts": {table: connection.execute(f"SELECT COUNT(*) FROM {_identifier(table)}").fetchone()[0]
                   for table in tables},
        "changes": [] if status == "ready" else [
            "create:channels", "create:channel_schema_migrations",
            "add:messages.channel_id", "add:gift_transactions.channel_id", "add:polls.channel_id",
            "backfill:users-to-owned-channels", "backfill:unattributed-chat-to-legacy-room",
            "backfill:gifts-by-receiver-and-polls-by-host", "create:scope-indexes-and-compatibility-triggers",
        ],
        "runtime": "single-room-until-PR2", "mysql": "unsupported-no-connection",
    }


def check(source):
    with closing(_readonly(_source_path(source))) as connection:
        connection.execute("BEGIN")
        try:
            return {"mode": "check", **_inspect(connection)}
        finally:
            connection.rollback()


def _upgrade(connection, source_digest):
    columns = {table: _columns(connection, table) for table in _tables(connection)}
    original_digest = _digest(connection, columns, include_schema=False)
    original_sequences = dict(connection.execute("SELECT name, seq FROM sqlite_sequence").fetchall())
    now = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
    for _, sql in OBJECTS[:2]:
        connection.execute(sql)
    connection.execute("INSERT INTO channels (id, owner_user_id, slug, display_name, created_at) "
                       "VALUES (1, NULL, ?, ?, ?)", (LEGACY_SLUG, "歷史共用聊天室（未歸屬）", now))
    for user in connection.execute("SELECT id, username, created_at FROM users ORDER BY id").fetchall():
        connection.execute("INSERT INTO channels (owner_user_id, slug, display_name, created_at) "
                           "VALUES (?, ?, ?, ?)",
                           (user[0], new_channel_slug(), validate_display_name(user[1]), user[2]))
    for sql in COLUMN_SQL.values():
        connection.execute(sql)
    connection.execute("UPDATE messages SET channel_id = 1")
    connection.execute("UPDATE gift_transactions SET channel_id = "
                       "(SELECT id FROM channels WHERE owner_user_id = gift_transactions.receiver_id)")
    connection.execute("UPDATE polls SET channel_id = "
                       "(SELECT id FROM channels WHERE owner_user_id = polls.host_user_id)")
    for _, sql in OBJECTS[2:]:
        connection.execute(sql)
    connection.execute("INSERT INTO channel_schema_migrations VALUES (?, ?, ?, ?)",
                       (VERSION, SCHEMA_DIGEST, source_digest, now))
    if _digest(connection, columns, include_schema=False) != original_digest:
        raise MigrationRefused("原始欄位摘要改變；整筆遷移回滾。")
    sequences = dict(connection.execute("SELECT name, seq FROM sqlite_sequence").fetchall())
    if any(sequences.get(table) != value for table, value in original_sequences.items()):
        raise MigrationRefused("原始自動編號高水位改變；整筆遷移回滾。")
    _inspect(connection)


def dry_run(source):
    """同一快照複製到記憶體才執行真實 DDL／回填，完全不寫來源。"""
    with closing(_readonly(_source_path(source))) as original, closing(sqlite3.connect(":memory:")) as clone:
        original.execute("BEGIN")
        plan = _inspect(original)
        original.backup(clone)
        clone.row_factory = sqlite3.Row
        clone.execute("PRAGMA foreign_keys = ON")
        try:
            clone.execute("BEGIN IMMEDIATE")
            if plan["status"] != "ready":
                _upgrade(clone, plan["plan"])
            after = _inspect(clone)
            return {**plan, "mode": "dry-run", "verified": after["status"] == "ready",
                    "after_counts": after["counts"]}
        finally:
            clone.rollback()
            original.rollback()


def _backup_locked(source, destination, expected_digest):
    # 呼叫端持有 BEGIN IMMEDIATE；另一條唯讀連線能備份同一份已提交資料，避免
    # 對正在寫入交易的來源連線呼叫 backup 而等待自己釋放鎖。
    destination = Path(destination).resolve()
    if destination == source:
        raise MigrationRefused("備份不能覆蓋來源。")
    with destination.open("xb"):
        pass
    with closing(_readonly(source)) as reader, closing(sqlite3.connect(destination)) as backup:
        reader.backup(backup)
        backup.row_factory = sqlite3.Row
        if _digest(backup) != expected_digest or backup.execute("PRAGMA quick_check").fetchone()[0] != "ok":
            raise MigrationRefused("備份驗證未通過；來源尚未變更，請保留備份供檢查。")


def apply(source, *, plan, backup):
    source = _source_path(source)
    with closing(sqlite3.connect(source, timeout=10)) as connection:
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        try:
            connection.execute("BEGIN IMMEDIATE")
            before = _inspect(connection)
            if before["plan"] != plan:
                raise MigrationRefused("來源已變更或計畫不符；請重新 check／dry-run。")
            if before["status"] == "ready":
                return {**before, "mode": "apply", "applied": False}
            _backup_locked(source, backup, before["plan"])
            _upgrade(connection, before["plan"])
            after = _inspect(connection)
            connection.commit()
            return {**after, "mode": "apply", "applied": True, "original_columns_preserved": True}
        finally:
            if connection.in_transaction:
                connection.rollback()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sqlite", required=True, help="明確指定已存在的本機 SQLite；不讀 .env")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--dry-run", action="store_true")
    mode.add_argument("--apply", action="store_true")
    parser.add_argument("--plan", help="check／dry-run 輸出的來源摘要；來源改變就拒絕")
    parser.add_argument("--backup", help="apply 必須指定不存在的新備份檔，父目錄須已存在")
    args = parser.parse_args(argv)
    try:
        if args.apply:
            if not args.plan or not args.backup:
                raise MigrationRefused("apply 必須同時提供 --plan 與 --backup。")
            report = apply(args.sqlite, plan=args.plan, backup=args.backup)
        else:
            if args.plan or args.backup:
                raise MigrationRefused("--plan／--backup 只用於 apply。")
            report = dry_run(args.sqlite) if args.dry_run else check(args.sqlite)
        print(json.dumps(report, ensure_ascii=True, sort_keys=True))
        return 0
    except MigrationRefused as error:
        print(json.dumps({"mode": "refused", "version": VERSION, "error": str(error)}, ensure_ascii=True))
        return 1
    except (OSError, sqlite3.Error, ValueError):
        # 路徑、SQLite 原始例外及資料內容不送到終端機／日誌。
        print(json.dumps({"mode": "refused", "version": VERSION,
                          "error": "檢查、計畫或備份條件未通過；來源未套用本次遷移。"}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
