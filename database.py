"""SQLite／MySQL 的共用帳號、登入工作階段、聊天與禮物點數儲存介面。"""

from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
import sqlite3
import time

import pymysql

from channel_identity import new_channel_slug, validate_display_name
from interaction_store import InteractionStoreMixin, REMOVED_MESSAGE
from channel_store import ChannelStoreMixin
from channel_catalog import CatalogStoreMixin
# StorageError 定義在 storage_errors.py；這裡重新匯出，既有的 from database import StorageError 照常可用。
from storage_errors import StorageConflict, StorageError, retry_conflicts


HISTORY_LIMIT = 50
# 新帳號與既有帳號的 Demo 點數；與 schema.sql／schema.mysql.sql 的 DEFAULT 一致（測試會檢查）。
STARTING_POINTS = 1000
LEADERBOARD_LIMIT = 5
# 舊 users 補欄位：ADD COLUMN 的 DEFAULT 直接套用到既有列，不另外執行 UPDATE。
SQLITE_ADD_POINTS = (
    "ALTER TABLE users ADD COLUMN points INTEGER NOT NULL DEFAULT 1000 CHECK (points >= 0)"
)
MYSQL_ADD_POINTS = (
    "ALTER TABLE users ADD COLUMN points INT NOT NULL DEFAULT 1000, "
    "ADD CONSTRAINT chk_users_points CHECK (points >= 0)"
)
# 每日免費領點的點數（台灣時間每天一次）；每筆紀錄另存 amount，日後調整也能對帳。
DAILY_CLAIM_POINTS = 500
# 斗內留言上限（Unicode code point），與 schema 的 CHECK 一致（測試會檢查）。
GIFT_MESSAGE_MAX_LENGTH = 50
# 舊 gift_transactions 補留言欄位：可為 NULL，舊紀錄維持 NULL，不寫入任何既有列。
SQLITE_ADD_GIFT_MESSAGE = (
    "ALTER TABLE gift_transactions ADD COLUMN message TEXT "
    "CHECK (message IS NULL OR length(message) BETWEEN 1 AND 50)"
)
MYSQL_ADD_GIFT_MESSAGE = (
    "ALTER TABLE gift_transactions ADD COLUMN message VARCHAR(50) NULL, "
    "ADD CONSTRAINT chk_gift_transactions_message "
    "CHECK (message IS NULL OR CHAR_LENGTH(message) BETWEEN 1 AND 50)"
)


class DuplicateUsername(ValueError):
    """帳號正規化後與既有使用者重複。"""


class GiftError(ValueError):
    """送禮被拒絕（點數不足、送給自己）；整筆交易已回滾，balance 為目前餘額。"""

    def __init__(self, code, message, balance=None):
        super().__init__(message)
        self.code = code
        self.balance = balance


class PointsClaimError(GiftError):
    """每日領點被拒絕（今天已領過）；整筆交易已回滾，balance 為目前餘額。"""


def _timestamp():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _statements(path):
    """逐句執行，避免 executescript 在 SQLite 遷移途中自行 commit。"""
    statement = ""
    for line in Path(path).read_text(encoding="utf-8").splitlines(keepends=True):
        statement += line
        if sqlite3.complete_statement(statement):
            yield statement
            statement = ""
    if statement.strip() and not all(
        not line.strip() or line.lstrip().startswith("--") for line in statement.splitlines()
    ):
        raise StorageError("資料庫結構檔案包含不完整的 SQL。")


