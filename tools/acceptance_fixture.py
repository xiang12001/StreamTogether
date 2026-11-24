"""僅供全新隔離 SQLite 的六角色驗收資料，不改變正式網站授權。

新增帳號與頻道設定只經由網站既有的表單及 CSRF 流程。唯讀預檢先核對
所有既有帳號與擁有者；任何衝突都拒絕，不以覆寫資料方式修復。完整資料
再次 seed 時只執行唯讀驗證，不登入、不更動 session 或資料庫。
"""

from contextlib import closing
from html import unescape
import json
from pathlib import Path
import re
import sqlite3
from urllib.parse import urlsplit

from werkzeug.security import check_password_hash

from tools.acceptance_safety import require_workspace


ROLE_SPECS = (
    {"username": "JointHostA", "test_role": "host", "room": "A"},
    {"username": "JointHostB", "test_role": "host", "room": "B"},
    {"username": "JointA1", "test_role": "viewer", "room": "A"},
    {"username": "JointA2", "test_role": "viewer", "room": "A"},
    {"username": "JointB1", "test_role": "viewer", "room": "B"},
    {"username": "JointB2", "test_role": "viewer", "room": "B"},
)
HOST_PROFILES = {
    "A": {"display_name": "A 頻道 🧑‍💻", "description": "A 的聯合驗收頻道",
          "stream_title": "PR20-A", "stream_description": "A 的直播測試",
          "category": "technology", "tags": ["A", "驗收"]},
    "B": {"display_name": "B 音樂頻道 🎵", "description": "B 的聯合驗收頻道",
          "stream_title": "PR20-B", "stream_description": "B 的直播測試",
          "category": "music", "tags": ["B", "驗收"]},
}
_BASE_URL = "http://127.0.0.1"
_SLUG = re.compile(r"ch-[0-9a-f]{16}\Z")
_INPUT = re.compile(r"<input\b[^>]*>", re.IGNORECASE)
_ATTRIBUTE = re.compile(r'''([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(["'])(.*?)\2''', re.DOTALL)
_READ_COLUMNS = {
    "sqlite_master": {"name", "type"},
    "users": {"id", "username", "username_key", "password_hash"},
    "channels": {"id", "owner_user_id", "slug", "display_name", "description"},
    "channel_profiles": {"channel_id", "stream_title", "stream_description", "category",
                         "tags", "avatar", "cover", "avatar_mime", "cover_mime"},
}


def _workspace_database(app, root, password):
    require_workspace(root)
    root = Path(root).resolve(strict=True)
    database = root / "db" / "acceptance.sqlite3"
    if (not isinstance(password, str) or not 8 <= len(password) <= 128
            or password.isspace() or "\x00" in password):
        raise RuntimeError("驗收密碼格式不符合網站要求。")
    try:
        password.encode("utf-8")
    except UnicodeError:
        raise RuntimeError("驗收密碼格式不符合網站要求。") from None
    configured = Path(app.config.get("SQLITE_PATH", ""))
    if (str(app.config.get("DATABASE_BACKEND", "")).strip().lower() != "sqlite"
            or app.config.get("MULTIROOM_ENABLED") is not True
            or app.config.get("CHANNEL_PAGES_ENABLED") is not True
            or not configured.is_absolute() or configured.resolve() != database
            or database.is_symlink() or database.parent.is_symlink()
            or not database.is_file()):
        raise RuntimeError("拒絕操作：網站未指向完整遷移的隔離驗收 SQLite。")
    return database


def _readonly_authorizer(action, table, column, _database, _source):
    if action == sqlite3.SQLITE_READ:
        return (sqlite3.SQLITE_OK if table in _READ_COLUMNS
                and column in _READ_COLUMNS[table] else sqlite3.SQLITE_DENY)
    if action in {sqlite3.SQLITE_SELECT, sqlite3.SQLITE_TRANSACTION}:
        return sqlite3.SQLITE_OK
    return sqlite3.SQLITE_DENY


def _default_profile(username):
    return {"display_name": username, "description": "", "stream_title": "",
            "stream_description": "", "category": "just-chatting", "tags": []}


