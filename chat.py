"""即時聊天室：訪客唯讀、登入帳號才能發言；保存工作交由 SQLite／MySQL 共用資料層。"""

from collections import deque
import hashlib
import hmac
from threading import Lock, RLock
import time

from flask import current_app, request
from flask_socketio import emit, join_room

from auth import get_current_user, session_token_hash
from database import StorageError
from webrtc import WEBRTC_NAMESPACE
from rooms import chat_room, extension, room_extensions


CHAT_NAMESPACE = "/chat"
CHAT_ROOM = "main"
MAX_CONTENT_LENGTH = 200
# 防洗版：同一帳號在任意 5 秒內最多 3 則；以帳號計算，多開分頁或重新連線不會增加額度。
CHAT_RATE_LIMIT = 3
CHAT_RATE_WINDOW_SECONDS = 5.0
RATE_LIMITED_MESSAGE = "發言太快，請稍後再試"
# 名字顏色：依帳號 id 固定算出，不存資料庫。每個顏色在聊天區底色（--bg、--surface、--surface-2）、
# 禮物通知行與禮物特效的深色底上，對比都至少 5:1（測試會檢查）。沒有帳號的舊匿名訊息不給顏色，前端顯示灰色。
NAME_COLORS = (
    "#ff7a7a", "#ff9f43", "#ffd166", "#b8e05c", "#4ade80", "#2dd4bf",
    "#38bdf8", "#7cb4ff", "#a78bfa", "#d68cff", "#f472b6", "#fdba74",
)
AUTHOR_KEY_LENGTH = 16


def name_color(user_id):
    """同一帳號在任何環境都是同一個顏色（不依賴 SECRET_KEY）；不是帳號（None）時回傳 None。"""
    if type(user_id) is not int:
        return None
    digest = hashlib.sha256(f"streamtogether-name-color:{user_id}".encode()).digest()
    return NAME_COLORS[int.from_bytes(digest[:4], "big") % len(NAME_COLORS)]


def author_key(user_id):
    """徽章比對用的帳號代號：以 SECRET_KEY 做 HMAC，同一帳號固定相同，但看不出帳號 id 或帳號數。

    瀏覽器只拿它和 chat:host 的主播代號比對；主播沒發言時，觀眾無法從代號得知主播是哪個帳號。
    """
    if type(user_id) is not int:
        return None
    secret = current_app.config["SECRET_KEY"].encode()
    digest = hmac.new(secret, f"chat-author:{user_id}".encode(), hashlib.sha256).hexdigest()
    return digest[:AUTHOR_KEY_LENGTH]


def author_fields(user_id):
    return {"author": author_key(user_id), "color": name_color(user_id)}


def public_message(message):
    """資料庫的訊息列轉成廣播格式：拿掉帳號 id，改附徽章代號與名字顏色（舊匿名訊息兩者都是 None）。"""
    public = {key: value for key, value in message.items() if key != "user_id"}
    public.update(author_fields(message.get("user_id")))
    return public


def live_host_key(live_room):
    """呼叫端須持有 room.lock：目前開播主播的帳號代號；沒有直播時為 None。"""
    if live_room.broadcaster_id is None:
        return None
    return author_key(live_room.broadcaster_user_id)


def sync_chat_host(live_room):
    """由 webrtc.emit_state 在 room.lock 內呼叫；主播帳號改變（開播、停播、換人）時通知聊天室重畫徽章。

    同一位主播更新鏡頭／麥克風狀態不會重送。與 connect 送出的 chat:history 都在 room.lock 內送出，
    順序固定，新連線不會先收到新主播、再被較舊的歷史紀錄蓋回去。
    """
    host = live_host_key(live_room)
    extensions = room_extensions()
    if extensions.get("chat_host") == host:
        return
    extensions["chat_host"] = host
    extensions["socketio"].emit("chat:host", {"host": host}, to=CHAT_ROOM, namespace=CHAT_NAMESPACE)


class PinnedMessage:
    """置頂訊息：主播置頂的一則留言，只存在伺服器記憶體、只屬於目前這一場；存在 app.extensions["chat_pinned"]。

    只有主播管理（interactions.py 的 moderation:pin／moderation:unpin）會設定；停播或換場、該則留言被刪除時清除。
    改變時在 lock 內廣播 chat:pinned；新連線在 lock 內讀取並隨 chat:history 送出，兩者依序送達，
    新連線不會先收到新的置頂、再被較舊的狀態蓋回去。lock 是最內層的鎖：持有期間不取得其他鎖。
    """

    def __init__(self):
        self.lock = Lock()
        # chat.public_message 格式（不含帳號 id）；沒有置頂時為 None。
        self.message = None