class DatabaseStore(ChannelStoreMixin, InteractionStoreMixin, CatalogStoreMixin):
    """每次操作獨立連線，不在 Flask 執行緒間共用連線。"""

    placeholder = "?"
    # SQLite 的 BEGIN IMMEDIATE 已鎖住整個資料庫寫入；MySQL 需要逐列鎖。
    row_lock = ""
    errors = (sqlite3.Error,)
    # 多房間的 MySQL 不建 trigger（docs/MULTIROOM-MYSQL.md 3.4）：channels_v1 完成後由程式建立新帳號的頻道，
    # 並替沒帶頻道的禮物、投票補上收禮者／主播的頻道。SQLite 由 channel_migration 的 trigger 處理，維持 False。
    provisions_channels = False

    def _sql(self, statement):
        return statement.replace("?", self.placeholder)

    def _is_retryable(self, error):
        """可以整筆重試的鎖衝突；SQLite 以 BEGIN IMMEDIATE 排隊，沒有這種情況。"""
        return False

    @contextmanager
    def _connection(self, write=False, snapshot=False):
        """write：寫入交易（SQLite BEGIN IMMEDIATE／MySQL begin），成功才 commit。

        snapshot：唯讀的一致快照交易，多個查詢取自同一時點，但不取得寫入鎖、不阻擋其他寫入；
        結束時一律 rollback。兩者都未指定時維持原本行為：不另開交易，也不 commit／rollback。
        同時指定時以 write 為準。
        """
        connection = self.connect()
        transaction = write or snapshot
        try:
            if write:
                self._begin(connection)
            elif snapshot:
                self._begin_snapshot(connection)
            yield connection
            if write:
                connection.commit()
            elif snapshot:
                connection.rollback()
        except self.errors as error:
            if transaction:
                connection.rollback()
            if self._is_retryable(error):
                # 交易已整筆回滾；寫入方法以 retry_conflicts 整筆重試（storage_errors.py）。
                raise StorageConflict("資料庫暫時忙碌，請稍後再試。") from None
            # 不讓驅動程式的錯誤訊息／例外鏈洩漏主機、帳密或 SQL 參數。
            raise StorageError("資料庫操作失敗，請檢查本機資料庫設定。") from None
        except BaseException:
            if transaction:
                connection.rollback()
            raise
        finally:
            connection.close()

    @contextmanager
    def _cursor(self, connection):
        cursor = connection.cursor()
        try:
            yield cursor
        finally:
            cursor.close()

    def _execute(self, cursor, statement, parameters=()):
        return cursor.execute(self._sql(statement), parameters)

    @retry_conflicts
    def create_user(self, username, username_key, password_hash):
        created_at = _timestamp()
        with self._connection(write=True) as connection, self._cursor(connection) as cursor:
            try:
                self._execute(
                    cursor,
                    "INSERT INTO users (username, username_key, password_hash, created_at) "
                    "VALUES (?, ?, ?, ?)",
                    (username, username_key, password_hash, created_at),
                )
            except self.errors as error:
                if self._is_duplicate(error):
                    raise DuplicateUsername("此帳號名稱已被使用。") from None
                raise
            user_id = cursor.lastrowid
            if self.provisions_channels:
                # 取代 SQLite 的 channels_provision_user trigger：同一交易建立頻道，失敗則整筆註冊回滾。
                # 帳號名稱只有文字、數字與底線，一定是合法的頻道名稱；slug 是隨機公開代號。
                self._execute(cursor, "INSERT INTO channels (owner_user_id, slug, display_name, created_at) "
                              "VALUES (?, ?, ?, ?)",
                              (user_id, new_channel_slug(), validate_display_name(username), created_at))
            return {"id": user_id, "username": username}

    def find_user_by_key(self, username_key):
        with self._connection() as connection, self._cursor(connection) as cursor:
            self._execute(
                cursor, "SELECT id, username, password_hash FROM users WHERE username_key = ?",
                (username_key,),
            )
            row = cursor.fetchone()
            return dict(row) if row is not None else None

    @retry_conflicts
    def create_login_session(self, user_id, token_hash, expires_at):
        with self._connection(write=True) as connection, self._cursor(connection) as cursor:
            self._execute(
                cursor,
                "INSERT INTO auth_sessions (token_hash, user_id, expires_at, created_at) "
                "VALUES (?, ?, ?, ?)",
                (token_hash, user_id, int(expires_at), _timestamp()),
            )

    def resolve_login_session(self, token_hash, now=None):
        if not token_hash:
            return None
        now = int(time.time()) if now is None else int(now)
        with self._connection() as connection, self._cursor(connection) as cursor:
            self._execute(
                cursor,
                "SELECT u.id, u.username FROM auth_sessions AS s "
                "JOIN users AS u ON u.id = s.user_id "
                "WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?",
                (token_hash, now),
            )
            row = cursor.fetchone()
            return dict(row) if row is not None else None

    @retry_conflicts
    def revoke_login_session(self, token_hash):
        if not token_hash:
            return
        with self._connection(write=True) as connection, self._cursor(connection) as cursor:
            self._execute(
                cursor,
                "UPDATE auth_sessions SET revoked_at = ? "
                "WHERE token_hash = ? AND revoked_at IS NULL",
                (int(time.time()), token_hash),
            )

    def recent_messages(self, *, channel_id=None):
        """最近 50 則，由舊到新；user_id 只給伺服器算名字顏色與徽章（chat.public_message），不直接廣播。"""
        with self._connection() as connection, self._cursor(connection) as cursor:
            self._execute(
                cursor,
                "SELECT m.id, m.user_id, m.nickname, "
                "CASE WHEN d.message_id IS NULL THEN m.content ELSE ? END AS content, "
                "m.created_at, d.message_id AS deleted_id FROM messages AS m "
                "LEFT JOIN message_moderations AS d ON d.message_id = m.id "
                + ("WHERE m.channel_id = ? " if channel_id is not None else "")
                + "ORDER BY m.id DESC LIMIT ?",
                (REMOVED_MESSAGE,) + ((channel_id,) if channel_id is not None else ()) + (HISTORY_LIMIT,),
            )
            rows = cursor.fetchall()
            result = []
            for row in reversed(rows):
                message = dict(row)
                if message.pop("deleted_id", None) is not None:
                    message["deleted"] = True
                result.append(message)
            return result

    @retry_conflicts
    def save_message(self, token_hash, content, *, channel_id=None):
        """以資料庫驗證有效登入，再原子寫入帳號名稱，避免登出後沿用舊 socket。"""
        if not token_hash:
            return None
        created_at = _timestamp()
        with self._connection(write=True) as connection, self._cursor(connection) as cursor:
            self._execute(
                cursor,
                "INSERT INTO messages (user_id, nickname, content, created_at"
                + (", channel_id" if channel_id is not None else "") + ") "
                "SELECT u.id, u.username, ?, ?" + (", ?" if channel_id is not None else "")
                + " FROM auth_sessions AS s "
                "JOIN users AS u ON u.id = s.user_id "
                "WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?",
                (content, created_at) + ((channel_id,) if channel_id is not None else ())
                + (token_hash, int(time.time())),
            )
            if cursor.rowcount == 0:
                return None
            message_id = cursor.lastrowid
            self._execute(
                cursor,
                "SELECT id, user_id, nickname, content, created_at FROM messages WHERE id = ?",
                (message_id,),
            )
            return dict(cursor.fetchone())

    def get_points(self, token_hash, now=None):
        """有效登入才回傳點數；訪客、登出或過期都回傳 None。"""
        if not token_hash:
            return None
        now = int(time.time()) if now is None else int(now)
        with self._connection() as connection, self._cursor(connection) as cursor:
            self._execute(
                cursor,
                "SELECT u.points FROM auth_sessions AS s JOIN users AS u ON u.id = s.user_id "
                "WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?",
                (token_hash, now),
            )
            row = cursor.fetchone()
            return int(row["points"]) if row is not None else None

    def get_points_status(self, token_hash, claim_date, now=None):
        """一次查詢回傳點數與今天（台灣日期）是否已領點；訪客、登出或過期回傳 None。"""
        if not token_hash:
            return None
        now = int(time.time()) if now is None else int(now)
        with self._connection() as connection, self._cursor(connection) as cursor:
            self._execute(
                cursor,
                "SELECT u.points, (SELECT COUNT(*) FROM daily_point_claims AS c "
                "WHERE c.user_id = u.id AND c.claim_date = ?) AS claims "
                "FROM auth_sessions AS s JOIN users AS u ON u.id = s.user_id "
                "WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?",
                (claim_date, token_hash, now),
            )
            row = cursor.fetchone()
            if row is None:
                return None
            return {"balance": int(row["points"]), "claimed_today": int(row["claims"]) > 0}

    def _locked_session_user(self, cursor, token_hash, now):
        """寫入交易內重新驗證登入並鎖住帳號列；登入無效時回傳 None。"""
        # 與登出共用同一個寫入鎖（SQLite）／列鎖（MySQL），登出後的舊 socket 無法改動點數。
        self._execute(
            cursor,
            "SELECT u.id, u.username, u.points FROM auth_sessions AS s "
            "JOIN users AS u ON u.id = s.user_id "
            "WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?" + self.row_lock,
            (token_hash, now),
        )
        row = cursor.fetchone()
        if row is None:
            return None
        return {"id": row["id"], "username": row["username"], "points": int(row["points"])}

    @retry_conflicts
    def claim_daily_points(self, token_hash, *, claim_date, amount=DAILY_CLAIM_POINTS, now=None):
        """同一筆交易內：驗證登入 → 寫入領點紀錄 → 加點，只 commit 一次。

        不先查詢「今天領過沒」：直接 INSERT，由 (user_id, claim_date) 唯一限制擋下重複，
        同時送出的兩個請求也只有一個能成功。重複時丟 PointsClaimError 並整筆回滾。
        claim_date 由呼叫端以台灣時間計算，不接受瀏覽器傳來的值。登入無效時回傳 None。
        """
        if not token_hash:
            return None
        if type(amount) is not int or amount <= 0:
            raise ValueError("領取點數必須是正整數。")
        now = int(time.time()) if now is None else int(now)
        created_at = _timestamp()
        with self._connection(write=True) as connection, self._cursor(connection) as cursor:
            user = self._locked_session_user(cursor, token_hash, now)
            if user is None:
                return None
            balance = user["points"] + amount
            try:
                self._execute(
                    cursor,
                    "INSERT INTO daily_point_claims (user_id, claim_date, amount, balance_after, created_at) "
                    "VALUES (?, ?, ?, ?, ?)",
                    (user["id"], claim_date, amount, balance, created_at),
                )
            except self.errors as error:
                if self._is_duplicate(error):
                    raise PointsClaimError(
                        "ALREADY_CLAIMED", "今天已經領過了，明天再來。", user["points"],
                    ) from None
                raise
            claim_id = cursor.lastrowid
            self._execute(cursor, "UPDATE users SET points = points + ? WHERE id = ?", (amount, user["id"]))
            if cursor.rowcount != 1:
                raise StorageError("領取點數未能完成，請稍後再試。")
            return {
                "id": claim_id, "user_id": user["id"], "claim_date": claim_date, "amount": amount,
                "balance": balance, "created_at": created_at,
            }

    @retry_conflicts
    def spend_points(self, token_hash, amount, now=None):
        """點歌（#57）：同一筆交易內驗證登入、條件式扣點，與送禮相同的做法；不寫紀錄表、不改資料表結構。

        回傳 {"user_id", "username", "balance"}；登入無效時回傳 None；點數不足時丟 GiftError（INSUFFICIENT_POINTS）。
        """
        if not token_hash:
            return None
        if type(amount) is not int or amount <= 0:
            raise ValueError("點數必須是正整數。")
        now = int(time.time()) if now is None else int(now)
        with self._connection(write=True) as connection, self._cursor(connection) as cursor:
            user = self._locked_session_user(cursor, token_hash, now)
            if user is None:
                return None
            self._execute(cursor, "UPDATE users SET points = points - ? WHERE id = ? AND points >= ?",
                          (amount, user["id"], amount))
            if cursor.rowcount != 1:
                raise GiftError("INSUFFICIENT_POINTS", "餘額不足。", user["points"])
            return {"user_id": user["id"], "username": user["username"], "balance": user["points"] - amount}

    @retry_conflicts
    def refund_points(self, user_id, amount):
        """點歌被跳過或停播沒唱到時退點（#57）；回傳退點後的餘額，帳號不存在時回傳 None。"""
        if type(user_id) is not int or type(amount) is not int or amount <= 0:
            raise ValueError("退點資料格式不正確。")
        with self._connection(write=True) as connection, self._cursor(connection) as cursor:
            self._execute(cursor, "UPDATE users SET points = points + ? WHERE id = ?", (amount, user_id))
            if cursor.rowcount != 1:
                return None
            self._execute(cursor, "SELECT points FROM users WHERE id = ?", (user_id,))
            return int(cursor.fetchone()["points"])

    @retry_conflicts
    def send_gift(self, token_hash, *, gift_code, price, stream_id, receiver_id, message=None, now=None,
                  channel_id=None):
        """同一筆交易內：驗證登入 → 條件式扣點 → 寫入送禮紀錄（含留言），只 commit 一次。

        任何一步失敗（含 GiftError）都整筆回滾，不會只扣點沒紀錄。price 由呼叫端的
        伺服器目錄決定，這裡不接受瀏覽器傳來的值；message 須由呼叫端先驗證，沒有留言為 None。
        登入無效時回傳 None。
        """
        if not token_hash:
            return None
        if type(price) is not int or price <= 0:
            raise ValueError("禮物價格必須是正整數。")
        if message is not None and (not isinstance(message, str) or not message
                                    or len(message) > GIFT_MESSAGE_MAX_LENGTH):
            raise ValueError("斗內留言格式不正確。")
        now = int(time.time()) if now is None else int(now)
        created_at = _timestamp()
        with self._connection(write=True) as connection, self._cursor(connection) as cursor:
            sender = self._locked_session_user(cursor, token_hash, now)
            if sender is None:
                return None
            if receiver_id is not None and sender["id"] == receiver_id:
                raise GiftError("SELF_GIFT", "主播不能送禮給自己。", sender["points"])
            if channel_id is not None:
                self._execute(cursor, "SELECT id FROM channels WHERE id = ? AND owner_user_id = ?",
                              (channel_id, receiver_id))
                if cursor.fetchone() is None:
                    raise GiftError("CHANNEL_MISMATCH", "收禮者不屬於此頻道。", sender["points"])
            # 條件式扣點：餘額不足時影響 0 列，同時保證點數不會變成負數。
            self._execute(
                cursor,
                "UPDATE users SET points = points - ? WHERE id = ? AND points >= ?",
                (price, sender["id"], price),
            )
            if cursor.rowcount != 1:
                raise GiftError("INSUFFICIENT_POINTS", "餘額不足，無法送出這個禮物。", sender["points"])
            self._execute(cursor, "SELECT points FROM users WHERE id = ?", (sender["id"],))
            balance = int(cursor.fetchone()["points"])
            columns, values = "", ""
            extra = ()
            if channel_id is not None:
                columns, values, extra = ", channel_id", ", ?", (channel_id,)
            elif self.provisions_channels:
                # 單房間寫入（MULTIROOM_ENABLED=0）也記錄收禮者的頻道，取代 SQLite 的 channels_scope trigger。
                columns, values = ", channel_id", ", (SELECT id FROM channels WHERE owner_user_id = ?)"
                extra = (receiver_id,)
            self._execute(
                cursor,
                "INSERT INTO gift_transactions (stream_id, sender_id, receiver_id, gift_code, "
                "price, balance_after, created_at, message" + columns + ") VALUES (?, ?, ?, ?, ?, ?, ?, ?" + values + ")",
                (stream_id, sender["id"], receiver_id, gift_code, price, balance, created_at, message) + extra,
            )
            return {
                "id": cursor.lastrowid, "sender_id": sender["id"], "username": sender["username"],
                "stream_id": stream_id, "gift_code": gift_code, "price": price,
                "balance": balance, "created_at": created_at, "message": message,
            }

    def gift_leaderboard(self, stream_id, limit=LEADERBOARD_LIMIT, *, channel_id=None):
        """本場直播依送禮總點數排名；同分時先達到該總額的人排前面。"""
        if not stream_id:
            return {"stream_id": None, "version": 0, "entries": []}
        with self._connection() as connection, self._cursor(connection) as cursor:
            self._execute(
                cursor,
                "SELECT u.username AS username, SUM(g.price) AS gift_total, MAX(g.id) AS last_id "
                "FROM gift_transactions AS g JOIN users AS u ON u.id = g.sender_id "
                "WHERE g.stream_id = ? " + ("AND g.channel_id = ? " if channel_id is not None else "")
                + "GROUP BY g.sender_id, u.username "
                "ORDER BY gift_total DESC, last_id ASC LIMIT ?",
                (stream_id,) + ((channel_id,) if channel_id is not None else ()) + (int(limit),),
            )
            rows = cursor.fetchall()
            # version 是本場最新一筆紀錄 id；前端只套用不比目前舊的排行榜。
            self._execute(
                cursor, "SELECT MAX(id) AS version FROM gift_transactions WHERE stream_id = ?"
                + (" AND channel_id = ?" if channel_id is not None else ""),
                (stream_id,) + ((channel_id,) if channel_id is not None else ()),
            )
            version = cursor.fetchone()["version"]
        # MySQL 的 SUM 回傳 Decimal，轉成 int 才能放進 Socket.IO 的 JSON。
        entries = [{"rank": index + 1, "username": row["username"], "total": int(row["gift_total"])}
                   for index, row in enumerate(rows)]
        return {"stream_id": stream_id, "version": int(version or 0), "entries": entries}


