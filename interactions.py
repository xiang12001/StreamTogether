"""主播軟刪除留言與一人一票活動；所有權限都由伺服器驗證。"""

from threading import RLock

from flask import current_app

from auth import get_current_user, session_token_hash
from chat import CHAT_NAMESPACE, CHAT_ROOM, clean_text
from database import StorageError
from interaction_store import InteractionError
from webrtc import WEBRTC_NAMESPACE


def positive_id(data, name):
    value = data.get(name) if isinstance(data, dict) else None
    if type(value) is not int or not 0 < value <= 2 ** 53 - 1:
        raise InteractionError("INVALID_INPUT", "操作編號格式不正確。")
    return value


def validate_poll(data):
    if not isinstance(data, dict):
        raise ValueError("請填寫投票題目與選項。")
    question = clean_text(data.get("question"), 100, label="投票題目")
    options = data.get("options")
    if not isinstance(options, list) or not 2 <= len(options) <= 4:
        raise ValueError("請提供 2～4 個選項。")
    options = [clean_text(label, 50, label="投票選項") for label in options]
    if len({label.casefold() for label in options}) != len(options):
        raise ValueError("投票選項不可重複。")
    return question, options


def register_interaction_handlers(socketio):
    operation_lock = RLock()
    last_stream_id = [None]

    def store():
        return current_app.extensions["db_store"]

    def room():
        return current_app.extensions["webrtc_room"]

    def host_user(live_room):
        user = get_current_user()
        if (user is None or live_room.broadcaster_id is None
                or user["id"] != live_room.broadcaster_user_id
                or session_token_hash() != live_room.broadcaster_session_id):
            raise InteractionError("HOST_REQUIRED", "只有目前開播的主播可以操作。")
        return user

    def changed():
        # 只廣播「資料有變」，每位觀眾自行取得結果及自己的投票狀態，避免洩漏別人的選擇。
        socketio.emit("poll:changed", {}, namespace=WEBRTC_NAMESPACE)

    def safe(handler):
        def execute(data=None):
            try:
                # 與停播共用房間鎖：檢查權限、DB commit、發送事件保持同一個順序。
                with room().lock, operation_lock:
                    return handler(data)
            except InteractionError as error:
                return {"ok": False, "code": error.code, "error": str(error)}
            except ValueError as error:
                return {"ok": False, "code": "INVALID_INPUT", "error": str(error)}
            except StorageError:
                current_app.logger.error("主播管理／投票資料暫時無法使用。")
                return {"ok": False, "code": "STORAGE_ERROR", "error": "操作未能完成，請重新讀取後確認結果。"}
        return execute

    def moderation_sync(data):
        try:
            host_user(room())
            allowed = True
        except InteractionError:
            allowed = False
        return {"ok": True, "can_moderate": allowed}

    def delete_message(data):
        user = host_user(room())
        message_id = positive_id(data, "message_id")
        # 與聊天寫入／廣播共用鎖，避免先刪除才收到原始訊息。
        with current_app.extensions["chat_message_lock"]:
            result = store().moderate_message(session_token_hash(), user["id"], message_id)
            socketio.emit("chat:deleted", result, to=CHAT_ROOM, namespace=CHAT_NAMESPACE)
            socketio.emit("moderation:deleted", result, namespace=WEBRTC_NAMESPACE)
        return {"ok": True, "message": result}

    def poll_sync(data):
        user = get_current_user()
        snapshot = store().poll_snapshot(user["id"] if user else None)
        try:
            host_user(room())
            can_manage = True
        except InteractionError:
            can_manage = False
        can_vote = bool(snapshot and snapshot["closed_at"] is None and room().broadcaster_id
                        and snapshot["stream_id"] == room().stream_id and user
                        and user["id"] != snapshot["host_user_id"] and snapshot["voted_option"] is None)
        if snapshot:
            snapshot.pop("host_user_id")
        return {"ok": True, "poll": snapshot, "can_manage": can_manage, "can_vote": can_vote,
                "logged_in": user is not None}

    def create(data):
        user = host_user(room())
        question, options = validate_poll(data)
        poll_id = store().create_poll(session_token_hash(), user["id"], room().stream_id, question, options)
        changed()
        return {"ok": True, "poll_id": poll_id}

    def vote(data):
        poll_id, option_id = positive_id(data, "poll_id"), positive_id(data, "option_id")
        if room().broadcaster_id is None:
            raise InteractionError("POLL_CLOSED", "直播已結束，無法投票。")
        store().vote_poll(session_token_hash(), poll_id, option_id, room().stream_id)
        changed()
        return {"ok": True}

    def close(data):
        user = host_user(room())
        store().close_poll(session_token_hash(), user["id"], positive_id(data, "poll_id"), room().stream_id)
        changed()
        return {"ok": True}

    def stream_changed(live_room):
        if live_room.stream_id == last_stream_id[0]:
            return
        try:
            with operation_lock:
                store().close_stale_polls(live_room.stream_id)
                last_stream_id[0] = live_room.stream_id
        except StorageError:
            # 不讓投票 DB 錯誤妨礙影音停播與裝置清理；下一次啟動會再次結束舊投票。
            current_app.logger.error("未能結束舊投票；請確認資料庫後重新啟動網站。")

    current_app.extensions["interaction_stream_changed"] = stream_changed
    store().close_stale_polls()
    for event, handler in {
        "moderation:sync": moderation_sync, "moderation:delete": delete_message,
        "poll:sync": poll_sync, "poll:create": create, "poll:vote": vote, "poll:close": close,
    }.items():
        socketio.on_event(event, safe(handler), namespace=WEBRTC_NAMESPACE)
