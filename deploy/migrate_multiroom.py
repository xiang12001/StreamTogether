"""多房間 MySQL 遷移：channels_v1 → rooms_v1 → pages_v1（設計見 docs/MULTIROOM-MYSQL.md）。

    python -m deploy.migrate_multiroom --env-file 私有環境檔                  # 預設 --check：唯讀檢查
    python -m deploy.migrate_multiroom --env-file 私有環境檔 --dry-run        # 再列出 SQL 全文與預估筆數
    python -m deploy.migrate_multiroom --env-file 私有環境檔 --apply --plan 摘要 \\
        --confirm-steps 步驟,步驟 --confirm-database 資料庫 [--slug 帳號=網址 ...]
    python -m deploy.migrate_multiroom --env-file 私有環境檔 --reconcile --plan 摘要 --confirm-database 資料庫

- 以 app 帳號執行（DEPLOY.md §7 的 CREATE、ALTER、INDEX、REFERENCES 等權限）。channel_active_polls、
  channel_follows 的 DELETE 由 root 另外授權；網站以多房間模式啟動前會檢查。
- MySQL 的 DDL 會隱式 commit：每一步只有一句 DDL（8.0 的單句 DDL 是原子的），完成後記在
  multiroom_schema_steps（步驟、版本、SQL 的 SHA-256、計畫摘要、時間）。中斷後重跑會從還沒完成的步驟繼續；
  已存在但結構不同、或只做一半的物件一律拒絕，交給人工處理。資料步驟與帳本在同一個交易。
- 不建 trigger、不 DROP、不刪除或改寫既有資料；新表不寫進 schema.mysql.sql，網站啟動不會自動建立。
- 輸出只有狀態、筆數、摘要與頻道網址，不顯示帳號、聊天、登入或密碼資料。
"""

import argparse
from dataclasses import dataclass
from datetime import date, datetime, timezone
from decimal import Decimal
import hashlib
import json

import pymysql

from auth import _normalize_username
from channel_identity import LEGACY_SLUG, canonicalize_slug, new_channel_slug, validate_display_name
from channel_migration import BASE_TABLES
from database import MySQLStore, StorageError
from deploy.migrate_sqlite_to_mysql import MigrationError, load_mysql_settings


LEDGER = "multiroom_schema_steps"
VERSIONS = ("channels_v1", "rooms_v1", "pages_v1")
LEGACY_NAME = "歷史共用聊天室（未歸屬）"
# 同一時間只能有一個遷移在執行（MySQL 的具名鎖，連線結束自動釋放）。
LOCK_NAME = "streamtogether.migrate_multiroom"
# 網站在多房間模式會刪除這兩張表的列（結束投票、取消追蹤），需要 root 另外授權 DELETE。
DELETE_TABLES = {"channel_active_polls": "rooms_v1", "channel_follows": "pages_v1"}
TABLE_OPTIONS = "ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
ASCII = "CHARACTER SET ascii COLLATE ascii_bin"
UNICODE = "utf8mb4_unicode_ci"
ASCII_BIN = "ascii_bin"

LEDGER_SQL = f"""CREATE TABLE {LEDGER} (
    step VARCHAR(64) {ASCII} NOT NULL PRIMARY KEY,
    version VARCHAR(16) {ASCII} NOT NULL,
    checksum CHAR(64) {ASCII} NOT NULL,
    plan CHAR(64) {ASCII} NOT NULL,
    applied_at VARCHAR(40) NOT NULL
) {TABLE_OPTIONS}"""

CHANNELS_SQL = f"""CREATE TABLE channels (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    owner_user_id BIGINT UNSIGNED NULL,
    slug VARCHAR(48) {ASCII} NOT NULL,
    display_name VARCHAR(80) NOT NULL,
    description VARCHAR(2000) NOT NULL DEFAULT '',
    created_at VARCHAR(40) NOT NULL,
    CONSTRAINT uq_channels_owner UNIQUE (owner_user_id),
    CONSTRAINT uq_channels_slug UNIQUE (slug),
    CONSTRAINT uq_channels_id_owner UNIQUE (id, owner_user_id),
    CONSTRAINT fk_channels_owner FOREIGN KEY (owner_user_id) REFERENCES users (id),
    CONSTRAINT chk_channels_slug CHECK (CHAR_LENGTH(slug) BETWEEN 3 AND 48
        AND REGEXP_LIKE(slug, '^[a-z0-9]+(-[a-z0-9]+)*$', 'c')),
    CONSTRAINT chk_channels_display_name CHECK (CHAR_LENGTH(display_name) BETWEEN 1 AND 80),
    CONSTRAINT chk_channels_legacy CHECK (owner_user_id IS NOT NULL OR slug = 'legacy-room')
) {TABLE_OPTIONS}"""

# 單房間（舊程式或 MULTIROOM_ENABLED=0）寫入的聊天自動歸 legacy（id 1）；legacy 頻道要先建立。
MESSAGES_SQL = """ALTER TABLE messages
    ADD COLUMN channel_id BIGINT UNSIGNED NOT NULL DEFAULT 1,
    ADD INDEX idx_messages_channel (channel_id, id),
    ADD CONSTRAINT fk_messages_channel FOREIGN KEY (channel_id) REFERENCES channels (id)"""

# 可為 NULL：換回舊版程式時仍能送禮、開投票；NULL 由 --reconcile 補（docs/MULTIROOM-MYSQL.md 6.2）。
GIFTS_SQL = """ALTER TABLE gift_transactions
    ADD COLUMN channel_id BIGINT UNSIGNED NULL,
    ADD INDEX idx_gift_transactions_channel (channel_id, id),
    ADD INDEX idx_gift_transactions_channel_receiver (channel_id, receiver_id),
    ADD CONSTRAINT fk_gift_transactions_channel_owner
        FOREIGN KEY (channel_id, receiver_id) REFERENCES channels (id, owner_user_id)"""

POLLS_SQL = """ALTER TABLE polls
    ADD COLUMN channel_id BIGINT UNSIGNED NULL,
    ADD INDEX idx_polls_channel (channel_id, id),
    ADD INDEX idx_polls_channel_host (channel_id, host_user_id),
    ADD CONSTRAINT fk_polls_channel_owner
        FOREIGN KEY (channel_id, host_user_id) REFERENCES channels (id, owner_user_id)"""

POLLS_UNIQUE_SQL = "ALTER TABLE polls ADD CONSTRAINT uq_polls_id_channel UNIQUE (id, channel_id)"

