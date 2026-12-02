"""應援棒人海（CROWD-LIGHTSTICKS.md）：觀看頁播放器底部的一片應援棒，每根代表一位觀眾。

- 成員：目前在觀看頁的真人（已 viewer:join 的連線；登入或訪客，每個觀看分頁一根），加上壓力測試的模擬觀眾。
  真人有穩定的位置編號（加入時拿最小的空號，離開才釋放）；模擬觀眾只計數，畫面上依序填進沒有真人的位置。
- 主播總開關（crowd:state）：只接受目前開播的主播（同一條連線、同一次登入、同一個帳號、同一場），
  每次登入任意 30 秒內最多 5 次（與 arfx:state 相同）。開關與顏色模式記在 LiveRoom，放進 stream:state
  （"crowd": {enabled, color}）；每一場從關閉開始。關閉時停止送統計，並移除所有模擬觀眾。
- 每秒統計（crowd:stats）：直播中而且開著時，每個房間每秒最多送一次。內容只有位置編號與數字，有上限：
  真人位置（最多 MAX_LISTED 個）、模擬人數、這一秒的動作——留言跳一下、送禮變金色、表情閃一下
  （真人列出位置；模擬觀眾的應援只送總數）。不含帳號、名稱或連線 SID。
- 真人的動作沿用既有的聊天（chat.py）、送禮（gifts.py）、表情（webrtc.py）事件成功後的掛勾 crowd_action，
  不新增任何寫入資料庫的動作。聊天在 /chat namespace：以同一條 engine.io 連線找回同一個分頁的 /webrtc 連線。
- 模擬觀眾（壓力測試，CROWD_STRESS_ENABLED=1）不算觀看人數、峰值、熱度列車、排行榜與活動紀錄；
  不寫資料庫、不建帳號、不扣款，也不加入 WebRTC。
- 多房間每個頻道一份（rooms.py 建立），停播、換場（webrtc.emit_state 的回呼）清空。
- 狀態只在伺服器記憶體。鎖：自己的 lock 是最內層，持有期間不取得其他鎖（表情的掛勾在 room.lock 內呼叫）。
"""

import time
from threading import Lock

from flask import current_app, request

from auth import get_current_user, session_token_hash
from database import StorageError
from interactions import SlidingWindowLimiter
from rooms import extension
from webrtc import DEFAULT_CROWD_COLOR, WEBRTC_NAMESPACE


# 顏色模式：紫色、彩虹、跟著節拍換色。預設（DEFAULT_CROWD_COLOR）定義在 webrtc.py，LiveRoom 也用它。
CROWD_COLORS = ("purple", "rainbow", "beat")
# 每秒統計最多列出的真人位置（與畫面最多畫 300 根相同）；動作也只列這些位置裡的。
MAX_LISTED = 300
# 一秒內計入的模擬應援上限（只送總數）。
MAX_SIM_CHEERS = 300
# 預設每秒送一次統計；測試設 CROWD_TICK_SECONDS=None 改成手動呼叫 crowd_tick。
DEFAULT_TICK_SECONDS = 1.0
# 總開關：和 arfx:state 相同，每次登入任意 30 秒內最多 5 次，通過主播檢查才計數。
STATE_LIMIT = 5
STATE_WINDOW_SECONDS = 30.0
MAX_ID_LENGTH = 128
ACTIONS = {"chat": "jump", "gift": "gold", "reaction": "flash"}
HOST_REQUIRED_MESSAGE = "只有目前開播的主播可以切換應援棒人海。"


def crowd_color(value):
    """沒給時是紫色；不在清單裡丟出 ValueError。"""
    if value is None:
        return DEFAULT_CROWD_COLOR
    if not isinstance(value, str) or value not in CROWD_COLORS:
        raise ValueError("應援棒的顏色模式不正確。")
    return value


