"""頻道的公開識別規則；顯示名稱與固定分享網址分開管理。"""

import re
import secrets
import unicodedata


RESERVED_SLUGS = frozenset({
    "admin", "api", "auth", "broadcast", "channels", "chat", "health",
    "help", "login", "logout", "register", "settings", "static", "studio",
    "support", "system", "watch", "legacy-room", "socket-io",
})
LEGACY_SLUG = "legacy-room"
MAX_DISPLAY_NAME = 80


def canonicalize_slug(value):
    """只接受 ASCII 英數與單一連字號；英文大小寫共用同一網址。

    中文、空格、全形字、斜線、百分比編碼與特殊符號不偷偷轉成其他網址，
    而是清楚拒絕。中文及 Emoji 請放在顯示名稱。
    """
    if not isinstance(value, str) or not value.isascii():
        raise ValueError("頻道網址請使用英文、數字與連字號。")
    slug = value.lower()
    if not 3 <= len(slug) <= 48 or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", slug):
        raise ValueError("頻道網址須為 3～48 字元，不能有空格或連續、頭尾連字號。")
    if slug in RESERVED_SLUGS:
        raise ValueError("這個頻道網址為系統保留名稱。")
    return slug


def new_channel_slug():
    """隨機公開代號不暴露資料庫 id；唯一限制仍由資料庫保護。"""
    return "ch-" + secrets.token_hex(8)


def validate_display_name(value):
    if not isinstance(value, str):
        raise ValueError("頻道名稱必須是文字。")
    # 先檢查控制字元，不能讓換行／雙向文字控制碼被正規化後隱藏。
    if any(unicodedata.category(char) in {"Cc", "Cs", "Cf"} and char != "\u200d"
           for char in value):
        raise ValueError("頻道名稱包含不支援的控制字元。")
    name = " ".join(unicodedata.normalize("NFC", value).split())
    if not 1 <= len(name) <= MAX_DISPLAY_NAME:
        raise ValueError("頻道名稱須為 1～80 字。")
    return name


def channel_path(slug):
    """PR3 預定的固定觀看路徑；本模組不建立尚未隔離的觀看端點。"""
    return "/channels/" + canonicalize_slug(slug)
