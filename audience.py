"""觀眾名單與本場統計（#25）：只給目前開播的主播。

- audience:list {stream_id}：目前人數、本場峰值、累計不重複觀眾、本場留言數，以及在線的登入觀眾名稱；
  訪客只給人數。名稱附聊天室徽章用的帳號代號（guest），主播可以直接邀請連麥（cohost.py 用同一個代號）。
  invitable 代表這位觀眾的觀看頁已登記連麥（COHOST_ENABLED 且已載入），而且目前沒有連麥或邀請。
- audience:summary {}：上一場的摘要（停播、主播斷線或登出時由 webrtc.stop 留下），只給同一次登入的主播。
- 人數規則與 viewers:count 相同（webrtc.LiveRoom.audience）：同帳號多個分頁算一人、主播自己的觀看頁不算、
  訪客依連線計算。不送帳號 id、登入 token 或連線 id。
- 只在記憶體；限流每條連線 10 秒 20 次，斷線清除。
"""

from flask import current_app, request

from auth import get_current_user, session_token_hash
from chat import author_key
from database import StorageError
from interactions import SlidingWindowLimiter
from rooms import extension
from webrtc import WEBRTC_NAMESPACE


LIST_LIMIT = 20
LIST_WINDOW_SECONDS = 10
MAX_ID_LENGTH = 128


class AudienceState:
    def __init__(self):
        self.limiter = SlidingWindowLimiter(LIST_LIMIT, LIST_WINDOW_SECONDS)


def _failure(code, message):
    return {"ok": False, "code": code, "error": message}


def audience_view(live_room, cohost=None):
    """呼叫端須持有 room.lock：主播看到的名單與統計。"""
    excluded = {live_room.broadcaster_user_id, live_room.owner_user_id} - {None}
    names = {}
    guests = 0
    for sid in live_room.viewers:
        account = live_room.viewer_accounts.get(sid)
        if account is None:
            guests += 1
        elif account["user_id"] not in excluded:
            names[account["user_id"]] = account["name"]
    present = set()
    busy = True
    if cohost is not None:
        present = {member["key"] for sid, member in cohost.presence.items() if sid in live_room.viewers}
        busy = cohost.session is not None
    viewers = []
    for user_id, name in sorted(names.items(), key=lambda item: item[1]):
        key = author_key(user_id)
        viewers.append({"name": name, "guest": key, "invitable": not busy and key in present})
    return {
        "stream_id": live_room.stream_id, "count": live_room.audience_count(),
        "peak": live_room.stream_peak, "unique": len(live_room.stream_audience), "chat": live_room.stream_chat,
        "started_at": live_room.started_at, "viewers": viewers, "guests": guests,
    }


def register_audience_handlers(socketio):
    app = current_app._get_current_object()
    app.extensions["audience"] = AudienceState()

    def state():
        return extension("audience")

    def cohost_state():
        if not current_app.config.get("COHOST_ENABLED", False):
            return None
        try:
            return extension("cohost")
        except KeyError:
            return None

    def current_user():
        try:
            return get_current_user(), session_token_hash(), None
        except StorageError:
            current_app.logger.error("讀取觀眾名單時無法驗證主播登入。")
            return None, None, _failure("STORAGE_ERROR", "暫時無法驗證登入，請稍後再試。")

    def list_audience(data=None):
        if not isinstance(data, dict) or not isinstance(data.get("stream_id"), str) \
                or not 0 < len(data["stream_id"]) <= MAX_ID_LENGTH:
            return _failure("INVALID_INPUT", "直播場次格式不正確。")
        user, token_hash, failure = current_user()
        if failure:
            return failure
        live_room = extension("webrtc_room")
        with live_room.lock:
            if not (user is not None and token_hash is not None and live_room.broadcaster_id == request.sid
                    and live_room.broadcaster_session_id == token_hash
                    and live_room.broadcaster_user_id == user["id"]
                    and live_room.stream_id is not None and data["stream_id"] == live_room.stream_id):
                return _failure("HOST_REQUIRED", "只有目前開播的主播可以看觀眾名單。")
            if not state().limiter.allow(request.sid):
                return _failure("RATE_LIMITED", "讀取太頻繁，請稍後再試。")
            return {"ok": True, **audience_view(live_room, cohost_state())}

    def summary(data=None):
        user, token_hash, failure = current_user()
        if failure:
            return failure
        if user is None or token_hash is None:
            return _failure("AUTH_REQUIRED", "請登入後再看直播摘要。")
        live_room = extension("webrtc_room")
        with live_room.lock:
            if not state().limiter.allow(request.sid):
                return _failure("RATE_LIMITED", "讀取太頻繁，請稍後再試。")
            saved = live_room.last_summary
            if saved is None or saved.get("token") != token_hash:
                return {"ok": True, "summary": None}
            return {"ok": True, "summary": {key: value for key, value in saved.items() if key != "token"}}

    def connection_closed(sid):
        state().limiter.forget(sid)

    socketio.on_event("audience:list", list_audience, namespace=WEBRTC_NAMESPACE)
    socketio.on_event("audience:summary", summary, namespace=WEBRTC_NAMESPACE)
    app.extensions["audience_connection_closed"] = connection_closed