ACTIVE_POLLS_SQL = f"""CREATE TABLE channel_active_polls (
    channel_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
    poll_id BIGINT UNSIGNED NOT NULL,
    CONSTRAINT uq_channel_active_polls_poll UNIQUE (poll_id),
    INDEX idx_channel_active_polls_poll_channel (poll_id, channel_id),
    CONSTRAINT fk_channel_active_polls_channel FOREIGN KEY (channel_id) REFERENCES channels (id),
    CONSTRAINT fk_channel_active_polls_poll FOREIGN KEY (poll_id, channel_id) REFERENCES polls (id, channel_id)
) {TABLE_OPTIONS}"""

PROFILES_SQL = f"""CREATE TABLE channel_profiles (
    channel_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
    stream_title VARCHAR(40) NOT NULL DEFAULT '',
    stream_description VARCHAR(2000) NOT NULL DEFAULT '',
    category VARCHAR(20) {ASCII} NOT NULL DEFAULT 'just-chatting',
    tags VARCHAR(1024) NOT NULL DEFAULT '[]',
    avatar MEDIUMBLOB NULL,
    avatar_mime VARCHAR(20) {ASCII} NULL,
    cover MEDIUMBLOB NULL,
    cover_mime VARCHAR(20) {ASCII} NULL,
    CONSTRAINT fk_channel_profiles_channel FOREIGN KEY (channel_id) REFERENCES channels (id),
    CONSTRAINT chk_channel_profiles_category CHECK (category IN
        ('just-chatting', 'gaming', 'music', 'education', 'technology', 'other')),
    CONSTRAINT chk_channel_profiles_avatar CHECK ((avatar IS NULL AND avatar_mime IS NULL)
        OR (avatar IS NOT NULL AND LENGTH(avatar) BETWEEN 1 AND 262144
            AND avatar_mime IS NOT NULL AND avatar_mime = 'image/jpeg')),
    CONSTRAINT chk_channel_profiles_cover CHECK ((cover IS NULL AND cover_mime IS NULL)
        OR (cover IS NOT NULL AND LENGTH(cover) BETWEEN 1 AND 262144
            AND cover_mime IS NOT NULL AND cover_mime = 'image/jpeg'))
) {TABLE_OPTIONS}"""
# CHECK 只有結果是 FALSE 才擋下，結果是 NULL（未知）會放行：每個比較都先排除 NULL，
# 讓「有圖片沒有 MIME」「沒有圖片卻有 MIME」都得到 FALSE（對應 SQLite 版的 typeof／IS NOT NULL）。

FOLLOWS_SQL = f"""CREATE TABLE channel_follows (
    user_id BIGINT UNSIGNED NOT NULL,
    channel_id BIGINT UNSIGNED NOT NULL,
    created_at VARCHAR(40) NOT NULL,
    PRIMARY KEY (user_id, channel_id),
    INDEX idx_channel_follows_channel (channel_id, user_id),
    CONSTRAINT fk_channel_follows_user FOREIGN KEY (user_id) REFERENCES users (id),
    CONSTRAINT fk_channel_follows_channel FOREIGN KEY (channel_id) REFERENCES channels (id)
) {TABLE_OPTIONS}"""

# 資料步驟（參數由程式填入；帳號名稱、slug 不印出）。
CHANNEL_ROWS_SQL = """INSERT INTO channels (id, owner_user_id, slug, display_name, created_at)
    VALUES (1, NULL, 'legacy-room', %s, %s);  -- legacy 頻道（只在不存在時）
INSERT INTO channels (owner_user_id, slug, display_name, created_at)
    VALUES (%s, %s, %s, %s);  -- 每個還沒有頻道的帳號一列：--slug 指定的網址或隨機 ch- 代號"""
GIFT_ROWS_SQL = ("UPDATE gift_transactions AS g JOIN channels AS c ON c.owner_user_id = g.receiver_id "
                 "SET g.channel_id = c.id WHERE g.channel_id IS NULL")
POLL_ROWS_SQL = ("UPDATE polls AS p JOIN channels AS c ON c.owner_user_id = p.host_user_id "
                 "SET p.channel_id = c.id WHERE p.channel_id IS NULL")
ACTIVE_ROWS_SQL = ("INSERT INTO channel_active_polls (channel_id, poll_id) "
                   "SELECT p.channel_id, p.id FROM polls AS p LEFT JOIN channel_active_polls AS a ON a.poll_id = p.id "
                   "WHERE p.closed_at IS NULL AND p.channel_id IS NOT NULL AND a.poll_id IS NULL")
RECONCILE_SQL = "\n".join((CHANNEL_ROWS_SQL.split("\n", 2)[2], GIFT_ROWS_SQL, POLL_ROWS_SQL))


def _column(column_type, *, nullable=False, default=None, collation=None, extra=""):
    """INFORMATION_SCHEMA.COLUMNS 預期的值：(COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLLATION_NAME, EXTRA)。"""
    return (column_type, "YES" if nullable else "NO", default, collation, extra)


