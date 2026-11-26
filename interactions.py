"""主播軟刪除留言、置頂留言與一人一票活動；所有權限都由伺服器驗證。

置頂留言（moderation:pin／moderation:unpin）：一次一則，只能置頂本場直播的留言（與刪留言相同的範圍），
主播自己的留言也可以置頂。置頂狀態只在伺服器記憶體（chat.PinnedMessage），換場（停播、主播斷線、登出）、
該則留言被刪除時自動清除，並以 chat:pinned 通知聊天室。不寫資料庫、不需要遷移。

鎖的順序固定為 room.lock → write_lock → chat_message_lock → 置頂的鎖，不可反向取得：

- room.lock（LiveRoom，WebRTC signaling 共用）：這裡只用來複製直播狀態，持有期間不做資料庫 I/O。
  唯一例外是開播／停播時由 webrtc.emit_state 呼叫的 stream_changed（每場各一次）。
- write_lock（每個應用程式一把）：互動寫入（發起／結束投票、投票、刪留言）與換場互相排隊。
  寫入在鎖內確認「仍是同一場」才進資料庫交易；換場在鎖內更新目前場次並結束舊投票。
  因此停播在寫入之前發生時寫入會被拒絕，在之後發生時會等寫入 commit 再結束該題，
  不會留下屬於已結束場次的進行中投票。寫入路徑在此鎖內不再取得 room.lock。
- chat_message_lock：刪留言、置頂與聊天存檔／廣播互斥，避免先刪除才收到原文。
- 置頂的鎖（chat.PinnedMessage.lock）：最內層，只保護置頂狀態與 chat:pinned 廣播的順序。

限流器與廣播合併器各有自己的小鎖，持有期間不取得任何其他鎖。
唯讀的 poll:sync／moderation:sync 不取得 write_lock，資料庫查詢也不在任何鎖內。
換場時若未能結束舊投票（資料庫暫時錯誤），由背景每隔 STALE_POLL_RETRY_DELAY 秒重試；
重試只取得 write_lock（不取得 room.lock），成功後廣播最後結果。
"""

from collections import deque
from dataclasses import dataclass
from threading import Lock, RLock
import time

from flask import current_app, request

from auth import get_current_user, session_token_hash
from chat import (CHAT_NAMESPACE, CHAT_ROOM, author_key, clean_text, clear_pinned_message, public_message,
                  set_pinned_message)
from database import StorageError
from interaction_store import InteractionError
from webrtc import WEBRTC_NAMESPACE
from rooms import active_room, extension, using_room


# 照表情反應的做法：每個連線、每種同步事件各自一個滑動視窗，只記錄放行的請求。
SYNC_LIMIT = 5
SYNC_WINDOW_SECONDS = 5.0
# 刪留言：每位主播（登入工作階段）任意 10 秒內最多 5 則。
MODERATION_LIMIT = 5
MODERATION_WINDOW_SECONDS = 10.0
# 置頂與取消置頂共用一個額度，與刪留言分開計算（同一個限流器的另一種 kind），上限與視窗相同。
PIN_KIND = "pin"
# 禁言（#31）與刪留言共用限流器，分開計數。
MUTE_KIND = "mute"
# 短時間內的多次投票變更合併成一次廣播；設定 POLL_CHANGE_DELAY 可調整，None 代表只由 flush() 送出（測試用）。
POLL_CHANGE_DELAY = 0.3
# 換場時未能結束舊投票，每隔幾秒在背景重試，直到成功（或下一次換場成功）；
# 設定 STALE_POLL_RETRY_DELAY 可調整，None 代表不重試，只等下一次換場或重啟（測試用）。
STALE_POLL_RETRY_DELAY = 5.0

HOST_REQUIRED_MESSAGE = "只有目前開播的主播可以操作。"
STREAM_ENDED_MESSAGE = "直播已結束，無法投票。"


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


