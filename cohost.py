"""連麥（#24）：一位登入觀眾上台，畫面與聲音由主播合成後播給所有觀眾。

- 上台方式：觀眾申請 → 主播核准；或主播邀請在線的登入觀眾（可以是另一位主播）→ 對方接受。
  兩種都要來賓在自己的頁面按「上台」才送出畫面與聲音。同時最多一位來賓（邀請中也算）。
- 伺服器只做配對、權限與訊號轉送：影音走來賓 → 主播的新 PeerConnection，不經過伺服器。
- 狀態只在記憶體（extensions["cohost"]，多房間每個頻道一份），由 room.lock 保護；不寫資料庫、不寫日誌。
- 對外只用聊天室徽章的帳號代號（chat.author_key）代表帳號，不送帳號 id、登入 token 或其他人的 sid。
  主播收到來賓的觀眾連線 id（viewer_id），用來把那條下行換成不含來賓聲音的混音（mix-minus）。
- 會建立狀態的事件（hello、request、accept）在 room.lock 內驗證登入，與 broadcast:start 相同：
  登出先撤銷 token 再取得鎖清理，不會留下已登出的人。
- 主播事件沿用 captions.py 的主播條件：同一條連線、同一次登入、同一個帳號、同一場直播。
- 功能開關 COHOST_ENABLED（預設 1）；關閉時所有 cohost:* 事件回 COHOST_DISABLED，頁面不顯示按鈕也不載入腳本。
- #22（主播短暫斷線）進入寬限時呼叫 extensions["cohost_end"]（end_cohost）直接結束連麥。
"""

import math
import time
from uuid import uuid4

from flask import current_app, request

from auth import get_current_user, session_token_hash
from chat import CHAT_NAMESPACE, CHAT_ROOM, author_key, is_muted
from database import StorageError
from interactions import SlidingWindowLimiter
from rooms import extension, room_extensions
from webrtc import WEBRTC_NAMESPACE, _candidate, _description


INVITE_SECONDS = 30
CONNECT_SECONDS = 20
COOLDOWN_SECONDS = 60
MAX_REQUESTS = 20
MAX_ID_LENGTH = 128
# 申請：每帳號 60 秒 3 次；邀請與拒絕：每次主播登入 60 秒 10 次。
REQUEST_LIMIT = (3, 60)
HOST_ACTION_LIMIT = (10, 60)
# 上行訊號：每條上行、每個方向 10 秒內 ICE 120 個、offer／answer 10 個（與 #20 的 ICE 相同）。
ICE_LIMIT = (120, 10)
SDP_LIMIT = (10, 10)
# 其他事件：每條連線 10 秒 20 次。
EVENT_LIMIT = (20, 10)
# 頁面可以帶的結束原因；其餘一律視為 "ended"。
CLIENT_REASONS = frozenset({"ended", "timeout", "failed", "unsupported"})
INVITED, CONNECTING, LIVE = "invited", "connecting", "live"

MESSAGES = {
    "COHOST_DISABLED": "連麥功能目前關閉。",
    "AUTH_REQUIRED": "請登入後再使用連麥。",
    "HOST_REQUIRED": "只有目前開播的主播可以操作連麥。",
    "GUEST_REQUIRED": "這個邀請不是給這個連線的，或已經失效。",
    "NOT_LIVE": "直播已結束或換場，請重新整理。",
    "JOIN_REQUIRED": "請先進入觀看頁再申請。",
    "COHOST_BUSY": "主播目前已有來賓或邀請，請稍後再試。",
    "SELF_GUEST": "主播不能邀請自己的帳號上台。",
    "NOT_ONLINE": "這位觀眾已離開，請重新整理名單。",
    "INVITE_EXPIRED": "邀請已過期或已取消。",
    "COOLDOWN": "請稍後再試。",
    "QUEUE_FULL": "申請的人太多了，請稍後再試。",
    "RATE_LIMITED": "操作太頻繁，請稍後再試。",
    "INVALID_INPUT": "連麥資料格式不正確。",
    "STORAGE_ERROR": "暫時無法驗證登入，請稍後再試。",
}