BIGINT = _column("bigint unsigned")
TABLE_SPECS = {
    LEDGER: {
        "columns": {"step": _column("varchar(64)", collation=ASCII_BIN),
                    "version": _column("varchar(16)", collation=ASCII_BIN),
                    "checksum": _column("char(64)", collation=ASCII_BIN),
                    "plan": _column("char(64)", collation=ASCII_BIN),
                    "applied_at": _column("varchar(40)", collation=UNICODE)},
        "indexes": {"PRIMARY": (True, ("step",))},
        "foreign_keys": {},
        "checks": (),
    },
    "channels": {
        "columns": {"id": _column("bigint unsigned", extra="auto_increment"),
                    "owner_user_id": _column("bigint unsigned", nullable=True),
                    "slug": _column("varchar(48)", collation=ASCII_BIN),
                    "display_name": _column("varchar(80)", collation=UNICODE),
                    "description": _column("varchar(2000)", default="", collation=UNICODE),
                    "created_at": _column("varchar(40)", collation=UNICODE)},
        "indexes": {"PRIMARY": (True, ("id",)), "uq_channels_owner": (True, ("owner_user_id",)),
                    "uq_channels_slug": (True, ("slug",)), "uq_channels_id_owner": (True, ("id", "owner_user_id"))},
        "foreign_keys": {"fk_channels_owner": (("owner_user_id",), "users", ("id",))},
        "checks": ("chk_channels_display_name", "chk_channels_legacy", "chk_channels_slug"),
    },
    "channel_active_polls": {
        "columns": {"channel_id": BIGINT, "poll_id": BIGINT},
        "indexes": {"PRIMARY": (True, ("channel_id",)), "uq_channel_active_polls_poll": (True, ("poll_id",)),
                    "idx_channel_active_polls_poll_channel": (False, ("poll_id", "channel_id"))},
        "foreign_keys": {"fk_channel_active_polls_channel": (("channel_id",), "channels", ("id",)),
                         "fk_channel_active_polls_poll": (("poll_id", "channel_id"), "polls", ("id", "channel_id"))},
        "checks": (),
    },
    "channel_profiles": {
        "columns": {"channel_id": BIGINT,
                    "stream_title": _column("varchar(40)", default="", collation=UNICODE),
                    "stream_description": _column("varchar(2000)", default="", collation=UNICODE),
                    "category": _column("varchar(20)", default="just-chatting", collation=ASCII_BIN),
                    "tags": _column("varchar(1024)", default="[]", collation=UNICODE),
                    "avatar": _column("mediumblob", nullable=True),
                    "avatar_mime": _column("varchar(20)", nullable=True, collation=ASCII_BIN),
                    "cover": _column("mediumblob", nullable=True),
                    "cover_mime": _column("varchar(20)", nullable=True, collation=ASCII_BIN)},
        "indexes": {"PRIMARY": (True, ("channel_id",))},
        "foreign_keys": {"fk_channel_profiles_channel": (("channel_id",), "channels", ("id",))},
        "checks": ("chk_channel_profiles_avatar", "chk_channel_profiles_category", "chk_channel_profiles_cover"),
    },
    "channel_follows": {
        "columns": {"user_id": BIGINT, "channel_id": BIGINT,
                    "created_at": _column("varchar(40)", collation=UNICODE)},
        "indexes": {"PRIMARY": (True, ("user_id", "channel_id")),
                    "idx_channel_follows_channel": (False, ("channel_id", "user_id"))},
        "foreign_keys": {"fk_channel_follows_user": (("user_id",), "users", ("id",)),
                         "fk_channel_follows_channel": (("channel_id",), "channels", ("id",))},
        "checks": (),
    },
}
# 既有表上新增的欄位、索引與外鍵；表上其他既有物件不在這次的範圍。
ALTER_SPECS = {
    "messages": {"table": "messages", "columns": {"channel_id": _column("bigint unsigned", default="1")},
                 "indexes": {"idx_messages_channel": (False, ("channel_id", "id"))},
                 "foreign_keys": {"fk_messages_channel": (("channel_id",), "channels", ("id",))}},
    "gift_transactions": {
        "table": "gift_transactions", "columns": {"channel_id": _column("bigint unsigned", nullable=True)},
        "indexes": {"idx_gift_transactions_channel": (False, ("channel_id", "id")),
                    "idx_gift_transactions_channel_receiver": (False, ("channel_id", "receiver_id"))},
        "foreign_keys": {"fk_gift_transactions_channel_owner":
                         (("channel_id", "receiver_id"), "channels", ("id", "owner_user_id"))}},
    "polls": {
        "table": "polls", "columns": {"channel_id": _column("bigint unsigned", nullable=True)},
        "indexes": {"idx_polls_channel": (False, ("channel_id", "id")),
                    "idx_polls_channel_host": (False, ("channel_id", "host_user_id"))},
        "foreign_keys": {"fk_polls_channel_owner": (("channel_id", "host_user_id"), "channels", ("id", "owner_user_id"))}},
    "polls_unique": {"table": "polls", "columns": {}, "indexes": {"uq_polls_id_channel": (True, ("id", "channel_id"))},
                     "foreign_keys": {}},
}


