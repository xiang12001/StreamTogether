"""即時聊天室：訪客唯讀、登入帳號才能發言；保存工作交由 SQLite／MySQL 共用資料層。"""

from collections import deque
from threading import RLock
import time

from flask import current_app, request
from flask_socketio import emit, join_room

from auth import get_current_user, session_token_hash
from database import StorageError
from webrtc import WEBRTC_NAMESPACE


CHAT_NAMESPACE = "/chat"
CHAT_ROOM = "main"
MAX_CONTENT_LENGTH = 200
# 防洗版：同一帳號在任意 5 秒內最多 3 則；以帳號計算，多開分頁或重新連線不會增加額度。
CHAT_RATE_LIMIT = 3
CHAT_RATE_WINDOW_SECONDS = 5.0
RATE_LIMITED_MESSAGE = "發言太快，請稍後再試"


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
            with lock:
                if get_current_user() is not None:
                    connections[request.sid] = session_token_hash()
                # 訪客也加入房間以接收即時訊息。先加入廣播再讀取歷史；前端依資料庫 id 去重，避免連線時漏訊息。
                join_room(CHAT_ROOM)
                messages = current_app.extensions["chat_store"].recent_messages()
                emit("chat:history", {"messages": messages})
        except StorageError:
            with lock:
                connections.pop(request.sid, None)
            current_app.logger.error("無法讀取聊天室資料。")
            return False

    def disconnect(reason=None):
        with lock:
            connections.pop(request.sid, None)

    def send_message(data=None):
        with current_app.extensions["chat_message_lock"]:
            return save_and_broadcast(data)

    def save_and_broadcast(data=None):
        limiter = current_app.extensions["chat_rate_limiter"]
        user_id = stamp = None
        try:
            user = get_current_user()
            if user is None:
                return {"ok": False, "code": "AUTH_REQUIRED", "error": "請重新登入後聊天。"}
            content = validate_message(data)
            # 格式錯誤的訊息不占名額；超過上限直接回錯誤，不寫資料庫也不廣播或產生彈幕。
            user_id = user["id"]
            stamp = limiter.acquire(user_id)
            if stamp is None:
                return {"ok": False, "code": "RATE_LIMITED", "error": RATE_LIMITED_MESSAGE}
            # SQL 同時檢查登入有效期並取得真正帳號，避免檢查與寫入間的登出競爭。
            message = current_app.extensions["chat_store"].save_message(session_token_hash(), content)
            if message is None:
                limiter.release(user_id, stamp)
                return {"ok": False, "code": "AUTH_REQUIRED", "error": "請重新登入後聊天。"}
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
            for sid, active_token in list(connections.items()):
                if active_token == token_hash:
                    socketio.emit("chat:auth_required", {"error": "已登出，請重新登入後聊天。"},
                                  to=sid, namespace=CHAT_NAMESPACE)
                    socketio.server.disconnect(sid, namespace=CHAT_NAMESPACE)
                    connections.pop(sid, None)

    socketio.on_event("connect", connect, namespace=CHAT_NAMESPACE)
    socketio.on_event("disconnect", disconnect, namespace=CHAT_NAMESPACE)
    socketio.on_event("chat:send", send_message, namespace=CHAT_NAMESPACE)
    return revoke_connections