class CrowdState:
    """每個房間一份（app.extensions["crowd"] 或多房間的 context.extensions["crowd"]）；呼叫端須持有 lock。"""

    def __init__(self):
        self.lock = Lock()
        self.limiter = SlidingWindowLimiter(STATE_LIMIT, STATE_WINDOW_SECONDS)
        # 每秒統計的背景工作世代：關閉、停播或換場時加一，舊的工作看到就結束。
        self.ticker = 0
        self.ticking = False
        self.reset(None)

    def reset(self, stream_id):
        self.stream_id = stream_id
        # 真人：/webrtc 連線 sid → 位置編號。
        self.slots = {}
        self.used = set()
        # 模擬觀眾的連線 sid（只計數，不給位置）。
        self.sims = set()
        self.clear_actions()
        self.seq = 0

    def clear_actions(self):
        # 這一秒內的動作：記連線 sid，送出時才換成位置（剛加入、還沒拿到位置的人也算得到）。
        self.actions = {"jump": set(), "gold": set(), "flash": set()}
        self.sim_cheer = 0

    def allocate(self):
        slot = 0
        while slot in self.used:
            slot += 1
        self.used.add(slot)
        return slot

    def sync_members(self, viewers):
        """依目前的觀看連線更新成員：離開的釋放位置，新來的拿最小的空號；其他人的位置不變。"""
        for sid in [sid for sid in self.slots if sid not in viewers]:
            self.used.discard(self.slots.pop(sid))
        for sid in sorted(viewers):
            if sid not in self.slots and sid not in self.sims:
                self.slots[sid] = self.allocate()

    def leave(self, sid):
        slot = self.slots.pop(sid, None)
        if slot is not None:
            self.used.discard(slot)
        self.sims.discard(sid)
        for members in self.actions.values():
            members.discard(sid)

    def record(self, kind, sid):
        action = ACTIONS.get(kind)
        if action is None or sid is None or sid in self.sims:
            return False
        self.actions[action].add(sid)
        return True

    def stats(self, color):
        """這一秒的精簡統計，送出後清掉動作。位置與動作各最多 MAX_LISTED 個。"""
        listed = sorted(self.slots.values())[:MAX_LISTED]
        shown = set(listed)

        def slots_of(sids):
            return sorted(slot for slot in (self.slots.get(sid) for sid in sids) if slot in shown)

        self.seq += 1
        payload = {
            "stream_id": self.stream_id, "seq": self.seq, "color": color,
            "real": listed, "real_count": len(self.slots), "sim": len(self.sims),
            "jump": slots_of(self.actions["jump"]), "gold": slots_of(self.actions["gold"]),
            "flash": slots_of(self.actions["flash"]), "sim_cheer": min(self.sim_cheer, MAX_SIM_CHEERS),
        }
        self.clear_actions()
        return payload


def _failure(code, message):
    return {"ok": False, "code": code, "error": message}


def _identifier(value):
    return isinstance(value, str) and 0 < len(value) <= MAX_ID_LENGTH