def _digest_text(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class Step:
    name: str
    version: str
    kind: str        # ddl：一句 DDL；data：資料（與帳本同一交易）；verify：核對整個版本
    sql: str         # 校驗與 --dry-run 顯示用的全文
    target: str = ""  # ddl 步驟核對的物件：TABLE_SPECS 的表名或 ALTER_SPECS 的鍵

    @property
    def checksum(self):
        # 只比較內容，不受縮排與換行影響。
        return _digest_text(" ".join(self.sql.split()))


def _spec_text(version):
    """verify 步驟的校驗內容：這個版本所有物件的預期結構；規格改變時校驗跟著改變。"""
    names = [step.target for step in _DDL_STEPS if step.version == version]
    return json.dumps({name: TABLE_SPECS.get(name) or ALTER_SPECS[name] for name in names},
                      ensure_ascii=True, sort_keys=True)


_DDL_STEPS = (
    Step("channels_v1.ledger", "channels_v1", "ddl", LEDGER_SQL, LEDGER),
    Step("channels_v1.channels", "channels_v1", "ddl", CHANNELS_SQL, "channels"),
    Step("channels_v1.messages", "channels_v1", "ddl", MESSAGES_SQL, "messages"),
    Step("channels_v1.gift_transactions", "channels_v1", "ddl", GIFTS_SQL, "gift_transactions"),
    Step("channels_v1.polls", "channels_v1", "ddl", POLLS_SQL, "polls"),
    Step("rooms_v1.polls_unique", "rooms_v1", "ddl", POLLS_UNIQUE_SQL, "polls_unique"),
    Step("rooms_v1.channel_active_polls", "rooms_v1", "ddl", ACTIVE_POLLS_SQL, "channel_active_polls"),
    Step("pages_v1.channel_profiles", "pages_v1", "ddl", PROFILES_SQL, "channel_profiles"),
    Step("pages_v1.channel_follows", "pages_v1", "ddl", FOLLOWS_SQL, "channel_follows"),
)
_BY_NAME = {step.name: step for step in _DDL_STEPS}
# 執行順序（docs/MULTIROOM-MYSQL.md 5.2）。legacy 頻道要在 messages 加外鍵之前建立。
STEPS = (
    _BY_NAME["channels_v1.ledger"],
    _BY_NAME["channels_v1.channels"],
    Step("channels_v1.channel_rows", "channels_v1", "data", CHANNEL_ROWS_SQL),
    _BY_NAME["channels_v1.messages"],
    _BY_NAME["channels_v1.gift_transactions"],
    Step("channels_v1.gift_rows", "channels_v1", "data", GIFT_ROWS_SQL),
    _BY_NAME["channels_v1.polls"],
    Step("channels_v1.poll_rows", "channels_v1", "data", POLL_ROWS_SQL),
    Step("channels_v1", "channels_v1", "verify", _spec_text("channels_v1")),
    _BY_NAME["rooms_v1.polls_unique"],
    _BY_NAME["rooms_v1.channel_active_polls"],
    Step("rooms_v1.active_poll_rows", "rooms_v1", "data", ACTIVE_ROWS_SQL),
    Step("rooms_v1", "rooms_v1", "verify", _spec_text("rooms_v1")),
    _BY_NAME["pages_v1.channel_profiles"],
    _BY_NAME["pages_v1.channel_follows"],
    Step("pages_v1", "pages_v1", "verify", _spec_text("pages_v1")),
)


def steps_through(version):
    if version not in VERSIONS:
        raise MigrationError("未知的遷移版本。")
    allowed = VERSIONS[:VERSIONS.index(version) + 1]
    return [step for step in STEPS if step.version in allowed]


def _text(value):
    return value.decode("utf-8") if isinstance(value, (bytes, bytearray)) else value


def _quote(name):
    # 表名與欄名只取自 INFORMATION_SCHEMA，不接受使用者輸入。
    return "`" + str(name).replace("`", "``") + "`"


def _facts(cursor):
    """目前資料庫的結構事實（表、欄位、索引、外鍵、CHECK）；只讀 INFORMATION_SCHEMA。"""
    cursor.execute("SELECT TABLE_NAME AS name, ENGINE AS engine, TABLE_COLLATION AS collation "
                   "FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'")
    tables = {_text(row["name"]): (_text(row["engine"]), _text(row["collation"])) for row in cursor.fetchall()}
    cursor.execute("SELECT TABLE_NAME AS t, COLUMN_NAME AS c, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, "
                   "COLUMN_DEFAULT AS dflt, COLLATION_NAME AS coll, EXTRA AS extra "
                   "FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() "
                   "ORDER BY TABLE_NAME, ORDINAL_POSITION")
    columns = {}
    for row in cursor.fetchall():
        columns.setdefault(_text(row["t"]), {})[_text(row["c"])] = (
            _text(row["type"]), _text(row["nullable"]), _text(row["dflt"]), _text(row["coll"]), _text(row["extra"]))
    cursor.execute("SELECT TABLE_NAME AS t, INDEX_NAME AS i, NON_UNIQUE AS nu, COLUMN_NAME AS c "
                   "FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = DATABASE() "
                   "ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX")
    indexes = {}
    for row in cursor.fetchall():
        entry = indexes.setdefault(_text(row["t"]), {}).setdefault(_text(row["i"]), [not int(row["nu"]), []])
        entry[1].append(_text(row["c"]))
    indexes = {table: {name: (unique, tuple(names)) for name, (unique, names) in items.items()}
               for table, items in indexes.items()}
    cursor.execute("SELECT TABLE_NAME AS t, CONSTRAINT_NAME AS name, COLUMN_NAME AS c, "
                   "REFERENCED_TABLE_NAME AS rt, REFERENCED_COLUMN_NAME AS rc "
                   "FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() "
                   "AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION")
    foreign = {}
    for row in cursor.fetchall():
        entry = foreign.setdefault(_text(row["t"]), {}).setdefault(_text(row["name"]), [[], _text(row["rt"]), []])
        entry[0].append(_text(row["c"]))
        entry[2].append(_text(row["rc"]))
    foreign = {table: {name: (tuple(cols), ref, tuple(refs)) for name, (cols, ref, refs) in items.items()}
               for table, items in foreign.items()}
    cursor.execute("SELECT TABLE_NAME AS t, CONSTRAINT_NAME AS name FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS "
                   "WHERE TABLE_SCHEMA = DATABASE() AND CONSTRAINT_TYPE = 'CHECK'")
    checks = {}
    for row in cursor.fetchall():
        checks.setdefault(_text(row["t"]), set()).add(_text(row["name"]))
    return {"tables": tables, "columns": columns, "indexes": indexes, "foreign_keys": foreign, "checks": checks}


def _table_state(facts, table):
    """absent：沒有這張表；present：和規格完全相同；conflict：存在但不同（不猜測、不覆蓋）。"""
    if table not in facts["tables"]:
        return "absent"
    spec = TABLE_SPECS[table]
    same = (facts["tables"][table] == ("InnoDB", UNICODE)
            and facts["columns"].get(table, {}) == spec["columns"]
            and facts["indexes"].get(table, {}) == spec["indexes"]
            and facts["foreign_keys"].get(table, {}) == spec["foreign_keys"]
            and facts["checks"].get(table, set()) == set(spec["checks"]))
    return "present" if same else "conflict"


def _alter_state(facts, key):
    spec = ALTER_SPECS[key]
    table = spec["table"]
    parts = ([(facts["columns"].get(table, {}).get(name), value) for name, value in spec["columns"].items()]
             + [(facts["indexes"].get(table, {}).get(name), value) for name, value in spec["indexes"].items()]
             + [(facts["foreign_keys"].get(table, {}).get(name), value) for name, value in spec["foreign_keys"].items()])
    if all(actual is None for actual, _ in parts):
        return "absent"
    if all(actual == expected for actual, expected in parts):
        return "present"
    return "conflict"


def _object_state(step, facts):
    return _table_state(facts, step.target) if step.target in TABLE_SPECS else _alter_state(facts, step.target)


def _ledger(cursor, facts):
    if LEDGER not in facts["tables"]:
        return {}
    cursor.execute(f"SELECT step, version, checksum, plan, applied_at FROM {LEDGER}")
    return {_text(row["step"]): {key: _text(value) for key, value in row.items()} for row in cursor.fetchall()}


def _step_state(step, facts, ledger):
    """done／pending／adopt（物件已建立但帳本沒有紀錄，例如 DDL 後中斷）／conflict／changed（工具改過）。"""
    row = ledger.get(step.name)
    if step.kind == "ddl":
        objects = _object_state(step, facts)
        if row is not None:
            if row["checksum"] != step.checksum:
                return "changed"
            return "done" if objects == "present" else "conflict"
        return {"absent": "pending", "present": "adopt", "conflict": "conflict"}[objects]
    if row is not None:
        return "done" if row["checksum"] == step.checksum else "changed"
    return "pending"


def _version_state(states, version):
    values = [states[step.name] for step in STEPS if step.version == version]
    if all(value == "done" for value in values):
        return "ready"
    if all(value == "pending" for value in values):
        return "absent"
    if any(value in ("conflict", "changed") for value in values):
        return "conflict"
    return "partial"


def _count(cursor, sql, parameters=()):
    cursor.execute(sql, parameters)
    return int(cursor.fetchone()["n"])


def _integrity(cursor, facts):
    """多房間需要的資料條件；只算筆數，不讀內容。"""
    result = {}
    # 結構不符的 channels（例如人工建立的同名表）不查欄位：狀態已是 conflict，交給人工處理。
    if _table_state(facts, "channels") == "present":
        result["users_without_channel"] = _count(
            cursor, "SELECT COUNT(*) AS n FROM users AS u LEFT JOIN channels AS c ON c.owner_user_id = u.id "
            "WHERE c.id IS NULL")
        cursor.execute("SELECT id, owner_user_id, slug FROM channels WHERE id = 1 OR owner_user_id IS NULL")
        rows = [(int(row["id"]), row["owner_user_id"], _text(row["slug"])) for row in cursor.fetchall()]
        result["legacy_channel"] = "ok" if rows == [(1, None, LEGACY_SLUG)] else ("missing" if not rows else "invalid")
    for table in ("gift_transactions", "polls"):
        if "channel_id" in facts["columns"].get(table, {}):
            result[table + "_without_channel"] = _count(
                cursor, f"SELECT COUNT(*) AS n FROM {table} WHERE channel_id IS NULL")
    return result


def _integrity_problems(integrity):
    return [key for key, value in integrity.items() if (key == "legacy_channel" and value != "ok")
            or (key != "legacy_channel" and value)]


def _encode(value):
    if isinstance(value, (bytes, bytearray)):
        return {"hex": bytes(value).hex()}
    if isinstance(value, Decimal):
        return {"decimal": str(value)}
    if isinstance(value, (date, datetime)):
        return {"date": value.isoformat()}
    return value


def _rows_digest(cursor, facts, table, columns):
    """依主鍵排序的逐列摘要；只回傳 SHA-256，不輸出內容。"""
    primary = facts["indexes"].get(table, {}).get("PRIMARY", (True, tuple(columns)))[1]
    selected = ", ".join(map(_quote, columns))
    cursor.execute(f"SELECT {selected} FROM {_quote(table)} ORDER BY {', '.join(map(_quote, primary))}")
    digest = hashlib.sha256()
    for row in cursor.fetchall():
        encoded = json.dumps([_encode(row[name]) for name in columns], ensure_ascii=True,
                             separators=(",", ":")).encode()
        digest.update(str(len(encoded)).encode() + b":" + encoded)
    return digest.hexdigest()


def _auto_increments(cursor):
    cursor.execute("SELECT TABLE_NAME AS t, AUTO_INCREMENT AS ai FROM INFORMATION_SCHEMA.TABLES "
                   "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'")
    return {_text(row["t"]): (int(row["ai"]) if row["ai"] is not None else None) for row in cursor.fetchall()}


def _plan(cursor, facts):
    """計畫摘要：結構、所有資料列、AUTO_INCREMENT；apply 前重算，有任何改變就拒絕。"""
    digest = hashlib.sha256()

    def add(value):
        encoded = json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":"),
                             default=lambda item: sorted(item) if isinstance(item, set) else str(item)).encode()
        digest.update(str(len(encoded)).encode() + b":" + encoded)

    add(facts)
    add(_auto_increments(cursor))
    for table in sorted(facts["tables"]):
        add([table, _rows_digest(cursor, facts, table, list(facts["columns"][table]))])
    return digest.hexdigest()


