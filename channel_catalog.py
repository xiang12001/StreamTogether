"""頻道公開資料與追蹤；所有寫入於同一交易重新核對登入及擁有者。"""

from datetime import datetime, timezone
import json
import time
import unicodedata

from channel_identity import canonicalize_slug, validate_display_name
from channel_store import ChannelAccessError
from storage_errors import retry_conflicts


CATEGORIES = ("just-chatting", "gaming", "music", "education", "technology", "other")
IMAGE_LIMIT = 256 * 1024


def _text(value, maximum, label, *, multiline=False):
    if not isinstance(value, str):
        raise ValueError(label + "必須是文字。")
    if any(unicodedata.category(char) in {"Cc", "Cs", "Cf"}
           and not (multiline and char in "\n\r\t") for char in value):
        raise ValueError(label + "包含不支援的控制字元。")
    value = unicodedata.normalize("NFC", value).strip()
    if len(value) > maximum:
        raise ValueError(label + "超過長度限制。")
    return value


def validate_details(display_name, description, stream_title, stream_description, category, tags):
    """只產生純文字資料；畫面仍須用 Jinja autoescape 或 textContent。"""
    if not isinstance(category, str) or category not in CATEGORIES:
        raise ValueError("不支援的直播分類。")
    if not isinstance(tags, list) or len(tags) > 5:
        raise ValueError("標籤必須是最多五個文字項目。")
    cleaned_tags = []
    for tag in tags:
        tag = _text(tag, 20, "標籤")
        if not tag:
            raise ValueError("標籤不能空白。")
        if tag not in cleaned_tags:
            cleaned_tags.append(tag)
    return {"display_name": validate_display_name(display_name),
            "description": _text(description, 2000, "頻道簡介", multiline=True),
            "stream_title": _text(stream_title, 40, "直播標題"),
            "stream_description": _text(stream_description, 2000, "直播介紹", multiline=True),
            "category": category, "tags": cleaned_tags}