def _state(app, root, password):
    """只有固定表與欄位的 SELECT；密碼雜湊不離開本函式。"""
    database = _workspace_database(app, root, password)
    try:
        with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as connection:
            connection.row_factory = sqlite3.Row
            connection.execute("PRAGMA query_only = ON")
            connection.set_authorizer(_readonly_authorizer)
            connection.execute("BEGIN")
            schema = connection.execute(
                "SELECT name, type FROM sqlite_master WHERE name IN "
                "('users', 'channels', 'channel_profiles')"
            ).fetchall()
            if {tuple(row) for row in schema} != {
                    ("users", "table"), ("channels", "table"), ("channel_profiles", "table")}:
                raise RuntimeError("驗收 SQLite 缺少必要資料表，或資料表型態不符。")
            users = connection.execute(
                "SELECT id, username, username_key, password_hash FROM users ORDER BY id"
            ).fetchall()
            channels = connection.execute(
                "SELECT id, owner_user_id, slug, display_name, description FROM channels ORDER BY id"
            ).fetchall()
            profiles = connection.execute(
                "SELECT channel_id, stream_title, stream_description, category, tags, "
                "CASE WHEN avatar IS NULL THEN 0 ELSE 1 END AS has_avatar, "
                "CASE WHEN cover IS NULL THEN 0 ELSE 1 END AS has_cover, avatar_mime, cover_mime "
                "FROM channel_profiles ORDER BY channel_id"
            ).fetchall()
            connection.rollback()
    except sqlite3.Error:
        raise RuntimeError("無法唯讀核對隔離驗收資料庫；未初始化任何帳號。") from None

    specs = {role["username"]: role for role in ROLE_SPECS}
    if any(row["username"] not in specs for row in users):
        raise RuntimeError("驗收資料包含六角色以外的帳號；拒絕新增或覆寫。")
    users_by_name = {}
    for user in users:
        username = user["username"]
        if username in users_by_name or user["username_key"] != username.casefold():
            raise RuntimeError("驗收帳號識別不一致；拒絕新增或覆寫。")
        try:
            matching = check_password_hash(user["password_hash"], password)
        except (ValueError, TypeError):
            matching = False
        if not matching:
            raise RuntimeError("既有驗收帳號密碼不符；拒絕重設或覆寫。")
        users_by_name[username] = {"id": user["id"], "username": username}

    user_ids = {user["id"] for user in users_by_name.values()}
    owners = {}
    legacy = []
    for channel in channels:
        owner = channel["owner_user_id"]
        if owner is None:
            legacy.append(channel)
        elif owner not in user_ids or owner in owners or not _SLUG.fullmatch(channel["slug"]):
            raise RuntimeError("驗收頻道擁有者或固定網址不一致；拒絕修改。")
        else:
            owners[owner] = dict(channel)
    if (len(legacy) != 1 or legacy[0]["id"] != 1 or legacy[0]["slug"] != "legacy-room"
            or set(owners) != user_ids):
        raise RuntimeError("驗收帳號與頻道不是一對一對應；拒絕修改。")
    channel_ids = {row["id"] for row in channels}
    profile_by_id = {}
    for profile in profiles:
        if profile["channel_id"] not in channel_ids or profile["channel_id"] in profile_by_id:
            raise RuntimeError("驗收頻道設定關聯錯誤；拒絕修改。")
        if (profile["has_avatar"] or profile["has_cover"] or profile["avatar_mime"] is not None
                or profile["cover_mime"] is not None):
            raise RuntimeError("驗收資料已有圖片變更；請使用新的隔離工作目錄。")
        profile_by_id[profile["channel_id"]] = dict(profile)
    # legacy 不參與六角色設定，不能帶入舊測試的自訂 profile。
    if legacy[0]["id"] in profile_by_id:
        row = profile_by_id[legacy[0]["id"]]
        if (row["stream_title"], row["stream_description"], row["category"], row["tags"]) != (
                "", "", "just-chatting", "[]"):
            raise RuntimeError("歷史共用頻道已有自訂資料；請使用新的隔離工作目錄。")

    state = {}
    for username, user in users_by_name.items():
        channel = owners[user["id"]]
        profile = profile_by_id.get(channel["id"])
        details = {"display_name": channel["display_name"], "description": channel["description"],
                   "stream_title": profile["stream_title"] if profile else "",
                   "stream_description": profile["stream_description"] if profile else "",
                   "category": profile["category"] if profile else "just-chatting"}
        try:
            details["tags"] = json.loads(profile["tags"]) if profile else []
        except (TypeError, ValueError):
            raise RuntimeError("驗收頻道標籤不是有效設定；拒絕修改。") from None
        spec = specs[username]
        expected = HOST_PROFILES[spec["room"]] if spec["test_role"] == "host" else _default_profile(username)
        default = _default_profile(username)
        if details != default and details != expected:
            raise RuntimeError("驗收頻道已有非預期設定；拒絕覆寫，請使用新的隔離工作目錄。")
        state[username] = {**user, "slug": channel["slug"], "channel_id": channel["id"],
                           "details": details, "ready": details == expected}
    return state