def _originals(cursor, facts, columns=None):
    """9 張基礎表的原有欄位摘要與 AUTO_INCREMENT；遷移前後必須相同（不改寫既有資料）。"""
    if columns is None:
        columns = {table: list(facts["columns"][table]) for table in sorted(BASE_TABLES) if table in facts["columns"]}
    increments = _auto_increments(cursor)
    return {"columns": columns, "auto_increment": {table: increments.get(table) for table in columns},
            "rows": {table: _rows_digest(cursor, facts, table, names) for table, names in columns.items()}}


def _base_problems(facts):
    return sorted(table for table, required in BASE_TABLES.items()
                  if table not in facts["tables"] or not required <= set(facts["columns"].get(table, {})))


def _privileges(connection, facts):
    """以「刪除 0 列」探測 DELETE 權限：沒有權限時 MySQL 直接拒絕（1142），有權限也不會刪到任何資料。"""
    result = {}
    with connection.cursor() as cursor:
        for table in DELETE_TABLES:
            if table not in facts["tables"]:
                result[table] = "table_missing"
                continue
            try:
                cursor.execute(f"DELETE FROM {table} WHERE FALSE")
                result[table] = "granted"
            except pymysql.MySQLError as error:
                if not (error.args and error.args[0] == 1142):
                    raise
                result[table] = "missing"
            finally:
                connection.rollback()
    return result


def _other_connections(connection, database):
    """同一個資料庫帳號、同一個資料庫的其他連線數（網站是否還在執行）。沒有 PROCESS 權限也看得到自己的連線。"""
    with connection.cursor() as cursor:
        cursor.execute("SELECT CURRENT_USER() AS account, CONNECTION_ID() AS id")
        me = cursor.fetchone()
        user = _text(me["account"]).rsplit("@", 1)[0]
        cursor.execute("SHOW PROCESSLIST")
        rows = cursor.fetchall()
    return sum(1 for row in rows if _text(row.get("User")) == user and _text(row.get("db")) == database
               and int(row.get("Id")) != int(me["id"]))


def _estimates(cursor, facts):
    """--dry-run 的預估影響（唯讀）。"""
    has_channels = _table_state(facts, "channels") == "present"
    result = {"legacy_channel_to_create": 0 if has_channels and _count(
        cursor, "SELECT COUNT(*) AS n FROM channels WHERE id = 1") else 1}
    result["channels_to_create"] = _count(
        cursor, "SELECT COUNT(*) AS n FROM users AS u LEFT JOIN channels AS c ON c.owner_user_id = u.id "
        "WHERE c.id IS NULL") if has_channels else _count(cursor, "SELECT COUNT(*) AS n FROM users")
    for table, key in (("gift_transactions", "gift_rows_to_fill"), ("polls", "poll_rows_to_fill")):
        if "channel_id" in facts["columns"].get(table, {}):
            result[key] = _count(cursor, f"SELECT COUNT(*) AS n FROM {table} WHERE channel_id IS NULL")
        else:
            result[key] = _count(cursor, f"SELECT COUNT(*) AS n FROM {table}")
    open_polls = "SELECT COUNT(*) AS n FROM polls AS p WHERE p.closed_at IS NULL"
    if _table_state(facts, "channel_active_polls") == "present":
        open_polls += " AND NOT EXISTS (SELECT 1 FROM channel_active_polls AS a WHERE a.poll_id = p.id)"
    result["open_polls_to_map"] = _count(cursor, open_polls)
    return result