def _emit_pinned(message):
    extension("socketio").emit("chat:pinned", {"message": message}, to=CHAT_ROOM,
                                            namespace=CHAT_NAMESPACE)


def set_pinned_message(message):
    """置頂一則訊息（public_message 格式）；已經是同一則時不重送，回傳是否改變。"""
    pinned = extension("chat_pinned")
    with pinned.lock:
        if pinned.message is not None and pinned.message["id"] == message["id"]:
            return False
        pinned.message = message
        _emit_pinned(message)
        return True


def clear_pinned_message(message_id=None):
    """取消置頂；給 message_id 時只在置頂的正是那一則時清除。回傳是否改變。"""
    pinned = extension("chat_pinned")
    with pinned.lock:
        if pinned.message is None or (message_id is not None and pinned.message["id"] != message_id):
            return False
        pinned.message = None
        _emit_pinned(None)
        return True


def clean_text(value, max_length, *, label="訊息", allow_empty=False):
    """聊天訊息與斗內留言共用的文字規則：去頭尾空白、以 Unicode 字元計長度、
    不可含空字元、必須能編成 UTF-8（擋下單獨的 surrogate）。

    allow_empty 時空白回傳 None（選填欄位）；否則空白視為錯誤。
    """
    if not isinstance(value, str):
        raise ValueError(f"請提供文字格式的{label}。")
    text = value.strip()
    if not text:
        if allow_empty:
            return None
        raise ValueError(f"{label}不可為空白。")
    if len(text) > max_length:
        raise ValueError(f"{label}最多 {max_length} 字。")
    if "\x00" in text:
        raise ValueError(f"{label}不可包含空字元。")
    try:
        text.encode("utf-8")
    except UnicodeEncodeError as error:
        raise ValueError(f"{label}包含無法處理的文字。") from error
    return text


def is_muted(user_id):
    """本場禁言名單（interactions.py 的 InteractionState.muted，只在記憶體）；沒有互動模組時視為沒有禁言。"""
    interactions = room_extensions().get("interactions")
    if interactions is None:
        return False
    with interactions.mute_lock:
        return user_id in interactions.muted


def validate_message(data):
    """只接受訊息內容；帳號名稱由伺服器查詢，忽略偽造的 nickname。"""
    if not isinstance(data, dict):
        raise ValueError("請提供文字格式的訊息。")
    return clean_text(data.get("content"), MAX_CONTENT_LENGTH)


class ChatRateLimiter:
    """每個帳號一個滑動視窗；只記錄通過的發言，被擋下的不延長等待時間。

    先預留名額再寫入資料庫，避免同帳號兩個分頁同時送出時都通過檢查；
    寫入失敗（資料庫錯誤、登入剛好失效）時歸還名額。每個應用程式一份，測試可替換 clock。
    """

    def __init__(self, limit=CHAT_RATE_LIMIT, window=CHAT_RATE_WINDOW_SECONDS, clock=time.monotonic):
        self.limit = limit
        self.window = window
        # monotonic 不受系統校時影響。
        self.clock = clock
        self.sent = {}
        self.lock = RLock()

    def acquire(self, user_id):
        """通過時回傳這次的時間戳記（歸還用）；超過上限回傳 None。"""
        with self.lock:
            now = self.clock()
            recent = self.sent.setdefault(user_id, deque())
            while recent and now - recent[0] >= self.window:
                recent.popleft()
            if len(recent) >= self.limit:
                return None
            recent.append(now)
            return now

    def release(self, user_id, stamp):
        with self.lock:
            recent = self.sent.get(user_id)
            if recent and stamp in recent:
                recent.remove(stamp)