def _failure(code, message=None, **extra):
    return {"ok": False, "code": code, "error": message or MESSAGES[code], **extra}


def _identifier(value):
    return isinstance(value, str) and 0 < len(value) <= MAX_ID_LENGTH


class CohostState:
    """每個應用程式一份（多房間時每個頻道一份）；呼叫端須持有 room.lock。clock 可在測試替換。"""

    def __init__(self, clock=time.monotonic):
        self.clock = clock
        now = lambda: self.clock()  # noqa: E731 - 限流器建立後仍跟著測試替換的時鐘
        # sid → {user_id, name, token, key, order}；只登記登入的觀看頁。
        self.presence = {}
        self.registration_order = 0
        # 帳號 id → {sid, name, key, token, at}；依時間排序。
        self.requests = {}
        # 申請所屬的場次；換場時清空。
        self.requests_stream = None
        # 目前的邀請或連麥；None 代表沒有。
        self.session = None
        # (帳號 id, "request"／"invite") → 冷卻到期時間。
        self.cooldown = {}
        self.request_limiter = SlidingWindowLimiter(*REQUEST_LIMIT, clock=now)
        self.host_limiter = SlidingWindowLimiter(*HOST_ACTION_LIMIT, clock=now)
        self.ice_limiter = SlidingWindowLimiter(*ICE_LIMIT, clock=now)
        self.sdp_limiter = SlidingWindowLimiter(*SDP_LIMIT, clock=now)
        self.event_limiter = SlidingWindowLimiter(*EVENT_LIMIT, clock=now)

    def cooling(self, user_id, kind):
        """回傳剩餘冷卻秒數（先四捨五入到毫秒再無條件進位，最多 COOLDOWN_SECONDS）；沒有冷卻時為 0。"""
        until = self.cooldown.get((user_id, kind))
        if until is None:
            return 0
        # 時鐘數值大時，期限與現在相減有浮點誤差（例如 60.00000000001455、59.00000000001455），
        # 直接無條件進位會多出 1 秒；先四捨五入到毫秒去掉誤差。
        left = round(until - self.clock(), 3)
        if left <= 0:
            self.cooldown.pop((user_id, kind), None)
            return 0
        return min(COOLDOWN_SECONDS, math.ceil(left))

    def start_cooldown(self, user_id, kind):
        self.cooldown[(user_id, kind)] = self.clock() + COOLDOWN_SECONDS


def _public_requests(cohost):
    return [{"guest": item["key"], "name": item["name"]}
            for item in sorted(cohost.requests.values(), key=lambda item: item["at"])]


def _session_view(session, *, host=False):
    """主播看到的狀態含連線資料；觀眾只看到公開欄位及版面能力。"""
    if session is None:
        return None
    view = {"phase": session["phase"], "name": session["name"], "guest": session["key"]}
    if session.get("split_layout") is True:
        view["split_layout"] = True
    if host:
        view.update({"invite_id": session["invite_id"], "connection_id": session["connection_id"],
                     "viewer_id": session["guest_sid"], "via": session["via"]})
    return view