def _status(report):
    if report["base_problems"]:
        return "incompatible"
    states = report["steps"].values()
    if any(state in ("conflict", "changed") for state in states):
        return "conflict"
    if not report["server"]["strict"]:
        return "not_strict"
    if any(state != "done" for state in states):
        return "migration_needed"
    if _integrity_problems(report["integrity"]):
        return "needs_reconcile"
    if any(value != "granted" for value in report["privileges"].values()):
        return "needs_grant"
    return "ready"


def _inspect(connection, *, plan=True, estimates=False):
    """一致快照內的唯讀檢查；只回傳狀態、筆數與摘要。"""
    with connection.cursor() as cursor:
        cursor.execute("SET SESSION information_schema_stats_expiry = 0")
        cursor.execute("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY")
        try:
            cursor.execute("SELECT VERSION() AS version, @@SESSION.sql_mode AS sql_mode, DATABASE() AS db")
            server = cursor.fetchone()
            facts = _facts(cursor)
            ledger = _ledger(cursor, facts)
            states = {step.name: _step_state(step, facts, ledger) for step in STEPS}
            counts = {table: _count(cursor, f"SELECT COUNT(*) AS n FROM {_quote(table)}")
                      for table in sorted(facts["tables"])}
            integrity = _integrity(cursor, facts)
            digest = _plan(cursor, facts) if plan else None
            estimate = _estimates(cursor, facts) if estimates else None
        finally:
            connection.rollback()
    modes = _text(server["sql_mode"]) or ""
    report = {
        "database": _text(server["db"]),
        "server": {"version": _text(server["version"]),
                   "strict": "STRICT_TRANS_TABLES" in modes or "STRICT_ALL_TABLES" in modes},
        "base_problems": _base_problems(facts),
        "steps": states,
        "versions": {version: _version_state(states, version) for version in VERSIONS},
        "pending_steps": [step.name for step in STEPS if states[step.name] != "done"],
        "counts": counts,
        "integrity": integrity,
        "privileges": _privileges(connection, facts),
        "plan": digest,
        "data_deleted": False,
    }
    if estimate is not None:
        report["estimates"] = estimate
    report["status"] = _status(report)
    return report, facts


def _connect(config):
    store = MySQLStore(config)
    return store, store.connect()


def check(config):
    """--check：唯讀。pending_steps 是 --confirm-steps 要填的清單。"""
    store, connection = _connect(config)
    try:
        report, _ = _inspect(connection)
        report["other_connections"] = _other_connections(connection, store.options["database"])
    finally:
        connection.close()
    return {"mode": "check", **report}


def _custom_slugs(cursor, pairs, facts):
    """--slug 帳號=網址：帳號以註冊相同的規則比對；網址用頻道網址的規則（含保留字）。回傳 {帳號 id: slug}。"""
    mapping, used = {}, set()
    for pair in pairs or ():
        account, separator, slug = str(pair).partition("=")
        if not separator:
            raise MigrationError("--slug 的格式是「帳號=網址」。")
        try:
            _, key = _normalize_username(account)
            canonical = canonicalize_slug(slug)
        except ValueError as error:
            raise MigrationError("--slug：" + str(error)) from None
        if canonical != slug:
            raise MigrationError("--slug 的網址請直接使用小寫英數與連字號。")
        cursor.execute("SELECT id FROM users WHERE username_key = %s", (key,))
        row = cursor.fetchone()
        if row is None:
            raise MigrationError("--slug 指定的帳號不存在。")
        user_id = int(row["id"])
        if user_id in mapping or canonical in used:
            raise MigrationError("--slug 有重複的帳號或網址。")
        mapping[user_id] = canonical
        used.add(canonical)
    if mapping and "channels" in facts["tables"]:
        for user_id, slug in mapping.items():
            cursor.execute("SELECT owner_user_id, slug FROM channels WHERE owner_user_id = %s OR slug = %s",
                           (user_id, slug))
            for row in cursor.fetchall():
                if row["owner_user_id"] != user_id or _text(row["slug"]) != slug:
                    raise MigrationError("--slug：這個帳號的頻道已經建立，或網址已被使用；頻道網址建立後不能更改。")
    return mapping


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _create_channels(cursor, custom, now, *, legacy):
    """legacy 頻道（id 1）與每個還沒有頻道的帳號；回傳建立的帳號頻道數。"""
    if legacy:
        cursor.execute("SELECT id, owner_user_id, slug FROM channels WHERE id = 1 OR slug = %s", (LEGACY_SLUG,))
        rows = cursor.fetchall()
        if not rows:
            cursor.execute("INSERT INTO channels (id, owner_user_id, slug, display_name, created_at) "
                           "VALUES (1, NULL, %s, %s, %s)", (LEGACY_SLUG, LEGACY_NAME, now))
        elif [(int(row["id"]), row["owner_user_id"], _text(row["slug"])) for row in rows] != [(1, None, LEGACY_SLUG)]:
            raise MigrationError("legacy 頻道和預期不同；請人工檢查。")
    cursor.execute("SELECT u.id, u.username, u.created_at FROM users AS u "
                   "LEFT JOIN channels AS c ON c.owner_user_id = u.id WHERE c.id IS NULL ORDER BY u.id")
    created = 0
    for user in cursor.fetchall():
        try:
            name = validate_display_name(_text(user["username"]))
        except ValueError:
            raise MigrationError("有帳號名稱不能當頻道名稱；未套用這一步，請人工檢查。") from None
        cursor.execute("INSERT INTO channels (owner_user_id, slug, display_name, created_at) VALUES (%s, %s, %s, %s)",
                       (user["id"], custom.get(int(user["id"])) or new_channel_slug(), name, _text(user["created_at"])))
        created += 1
    return created


def _channel_rows(cursor, custom, now):
    return {"channels_created": _create_channels(cursor, custom, now, legacy=True)}


