"""頻道資料層；需先明確執行 channels_v1 遷移，不在網站啟動時偷偷升級。"""

import time
import unicodedata

from channel_identity import canonicalize_slug, validate_display_name
from storage_errors import retry_conflicts


class ChannelAccessError(ValueError):
    """登入失效或不是頻道擁有者；不提供另一位使用者的資料。"""


class ChannelStoreMixin:
    def channel_by_slug(self, slug):
        slug = canonicalize_slug(slug)
        with self._connection() as connection, self._cursor(connection) as cursor:
            self._execute(cursor, "SELECT id, owner_user_id, slug, display_name, description, created_at "
                          "FROM channels WHERE slug = ? AND owner_user_id IS NOT NULL", (slug,))
            row = cursor.fetchone()
            return dict(row) if row is not None else None

    def own_channel(self, token_hash):
        if not token_hash:
            return None
        with self._connection() as connection, self._cursor(connection) as cursor:
            # 登入與頻道取自同一次查詢，避免兩次讀取之間已登出仍取得 owner 資料。
            self._execute(cursor, "SELECT c.id, c.owner_user_id, c.slug, c.display_name, c.description, c.created_at "
                          "FROM channels c JOIN auth_sessions s ON s.user_id = c.owner_user_id "
                          "WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?",
                          (token_hash, int(time.time())))
            row = cursor.fetchone()
            return dict(row) if row is not None else None

    @retry_conflicts
    def update_channel_profile(self, token_hash, slug, display_name, description=""):
        """同一交易重新驗證登入與所有權；固定 slug 不隨顯示名稱變動。

        只有資料層，尚未開放 HTTP／Socket 操作；前端加入時仍須 CSRF 與限流。
        文字以原文保存，顯示端必須維持 Jinja autoescape／textContent。
        """
        slug = canonicalize_slug(slug)
        display_name = validate_display_name(display_name)
        if (not isinstance(description, str) or len(description) > 2000
                or any(unicodedata.category(c) in {"Cs", "Cf"}
                       or (unicodedata.category(c) == "Cc" and c not in "\n\t\r")
                       for c in description)):
            raise ValueError("頻道介紹須為 2000 字以內的文字。")
        with self._connection(write=True) as connection, self._cursor(connection) as cursor:
            user = self._locked_session_user(cursor, token_hash, int(time.time()))
            if user is None:
                raise ChannelAccessError("登入已失效，請重新登入。")
            self._execute(cursor, "SELECT id FROM channels WHERE slug = ? AND owner_user_id = ?"
                          + self.row_lock, (slug, user["id"]))
            if cursor.fetchone() is None:
                raise ChannelAccessError("只能修改自己的頻道。")
            self._execute(cursor, "UPDATE channels SET display_name = ?, description = ? "
                          "WHERE slug = ? AND owner_user_id = ?",
                          (display_name, description, slug, user["id"]))