def register_chat_handlers(socketio):
    """每個應用程式各自保存連線，登出會移除該登入工作階段的聊天室。"""
    # 只記錄登入中的連線，供登出時撤銷；訪客連線只讀，不需要追蹤。
    connections = {}
    lock = RLock()

    def connect(auth=None):
        try:
            if get_current_user() is not None:
                with lock:
                    connections[request.sid] = session_token_hash()
            # 索引鎖不涵蓋 DB／房間鎖，避免跨房等待與 logout 鎖順序反轉。
            join_room(chat_room())
            messages = [public_message(item) for item in extension("chat_store").recent_messages()]
            live_room = extension("webrtc_room")
            pinned = extension("chat_pinned")
            with live_room.lock, pinned.lock:
                emit("chat:history", {"messages": messages, "host": live_host_key(live_room),
                                      "pinned": pinned.message})
                # 連麥中（cohost.py）才補送目前來賓的代號，平常連線時仍只收到 chat:history。
                guest = room_extensions().get("chat_guest")
                if guest:
                    emit("chat:guest", {"guest": guest})
        except StorageError:
            with lock:
                connections.pop(request.sid, None)
            current_app.logger.error("無法讀取聊天室資料。")
            return False

    def disconnect(reason=None):
        with lock:
            connections.pop(request.sid, None)

    def send_message(data=None):
        with extension("chat_message_lock"):
            result = save_and_broadcast(data)
        # 本場留言數（#25 直播結束摘要）：只算直播中送出的；在聊天鎖外取得房間鎖，避免鎖順序反轉。
        if result.get("ok"):
            live_room = extension("webrtc_room")
            with live_room.lock:
                if live_room.stream_id is not None:
                    live_room.stream_chat += 1
            # 熱度列車（hype.py，#59）：留言加熱度；沒有直播時不累積。
            hype_add = current_app.extensions.get("hype_add")
            if hype_add is not None:
                hype_add("chat")
            # 應援棒人海（crowd.py）：留言讓同一個分頁的那根跳一下（以同一條 engine.io 連線找到觀看連線）。
            crowd_action = current_app.extensions.get("crowd_action")
            if crowd_action is not None:
                crowd_action("chat", request.sid, CHAT_NAMESPACE)
        return result

    def save_and_broadcast(data=None):
        limiter = extension("chat_rate_limiter")
        user_id = stamp = None
        try:
            user = get_current_user()
            if user is None:
                return {"ok": False, "code": "AUTH_REQUIRED", "error": "請重新登入後聊天。"}
            content = validate_message(data)
            # 本場被主播禁言（#31，interactions.py）：不存檔、不廣播、不產生彈幕，也不占限流名額。
            if is_muted(user["id"]):
                return {"ok": False, "code": "MUTED", "error": "主播已在本場禁止你發言；下一場直播會自動解除。"}
            # 格式錯誤的訊息不占名額；超過上限直接回錯誤，不寫資料庫也不廣播或產生彈幕。
            user_id = user["id"]
            stamp = limiter.acquire(user_id)
            if stamp is None:
                return {"ok": False, "code": "RATE_LIMITED", "error": RATE_LIMITED_MESSAGE}
            # SQL 同時檢查登入有效期並取得真正帳號，避免檢查與寫入間的登出競爭。
            saved = extension("chat_store").save_message(session_token_hash(), content)
            if saved is None:
                limiter.release(user_id, stamp)
                return {"ok": False, "code": "AUTH_REQUIRED", "error": "請重新登入後聊天。"}
            message = public_message(saved)
        except ValueError as error:
            return {"ok": False, "error": str(error)}
        except StorageError:
            if stamp is not None:
                limiter.release(user_id, stamp)
            current_app.logger.error("無法儲存聊天訊息。")
            return {"ok": False, "error": "訊息未能儲存，請稍後再試。"}
        socketio.emit("chat:message", message, to=CHAT_ROOM, namespace=CHAT_NAMESPACE)
        # 彈幕：主播頁與觀眾頁（含訪客）都連著 /webrtc，由該頁決定直播中才顯示。
        socketio.emit("danmaku:show", {
            "id": message["id"], "nickname": message["nickname"], "content": message["content"],
        }, namespace=WEBRTC_NAMESPACE)
        return {"ok": True, "message": message}

    def revoke_connections(token_hash):
        with lock:
            revoked = [sid for sid, active_token in connections.items() if active_token == token_hash]
        for sid in revoked:
            # HTTP 登出跨房撤銷：僅依已驗證 token 索引定向通知，不作廣播。
            socketio.raw.emit("chat:auth_required", {"error": "已登出，請重新登入後聊天。"},
                             to=sid, namespace=CHAT_NAMESPACE)
            socketio.server.disconnect(sid, namespace=CHAT_NAMESPACE)
            with lock:
                if connections.get(sid) == token_hash:
                    connections.pop(sid, None)

    socketio.on_event("connect", connect, namespace=CHAT_NAMESPACE)
    socketio.on_event("disconnect", disconnect, namespace=CHAT_NAMESPACE)
    socketio.on_event("chat:send", send_message, namespace=CHAT_NAMESPACE)
    return revoke_connections