def _gift_rows(cursor, custom, now):
    cursor.execute(GIFT_ROWS_SQL)
    return {"rows_filled": cursor.rowcount}


def _poll_rows(cursor, custom, now):
    cursor.execute(POLL_ROWS_SQL)
    return {"rows_filled": cursor.rowcount}


def _active_poll_rows(cursor, custom, now):
    cursor.execute(ACTIVE_ROWS_SQL)
    return {"rows_mapped": cursor.rowcount}


DATA_STEPS = {"channels_v1.channel_rows": _channel_rows, "channels_v1.gift_rows": _gift_rows,
              "channels_v1.poll_rows": _poll_rows, "rooms_v1.active_poll_rows": _active_poll_rows}


def _verify_version(cursor, version, facts):
    problems = [step.name for step in _DDL_STEPS if step.version == version and _object_state(step, facts) != "present"]
    if version == "channels_v1":
        problems += _integrity_problems(_integrity(cursor, facts))
    return problems


def _record(cursor, step, plan, now):
    cursor.execute(f"INSERT INTO {LEDGER} (step, version, checksum, plan, applied_at) VALUES (%s, %s, %s, %s, %s)",
                   (step.name, step.version, step.checksum, plan, now))


def _lock(connection):
    with connection.cursor() as cursor:
        cursor.execute("SELECT GET_LOCK(%s, 0) AS ok", (LOCK_NAME,))
        if cursor.fetchone()["ok"] != 1:
            raise MigrationError("另一個遷移正在執行；請等它結束後再重新 --check。")


def _require_ready_to_write(report, store, connection, plan, confirm_database):
    database = store.options["database"]
    if confirm_database != database:
        raise MigrationError("--confirm-database 和環境檔的資料庫不同；未變更。")
    if report["base_problems"]:
        raise MigrationError("缺少既有的基礎資料表或欄位；此工具只升級已運作的網站。")
    if report["status"] == "conflict":
        raise MigrationError("有物件已存在但結構和預期不同，或遷移紀錄和工具版本不同；請人工檢查，不會覆蓋。")
    if not report["server"]["strict"]:
        raise MigrationError("sql_mode 沒有 STRICT_TRANS_TABLES；長度限制會被截斷而不是拒絕，請先確認 MySQL 設定。")
    if _other_connections(connection, database):
        raise MigrationError("同一個資料庫帳號還有其他連線（網站可能還在執行）；請先停站，再重新 --check。")
    if report["plan"] != plan:
        raise MigrationError("計畫已過期：--check 之後資料或結構有變動。請重新 --check，核對後再套用。")


def apply(config, *, plan, confirm_steps, confirm_database, slugs=(), through="pages_v1", after_ddl=None):
    """依序套用還沒完成的步驟。confirm_steps 必須和 --check 的 pending_steps 完全相同（順序不拘）。

    after_ddl(step_name) 只給測試用：模擬在 DDL 完成、帳本寫入前中斷。
    """
    selected = steps_through(through)
    store, connection = _connect(config)
    try:
        _lock(connection)
        before, facts = _inspect(connection)
        _require_ready_to_write(before, store, connection, plan, confirm_database)
        pending = [step.name for step in selected if before["steps"][step.name] != "done"]
        confirmed = [name.strip() for name in (confirm_steps or "").split(",") if name.strip()] \
            if isinstance(confirm_steps, str) else list(confirm_steps or ())
        if sorted(set(confirmed)) != sorted(pending) or len(confirmed) != len(set(confirmed)):
            raise MigrationError("--confirm-steps 和這次要執行的步驟不同；未變更。要執行的步驟："
                                 + (",".join(pending) or "（無）"))
        now = _now()
        applied = []
        with connection.cursor() as cursor:
            custom = _custom_slugs(cursor, slugs, facts)
            connection.rollback()
            if pending:
                originals = _originals(cursor, facts)
                connection.rollback()
            for step in selected:
                connection.rollback()  # 結束前一個讀取交易，下面讀到的都是最新狀態
                current = _facts(cursor)
                state = _step_state(step, current, _ledger(cursor, current))
                if state == "done":
                    continue
                if state in ("conflict", "changed"):
                    raise MigrationError(f"步驟 {step.name} 的結構或紀錄和預期不同；已停止，請人工檢查。")
                try:
                    if step.kind == "ddl":
                        if state == "pending":
                            cursor.execute(step.sql)  # DDL 會隱式 commit
                            if after_ddl is not None:
                                after_ddl(step.name)
                        if _object_state(step, _facts(cursor)) != "present":
                            raise MigrationError(f"步驟 {step.name} 執行後的結構和預期不同；已停止，請人工檢查。")
                        detail = {"result": "created" if state == "pending" else "adopted"}
                    elif step.kind == "data":
                        detail = DATA_STEPS[step.name](cursor, custom, now)
                    else:
                        problems = _verify_version(cursor, step.version, _facts(cursor))
                        if problems:
                            raise MigrationError(f"{step.version} 核對未通過：" + ", ".join(problems))
                        detail = {"result": "verified"}
                    _record(cursor, step, plan, now)
                    connection.commit()
                except BaseException:
                    connection.rollback()
                    raise
                applied.append({"step": step.name, **detail})
            if pending:
                connection.rollback()
                after_originals = _originals(cursor, _facts(cursor), originals["columns"])
                if after_originals != originals:
                    raise MigrationError("原有欄位、資料或流水號在遷移後不同；請保留備份並人工檢查。")
        after, _ = _inspect(connection, plan=False)
    finally:
        connection.close()
    return {"mode": "apply", "database": store.options["database"], "applied": applied,
            "custom_slugs": sorted(custom.values()), "original_data_unchanged": True,
            "status": after["status"], "versions": after["versions"], "integrity": after["integrity"],
            "privileges": after["privileges"], "counts": after["counts"], "data_deleted": False}