_REQUIRED_COLUMNS = {
    "users": {"id", "username", "username_key", "password_hash", "created_at"},
    "auth_sessions": {"token_hash", "user_id", "expires_at", "revoked_at", "created_at"},
    "messages": {"id", "nickname", "content", "created_at"},
    "gift_transactions": {"id", "stream_id", "sender_id", "receiver_id", "gift_code", "price",
                          "balance_after", "created_at"},
    "daily_point_claims": {"id", "user_id", "claim_date", "amount", "balance_after", "created_at"},
    "message_moderations": {"message_id", "moderator_id", "deleted_at"},
    "polls": {"id", "stream_id", "host_user_id", "question", "created_at", "closed_at", "active_slot", "version"},
    "poll_options": {"poll_id", "option_id", "label"},
    "poll_votes": {"poll_id", "user_id", "option_id", "created_at"},
}


class SQLiteStore(DatabaseStore):
    def __init__(self, path):
        self.path = Path(path)

    def connect(self):
        try:
            connection = sqlite3.connect(self.path, timeout=10, isolation_level=None)
            connection.row_factory = sqlite3.Row
            connection.execute("PRAGMA foreign_keys = ON")
            return connection
        except sqlite3.Error:
            raise StorageError("無法連線 SQLite，請檢查資料庫路徑與權限。") from None

    def _begin(self, connection):
        # 與登出／新增訊息使用同一寫入鎖，避免驗證與儲存間的競態。
        connection.execute("BEGIN IMMEDIATE")

    def _begin_snapshot(self, connection):
        # 一般（DEFERRED）交易：WAL 模式下第一個 SELECT 建立讀取快照，之後的查詢都取自同一時點，
        # 不取得寫入鎖，聊天、送禮、投票的寫入不必等它。
        connection.execute("BEGIN")

    def _is_duplicate(self, error):
        return isinstance(error, sqlite3.IntegrityError) and getattr(
            error, "sqlite_errorcode", None
        ) == sqlite3.SQLITE_CONSTRAINT_UNIQUE

    def initialize(self, schema_path):
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
        except OSError:
            raise StorageError("無法建立 SQLite 所在資料夾。") from None
        with self._connection() as connection:
            connection.execute("PRAGMA journal_mode = WAL")
        with self._connection(write=True) as connection:
            tables = {
                row["name"] for row in connection.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table'"
                )
            }
            columns = {}
            # 表名只來自固定常數；不把使用者輸入插入 SQL。
            for table, required in _REQUIRED_COLUMNS.items():
                if table not in tables:
                    continue
                columns[table] = {
                    row["name"] for row in connection.execute(f"PRAGMA table_info({table})")
                }
                if not required.issubset(columns[table]):
                    raise StorageError(f"既有 {table} 資料表結構不相容；未清除或重建資料。")
            for statement in _statements(schema_path):
                connection.execute(statement)
            # 既有表若缺少唯一限制，只補索引；重複舊資料會讓整筆遷移回滾，絕不刪資料。
            connection.execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_key ON users(username_key)"
            )
            connection.execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS idx_auth_sessions_token_hash "
                "ON auth_sessions(token_hash)"
            )
            if "messages" in tables and "user_id" not in columns["messages"]:
                # 歷史匿名名稱不會自動配給後來註冊的同名帳號。
                connection.execute(
                    "ALTER TABLE messages ADD COLUMN user_id INTEGER REFERENCES users(id)"
                )
            connection.execute(
                "CREATE INDEX IF NOT EXISTS idx_messages_user_id ON messages(user_id)"
            )
            if "users" in tables and "points" not in columns["users"]:
                # 既有帳號直接取得 DEFAULT 1000；其他欄位與資料維持原值。
                connection.execute(SQLITE_ADD_POINTS)
            if "gift_transactions" in tables and "message" not in columns["gift_transactions"]:
                # 舊送禮紀錄的留言維持 NULL；不改動任何既有列。
                connection.execute(SQLITE_ADD_GIFT_MESSAGE)
            if connection.execute("PRAGMA foreign_key_check").fetchone() is not None:
                raise StorageError("既有資料包含無效帳號關聯；未刪除資料，請先人工檢查。")