def _result(state):
    if set(state) != {role["username"] for role in ROLE_SPECS} or not all(
            item["ready"] for item in state.values()):
        raise RuntimeError("六角色驗收資料尚未完整；未變更現有資料。")
    roles = []
    for spec in ROLE_SPECS:
        own = state[spec["username"]]
        watch = state["JointHost" + spec["room"]]
        roles.append({**spec, "user_id": own["id"], "owned_slug": own["slug"],
                      "watch_slug": watch["slug"], "display_name": own["details"]["display_name"],
                      "category": own["details"]["category"],
                      "watch_display_name": watch["details"]["display_name"],
                      "watch_category": watch["details"]["category"]})
    return {"status": "PASS", "roles": roles,
            "counts": {"users": 6, "channels": 7, "owned_channels": 6,
                       "hosts": 2, "viewers": 4, "rooms": 2}}


def _csrf_from(response):
    if response.status_code != 200:
        raise RuntimeError("驗收表單無法正常開啟；停止初始化。")
    for tag in _INPUT.findall(response.get_data(as_text=True)):
        attributes = {name.lower(): unescape(value) for name, _, value in _ATTRIBUTE.findall(tag)}
        token = attributes.get("value", "")
        if attributes.get("name") == "csrf_token" and attributes.get("type", "").lower() == "hidden":
            if len(token) >= 32:
                return token
    raise RuntimeError("網站未提供正常的 CSRF 表單；停止初始化。")


def _submit(client, path, fields):
    token = _csrf_from(client.get(path, base_url=_BASE_URL))
    response = client.post(path, base_url=_BASE_URL, data={**fields, "csrf_token": token})
    location = urlsplit(response.headers.get("Location", ""))
    if (response.status_code != 302 or location.scheme or location.netloc
            or location.path not in {"/", "/settings/channel"}):
        raise RuntimeError("網站拒絕驗收表單；已停止，保留可檢查的部分資料。")
    return response


def _register(client, username, password):
    _submit(client, "/register", {"username": username, "password": password,
                                 "password_confirm": password})


def _login(client, username, password):
    _submit(client, "/login", {"username": username, "password": password})


def _logout(client):
    _submit(client, "/logout", {})


def _assert_login_owner(client, state, username):
    response = client.get("/api/channel/me", base_url=_BASE_URL)
    data = response.get_json(silent=True)
    if (response.status_code != 200 or not isinstance(data, dict)
            or data.get("slug") != state[username]["slug"]):
        raise RuntimeError("網站回傳的登入頻道擁有者不符；停止初始化。")


def seed_roles(app, root: Path, password: str) -> dict:
    """預檢整份資料後，經正常表單補齊缺少的角色及預設主播設定。

    資料完整時完全唯讀。若表單中途失敗，保留既有成功步驟供檢查；下一次
    可在相同密碼且所有資料仍符合預期時補齊，不刪除或回滾使用者資料。
    """
    try:
        state = _state(app, root, password)
        if len(state) == len(ROLE_SPECS) and all(row["ready"] for row in state.values()):
            return _result(state)
        for spec in ROLE_SPECS:
            username = spec["username"]
            # 在任何寫入前再次核對所有現有角色，避免默默修正衝突。
            state = _state(app, root, password)
            existing = state.get(username)
            if existing is not None and existing["ready"]:
                continue
            with app.test_client() as client:
                signed_in = False
                try:
                    if existing is None:
                        _register(client, username, password)
                    else:
                        _login(client, username, password)
                    signed_in = True
                    state = _state(app, root, password)
                    _assert_login_owner(client, state, username)
                    if spec["test_role"] == "host" and not state[username]["ready"]:
                        profile = HOST_PROFILES[spec["room"]]
                        _submit(client, "/settings/channel", {
                            **profile, "tags": ", ".join(profile["tags"]),
                            "slug": state[username]["slug"],
                        })
                finally:
                    if signed_in:
                        _logout(client)
        return _result(_state(app, root, password))
    except RuntimeError:
        raise
    except Exception:
        raise RuntimeError("驗收初始化未完成；已停止，請檢查隔離測試紀錄。") from None


def verify_roles(app, root: Path, password: str) -> dict:
    """唯讀驗證六角色、密碼、頻道所有權及觀看分組，不建立登入 session。"""
    try:
        return _result(_state(app, root, password))
    except RuntimeError:
        raise
    except Exception:
        raise RuntimeError("無法完成六角色唯讀驗證；未變更資料。") from None