def register_cohost_handlers(socketio):
    """須在 app context 內呼叫；回傳登出時的撤銷函式（每個房間呼叫一次）。"""
    app = current_app._get_current_object()
    app.extensions["cohost"] = CohostState()

    def state():
        return extension("cohost")

    def room():
        return extension("webrtc_room")

    def enabled():
        return bool(current_app.config.get("COHOST_ENABLED", True))

    def emit(event, payload, target=None):
        socketio.emit(event, payload, to=target, namespace=WEBRTC_NAMESPACE)

    def emit_to(live_room, sid, event, payload):
        # 只送給仍在線上的連線：斷線中的 sid 在多房間會被視為跨房通知而拒絕。
        if sid is not None and sid in live_room.connected:
            emit(event, payload, sid)

    def chat_guest(key):
        # 聊天室「來賓」徽章：與 chat:host 相同的做法；新聊天連線在 chat:history 之後補送（chat.py）。
        extensions = room_extensions()
        if extensions.get("chat_guest") == key:
            return
        extensions["chat_guest"] = key
        extensions["socketio"].emit("chat:guest", {"guest": key}, to=CHAT_ROOM, namespace=CHAT_NAMESPACE)

    def notify_requests(cohost, live_room):
        if live_room.broadcaster_id is not None:
            emit_to(live_room, live_room.broadcaster_id, "cohost:requests",
                    {"stream_id": live_room.stream_id, "requests": _public_requests(cohost)})

    def end_session(cohost, live_room, reason, by="server"):
        """結束邀請或連麥：通知雙方；已經上台時再通知全房與聊天室。呼叫端須持有 room.lock。"""
        session = cohost.session
        if session is None:
            return False
        cohost.session = None
        payload = {"stream_id": session["stream_id"], "invite_id": session["invite_id"],
                   "connection_id": session["connection_id"], "reason": reason, "by": by}
        for sid in dict.fromkeys((session["host_sid"], session["guest_sid"])):
            emit_to(live_room, sid, "cohost:ended", payload)
        for limiter in (cohost.ice_limiter, cohost.sdp_limiter):
            for direction in ("host", "guest"):
                limiter.forget((session["connection_id"], direction))
        if session["phase"] == LIVE:
            emit("cohost:state", {"stream_id": session["stream_id"], "active": False, "name": "", "guest": None})
            chat_guest(None)
        return True

    def expire(cohost, live_room):
        session = cohost.session
        if session is not None and session["phase"] != LIVE and cohost.clock() > session["deadline"]:
            end_session(cohost, live_room, "timeout")

    def current_user():
        """回傳 (user, token_hash, failure)。"""
        try:
            return get_current_user(), session_token_hash(), None
        except StorageError:
            current_app.logger.error("連麥時無法驗證登入。")
            return None, None, _failure("STORAGE_ERROR")

    def is_current_host(live_room, user, token_hash, stream_id):
        return bool(
            user is not None and token_hash is not None
            and live_room.broadcaster_id == request.sid
            and live_room.broadcaster_session_id == token_hash
            and live_room.broadcaster_user_id == user["id"]
            and live_room.stream_id is not None and stream_id == live_room.stream_id
        )

    def register(member_sid, user, token_hash):
        cohost = state()
        # 呼叫端持有房間鎖，同一時刻登記也有明確的順序。
        cohost.registration_order += 1
        cohost.presence[member_sid] = {
            "user_id": user["id"], "name": user["username"], "token": token_hash,
            "key": author_key(user["id"]), "order": cohost.registration_order,
        }

    def online(cohost, live_room):
        """在線的登入觀眾（同帳號多個分頁只列一次），不含主播帳號與目前的來賓。"""
        guest_id = cohost.session["guest_user_id"] if cohost.session else None
        seen = {}
        for sid, member in cohost.presence.items():
            if sid not in live_room.viewers or member["user_id"] in (live_room.broadcaster_user_id, guest_id):
                continue
            if member["user_id"] not in seen or member["order"] > seen[member["user_id"]]["order"]:
                seen[member["user_id"]] = member
        return [{"guest": member["key"], "name": member["name"], "requested": user_id in cohost.requests}
                for user_id, member in sorted(seen.items(), key=lambda item: item[1]["name"])]

    def on(event, *, limited=True):
        def decorator(handler):
            def wrapped(data=None):
                if not enabled():
                    return _failure("COHOST_DISABLED")
                if data is None:
                    data = {}
                if not isinstance(data, dict):
                    return _failure("INVALID_INPUT")
                if limited and not state().event_limiter.allow(request.sid, event):
                    return _failure("RATE_LIMITED")
                return handler(data)
            wrapped.__name__ = handler.__name__
            socketio.on_event(event, wrapped, namespace=WEBRTC_NAMESPACE)
            return handler
        return decorator

    # ===== 觀眾 =====

    @on("cohost:hello")
    def hello(data):
        live_room, cohost = room(), state()
        with live_room.lock:
            if request.sid not in live_room.viewers:
                return _failure("JOIN_REQUIRED")
            user, token_hash, failure = current_user()
            if failure:
                return failure
            expire(cohost, live_room)
            if user is not None and token_hash is not None:
                register(request.sid, user, token_hash)
            else:
                cohost.presence.pop(request.sid, None)
            live = cohost.session if cohost.session and cohost.session["phase"] == LIVE else None
            return {
                "ok": True, "logged_in": user is not None,
                "active": _session_view(live), "stream_id": live_room.stream_id,
                "requested": user is not None and user["id"] in cohost.requests,
            }

    @on("cohost:request", limited=False)
    def request_stage(data):
        if not _identifier(data.get("stream_id")):
            return _failure("INVALID_INPUT")
        live_room, cohost = room(), state()
        with live_room.lock:
            user, token_hash, failure = current_user()
            if failure:
                return failure
            if user is None or token_hash is None:
                return _failure("AUTH_REQUIRED")
            if live_room.stream_id is None or data["stream_id"] != live_room.stream_id:
                return _failure("NOT_LIVE")
            if request.sid not in live_room.viewers:
                return _failure("JOIN_REQUIRED")
            if user["id"] == live_room.broadcaster_user_id:
                return _failure("SELF_GUEST", "主播帳號不能申請上台。")
            # 本場被禁言的帳號（#31）不能申請上台。
            if is_muted(user["id"]):
                return _failure("MUTED", "主播已在本場禁止你發言，不能申請上台。")
            expire(cohost, live_room)
            if cohost.session is not None and cohost.session["guest_user_id"] == user["id"]:
                return _failure("COHOST_BUSY", "你已經被邀請或正在連麥。")
            wait = cohost.cooling(user["id"], "request")
            if wait:
                return _failure("COOLDOWN", f"主播剛拒絕了申請，請 {wait} 秒後再試。", retry_in=wait)
            register(request.sid, user, token_hash)
            if user["id"] not in cohost.requests:
                if len(cohost.requests) >= MAX_REQUESTS:
                    return _failure("QUEUE_FULL")
                # 通過檢查才計數：格式錯誤或被拒的申請不占額度。
                if not cohost.request_limiter.allow(user["id"]):
                    return _failure("RATE_LIMITED")
            cohost.requests_stream = live_room.stream_id
            cohost.requests[user["id"]] = {
                "sid": request.sid, "name": user["username"], "key": author_key(user["id"]),
                "token": token_hash, "at": cohost.requests.get(user["id"], {}).get("at", cohost.clock()),
            }
            notify_requests(cohost, live_room)
            return {"ok": True}

    @on("cohost:cancel")
    def cancel(data):
        live_room, cohost = room(), state()
        with live_room.lock:
            member = cohost.presence.get(request.sid)
            removed = [user_id for user_id, item in cohost.requests.items()
                       if item["sid"] == request.sid or (member and user_id == member["user_id"])]
            for user_id in removed:
                del cohost.requests[user_id]
            if removed:
                notify_requests(cohost, live_room)
            return {"ok": True}

    @on("cohost:accept")
    def accept(data):
        live_room, cohost = room(), state()
        with live_room.lock:
            expire(cohost, live_room)
            session = cohost.session
            if (session is None or session["phase"] != INVITED or data.get("invite_id") != session["invite_id"]):
                return _failure("INVITE_EXPIRED")
            if session["guest_sid"] != request.sid:
                return _failure("GUEST_REQUIRED")
            user, token_hash, failure = current_user()
            if failure:
                return failure
            if user is None or user["id"] != session["guest_user_id"] or token_hash != session["guest_token"]:
                end_session(cohost, live_room, "logged_out")
                return _failure("AUTH_REQUIRED")
            session.update(phase=CONNECTING, connection_id=str(uuid4()), deadline=cohost.clock() + CONNECT_SECONDS)
            emit_to(live_room, session["host_sid"], "cohost:accepted", {
                "stream_id": session["stream_id"], "invite_id": session["invite_id"],
                "connection_id": session["connection_id"], "viewer_id": session["guest_sid"],
                "guest": session["key"], "name": session["name"],
            })
            return {"ok": True, "stream_id": session["stream_id"], "connection_id": session["connection_id"],
                    "host_id": session["host_sid"], "connect_seconds": CONNECT_SECONDS}

    @on("cohost:decline")
    def decline(data):
        live_room, cohost = room(), state()
        with live_room.lock:
            expire(cohost, live_room)
            session = cohost.session
            if (session is None or session["phase"] != INVITED or data.get("invite_id") != session["invite_id"]
                    or session["guest_sid"] != request.sid):
                return _failure("INVITE_EXPIRED")
            cohost.start_cooldown(session["guest_user_id"], "invite")
            end_session(cohost, live_room, "declined", by="guest")
            return {"ok": True}

    # ===== 主播 =====

    def host_event(handler):
        """主播事件：鎖外查登入，鎖內核對目前主播與場次；邀請過期在這裡一併處理。"""
        def wrapped(data):
            if not _identifier(data.get("stream_id")):
                return _failure("INVALID_INPUT")
            user, token_hash, failure = current_user()
            if failure:
                return failure
            live_room, cohost = room(), state()
            with live_room.lock:
                if not is_current_host(live_room, user, token_hash, data["stream_id"]):
                    return _failure("HOST_REQUIRED")
                expire(cohost, live_room)
                if cohost.requests_stream != live_room.stream_id:
                    cohost.requests.clear()
                    cohost.requests_stream = live_room.stream_id
                return handler(data, live_room, cohost, token_hash)
        wrapped.__name__ = handler.__name__
        return wrapped

    @on("cohost:sync")
    @host_event
    def sync(data, live_room, cohost, token_hash):
        return {"ok": True, "requests": _public_requests(cohost), "online": online(cohost, live_room),
                "session": _session_view(cohost.session, host=True),
                "invite_seconds": INVITE_SECONDS, "connect_seconds": CONNECT_SECONDS}

    def find_member(cohost, live_room, key):
        """代號 → (sid, member)：只找本房、已加入觀看的登入連線；同帳號多個分頁時取申請的那個或最新的。"""
        if not isinstance(key, str) or not 0 < len(key) <= 64:
            return None, None
        candidates = [(sid, member) for sid, member in cohost.presence.items()
                      if member["key"] == key and sid in live_room.viewers]
        if not candidates:
            return None, None
        requested = cohost.requests.get(candidates[0][1]["user_id"])
        for sid, member in candidates:
            if requested and requested["sid"] == sid:
                return sid, member
        return max(candidates, key=lambda item: item[1]["order"])

    @on("cohost:invite")
    @host_event
    def invite(data, live_room, cohost, token_hash):
        if cohost.session is not None:
            return _failure("COHOST_BUSY", "已有來賓或邀請；請先結束目前的連麥。")
        sid, member = find_member(cohost, live_room, data.get("guest"))
        if member is None:
            return _failure("NOT_ONLINE")
        if member["user_id"] == live_room.broadcaster_user_id:
            return _failure("SELF_GUEST")
        wait = cohost.cooling(member["user_id"], "invite")
        if wait:
            return _failure("COOLDOWN", f"對方剛拒絕邀請，請 {wait} 秒後再試。", retry_in=wait)
        if not cohost.host_limiter.allow(token_hash, "invite"):
            return _failure("RATE_LIMITED")
        via = "request" if cohost.requests.pop(member["user_id"], None) else "invite"
        cohost.session = {
            "phase": INVITED, "invite_id": str(uuid4()), "connection_id": None,
            "host_sid": request.sid, "host_token": token_hash, "stream_id": live_room.stream_id,
            "guest_sid": sid, "guest_user_id": member["user_id"], "guest_token": member["token"],
            "name": member["name"], "key": member["key"], "via": via,
            "deadline": cohost.clock() + INVITE_SECONDS,
        }
        emit_to(live_room, sid, "cohost:invited", {
            "stream_id": live_room.stream_id, "invite_id": cohost.session["invite_id"],
            "host_name": live_room.host_name, "expires_in": INVITE_SECONDS, "via": via,
        })
        notify_requests(cohost, live_room)
        return {"ok": True, "session": _session_view(cohost.session, host=True), "expires_in": INVITE_SECONDS}

    @on("cohost:reject")
    @host_event
    def reject(data, live_room, cohost, token_hash):
        key = data.get("guest")
        user_id = next((user_id for user_id, item in cohost.requests.items() if item["key"] == key), None)
        if user_id is None:
            return {"ok": True, "requests": _public_requests(cohost)}
        if not cohost.host_limiter.allow(token_hash, "reject"):
            return _failure("RATE_LIMITED")
        item = cohost.requests.pop(user_id)
        cohost.start_cooldown(user_id, "request")
        emit_to(live_room, item["sid"], "cohost:rejected", {"stream_id": live_room.stream_id})
        notify_requests(cohost, live_room)
        return {"ok": True, "requests": _public_requests(cohost)}

    @on("cohost:ready")
    @host_event
    def ready(data, live_room, cohost, token_hash):
        session = cohost.session
        if (session is None or session["phase"] != CONNECTING or session["host_sid"] != request.sid
                or data.get("connection_id") != session["connection_id"]):
            return _failure("INVITE_EXPIRED", "連麥已結束。")
        session["phase"] = LIVE
        session["split_layout"] = data.get("split_layout") is True
        payload = {"stream_id": session["stream_id"], "active": True,
                   "name": session["name"], "guest": session["key"]}
        if session["split_layout"]:
            payload["split_layout"] = True
        emit("cohost:state", payload)
        chat_guest(session["key"])
        return {"ok": True}

    # ===== 上行訊號與狀態（主播與來賓）=====

    def party(cohost, live_room, data):
        """回傳 (session, 角色)；不是目前這條上行的主播或來賓時為 (None, None)。不查資料庫：登出會結束連麥。"""
        session = cohost.session
        if (session is None or session["phase"] not in (CONNECTING, LIVE)
                or data.get("connection_id") != session["connection_id"]
                or data.get("stream_id", session["stream_id"]) != session["stream_id"]
                or live_room.stream_id != session["stream_id"]):
            return None, None
        if request.sid == session["guest_sid"]:
            return session, "guest"
        if (request.sid == session["host_sid"] and live_room.broadcaster_id == request.sid
                and live_room.broadcaster_session_id == session["host_token"]):
            return session, "host"
        return None, None

    def relay(event, data, expected):
        live_room, cohost = room(), state()
        payload = {}
        if event == "cohost:ice":
            try:
                payload["candidate"] = _candidate(data)
            except ValueError as error:
                return _failure("INVALID_INPUT", str(error))
        else:
            description = _description(data, expected)
            if description is None:
                return _failure("INVALID_INPUT", "連麥 SDP 格式不正確。")
            payload["description"] = description
        with live_room.lock:
            expire(cohost, live_room)
            session, role = party(cohost, live_room, data)
            # offer 只能由來賓送、answer 只能由主播送；ICE 雙向。
            if session is None or (event == "cohost:offer" and role != "guest") or (
                    event == "cohost:answer" and role != "host"):
                return _failure("GUEST_REQUIRED", "連麥連線已過期或傳送方向不正確。")
            limiter = cohost.ice_limiter if event == "cohost:ice" else cohost.sdp_limiter
            if not limiter.allow((session["connection_id"], role), event):
                return _failure("RATE_LIMITED")
            target = session["host_sid"] if role == "guest" else session["guest_sid"]
            emit_to(live_room, target, event, {
                "stream_id": session["stream_id"], "connection_id": session["connection_id"], **payload,
            })
            return {"ok": True}

    socketio.on_event("cohost:offer", lambda data=None: guarded(lambda d: relay("cohost:offer", d, "offer"), data),
                      namespace=WEBRTC_NAMESPACE)
    socketio.on_event("cohost:answer", lambda data=None: guarded(lambda d: relay("cohost:answer", d, "answer"), data),
                      namespace=WEBRTC_NAMESPACE)
    socketio.on_event("cohost:ice", lambda data=None: guarded(lambda d: relay("cohost:ice", d, None), data),
                      namespace=WEBRTC_NAMESPACE)

    def guarded(handler, data):
        # 訊號事件有自己的每條上行限流，不再經過每連線的通用上限。
        if not enabled():
            return _failure("COHOST_DISABLED")
        if not isinstance(data, dict):
            return _failure("INVALID_INPUT")
        return handler(data)

    @on("cohost:media")
    def media(data):
        if not all(type(data.get(key)) is bool for key in ("camera_enabled", "mic_enabled")):
            return _failure("INVALID_INPUT")
        live_room, cohost = room(), state()
        with live_room.lock:
            session, role = party(cohost, live_room, data)
            if role != "guest":
                return _failure("GUEST_REQUIRED")
            emit_to(live_room, session["host_sid"], "cohost:media", {
                "connection_id": session["connection_id"],
                "camera_enabled": data["camera_enabled"], "mic_enabled": data["mic_enabled"],
            })
            return {"ok": True}

    @on("cohost:end")
    def end(data):
        reason = data.get("reason")
        reason = reason if reason in CLIENT_REASONS else "ended"
        live_room, cohost = room(), state()
        with live_room.lock:
            expire(cohost, live_room)
            session = cohost.session
            if session is None:
                return {"ok": True}
            # 帶了 id 就必須是目前這一次，避免較舊的結束訊息結束新的邀請。
            for key in ("invite_id", "connection_id"):
                if data.get(key) is not None and data[key] != session[key]:
                    return {"ok": True}
            if request.sid == session["guest_sid"]:
                by = "guest"
            elif request.sid == session["host_sid"] and live_room.broadcaster_id == request.sid:
                by = "host"
            else:
                return _failure("GUEST_REQUIRED")
            end_session(cohost, live_room, reason, by=by)
            return {"ok": True}

    # ===== 清理 =====

    def stream_changed(live_room):
        """webrtc.emit_state 在 room.lock 內呼叫：停播、換場、主播斷線或登出時結束連麥並清空申請。"""
        cohost = state()
        session = cohost.session
        if session is not None and (live_room.stream_id != session["stream_id"]
                                    or live_room.broadcaster_id != session["host_sid"]):
            end_session(cohost, live_room, "stream_ended")
        if cohost.requests_stream != live_room.stream_id:
            cohost.requests.clear()
            cohost.requests_stream = live_room.stream_id

    def connection_closed(sid):
        """/webrtc 斷線（在房間鎖外呼叫）：移除登記與申請；來賓或主播斷線時結束連麥。"""
        live_room, cohost = room(), state()
        with live_room.lock:
            cohost.presence.pop(sid, None)
            removed = [user_id for user_id, item in cohost.requests.items() if item["sid"] == sid]
            for user_id in removed:
                del cohost.requests[user_id]
            session = cohost.session
            if session is not None and sid in (session["guest_sid"], session["host_sid"]):
                end_session(cohost, live_room, "disconnected", by="guest" if sid == session["guest_sid"] else "host")
            elif removed:
                notify_requests(cohost, live_room)
            cohost.event_limiter.forget(sid)

    def revoke(token_hash):
        """HTTP 登出：清掉這次登入的登記、申請、邀請與連麥（主播登出另由停播處理）。"""
        live_room, cohost = room(), state()
        with live_room.lock:
            for sid in [sid for sid, member in cohost.presence.items() if member["token"] == token_hash]:
                del cohost.presence[sid]
            removed = [user_id for user_id, item in cohost.requests.items() if item["token"] == token_hash]
            for user_id in removed:
                del cohost.requests[user_id]
            session = cohost.session
            if session is not None and session["guest_token"] == token_hash:
                end_session(cohost, live_room, "logged_out", by="guest")
            elif removed:
                notify_requests(cohost, live_room)

    def end_cohost(reason="host_unavailable"):
        """#22：主播進入斷線寬限時呼叫（須在該房間的 context 內）；有連麥或邀請就直接結束。"""
        live_room, cohost = room(), state()
        with live_room.lock:
            return end_session(cohost, live_room, reason)

    app.extensions["cohost_stream_changed"] = stream_changed
    app.extensions["cohost_connection_closed"] = connection_closed
    app.extensions["cohost_end"] = end_cohost
    return revoke