def register_crowd_handlers(socketio):
    """須在 app context 內呼叫；處理函式一律經 extension 取得該房間自己的狀態。"""
    app = current_app._get_current_object()
    app.extensions["crowd"] = CrowdState()

    def state():
        return extension("crowd")

    def room():
        return extension("webrtc_room")

    def tick_seconds():
        return current_app.config.get("CROWD_TICK_SECONDS", DEFAULT_TICK_SECONDS)

    def is_current_host(live_room, user, token_hash, stream_id):
        # 呼叫端須持有 room.lock：和 live_info.py 的主播檢查相同。
        return bool(
            user is not None and token_hash is not None
            and live_room.broadcaster_id == request.sid
            and live_room.broadcaster_session_id == token_hash
            and live_room.broadcaster_user_id == user["id"]
            and live_room.stream_id is not None and stream_id == live_room.stream_id
        )

    def end_sims(crowd, reason):
        """呼叫端須持有 crowd.lock：移除所有模擬觀眾，通知控制台斷線（真人頁面不理會這個事件）。"""
        if crowd.sims:
            crowd.sims.clear()
            socketio.emit("crowd:sim_end", {"reason": reason}, namespace=WEBRTC_NAMESPACE)

    def tick():
        """送一次統計；沒在直播或沒開時不送。回傳送出的內容（測試用），沒送時回傳 None。"""
        live_room = room()
        with live_room.lock:
            stream_id, enabled, color = live_room.stream_id, live_room.crowd_enabled, live_room.crowd_color
            viewers = set(live_room.viewers)
        crowd = state()
        with crowd.lock:
            if stream_id is None or not enabled or crowd.stream_id != stream_id:
                return None
            crowd.sync_members(viewers)
            payload = crowd.stats(color)
        socketio.emit("crowd:stats", payload, namespace=WEBRTC_NAMESPACE)
        return payload

    def run_ticker(generation, seconds):
        # 背景工作（多房間時在房間 context 內）：每秒一次，直到關閉、停播或換場。
        crowd = state()
        while True:
            socketio.sleep(seconds)
            with crowd.lock:
                if crowd.ticker != generation:
                    return
            if tick() is None:
                with crowd.lock:
                    if crowd.ticker == generation:
                        crowd.ticking = False
                return

    def start_ticker(crowd):
        """呼叫端須持有 crowd.lock。"""
        crowd.ticker += 1
        seconds = tick_seconds()
        crowd.ticking = seconds is not None
        if seconds is not None:
            socketio.start_background_task(run_ticker, crowd.ticker, seconds)

    def stop_ticker(crowd):
        crowd.ticker += 1
        crowd.ticking = False

    def set_state(data=None):
        if not isinstance(data, dict) or not _identifier(data.get("stream_id")):
            return _failure("INVALID_INPUT", "直播場次格式不正確。")
        enabled = data.get("enabled")
        if type(enabled) is not bool:
            return _failure("INVALID_INPUT", "應援棒人海的狀態不正確。")
        try:
            color = crowd_color(data.get("color"))
        except ValueError as error:
            return _failure("INVALID_INPUT", str(error))
        try:
            user, token_hash = get_current_user(), session_token_hash()
        except StorageError:
            current_app.logger.error("切換應援棒人海時無法驗證主播登入。")
            return _failure("STORAGE_ERROR", "暫時無法驗證登入，請稍後再試。")
        live_room = room()
        with live_room.lock:
            if not is_current_host(live_room, user, token_hash, data["stream_id"]):
                return _failure("HOST_REQUIRED", HOST_REQUIRED_MESSAGE)
            crowd = state()
            if not crowd.limiter.allow(token_hash):
                return _failure("RATE_LIMITED",
                                f"應援棒人海切換太頻繁，請稍候再試（每 {int(STATE_WINDOW_SECONDS)} 秒最多 {STATE_LIMIT} 次）。")
            changed = (enabled, color) != (live_room.crowd_enabled, live_room.crowd_color)
            if changed:
                live_room.crowd_enabled = enabled
                live_room.crowd_color = color
                with crowd.lock:
                    if crowd.stream_id != live_room.stream_id:
                        crowd.reset(live_room.stream_id)
                    if enabled:
                        if not crowd.ticking:
                            start_ticker(crowd)
                    else:
                        # 關閉：停止送統計、移除模擬觀眾，真人的位置也重來（下次打開時重新排）。
                        stop_ticker(crowd)
                        end_sims(crowd, "disabled")
                        crowd.reset(live_room.stream_id)
                socketio.emit("stream:state", live_room.state(), namespace=WEBRTC_NAMESPACE)
            return {"ok": True, "enabled": enabled, "color": color, "changed": changed}

    def sync(data=None):
        """觀看頁每秒呼叫一次：回傳開關、顏色與自己的位置；ack 的往返時間就是畫面上的「伺服器回應」。"""
        live_room = room()
        with live_room.lock:
            stream_id, enabled, color = live_room.stream_id, live_room.crowd_enabled, live_room.crowd_color
            viewers = set(live_room.viewers)
            is_viewer = request.sid in viewers
        crowd = state()
        slot = None
        with crowd.lock:
            if crowd.stream_id != stream_id:
                crowd.reset(stream_id)
            if stream_id is not None and enabled and is_viewer:
                crowd.sync_members(viewers)
                slot = crowd.slots.get(request.sid)
        return {"ok": True, "stream_id": stream_id, "enabled": bool(stream_id and enabled), "color": color,
                "slot": slot, "server_time": live_room.now_ms()}

    def member_sid(sid, namespace):
        """/webrtc 的連線就是成員；其他 namespace（聊天）用同一條 engine.io 連線找回同一個分頁的 /webrtc 連線。"""
        if namespace == WEBRTC_NAMESPACE:
            return sid
        try:
            manager = socketio.server.manager
            eio_sid = manager.eio_sid_from_sid(sid, namespace)
            return manager.sid_from_eio_sid(eio_sid, WEBRTC_NAMESPACE) if eio_sid is not None else None
        except (AttributeError, KeyError, TypeError):
            return None

    def action(kind, sid=None, namespace=WEBRTC_NAMESPACE):
        """聊天、送禮、表情成功後呼叫（在該房間的 context 內）；沒在直播或沒開時不記。"""
        live_room = room()
        # 只讀兩個欄位，不取 room.lock：表情在 room.lock 內呼叫，聊天與送禮不在。
        if live_room.stream_id is None or not live_room.crowd_enabled:
            return False
        member = member_sid(sid if sid is not None else request.sid, namespace)
        crowd = state()
        with crowd.lock:
            if crowd.stream_id != live_room.stream_id:
                return False
            return crowd.record(kind, member)

    def stream_changed(live_room):
        """webrtc.emit_state 在 room.lock 內呼叫：停播或換場時清空（含模擬觀眾）並停止送統計。"""
        crowd = state()
        with crowd.lock:
            if crowd.stream_id != live_room.stream_id:
                stop_ticker(crowd)
                end_sims(crowd, "stream_changed")
                crowd.reset(live_room.stream_id)

    def connection_closed(sid):
        crowd = state()
        with crowd.lock:
            crowd.leave(sid)

    app.extensions["crowd_tick"] = tick
    app.extensions["crowd_action"] = action
    app.extensions["crowd_stream_changed"] = stream_changed
    app.extensions["crowd_connection_closed"] = connection_closed
    socketio.on_event("crowd:state", set_state, namespace=WEBRTC_NAMESPACE)
    socketio.on_event("crowd:sync", sync, namespace=WEBRTC_NAMESPACE)
