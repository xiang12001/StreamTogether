"""TURN 中繼的短時效帳密（#32）。

直連與 STUN 都打不通的網路（對稱 NAT、學校或公司防火牆）要靠 TURN 伺服器（coturn）轉送影音。
coturn 以「共用密鑰」（use-auth-secret，TURN REST API 的做法）驗證有期限的帳密：

- 帳號是「到期時間:隨機字串」，密碼是 base64(HMAC-SHA1(共用密鑰, 帳號))。
- 共用密鑰只在伺服器，不送到瀏覽器、不寫進靜態檔或日誌；瀏覽器每次向 /api/ice 拿到的帳密都不同，到期就失效。

設定都來自環境變數，TURN_ENABLED 不是 1 時完全不動作，行為與只有 STUN 時相同：

- TURN_URLS：逗號分隔的 turn:／turns: 網址，可帶 ?transport=udp 或 tcp。
- TURN_SHARED_SECRET：與 coturn 的 static-auth-secret 相同，至少 32 字元。
- TURN_TTL_SECONDS：帳密有效秒數（預設 4 小時）。前端在到期前自動更新。
- TURN_RELAY_ONLY：測試用，1 代表瀏覽器只走 TURN（iceTransportPolicy: relay）；預設 0。
"""

import base64
from dataclasses import dataclass, field
import hashlib
import hmac
from ipaddress import IPv6Address
import re
import secrets
import time


DEFAULT_TTL_SECONDS = 4 * 3600
MIN_TTL_SECONDS = 600
MAX_TTL_SECONDS = 24 * 3600
MIN_SECRET_LENGTH = 32
MAX_URLS = 8
# 佔位用的值不能當密鑰；只比對開頭，不會把設定值寫進錯誤訊息。
PLACEHOLDER_PREFIXES = ("change", "replace", "example", "secret", "password")
_URL = re.compile(
    r"turns?:([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:]+\])(?::([0-9]{1,5}))?(?:\?transport=(udp|tcp))?"
)


@dataclass(frozen=True)
class TurnSettings:
    urls: tuple
    # repr 不顯示密鑰，避免意外寫進日誌。
    secret: str = field(repr=False)
    ttl: int = DEFAULT_TTL_SECONDS
    relay_only: bool = False


def turn_urls_from_setting(value):
    """回傳不重複的 TURN 網址；不接受帳密、路徑或其他協定。錯誤訊息不含設定值。"""
    if not isinstance(value, str):
        raise RuntimeError("TURN_URLS 必須是逗號分隔的 TURN URL。")
    urls = []
    for item in value.split(","):
        url = item.strip()
        if not url:
            continue
        match = _URL.fullmatch(url)
        if not match or (match.group(2) and not 1 <= int(match.group(2)) <= 65535):
            raise RuntimeError("TURN_URLS 包含不支援的 TURN URL。")
        # turns 是 TLS，只能走 TCP；寫成 udp 時瀏覽器會略過，直接擋下比較容易發現。
        if url.startswith("turns:") and match.group(3) == "udp":
            raise RuntimeError("TURN_URLS 的 turns 只能使用 transport=tcp。")
        if match.group(1).startswith("["):
            try:
                IPv6Address(match.group(1)[1:-1])
            except ValueError as error:
                raise RuntimeError("TURN_URLS 包含無效的 IPv6 位址。") from error
        if url not in urls:
            urls.append(url)
    if len(urls) > MAX_URLS:
        raise RuntimeError(f"TURN_URLS 最多 {MAX_URLS} 個。")
    return urls


def valid_turn_secret(value):
    return (
        isinstance(value, str) and len(value) >= MIN_SECRET_LENGTH and value == value.strip()
        and not value.lower().startswith(PLACEHOLDER_PREFIXES)
        and not any(ord(char) < 33 or ord(char) == 127 for char in value)
    )


def valid_turn_ttl(value):
    try:
        ttl = int(str(value).strip())
    except (TypeError, ValueError):
        return None
    return ttl if MIN_TTL_SECONDS <= ttl <= MAX_TTL_SECONDS else None


def turn_from_settings(config):
    """依設定建立 TurnSettings；沒有啟用時回傳 None，啟用但不完整時丟出 RuntimeError（不含設定值）。"""
    if str(config.get("TURN_ENABLED") or "0") != "1":
        return None
    urls = turn_urls_from_setting(config.get("TURN_URLS") or "")
    if not urls:
        raise RuntimeError("TURN_ENABLED=1 時必須設定 TURN_URLS。")
    secret = config.get("TURN_SHARED_SECRET")
    if not valid_turn_secret(secret):
        raise RuntimeError(f"TURN_SHARED_SECRET 必須是至少 {MIN_SECRET_LENGTH} 字元的獨立隨機密鑰。")
    ttl = valid_turn_ttl(config.get("TURN_TTL_SECONDS") or DEFAULT_TTL_SECONDS)
    if ttl is None:
        raise RuntimeError(f"TURN_TTL_SECONDS 必須介於 {MIN_TTL_SECONDS} 至 {MAX_TTL_SECONDS} 秒。")
    relay_only = str(config.get("TURN_RELAY_ONLY") or "0") == "1"
    return TurnSettings(urls=tuple(urls), secret=secret, ttl=ttl, relay_only=relay_only)


def turn_password(secret, username):
    digest = hmac.new(secret.encode("utf-8"), username.encode("utf-8"), hashlib.sha1).digest()
    return base64.b64encode(digest).decode("ascii")


def turn_credentials(settings, *, now=time.time, token=secrets.token_hex):
    """每次呼叫都產生新的帳密；帳號不含使用者資料，日誌裡看不出是誰。"""
    username = f"{int(now()) + settings.ttl}:{token(8)}"
    return {"username": username, "credential": turn_password(settings.secret, username)}


def transport_rank(url):
    """TURN 一律優先用 UDP（#80）：TCP 遇到掉封包要整段等重送，延遲會明顯變大，只當備用；TLS（turns:）最後。"""
    if url.startswith("turns:"):
        return 2
    return 1 if url.endswith("?transport=tcp") else 0


def ice_response(stun_servers, settings, **options):
    """/api/ice 的內容。沒有 TURN 時與原本完全相同；有 TURN 時多一筆 iceServers 與帳密的有效秒數。"""
    if settings is None:
        return {"iceServers": stun_servers, "iceTransportPolicy": "all"}
    # 同一優先順序內維持設定的順序（sorted 是穩定排序）。
    turn = {"urls": sorted(settings.urls, key=transport_rank), **turn_credentials(settings, **options)}
    return {
        "iceServers": [*stun_servers, turn],
        "iceTransportPolicy": "relay" if settings.relay_only else "all",
        "credentialTtl": settings.ttl,
    }