class MySQLStore(DatabaseStore):
    placeholder = "%s"
    # 鎖住登入與帳號列，扣點期間登出或同帳號另一筆送禮須等待本交易結束。
    row_lock = " FOR UPDATE"
    errors = (pymysql.MySQLError,)

    def __init__(self, config):
        user = str(config.get("MYSQL_USER", "")).strip()
        password = config.get("MYSQL_PASSWORD", "")
        database = str(config.get("MYSQL_DATABASE", "")).strip()
        if not user or not isinstance(password, str) or not password or not database:
            raise StorageError("MySQL 需要設定 MYSQL_USER、MYSQL_PASSWORD 與 MYSQL_DATABASE。")
        try:
            port = int(config.get("MYSQL_PORT", 3306))
        except (TypeError, ValueError):
            raise StorageError("MYSQL_PORT 必須是有效連接埠。") from None
        if not 1 <= port <= 65535:
            raise StorageError("MYSQL_PORT 必須介於 1 至 65535。")
        self.options = {
            "host": str(config.get("MYSQL_HOST", "127.0.0.1")),
            "port": port,
            "user": user,
            "password": password,
            "database": database,
            "charset": "utf8mb4",
            "cursorclass": pymysql.cursors.DictCursor,
            "autocommit": False,
            "connect_timeout": 5,
            "read_timeout": 10,
            "write_timeout": 10,
        }

    def connect(self):
        try:
            return pymysql.connect(**self.options)
        except pymysql.MySQLError:
            raise StorageError("無法連線 MySQL，請檢查環境設定與資料庫服務。") from None

    def _begin(self, connection):
        connection.begin()

    def _begin_snapshot(self, connection):
        # InnoDB 預設 REPEATABLE READ：同一交易內的一般 SELECT 都讀同一個一致快照，不加列鎖。
        connection.begin()

    def _is_duplicate(self, error):
        return isinstance(error, pymysql.IntegrityError) and error.args[0] == 1062

    def _is_retryable(self, error):
        # 1213：死鎖；1205：等鎖逾時。InnoDB 已回滾（或由 _connection 回滾）整筆交易，可以整筆重試。
        return bool(error.args) and error.args[0] in (1205, 1213)

    def _channels_migrated(self):
        """channels_v1 是否已由 deploy.migrate_multiroom 完成（帳本有完成紀錄）；只讀。"""
        with self._connection() as connection, self._cursor(connection) as cursor:
            self._execute(cursor, "SELECT COUNT(*) AS total FROM INFORMATION_SCHEMA.TABLES "
                          "WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'multiroom_schema_steps'",
                          (self.options["database"],))
            if not cursor.fetchone()["total"]:
                return False
            self._execute(cursor, "SELECT step FROM multiroom_schema_steps WHERE step = 'channels_v1'")
            return cursor.fetchone() is not None

    def initialize(self, schema_path):
        # MySQL DDL 會隱式 commit，先驗證全部已存在的表，才進行只增不刪的 DDL。
        with self._connection() as connection, self._cursor(connection) as cursor:
            self._execute(
                cursor,
                "SELECT TABLE_NAME AS table_name, COLUMN_NAME AS column_name "
                "FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ?",
                (self.options["database"],),
            )
            columns = {}
            for row in cursor.fetchall():
                columns.setdefault(row["table_name"], set()).add(row["column_name"])
            for table, required in _REQUIRED_COLUMNS.items():
                if table in columns and not required.issubset(columns[table]):
                    raise StorageError(f"既有 {table} 資料表結構不相容；未清除或重建資料。")
            for statement in _statements(schema_path):
                cursor.execute(statement)
            for table, column in (("users", "username_key"), ("auth_sessions", "token_hash")):
                if table not in columns:
                    continue
                self._execute(
                    cursor,
                    "SELECT INDEX_NAME AS index_name, COLUMN_NAME AS column_name, "
                    "SEQ_IN_INDEX AS sequence_number FROM INFORMATION_SCHEMA.STATISTICS "
                    "WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND NON_UNIQUE = 0 "
                    "ORDER BY INDEX_NAME, SEQ_IN_INDEX",
                    (self.options["database"], table),
                )
                indexes = {}
                for row in cursor.fetchall():
                    indexes.setdefault(row["index_name"], []).append(row["column_name"])
                if [column] not in indexes.values():
                    # 表名、欄名與索引名均來自上述固定常數。
                    cursor.execute(
                        f"ALTER TABLE {table} ADD UNIQUE INDEX idx_{table}_{column} ({column})"
                    )
            if "messages" in columns and "user_id" not in columns["messages"]:
                cursor.execute(
                    "ALTER TABLE messages ADD COLUMN user_id BIGINT UNSIGNED NULL, "
                    "ADD INDEX idx_messages_user_id (user_id), "
                    "ADD CONSTRAINT fk_messages_user FOREIGN KEY (user_id) REFERENCES users(id)"
                )
            if "users" in columns and "points" not in columns["users"]:
                # 既有帳號由 DEFAULT 取得 1000；只新增欄位，不 UPDATE 任何既有列。
                cursor.execute(MYSQL_ADD_POINTS)
            if "gift_transactions" in columns and "message" not in columns["gift_transactions"]:
                # 舊送禮紀錄的留言維持 NULL；只新增欄位與 CHECK。
                cursor.execute(MYSQL_ADD_GIFT_MESSAGE)
            connection.commit()
        # 不論 MULTIROOM_ENABLED 是多少：遷移完成後，單房間的寫入也要帶頻道，之後再開多房間就不必 reconcile。
        self.provisions_channels = self._channels_migrated()


def create_store(config, base_dir):
    """只連線明確指定的後端；設定錯誤不會偷偷切回另一個資料庫。"""
    base_dir = Path(base_dir)
    backend = str(config.get("DATABASE_BACKEND", "sqlite")).strip().lower()
    if backend == "sqlite":
        setting = config.get("SQLITE_PATH", "instance/streamtogether.sqlite3")
        if not setting or str(setting) == ":memory:":
            raise StorageError("SQLITE_PATH 必須指向可持久保存的資料庫檔案。")
        path = Path(setting)
        if not path.is_absolute():
            path = base_dir / path
        store = SQLiteStore(path)
        schema_path = base_dir / "schema.sql"
    elif backend == "mysql":
        store = MySQLStore(config)
        schema_path = base_dir / "schema.mysql.sql"
    else:
        raise StorageError("DATABASE_BACKEND 只支援 sqlite 或 mysql。")
    try:
        store.initialize(schema_path)
    except OSError:
        raise StorageError("無法讀取資料庫結構檔案，請檢查專案是否完整。") from None
    return store
