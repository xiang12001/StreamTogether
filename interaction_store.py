"""主播管理與投票資料層；沿用既有 SQLite／MySQL 的交易與參數化 SQL。"""

import time
from datetime import datetime, timezone

from storage_errors import retry_conflicts


REMOVED_MESSAGE = "此留言已由主播移除"


class InteractionError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def timestamp():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


class InteractionStoreMixin:
    def _channel_owner(self, cursor, channel_id, user_id):
        if channel_id is not None:
            self._execute(cursor, "SELECT id FROM channels WHERE id = ? AND owner_user_id = ?" + self.row_lock,
                          (channel_id, user_id))
            if cursor.fetchone() is None:
                raise InteractionError("HOST_REQUIRED", "只能管理自己的頻道。")

    def _interaction_user(self, cursor, token_hash, expected_user_id=None):
        # 寫入交易內重新驗證登入，與登出使用相同的 SQLite 寫入鎖／MySQL 列鎖。
        user = self._locked_session_user(cursor, token_hash, int(time.time()))
        if user is None or (expected_user_id is not None and user["id"] != expected_user_id):
            raise InteractionError("AUTH_REQUIRED", "登入已失效，請重新登入。")
        return user

    @retry_conflicts
    def moderate_message(self, token_hash, moderator_id, message_id, *, channel_id=None):
        with self._connection(write=True) as connection, self._cursor(connection) as cursor:
            self._interaction_user(cursor, token_hash, moderator_id)
            self._channel_owner(cursor, channel_id, moderator_id)
            self._execute(cursor, "SELECT id, user_id FROM messages WHERE id = ?"
                          + (" AND channel_id = ?" if channel_id is not None else "") + self.row_lock,
                          (message_id,) + ((channel_id,) if channel_id is not None else ()))
            message = cursor.fetchone()
            if message is None:
                raise InteractionError("NOT_FOUND", "找不到這則留言。")
            if message["user_id"] == moderator_id:
                raise InteractionError("OWN_MESSAGE", "這個功能用來移除觀眾留言。")
            self._execute(cursor, "SELECT message_id FROM message_moderations WHERE message_id = ?",
                          (message_id,))
            if cursor.fetchone() is None:
                self._execute(cursor,
                              "INSERT INTO message_moderations (message_id, moderator_id, deleted_at) "
                              "VALUES (?, ?, ?)", (message_id, moderator_id, timestamp()))
        return {"id": message_id, "deleted": True, "content": REMOVED_MESSAGE}

    def pinnable_message(self, message_id, *, channel_id=None):
        """置頂用的唯讀查詢：回傳一則未被移除的留言（含 user_id，只給伺服器算名字顏色與徽章代號）。

        找不到或已被主播移除時丟出 InteractionError；不寫入任何資料，置頂狀態只在伺服器記憶體。
        """
        with self._connection() as connection, self._cursor(connection) as cursor:
            self._execute(cursor,
                          "SELECT m.id, m.user_id, m.nickname, m.content, m.created_at, d.message_id AS deleted_id "
                          "FROM messages AS m LEFT JOIN message_moderations AS d ON d.message_id = m.id "
                          "WHERE m.id = ?" + (" AND m.channel_id = ?" if channel_id is not None else ""),
                          (message_id,) + ((channel_id,) if channel_id is not None else ()))
            row = cursor.fetchone()
        if row is None:
            raise InteractionError("NOT_FOUND", "找不到這則留言。")
        message = dict(row)
        if message.pop("deleted_id") is not None:
            raise InteractionError("MESSAGE_DELETED", "這則留言已被移除，不能置頂。")
        return message

    @retry_conflicts
    def create_poll(self, token_hash, host_id, stream_id, question, options, *, channel_id=None):
        with self._connection(write=True) as connection, self._cursor(connection) as cursor:
            self._interaction_user(cursor, token_hash, host_id)
            self._channel_owner(cursor, channel_id, host_id)
            if channel_id is None:
                self._execute(cursor, "SELECT id FROM polls WHERE active_slot = 1" + self.row_lock)
            else:
                # 加鎖順序固定：上面的 _channel_owner 已鎖住這個頻道的列，同一頻道的建立會依序執行。
                # 這裡不對「可能不存在的列」加鎖：MySQL 會改鎖間隙，兩個頻道同時開投票時可能互相等待而死鎖。
                # 萬一仍有重複，channel_active_polls 的主鍵會擋下，下面回報 POLL_ACTIVE。
                self._execute(cursor, "SELECT poll_id FROM channel_active_polls WHERE channel_id = ?", (channel_id,))
            if cursor.fetchone() is not None:
                raise InteractionError("POLL_ACTIVE", "請先結束目前的投票。")
            if channel_id is None:
                # MySQL 遷移後的單房間寫入也記錄主播的頻道（取代 SQLite 的 channels_scope trigger）。
                fill = self.provisions_channels
                self._execute(cursor, "INSERT INTO polls (stream_id, host_user_id, question, created_at, active_slot"
                              + (", channel_id" if fill else "") + ") VALUES (?, ?, ?, ?, 1"
                              + (", (SELECT id FROM channels WHERE owner_user_id = ?)" if fill else "") + ")",
                              (stream_id, host_id, question, timestamp()) + ((host_id,) if fill else ()))
            else:
                self._execute(cursor, "INSERT INTO polls (stream_id, host_user_id, question, created_at, active_slot, channel_id) "
                              "VALUES (?, ?, ?, ?, NULL, ?)", (stream_id, host_id, question, timestamp(), channel_id))
            poll_id = cursor.lastrowid
            if channel_id is not None:
                try:
                    self._execute(cursor, "INSERT INTO channel_active_polls (channel_id, poll_id) VALUES (?, ?)",
                                  (channel_id, poll_id))
                except self.errors as error:
                    if self._is_duplicate(error):
                        raise InteractionError("POLL_ACTIVE", "請先結束目前的投票。") from None
                    raise
            for index, label in enumerate(options, 1):
                self._execute(cursor, "INSERT INTO poll_options (poll_id, option_id, label) VALUES (?, ?, ?)",
                              (poll_id, index, label))
        return poll_id

    @retry_conflicts
    def vote_poll(self, token_hash, poll_id, option_id, stream_id, *, channel_id=None):
        with self._connection(write=True) as connection, self._cursor(connection) as cursor:
            user = self._interaction_user(cursor, token_hash)
            self._execute(cursor, "SELECT id, host_user_id, stream_id, closed_at FROM polls "
                          "WHERE id = ?" + (" AND channel_id = ?" if channel_id is not None else "")
                          + self.row_lock, (poll_id,) + ((channel_id,) if channel_id is not None else ()))
            poll = cursor.fetchone()
            if poll is None or poll["closed_at"] is not None or poll["stream_id"] != stream_id:
                raise InteractionError("POLL_CLOSED", "這個投票已結束。")
            if user["id"] == poll["host_user_id"]:
                raise InteractionError("HOST_CANNOT_VOTE", "主播可查看結果，投票開放給觀眾。")
            self._execute(cursor, "SELECT option_id FROM poll_options WHERE poll_id = ? AND option_id = ?",
                          (poll_id, option_id))
            if cursor.fetchone() is None:
                raise InteractionError("INVALID_OPTION", "投票選項不存在。")
            self._execute(cursor, "SELECT option_id FROM poll_votes WHERE poll_id = ? AND user_id = ?",
                          (poll_id, user["id"]))
            if cursor.fetchone() is not None:
                raise InteractionError("ALREADY_VOTED", "你已經投過票，不能重複投票。")
            # 複合主鍵再保護一次：同帳號多分頁也只能保存一票。
            self._execute(cursor, "INSERT INTO poll_votes (poll_id, user_id, option_id, created_at) "
                          "VALUES (?, ?, ?, ?)", (poll_id, user["id"], option_id, timestamp()))
            self._execute(cursor, "UPDATE polls SET version = version + 1 WHERE id = ?", (poll_id,))

    @retry_conflicts
    def close_poll(self, token_hash, host_id, poll_id, stream_id, *, channel_id=None):
        with self._connection(write=True) as connection, self._cursor(connection) as cursor:
            self._interaction_user(cursor, token_hash, host_id)
            self._channel_owner(cursor, channel_id, host_id)
            self._execute(cursor, "SELECT id FROM polls WHERE id = ? AND host_user_id = ? AND stream_id = ?"
                          + (" AND channel_id = ?" if channel_id is not None else "")
                          + self.row_lock, (poll_id, host_id, stream_id)
                          + ((channel_id,) if channel_id is not None else ()))
            if cursor.fetchone() is None:
                raise InteractionError("NOT_FOUND", "找不到這場直播的投票。")
            self._execute(cursor, "UPDATE polls SET closed_at = ?, active_slot = NULL, version = version + 1 "
                          "WHERE id = ? AND closed_at IS NULL", (timestamp(), poll_id))
            if channel_id is not None:
                self._execute(cursor, "DELETE FROM channel_active_polls WHERE channel_id = ? AND poll_id = ?",
                              (channel_id, poll_id))

    @retry_conflicts
    def close_stale_polls(self, active_stream_id=None, *, channel_id=None, all_channels=False):
        """停播、主播斷線或程式重啟時結束舊題目，結果保留，不清空任何投票紀錄；回傳結束的題數。"""
        if all_channels and channel_id is not None:
            raise ValueError("房間資料介面不能執行全站清理。")
        with self._connection(write=True) as connection, self._cursor(connection) as cursor:
            sql = "UPDATE polls SET closed_at = ?, active_slot = NULL, version = version + 1 WHERE closed_at IS NULL"
            parameters = (timestamp(),)
            if active_stream_id is not None:
                sql += " AND stream_id <> ?"
                parameters += (active_stream_id,)
            if channel_id is not None:
                sql += " AND channel_id = ?"
                parameters += (channel_id,)
            self._execute(cursor, sql, parameters)
            closed = max(cursor.rowcount or 0, 0)
            if channel_id is not None:
                self._execute(cursor, "DELETE FROM channel_active_polls WHERE channel_id = ? AND poll_id IN "
                              "(SELECT id FROM polls WHERE channel_id = ? AND closed_at IS NOT NULL)",
                              (channel_id, channel_id))
            elif all_channels:
                # 僅多房間程序啟動使用；結束舊題目與清理對應必須在同一交易。
                self._execute(cursor, "DELETE FROM channel_active_polls WHERE poll_id IN "
                              "(SELECT id FROM polls WHERE closed_at IS NOT NULL)")
        return closed

    def latest_message_id(self, *, channel_id=None):
        """本場留言起點：開播當下最大的留言 id，之後存檔的留言 id 都比它大；沒有留言時為 0。"""
        with self._connection() as connection, self._cursor(connection) as cursor:
            self._execute(cursor, "SELECT COALESCE(MAX(id), 0) AS latest FROM messages"
                          + (" WHERE channel_id = ?" if channel_id is not None else ""),
                          (channel_id,) if channel_id is not None else ())
            return int(cursor.fetchone()["latest"])

    def public_poll(self, *, channel_id=None):
        """廣播用的公開結果：全表最新一題，不含主播帳號 id，也不含任何人的投票選擇。"""
        poll = self.poll_snapshot(channel_id=channel_id) if channel_id is not None else self.poll_snapshot()
        if poll is not None:
            poll.pop("host_user_id", None)
            poll.pop("voted_option", None)
        return poll

    def poll_snapshot(self, user_id=None, stream_id=None, *, channel_id=None):
        """stream_id 有值時只取該場最新一題（直播中不顯示上一場的題目），沒有值時取全表最新一題。

        一般讀取交易：題目、票數與版本取自同一時點，但不取得寫入鎖，不阻擋聊天、送禮或投票寫入。
        不回傳其他人的帳號或投票明細。
        """
        with self._connection(snapshot=True) as connection, self._cursor(connection) as cursor:
            columns = "SELECT id, stream_id, host_user_id, question, created_at, closed_at, version FROM polls "
            if channel_id is not None:
                sql = columns + "WHERE channel_id = ?"
                params = (channel_id,)
                if stream_id is not None:
                    sql += " AND stream_id = ?"
                    params += (stream_id,)
                self._execute(cursor, sql + " ORDER BY id DESC LIMIT 1", params)
            elif stream_id is None:
                self._execute(cursor, columns + "ORDER BY id DESC LIMIT 1")
            else:
                self._execute(cursor, columns + "WHERE stream_id = ? ORDER BY id DESC LIMIT 1", (stream_id,))
            row = cursor.fetchone()
            if row is None:
                return None
            poll = dict(row)
            self._execute(cursor,
                          "SELECT o.option_id, o.label, COUNT(v.user_id) AS votes FROM poll_options AS o "
                          "LEFT JOIN poll_votes AS v ON v.poll_id = o.poll_id AND v.option_id = o.option_id "
                          "WHERE o.poll_id = ? GROUP BY o.option_id, o.label ORDER BY o.option_id", (poll["id"],))
            poll["options"] = [{"id": item["option_id"], "label": item["label"], "votes": int(item["votes"])}
                               for item in cursor.fetchall()]
            poll["total"] = sum(item["votes"] for item in poll["options"])
            poll["voted_option"] = None
            if user_id is not None:
                self._execute(cursor, "SELECT option_id FROM poll_votes WHERE poll_id = ? AND user_id = ?",
                              (poll["id"], user_id))
                vote = cursor.fetchone()
                if vote is not None:
                    poll["voted_option"] = vote["option_id"]
            return poll
