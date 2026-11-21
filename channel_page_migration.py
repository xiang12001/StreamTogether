"""pages_v1：本機 SQLite 頻道資料與追蹤的加法遷移，不讀設定或連線 MySQL。"""

import argparse
from contextlib import closing
from datetime import datetime, timezone
import hashlib
import json
import sqlite3

import channel_migration as base
import room_migration as rooms


VERSION = "pages_v1"
OBJECTS = [
    ("channel_profiles", """CREATE TABLE channel_profiles (
        channel_id INTEGER PRIMARY KEY REFERENCES channels(id) ON DELETE RESTRICT,
        stream_title TEXT NOT NULL DEFAULT '' CHECK (length(stream_title) <= 40),
        stream_description TEXT NOT NULL DEFAULT '' CHECK (length(stream_description) <= 2000),
        category TEXT NOT NULL DEFAULT 'just-chatting'
            CHECK (category IN ('just-chatting', 'gaming', 'music', 'education', 'technology', 'other')),
        tags TEXT NOT NULL DEFAULT '[]' CHECK (length(tags) <= 1024),
        avatar BLOB,
        avatar_mime TEXT,
        cover BLOB,
        cover_mime TEXT,
        CHECK ((avatar IS NULL AND avatar_mime IS NULL) OR
               (typeof(avatar) = 'blob' AND length(avatar) BETWEEN 1 AND 262144
                AND avatar_mime IS NOT NULL AND avatar_mime = 'image/jpeg')),
        CHECK ((cover IS NULL AND cover_mime IS NULL) OR
               (typeof(cover) = 'blob' AND length(cover) BETWEEN 1 AND 262144
                AND cover_mime IS NOT NULL AND cover_mime = 'image/jpeg'))
    )"""),
    ("channel_follows", """CREATE TABLE channel_follows (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE RESTRICT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (user_id, channel_id)
    )"""),
    ("idx_channel_follows_channel", "CREATE INDEX idx_channel_follows_channel ON channel_follows(channel_id, user_id)"),
    ("page_schema_migrations", """CREATE TABLE page_schema_migrations (
        version TEXT PRIMARY KEY,
        schema_digest TEXT NOT NULL,
        source_digest TEXT NOT NULL,
        applied_at TEXT NOT NULL
    )"""),
]
SCHEMA_DIGEST = hashlib.sha256(json.dumps(OBJECTS, ensure_ascii=True).encode()).hexdigest()


def _inspect(connection):
    if rooms._inspect(connection)["status"] != "ready":
        raise base.MigrationRefused("請先完成 PR17 channels_v1 與 PR18 rooms_v1。")
    names = {row[0] for row in connection.execute("SELECT name FROM sqlite_master")}
    present = {name for name, _ in OBJECTS if name in names}
    if present and len(present) != len(OBJECTS):
        raise base.MigrationRefused("頻道頁結構不完整。")
    if present:
        for name, sql in OBJECTS:
            actual = connection.execute("SELECT sql FROM sqlite_master WHERE name = ?", (name,)).fetchone()[0]
            if " ".join(actual.split()) != " ".join(sql.split()):
                raise base.MigrationRefused("頻道頁結構摘要不符。")
        rows = connection.execute("SELECT version, schema_digest FROM page_schema_migrations").fetchall()
        if [tuple(row) for row in rows] != [(VERSION, SCHEMA_DIGEST)]:
            raise base.MigrationRefused("頻道頁版本不符。")
    return {"version": VERSION, "status": "ready" if present else "migration_needed",
            "plan": base._digest(connection), "schema_digest": SCHEMA_DIGEST,
            "changes": [] if present else ["create:" + name for name, _ in OBJECTS],
            "counts": {table: connection.execute(f"SELECT COUNT(*) FROM {base._identifier(table)}").fetchone()[0]
                       for table in base._tables(connection)}}


def check(source):
    with closing(base._readonly(base._source_path(source))) as connection:
        connection.execute("BEGIN")
        try:
            return {"mode": "check", **_inspect(connection)}
        finally:
            connection.rollback()


def _upgrade(connection, digest):
    columns = {table: base._columns(connection, table) for table in base._tables(connection)}
    columns["sqlite_sequence"] = ["name", "seq"]
    before = base._digest(connection, columns, False)
    for _, sql in OBJECTS:
        connection.execute(sql)
    connection.execute("INSERT INTO page_schema_migrations VALUES (?, ?, ?, ?)",
                       (VERSION, SCHEMA_DIGEST, digest, datetime.now(timezone.utc).isoformat()))
    if base._digest(connection, columns, False) != before:
        raise base.MigrationRefused("原欄位或序號有變更，回滾遷移。")
    _inspect(connection)


def dry_run(source):
    with closing(base._readonly(base._source_path(source))) as original, closing(sqlite3.connect(":memory:")) as clone:
        original.execute("BEGIN")
        try:
            plan = _inspect(original)
            original.backup(clone)
            clone.row_factory = sqlite3.Row
            clone.execute("PRAGMA foreign_keys = ON")
            clone.execute("BEGIN IMMEDIATE")
            if plan["status"] != "ready":
                _upgrade(clone, plan["plan"])
            return {**plan, "mode": "dry-run", "verified": _inspect(clone)["status"] == "ready"}
        finally:
            original.rollback()
            clone.rollback()


def apply(source, *, plan, backup):
    source = base._source_path(source)
    with closing(sqlite3.connect(source.as_uri() + "?mode=rw", uri=True, timeout=10)) as connection:
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        try:
            connection.execute("BEGIN IMMEDIATE")
            before = _inspect(connection)
            if before["plan"] != plan:
                raise base.MigrationRefused("計畫已過期，請重新 check／dry-run。")
            if before["status"] == "ready":
                return {**before, "mode": "apply", "applied": False}
            base._backup_locked(source, backup, plan)
            _upgrade(connection, plan)
            after = _inspect(connection)
            connection.commit()
            return {**after, "mode": "apply", "applied": True, "original_columns_preserved": True}
        finally:
            if connection.in_transaction:
                connection.rollback()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sqlite", required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--dry-run", action="store_true")
    mode.add_argument("--apply", action="store_true")
    parser.add_argument("--plan")
    parser.add_argument("--backup")
    args = parser.parse_args(argv)
    try:
        if args.apply:
            if not args.plan or not args.backup:
                raise base.MigrationRefused("apply 需要 plan 與全新備份路徑。")
            result = apply(args.sqlite, plan=args.plan, backup=args.backup)
        else:
            if args.plan or args.backup:
                raise base.MigrationRefused("plan／backup 只適用於 apply。")
            result = dry_run(args.sqlite) if args.dry_run else check(args.sqlite)
        print(json.dumps(result, ensure_ascii=True, sort_keys=True))
        return 0
    except (OSError, ValueError, sqlite3.Error):
        print(json.dumps({"mode": "refused", "version": VERSION,
                          "error": "結構或安全檢查未通過，未套用本次遷移。"}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