def reconcile(config, *, plan, confirm_database):
    """舊版程式寫入的資料補上頻道：沒有頻道的帳號、channel_id 是 NULL 的禮物與投票。只做 DML、單一交易。"""
    store, connection = _connect(config)
    try:
        _lock(connection)
        before, facts = _inspect(connection)
        if before["versions"]["channels_v1"] != "ready":
            raise MigrationError("channels_v1 還沒完成；請先 --apply。")
        _require_ready_to_write(before, store, connection, plan, confirm_database)
        now = _now()
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ")
        step = Step("reconcile." + stamp, "reconcile", "data", RECONCILE_SQL)
        with connection.cursor() as cursor:
            connection.rollback()
            try:
                created = _create_channels(cursor, {}, now, legacy=False)
                gifts = _gift_rows(cursor, {}, now)["rows_filled"]
                polls = _poll_rows(cursor, {}, now)["rows_filled"]
                _record(cursor, step, plan, now)
                connection.commit()
            except BaseException:
                connection.rollback()
                raise
        after, _ = _inspect(connection, plan=False)
    finally:
        connection.close()
    return {"mode": "reconcile", "database": store.options["database"], "step": step.name,
            "channels_created": created, "gift_rows_filled": gifts, "poll_rows_filled": polls,
            "status": after["status"], "integrity": after["integrity"], "data_deleted": False}


def dry_run(config, *, slugs=(), through="pages_v1"):
    """--dry-run：不寫入。MySQL 的 DDL 不能回滾，實際執行一遍由 CI 與演練負責（docs/MULTIROOM-MYSQL.md 5.1）。"""
    selected = steps_through(through)
    store, connection = _connect(config)
    try:
        report, facts = _inspect(connection, estimates=True)
        report["other_connections"] = _other_connections(connection, store.options["database"])
        with connection.cursor() as cursor:
            custom = _custom_slugs(cursor, slugs, facts)
            connection.rollback()
    finally:
        connection.close()
    names = {step.name for step in selected}
    report["sql"] = [{"step": step.name, "version": step.version, "kind": step.kind, "checksum": step.checksum,
                      "sql": step.sql if step.kind != "verify" else "（核對這個版本的結構與資料，不改變任何東西）"}
                     for step in STEPS if step.name in names and report["steps"][step.name] != "done"]
    report["custom_slugs"] = sorted(custom.values())
    return {"mode": "dry-run", **report}


def startup_readiness(config):
    """網站以多房間模式啟動前的唯讀檢查；不通過就丟 MigrationError（訊息不含資料）。回傳 pages_v1 是否完成。"""
    _, connection = _connect(config)
    try:
        report, _ = _inspect(connection, plan=False)
    finally:
        connection.close()
    versions = report["versions"]
    if report["base_problems"]:
        raise MigrationError("既有資料表結構不相容。")
    if versions["channels_v1"] != "ready" or versions["rooms_v1"] != "ready":
        raise MigrationError("請先以 python -m deploy.migrate_multiroom 完成 channels_v1 與 rooms_v1；啟動不會自動遷移。")
    if versions["pages_v1"] not in ("ready", "absent"):
        raise MigrationError("pages_v1 只完成一部分或結構不符；請先以 deploy.migrate_multiroom 檢查，啟動不會自動遷移。")
    if not report["server"]["strict"]:
        raise MigrationError("sql_mode 沒有 STRICT_TRANS_TABLES。")
    if _integrity_problems(report["integrity"]):
        raise MigrationError("有資料還沒有頻道（例如換回舊版程式期間的寫入）；請停站後執行 deploy.migrate_multiroom --reconcile。")
    required = [table for table, version in DELETE_TABLES.items() if versions[version] == "ready"]
    if any(report["privileges"][table] != "granted" for table in required):
        raise MigrationError("app 帳號缺少 " + "、".join(required) + " 的 DELETE 權限；請依 DEPLOY.md 由 root 授權。")
    return versions["pages_v1"] == "ready"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--env-file", required=True, help="MySQL 私有環境檔；不接受命令列密碼")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="預設模式：唯讀檢查")
    mode.add_argument("--dry-run", action="store_true", help="唯讀：再列出每一步的 SQL 與預估筆數")
    mode.add_argument("--apply", action="store_true", help="依序套用還沒完成的步驟")
    mode.add_argument("--reconcile", action="store_true", help="只補資料：沒有頻道的帳號、channel_id 是 NULL 的禮物與投票")
    parser.add_argument("--plan", help="--check 輸出的 plan；資料或結構改變就拒絕")
    parser.add_argument("--confirm-steps", metavar="STEP,STEP", help="--check 輸出的 pending_steps，以逗號連接")
    parser.add_argument("--confirm-database", metavar="DATABASE", help="必須和環境檔的 MYSQL_DATABASE 相同")
    parser.add_argument("--slug", action="append", default=[], metavar="帳號=網址",
                        help="替指定帳號設定好記的頻道網址；只在建立頻道那一步有效，可以重複")
    args = parser.parse_args(argv)
    if args.apply and (args.plan is None or args.confirm_steps is None or args.confirm_database is None):
        parser.error("--apply 需要 --plan、--confirm-steps 與 --confirm-database。")
    if args.reconcile and (args.plan is None or args.confirm_database is None):
        parser.error("--reconcile 需要 --plan 與 --confirm-database。")
    if not (args.apply or args.reconcile) and (args.plan or args.confirm_steps or args.confirm_database):
        parser.error("--plan、--confirm-steps、--confirm-database 只用於 --apply 或 --reconcile。")
    if args.slug and not (args.apply or args.dry_run):
        parser.error("--slug 只用於 --dry-run 或 --apply。")
    try:
        config = load_mysql_settings(args.env_file)
        if args.apply:
            report = apply(config, plan=args.plan, confirm_steps=args.confirm_steps,
                           confirm_database=args.confirm_database, slugs=args.slug)
        elif args.reconcile:
            report = reconcile(config, plan=args.plan, confirm_database=args.confirm_database)
        elif args.dry_run:
            report = dry_run(config, slugs=args.slug)
        else:
            report = check(config)
        print(json.dumps(report, ensure_ascii=False, sort_keys=True))
        return 0
    except MigrationError as error:
        print(json.dumps({"mode": "refused", "error": str(error)}, ensure_ascii=False))
        return 1
    except pymysql.MySQLError as error:
        # 只顯示 MySQL 錯誤代碼，不輸出訊息全文（可能含連線資訊）。DDL 已完成的步驟會在重跑時補記帳本。
        code = error.args[0] if error.args and isinstance(error.args[0], int) else None
        print(json.dumps({"mode": "refused", "mysql_error": code,
                          "error": "MySQL 回報錯誤；這一步沒有記錄完成。請重新 --check 後再處理。"}, ensure_ascii=False))
        return 1
    except (StorageError, OSError, ValueError):
        print(json.dumps({"mode": "refused", "error": "檢查或遷移未完成；請檢查環境檔、權限與 MySQL 服務。"},
                         ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
