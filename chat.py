"""登入帳號的即時聊天室；保存工作交由 SQLite／MySQL 共用資料層。"""

from threading import RLock

from flask import current_app, request
from flask_socketio import emit, join_room

from auth import get_current_user, session_token_hash
from database import StorageError


CHAT_NAMESPACE = "/chat"
CHAT_ROOM = "main"
MAX_CONTENT_LENGTH = 200


def validate_message(data):
    """只接受訊息內容；帳號名稱由伺服器查詢，忽略偽造的 nickname。"""
    if not isinstance(data, dict) or not isinstance(data.get("content"), str):
        raise ValueError("請提供文字格式的訊息。")
    content = data["content"].strip()
    if not content:
        raise ValueError("訊息不可為空白。")
    if len(content) > MAX_CONTENT_LENGTH:
        raise ValueError("訊息最多 200 字。")
    if "\x00" in content:
        raise ValueError("訊息不可包含空字元。")
    try:
        content.encode("utf-8")
    except UnicodeEncodeError as error:
        raise ValueError("訊息包含無法處理的文字。") from error
    return content


def register_chat_handlers(socketio):
    """每個應用程式各自保存連線，登出會移除該登入工作階段的聊天室。"""
    connections = {}
    lock = RLock()

    def connect(auth=None):
        try:
            with lock:
                if get_current_user() is None:
                    return False
                connections[request.sid] = session_token_hash()
                # 先加入廣播再讀取歷史；前端依資料庫 id 去重，避免連線時漏訊息。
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
        try:
            if get_current_user() is None:
                return {"ok": False, "code": "AUTH_REQUIRED", "error": "請重新登入後聊天。"}
            content = validate_message(data)
            # SQL 同時檢查登入有效期並取得真正帳號，避免檢查與寫入間的登出競爭。
            message = current_app.extensions["chat_store"].save_message(session_token_hash(), content)
            if message is None:
                return {"ok": False, "code": "AUTH_REQUIRED", "error": "請重新登入後聊天。"}
        except ValueError as error:
            return {"ok": False, "error": str(error)}
        except StorageError:
            current_app.logger.error("無法儲存聊天訊息。")
            return {"ok": False, "error": "訊息未能儲存，請稍後再試。"}
        socketio.emit("chat:message", message, to=CHAT_ROOM, namespace=CHAT_NAMESPACE)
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