class SlidingWindowLimiter:
    """滑動視窗限流：owner（連線 sid 或主播登入）＋ kind（事件名稱）各自計數。

    只記錄放行的請求，被擋下的不延長等待；斷線時以 forget() 清除。測試可替換 clock。
    """

    def __init__(self, limit, window, clock=time.monotonic):
        self.limit = limit
        self.window = window
        self.clock = clock
        self._recent = {}
        self._lock = Lock()

    def allow(self, owner, kind=None):
        with self._lock:
            now = self.clock()
            recent = self._recent.setdefault(owner, {}).setdefault(kind, deque())
            while recent and now - recent[0] >= self.window:
                recent.popleft()
            if len(recent) >= self.limit:
                return False
            recent.append(now)
            return True

    def forget(self, owner):
        with self._lock:
            self._recent.pop(owner, None)

    def clear(self):
        with self._lock:
            self._recent.clear()

    def __len__(self):
        with self._lock:
            return len(self._recent)


class PollChangeNotifier:
    """把短時間內的多次投票變更合併成一次 poll:changed 廣播。

    廣播內容是公開結果（題目、選項票數、版本），每次只查一次資料庫，不含任何人的投票選擇；
    各頁自行保留自己的選擇，不必每次變更都回頭查詢。delay 為 None 時不啟動背景計時器，
    由呼叫端（測試、量測腳本）以 flush() 送出。
    """

    def __init__(self, socketio, app, delay):
        self.socketio = socketio
        self.app = app
        self.delay = delay
        self.scope = active_room()
        self._pending = False
        self._lock = Lock()

    @property
    def pending(self):
        with self._lock:
            return self._pending

    def mark(self):
        """資料庫 commit 後呼叫；已有待送廣播時只合併，不再排一次。"""
        with self._lock:
            if self._pending:
                return False
            self._pending = True
        if self.delay is not None:
            self.socketio.start_background_task(self._send_later)
        return True

    def _send_later(self):
        self.socketio.sleep(self.delay)
        self.flush()

    def flush(self):
        # 先清除旗標再查詢：查詢期間 commit 的變更會再排一次廣播，不會漏掉；
        # 較晚查詢的結果版本較新，前端只套用不比畫面舊的版本。
        with self._lock:
            if not self._pending:
                return False
            self._pending = False
        with self.app.app_context(), using_room(self.scope):
            try:
                poll = extension("db_store").public_poll()
            except StorageError:
                self.app.logger.error("未能讀取投票結果；各頁可按「重新讀取投票與權限」。")
                return False
            self.socketio.emit("poll:changed", {"poll": poll}, namespace=WEBRTC_NAMESPACE)
        return True


@dataclass(frozen=True)
class LiveSnapshot:
    """在 room.lock 內複製的直播狀態；之後的判斷與資料庫操作都使用這份副本。"""

    broadcaster_id: str | None
    stream_id: str | None
    host_user_id: int | None
    host_session: str | None

    @property
    def live(self):
        return self.broadcaster_id is not None and self.stream_id is not None


class InteractionState:
    """每個應用程式一份，存在 app.extensions["interactions"]。"""

    def __init__(self, socketio, app):
        self.write_lock = RLock()
        # (目前場次 stream_id, 本場留言起點)；只在 write_lock 內整組替換，讀取不需加鎖也能取得一致的一組。
        self.stream = (None, None)
        # 換場時未能結束的舊投票，等待背景重試；只在 write_lock 內寫入。
        self.stale_polls_pending = False
        # 背景重試是否在執行；以 retry_lock 保護，同一時間只有一個重試迴圈。
        self.stale_retry_running = False
        self.retry_lock = Lock()
        self.sync_limiter = SlidingWindowLimiter(SYNC_LIMIT, SYNC_WINDOW_SECONDS)
        self.moderation_limiter = SlidingWindowLimiter(MODERATION_LIMIT, MODERATION_WINDOW_SECONDS)
        # 本場禁言名單（#31）：帳號 id → {author（聊天室徽章代號）, name}。只在記憶體、只屬於目前這一場，
        # 換場（停播、開新的一場）時清空；mute_lock 是最內層的鎖，聊天存檔時也會讀取。
        self.muted = {}
        self.mute_lock = Lock()
        self.notifier = PollChangeNotifier(socketio, app, app.config.get("POLL_CHANGE_DELAY", POLL_CHANGE_DELAY))