class CatalogStoreMixin:
    _catalog_select = (
        "SELECT c.id, c.owner_user_id, c.slug, c.display_name, c.description, c.created_at, "
        "u.username AS host_name, COALESCE(p.stream_title, '') AS stream_title, "
        "COALESCE(p.stream_description, '') AS stream_description, "
        "COALESCE(p.category, 'just-chatting') AS category, COALESCE(p.tags, '[]') AS tags, "
        "CASE WHEN p.avatar IS NULL THEN 0 ELSE 1 END AS has_avatar, "
        "CASE WHEN p.cover IS NULL THEN 0 ELSE 1 END AS has_cover, "
        "(SELECT COUNT(*) FROM channel_follows f WHERE f.channel_id = c.id) AS follower_count, "
        "EXISTS (SELECT 1 FROM channel_follows f JOIN auth_sessions s ON s.user_id = f.user_id "
        "WHERE f.channel_id = c.id AND s.token_hash = ? AND s.revoked_at IS NULL "
        "AND s.expires_at > ?) AS following "
        "FROM channels c JOIN users u ON u.id = c.owner_user_id "
        "LEFT JOIN channel_profiles p ON p.channel_id = c.id "
        "WHERE c.owner_user_id IS NOT NULL"
    )

    @staticmethod
    def _catalog_row(row):
        if row is None:
            return None
        result = dict(row)
        result["tags"] = json.loads(result["tags"])
        for key in ("has_avatar", "has_cover", "following"):
            result[key] = bool(result[key])
        return result

    def channel_directory(self, token_hash=None):
        with self._connection() as connection, self._cursor(connection) as cursor:
            self._execute(cursor, self._catalog_select + " ORDER BY c.id",
                          (token_hash or "", int(time.time())))
            return [self._catalog_row(row) for row in cursor.fetchall()]

    def channel_details(self, slug, token_hash=None):
        slug = canonicalize_slug(slug)
        with self._connection() as connection, self._cursor(connection) as cursor:
            self._execute(cursor, self._catalog_select + " AND c.slug = ?",
                          (token_hash or "", int(time.time()), slug))
            return self._catalog_row(cursor.fetchone())

    def _catalog_owner(self, cursor, token_hash, slug):
        if not isinstance(token_hash, str) or not token_hash:
            raise ChannelAccessError("登入已失效，請重新登入。")
        user = self._locked_session_user(cursor, token_hash, int(time.time()))
        if user is None:
            raise ChannelAccessError("登入已失效，請重新登入。")
        self._execute(cursor, "SELECT id FROM channels WHERE slug = ? AND owner_user_id = ?"
                      + self.row_lock, (slug, user["id"]))
        channel = cursor.fetchone()
        if channel is None:
            raise ChannelAccessError("只能修改自己的頻道。")
        return channel["id"]

    def _catalog_ensure_profile(self, cursor, channel_id):
        self._execute(cursor, "SELECT channel_id FROM channel_profiles WHERE channel_id = ?", (channel_id,))
        if cursor.fetchone() is None:
            self._execute(cursor, "INSERT INTO channel_profiles (channel_id) VALUES (?)", (channel_id,))

    @retry_conflicts
    def update_channel_details(self, token_hash, slug, display_name, description,
                               stream_title, stream_description, category, tags):
        slug = canonicalize_slug(slug)
        details = validate_details(display_name, description, stream_title, stream_description, category, tags)
        with self._connection(write=True) as connection, self._cursor(connection) as cursor:
            channel_id = self._catalog_owner(cursor, token_hash, slug)
            self._catalog_ensure_profile(cursor, channel_id)
            self._execute(cursor, "UPDATE channels SET display_name = ?, description = ? WHERE id = ?",
                          (details["display_name"], details["description"], channel_id))
            self._execute(cursor, "UPDATE channel_profiles SET stream_title = ?, stream_description = ?, "
                          "category = ?, tags = ? WHERE channel_id = ?",
                          (details["stream_title"], details["stream_description"], details["category"],
                           json.dumps(details["tags"], ensure_ascii=False), channel_id))
            self._execute(cursor, self._catalog_select + " AND c.id = ?",
                          (token_hash, int(time.time()), channel_id))
            return self._catalog_row(cursor.fetchone())

    @retry_conflicts
    def set_channel_image(self, token_hash, slug, kind, data, mime):
        slug = canonicalize_slug(slug)
        if not isinstance(kind, str) or kind not in {"avatar", "cover"}:
            raise ValueError("不支援的頻道圖片類型。")
        if data is not None and (not isinstance(data, bytes) or not 1 <= len(data) <= IMAGE_LIMIT
                                 or mime != "image/jpeg"):
            raise ValueError("頻道圖片須為 256 KB 以內的 JPEG。")
        if data is not None:
            # 延後匯入以避免 thumbnail → database 的循環；解析不持有資料庫寫入鎖。
            from thumbnail import clean_jpeg
            data = clean_jpeg(data)[0]
        with self._connection(write=True) as connection, self._cursor(connection) as cursor:
            channel_id = self._catalog_owner(cursor, token_hash, slug)
            self._catalog_ensure_profile(cursor, channel_id)
            # kind 只可能來自上述固定集合，內容與頻道識別一律使用 SQL 參數。
            self._execute(cursor, f"UPDATE channel_profiles SET {kind} = ?, {kind}_mime = ? WHERE channel_id = ?",
                          (data, mime if data is not None else None, channel_id))

    def channel_image(self, slug, kind):
        slug = canonicalize_slug(slug)
        if not isinstance(kind, str) or kind not in {"avatar", "cover"}:
            raise ValueError("不支援的頻道圖片類型。")
        with self._connection() as connection, self._cursor(connection) as cursor:
            self._execute(cursor, f"SELECT p.{kind}, p.{kind}_mime FROM channel_profiles p "
                          "JOIN channels c ON c.id = p.channel_id WHERE c.slug = ? AND c.owner_user_id IS NOT NULL",
                          (slug,))
            row = cursor.fetchone()
            return (bytes(row[kind]), row[kind + "_mime"]) if row is not None and row[kind] is not None else None

    @retry_conflicts
    def set_channel_follow(self, token_hash, slug, following):
        slug = canonicalize_slug(slug)
        if not isinstance(following, bool):
            raise ValueError("追蹤狀態必須是布林值。")
        with self._connection(write=True) as connection, self._cursor(connection) as cursor:
            if not isinstance(token_hash, str) or not token_hash:
                raise ChannelAccessError("登入已失效，請重新登入。")
            user = self._locked_session_user(cursor, token_hash, int(time.time()))
            if user is None:
                raise ChannelAccessError("登入已失效，請重新登入。")
            self._execute(cursor, "SELECT id, owner_user_id FROM channels WHERE slug = ? "
                          "AND owner_user_id IS NOT NULL" + self.row_lock, (slug,))
            channel = cursor.fetchone()
            if channel is None or channel["owner_user_id"] == user["id"]:
                raise ChannelAccessError("無法追蹤這個頻道。")
            self._execute(cursor, "SELECT 1 FROM channel_follows WHERE user_id = ? AND channel_id = ?",
                          (user["id"], channel["id"]))
            exists = cursor.fetchone() is not None
            if following and not exists:
                self._execute(cursor, "INSERT INTO channel_follows (user_id, channel_id, created_at) VALUES (?, ?, ?)",
                              (user["id"], channel["id"], datetime.now(timezone.utc).isoformat()))
            elif not following and exists:
                self._execute(cursor, "DELETE FROM channel_follows WHERE user_id = ? AND channel_id = ?",
                              (user["id"], channel["id"]))
            return following
