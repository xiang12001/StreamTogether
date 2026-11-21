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

# Unicode 16.0 Default_Ignorable_Code_Point；只用於辨識可見基底，
# 不移除 Emoji 的變體選擇符、連字元或旗幟 tag。
# https://www.unicode.org/Public/16.0.0/ucd/DerivedCoreProperties.txt
_DEFAULT_IGNORABLE_RANGES = (
    (0x00AD, 0x00AD), (0x034F, 0x034F), (0x061C, 0x061C),
    (0x115F, 0x1160), (0x17B4, 0x17B5), (0x180B, 0x180F),
    (0x200B, 0x200F), (0x202A, 0x202E), (0x2060, 0x206F),
    (0x3164, 0x3164), (0xFE00, 0xFE0F), (0xFEFF, 0xFEFF),
    (0xFFA0, 0xFFA0), (0xFFF0, 0xFFF8), (0x1BCA0, 0x1BCA3),
    (0x1D173, 0x1D17A), (0xE0000, 0xE0FFF),
)


def _default_ignorable(char):
    value = ord(char)
    return any(start <= value <= end for start, end in _DEFAULT_IGNORABLE_RANGES)


def _name_format_allowed(char):
    # ZWNJ／ZWJ 用於文字組字及 Emoji；tag 用於合法旗幟組合。
    # 其他可見格式（例如象形文字排版）保留，原本禁止的雙向控制碼仍拒絕。
    value = ord(char)
    return not 0xFFF9 <= value <= 0xFFFB and (
        char in {"\u200c", "\u200d"} or 0xE0020 <= value <= 0xE007F
        or not _default_ignorable(char)
    )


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
    if any(unicodedata.category(char) in {"Cc", "Cs"}
           or (unicodedata.category(char) == "Cf" and not _name_format_allowed(char))
           for char in value):
        raise ValueError("頻道名稱包含不支援的控制字元。")
    name = " ".join(unicodedata.normalize("NFC", value).split())
    if not 1 <= len(name) <= MAX_DISPLAY_NAME:
        raise ValueError("頻道名稱須為 1～80 字。")
    # 至少有一個可見基底；純連字元、變體選擇符、組合標記或空白不能當名稱。
    if not any(unicodedata.category(char)[0] in "LNPS"
               and not _default_ignorable(char) and char != "\u2800" for char in name):
        raise ValueError("頻道名稱至少需要一個可見的文字、數字或符號。")
    return name


def channel_path(slug):
    """PR3 預定的固定觀看路徑；本模組不建立尚未隔離的觀看端點。"""
    return "/channels/" + canonicalize_slug(slug)