def register_interaction_handlers(socketio):
    """須在 app context 內呼叫；處理函式一律經 current_app 取得該應用程式自己的狀態。"""
    app = current_app._get_current_object()
    interactions = InteractionState(socketio, app)
    app.extensions["interactions"] = interactions
    # 測試與量測腳本可直接調整限流器的時鐘／上限，或手動送出合併廣播。
    app.extensions["interaction_sync_limiter"] = interactions.sync_limiter
    app.extensions["moderation_rate_limiter"] = interactions.moderation_limiter
    app.extensions["poll_change_notifier"] = interactions.notifier

    def state():
        return extension("interactions")

    def store():
        return extension("db_store")

    def live_snapshot():
        live_room = extension("webrtc_room")
        with live_room.lock:
            return LiveSnapshot(live_room.broadcaster_id, live_room.stream_id,
                                live_room.broadcaster_user_id, live_room.broadcaster_session_id)

    def is_host(live, user, token_hash):
        return bool(user is not None and live.live and user["id"] == live.host_user_id
                    and token_hash is not None and token_hash == live.host_session)

    def require_host(live):
        # 查登入是資料庫讀取，不在任何鎖內；寫入交易內會再驗證一次。
        user = get_current_user()
        if not is_host(live, user, session_token_hash()):
            raise InteractionError("HOST_REQUIRED", HOST_REQUIRED_MESSAGE)
        return user

    def require_same_stream(current, live, code="HOST_REQUIRED", message=HOST_REQUIRED_MESSAGE):
        # 呼叫端須持有 write_lock：權限檢查之後若已換場（停播、主播斷線、登出），拒絕寫入。
        if not live.live or current.stream[0] != live.stream_id:
            raise InteractionError(code, message)

    def guarded(handler):
        def execute(data=None):
            try:
                return handler(data)
            except InteractionError as error:
                return {"ok": False, "code": error.code, "error": str(error)}
            except ValueError as error:
                return {"ok": False, "code": "INVALID_INPUT", "error": str(error)}
            except StorageError:
                current_app.logger.error("主播管理／投票資料暫時無法使用。")
                return {"ok": False, "code": "STORAGE_ERROR", "error": "操作未能完成，請重新讀取後確認結果。"}
        return execute

    def rate_limited(event, handler):
        # 先限流再做任何事：被擋下的請求不碰資料庫也不取得任何鎖（限流器自己的小鎖除外）。
        def execute(data=None):
            if not state().sync_limiter.allow(request.sid, event):
                return {"ok": False, "code": "RATE_LIMITED", "error": "讀取太頻繁，請稍候再試。"}
            return handler(data)
        return execute

    def moderation_sync(data):
        live = live_snapshot()
        allowed = is_host(live, get_current_user(), session_token_hash())
        stream_id, after_message_id = state().stream
        if not allowed or stream_id != live.stream_id:
            after_message_id = None
        # after_message_id：id 大於它的才是本場留言；None 代表這場無法刪除（不是主播或起點未知）。
        # muted：本場禁言名單（只給主播；只有徽章代號與名稱，沒有帳號 id）。
        return {"ok": True, "can_moderate": allowed, "after_message_id": after_message_id,
                "muted": muted_view(state()) if allowed and stream_id == live.stream_id else []}

    def poll_sync(data):
        live = live_snapshot()
        user = get_current_user()
        token_hash = session_token_hash()
        # 直播中只取本場題目；沒開播時取最近一題，顯示最後結果。
        snapshot = store().poll_snapshot(user["id"] if user else None,
                                         stream_id=live.stream_id if live.live else None)
        can_vote = bool(snapshot and snapshot["closed_at"] is None and live.live
                        and snapshot["stream_id"] == live.stream_id and user
                        and user["id"] != snapshot["host_user_id"] and snapshot["voted_option"] is None)
        if snapshot:
            snapshot.pop("host_user_id")
        return {"ok": True, "poll": snapshot, "can_manage": is_host(live, user, token_hash),
                "can_vote": can_vote, "logged_in": user is not None,
                # 前端在收到新題的公開廣播時，用這兩項自行判斷能不能投，不必回頭查詢。
                "is_host_account": bool(user and live.live and user["id"] == live.host_user_id),
                "stream_id": live.stream_id if live.live else None}

    def create(data):
        live = live_snapshot()
        user = require_host(live)
        question, options = validate_poll(data)
        current = state()
        with current.write_lock:
            require_same_stream(current, live)
            poll_id = store().create_poll(session_token_hash(), user["id"], live.stream_id, question, options)
        current.notifier.mark()
        return {"ok": True, "poll_id": poll_id}

    def vote(data):
        poll_id, option_id = positive_id(data, "poll_id"), positive_id(data, "option_id")
        live = live_snapshot()
        if not live.live:
            raise InteractionError("POLL_CLOSED", STREAM_ENDED_MESSAGE)
        token_hash = session_token_hash()
        if token_hash is None:
            raise InteractionError("AUTH_REQUIRED", "登入已失效，請重新登入。")
        current = state()
        with current.write_lock:
            require_same_stream(current, live, "POLL_CLOSED", STREAM_ENDED_MESSAGE)
            store().vote_poll(token_hash, poll_id, option_id, live.stream_id)
        current.notifier.mark()
        # 前端以 ACK 標記自己的選擇，票數由合併廣播更新。
        return {"ok": True, "poll_id": poll_id, "option_id": option_id}

    def close(data):
        live = live_snapshot()
        user = require_host(live)
        poll_id = positive_id(data, "poll_id")
        current = state()
        with current.write_lock:
            require_same_stream(current, live)
            store().close_poll(session_token_hash(), user["id"], poll_id, live.stream_id)
        current.notifier.mark()
        return {"ok": True}

    def delete_message(data):
        live = live_snapshot()
        user = require_host(live)
        message_id = positive_id(data, "message_id")
        token_hash = session_token_hash()
        current = state()
        # 通過主播檢查與格式檢查才計數；找不到、不是本場或自己的留言也算一次，避免逐一掃描 id。
        if not current.moderation_limiter.allow(token_hash):
            raise InteractionError("RATE_LIMITED", "刪除太快，請稍候再試。")
        with current.write_lock:
            require_same_stream(current, live)
            after_message_id = current.stream[1]
            if after_message_id is None:
                raise InteractionError("MODERATION_UNAVAILABLE", "暫時無法確認本場留言範圍，本場無法刪除留言。")
            if message_id <= after_message_id:
                raise InteractionError("NOT_CURRENT_STREAM", "只能刪除本場直播的留言。")
            # 與聊天寫入／廣播共用鎖，避免先刪除才收到原始訊息。
            with extension("chat_message_lock"):
                result = store().moderate_message(token_hash, user["id"], message_id)
                socketio.emit("chat:deleted", result, to=CHAT_ROOM, namespace=CHAT_NAMESPACE)
                socketio.emit("moderation:deleted", result, namespace=WEBRTC_NAMESPACE)
                # 被刪的正是置頂訊息：一起取消置頂，聊天室頂端不再顯示原文。
                clear_pinned_message(message_id)
        return {"ok": True, "message": result}

    def pin_limited(token_hash):
        # 通過主播檢查與格式檢查才計數，與刪留言分開計算。
        if not state().moderation_limiter.allow(token_hash, PIN_KIND):
            raise InteractionError("RATE_LIMITED", "置頂操作太快，請稍候再試。")

    def pin_message(data):
        live = live_snapshot()
        require_host(live)
        message_id = positive_id(data, "message_id")
        pin_limited(session_token_hash())
        current = state()
        with current.write_lock:
            require_same_stream(current, live)
            after_message_id = current.stream[1]
            if after_message_id is None:
                raise InteractionError("MODERATION_UNAVAILABLE", "暫時無法確認本場留言範圍，本場無法置頂留言。")
            if message_id <= after_message_id:
                raise InteractionError("NOT_CURRENT_STREAM", "只能置頂本場直播的留言。")
            # 與刪留言、聊天存檔共用鎖：讀到的一定是最新狀態，刪除後不會再被置頂。
            with extension("chat_message_lock"):
                message = public_message(store().pinnable_message(message_id))
                changed = set_pinned_message(message)
        return {"ok": True, "message": message, "changed": changed}

    def unpin_message(data):
        live = live_snapshot()
        require_host(live)
        message_id = positive_id(data, "message_id")
        pin_limited(session_token_hash())
        current = state()
        with current.write_lock:
            require_same_stream(current, live)
            # 只取消指定的那一則：主播在另一個分頁已改置頂別則時，不會被舊畫面的按鈕取消。
            changed = clear_pinned_message(message_id)
        return {"ok": True, "changed": changed}

    # ===== 禁言（#31）=====
    def muted_view(current):
        with current.mute_lock:
            return [{"author": item["author"], "name": item["name"]}
                    for item in sorted(current.muted.values(), key=lambda item: item["name"])]

    def mute_limited(token_hash):
        # 通過主播檢查與格式檢查才計數；與刪留言共用限流器，分開計數。
        if not state().moderation_limiter.allow(token_hash, MUTE_KIND):
            raise InteractionError("RATE_LIMITED", "禁言操作太快，請稍候再試。")

    def mute_author(data):
        """以本場的一則留言指定對象：伺服器查出帳號，前端與廣播都不會看到帳號 id。"""
        live = live_snapshot()
        user = require_host(live)
        message_id = positive_id(data, "message_id")
        mute_limited(session_token_hash())
        current = state()
        with current.write_lock:
            require_same_stream(current, live)
            after_message_id = current.stream[1]
            if after_message_id is None:
                raise InteractionError("MODERATION_UNAVAILABLE", "暫時無法確認本場留言範圍，本場無法禁言。")
            if message_id <= after_message_id:
                raise InteractionError("NOT_CURRENT_STREAM", "只能用本場直播的留言禁言。")
            try:
                message = store().pinnable_message(message_id)
            except InteractionError as error:
                if error.code == "MESSAGE_DELETED":
                    raise InteractionError("MESSAGE_DELETED", "這則留言已被移除；請先禁言再刪除留言。") from None
                raise
            target = message.get("user_id")
            if target is None:
                raise InteractionError("NOT_MUTABLE", "這則留言沒有帳號，不能禁言。")
            if target == user["id"]:
                raise InteractionError("SELF_MUTE", "不能禁言自己。")
            with current.mute_lock:
                current.muted[target] = {"author": author_key(target), "name": message["nickname"]}
        return {"ok": True, "muted": muted_view(current)}

    def unmute_author(data):
        live = live_snapshot()
        require_host(live)
        author = data.get("author") if isinstance(data, dict) else None
        if not isinstance(author, str) or not 0 < len(author) <= 64:
            raise ValueError("禁言對象格式不正確。")
        mute_limited(session_token_hash())
        current = state()
        with current.write_lock:
            require_same_stream(current, live)
            with current.mute_lock:
                for user_id in [user_id for user_id, item in current.muted.items() if item["author"] == author]:
                    del current.muted[user_id]
        return {"ok": True, "muted": muted_view(current)}

    def close_stale_locked(current, active_stream_id):
        """呼叫端須持有 write_lock：結束不屬於 active_stream_id 的進行中投票，回傳結束的題數。

        資料庫錯誤時記下 stale_polls_pending、回傳 0，由背景重試；不讓錯誤妨礙影音停播與裝置清理。
        """
        try:
            closed = store().close_stale_polls(active_stream_id)
        except StorageError:
            current.stale_polls_pending = True
            return 0
        current.stale_polls_pending = False
        return closed

    def retry_stale_polls():
        """背景執行：以目前場次再結束一次舊投票；成功結束題目時排一次公開結果廣播。"""
        with app.app_context():
            current = state()
            with current.write_lock:
                if not current.stale_polls_pending:
                    return
                closed = close_stale_locked(current, current.stream[0])
            if closed:
                current_app.logger.warning("已結束換場時未能結束的舊投票。")
                current.notifier.mark()

    def stale_retry_loop(current, delay):
        while True:
            socketio.sleep(delay)
            try:
                retry_stale_polls()
            except Exception:
                # 非預期錯誤：放掉旗標結束迴圈，下一次換場失敗時會再啟動。
                app.logger.error("重試結束舊投票時發生非預期錯誤；下一次換場或重啟會再結束。")
                with current.retry_lock:
                    current.stale_retry_running = False
                return
            with current.retry_lock:
                # 在鎖內確認：若剛好又有換場失敗，繼續重試，不會漏掉。
                if not current.stale_polls_pending:
                    current.stale_retry_running = False
                    return

    def schedule_stale_retry(current):
        delay = app.config.get("STALE_POLL_RETRY_DELAY", STALE_POLL_RETRY_DELAY)
        if delay is None:
            return
        with current.retry_lock:
            if current.stale_retry_running:
                return
            current.stale_retry_running = True
        socketio.start_background_task(stale_retry_loop, current, delay)

    def stream_changed(live_room):
        """由 webrtc.emit_state 在 room.lock 內呼叫；只在場次改變時處理（開播、停播各一次）。"""
        current = state()
        new_stream = live_room.stream_id
        # 只有本函式會改 current.stream，而它一定在 room.lock 內執行，這裡的比較不會與其他換場交錯。
        if new_stream == current.stream[0]:
            return
        with current.write_lock:
            closed = close_stale_locked(current, new_stream)
            if current.stale_polls_pending:
                # 舊題目在資料庫中仍是進行中：背景重試結束它；頁面也不會把它當成本場進行中的投票。
                current_app.logger.error("未能結束舊投票；資料庫恢復後會自動重試。")
            after_message_id = None
            if new_stream is not None:
                try:
                    after_message_id = store().latest_message_id()
                except StorageError:
                    current_app.logger.error("未能取得本場留言起點；本場暫停刪留言，請確認資料庫。")
            current.stream = (new_stream, after_message_id)
            current.moderation_limiter.clear()
            # 置頂與禁言都只屬於一場：停播（或開新的一場）時清除，聊天室收到 chat:pinned 後移除頂端的訊息。
            clear_pinned_message()
            with current.mute_lock:
                current.muted.clear()
            pending = current.stale_polls_pending
        if closed:
            current.notifier.mark()
        if pending:
            schedule_stale_retry(current)

    def connection_closed(sid):
        # webrtc 斷線時呼叫（不在 room.lock 內），清除該連線的同步限流紀錄。
        state().sync_limiter.forget(sid)

    app.extensions["interaction_stream_changed"] = stream_changed
    app.extensions["interaction_connection_closed"] = connection_closed
    if app.config["MULTIROOM_ENABLED"]:
        store().close_stale_polls(all_channels=True)
    else:
        store().close_stale_polls()
    for event, handler in {
        "moderation:sync": rate_limited("moderation:sync", moderation_sync),
        "poll:sync": rate_limited("poll:sync", poll_sync),
        "moderation:delete": delete_message,
        "moderation:pin": pin_message, "moderation:unpin": unpin_message,
        "moderation:mute": mute_author, "moderation:unmute": unmute_author,
        "poll:create": create, "poll:vote": vote, "poll:close": close,
    }.items():
        socketio.on_event(event, guarded(handler), namespace=WEBRTC_NAMESPACE)
