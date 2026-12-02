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
  不寫資料庫、不建帳號、不扣款，也不加入 WebRTC（viewer:join 會被拒絕，主播不會對它們建立影音連線）。
  - 壓力測試控制台（/stress/crowd）向 /api/crowd/sim-token 取得短期憑證：只有目前開播的主播、人海開著時才給，
    只屬於這一場，10 分鐘有效。
  - 每條模擬連線是真的 Socket.IO 連線（/webrtc），送 crowd:sim_join 帶憑證加入；伺服器驗證並計數，
    和真人一樣收每秒的統計。斷線、主播關閉人海、停播或換場時移除（後兩者送 crowd:sim_end 讓控制台斷線）。
  - 安全上限：模擬人數不超過 CROWD_SIM_MAX；整個行程的 engine.io 連線數（一個分頁的多個 namespace 共用一條）
    超過 SOCKET_CAPACITY − 30 時拒絕新的模擬連線，保留空間給真人與網頁請求。
  - crowd:cheer（應援）：每條模擬連線每 1.5 秒最多 1 次，只計總數。
- 多房間每個頻道一份（rooms.py 建立），停播、換場（webrtc.emit_state 的回呼）清空。
- 狀態只在伺服器記憶體。鎖：自己的 lock 是最內層，持有期間不取得其他鎖（表情的掛勾在 room.lock 內呼叫）。
"""

import hmac
import secrets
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
# 壓力測試（模擬觀眾）的設定：app.py 啟動時與 deploy/check_config.py 都用同樣的範圍。
MAX_SIM_LIMIT = 200
DEFAULT_SIM_MAX = 200
DEFAULT_SOCKET_CAPACITY = 100
# 連線數超過 SOCKET_CAPACITY − SOCKET_RESERVE 時拒絕新的模擬連線，保留給真人與網頁請求（Gunicorn 100 threads 時是 70）。
SOCKET_RESERVE = 30
SOCKET_CAPACITY_RANGE = (SOCKET_RESERVE + 1, 10000)
SIM_TOKEN_TTL_SECONDS = 600.0
# 模擬觀眾的應援：每條連線每 1.5 秒最多 1 次。
SIM_CHEER_LIMIT = 1
SIM_CHEER_WINDOW_SECONDS = 1.5


def crowd_settings(config):
    """啟動時驗證並換成正確的型別；格式不對時丟出 RuntimeError（與 VIEWER_LIMIT 等相同）。"""
    enabled = config.get("CROWD_STRESS_ENABLED", "0")
    if isinstance(enabled, str):
        if enabled.strip() not in {"0", "1"}:
            raise RuntimeError("CROWD_STRESS_ENABLED 必須是 0 或 1。")
        enabled = enabled.strip() == "1"
    config["CROWD_STRESS_ENABLED"] = bool(enabled)
    for name, low, high, default in (("CROWD_SIM_MAX", 0, MAX_SIM_LIMIT, DEFAULT_SIM_MAX),
                                      ("SOCKET_CAPACITY", *SOCKET_CAPACITY_RANGE, DEFAULT_SOCKET_CAPACITY)):
        try:
            value = int(str(config.get(name, default)).strip())
        except ValueError:
            value = low - 1
        if not low <= value <= high:
            raise RuntimeError(f"{name} 必須是 {low} 至 {high} 的整數。")
        config[name] = value
    return config


def crowd_color(value):
    """沒給時是紫色；不在清單裡丟出 ValueError。"""
    if value is None:
        return DEFAULT_CROWD_COLOR
    if not isinstance(value, str) or value not in CROWD_COLORS:
        raise ValueError("應援棒的顏色模式不正確。")
    return value


class CrowdState:
    """每個房間一份（app.extensions["crowd"] 或多房間的 context.extensions["crowd"]）；呼叫端須持有 lock。"""

    def __init__(self, clock=time.monotonic):
        self.lock = Lock()
        self.clock = clock
        self.limiter = SlidingWindowLimiter(STATE_LIMIT, STATE_WINDOW_SECONDS)
        self.cheer_limiter = SlidingWindowLimiter(SIM_CHEER_LIMIT, SIM_CHEER_WINDOW_SECONDS, clock=clock)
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
        # 模擬觀眾的短期憑證：{token, expires（monotonic）}；只屬於這一場，關閉或換場時作廢。
        self.sim_token = None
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
        self.cheer_limiter.forget(sid)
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


def _failure(code, message, **extra):
    return {"ok": False, "code": code, "error": message, **extra}


def issue_sim_token(live_room, crowd, user, token_hash, config):
    """壓力測試控制台取得模擬觀眾的短期憑證（/api/crowd/sim-token）。

    只給目前開播的主播（同一次登入、同一個帳號），而且人海開著時才給；只屬於這一場，SIM_TOKEN_TTL_SECONDS 有效，
    重新取得時舊的作廢。回傳 (資料, None) 或 (None, (錯誤代碼, 訊息, HTTP 狀態))。
    """
    if not config.get("CROWD_STRESS_ENABLED"):
        return None, ("STRESS_DISABLED", "伺服器沒有開啟壓力測試（CROWD_STRESS_ENABLED=1）。", 404)
    with live_room.lock:
        host = (user is not None and token_hash is not None and live_room.stream_id is not None
                and live_room.broadcaster_user_id == user["id"] and live_room.broadcaster_session_id == token_hash)
        if not host:
            return None, ("HOST_REQUIRED", "只有目前開播的主播可以使用壓力測試控制台。", 403)
        if not live_room.crowd_enabled:
            return None, ("CROWD_OFF", "請先在主播後台打開「應援棒人海」。", 409)
        with crowd.lock:
            if crowd.stream_id != live_room.stream_id:
                crowd.reset(live_room.stream_id)
            token = secrets.token_urlsafe(24)
            crowd.sim_token = {"token": token, "expires": crowd.clock() + SIM_TOKEN_TTL_SECONDS}
            return {
                "ok": True, "token": token, "stream_id": live_room.stream_id, "expires_in": int(SIM_TOKEN_TTL_SECONDS),
                "sims": len(crowd.sims), "sim_max": config["CROWD_SIM_MAX"],
                "socket_capacity": config["SOCKET_CAPACITY"], "socket_reserve": SOCKET_RESERVE,
            }, None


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

    # ===== 壓力測試的模擬觀眾 =====

    def connection_count():
        """整個行程目前的 engine.io 連線數（一個分頁的多個 namespace 共用一條）；測試可以替換。"""
        counter = current_app.extensions.get("crowd_connection_count")
        if counter is not None:
            return counter()
        # 已關閉的連線要等 engine.io 的背景工作（最多一個 ping timeout）才從表裡移除：只算還沒關閉的。
        try:
            return sum(1 for item in list(socketio.server.eio.sockets.values()) if not getattr(item, "closed", False))
        except AttributeError:
            return 0

    def sim_join(data=None):
        config = current_app.config
        if not config.get("CROWD_STRESS_ENABLED"):
            return _failure("STRESS_DISABLED", "伺服器沒有開啟壓力測試（CROWD_STRESS_ENABLED=1）。")
        token = data.get("token") if isinstance(data, dict) else None
        if not isinstance(token, str) or not 0 < len(token) <= MAX_ID_LENGTH:
            return _failure("INVALID_INPUT", "模擬觀眾的憑證格式不正確。")
        live_room = room()
        sid = request.sid
        with live_room.lock:
            if sid == live_room.broadcaster_id or sid in live_room.viewers:
                return _failure("SIM_NOT_ALLOWED", "開播或觀看中的連線不能當模擬觀眾。")
            stream_id, enabled = live_room.stream_id, live_room.crowd_enabled
        if stream_id is None or not enabled:
            return _failure("CROWD_OFF", "應援棒人海沒有打開。")
        total = connection_count()
        crowd = state()
        with crowd.lock:
            if crowd.stream_id != stream_id:
                crowd.reset(stream_id)
            ticket = crowd.sim_token
            if (ticket is None or crowd.clock() >= ticket["expires"]
                    or not hmac.compare_digest(token.encode(), ticket["token"].encode())):
                return _failure("SIM_TOKEN_INVALID", "模擬觀眾的憑證無效或已過期，請重新取得。")
            if sid in crowd.sims:
                return {"ok": True, "sims": len(crowd.sims), "server_time": live_room.now_ms()}
            limit = config["CROWD_SIM_MAX"]
            if len(crowd.sims) >= limit:
                return _failure("SIM_LIMIT", f"模擬觀眾已達上限（CROWD_SIM_MAX={limit}）。", sims=len(crowd.sims))
            capacity = config["SOCKET_CAPACITY"]
            if total > capacity - SOCKET_RESERVE:
                return _failure("SOCKET_CAPACITY",
                                f"伺服器連線數 {total} 已接近上限（SOCKET_CAPACITY {capacity} − 保留 {SOCKET_RESERVE}），"
                                "保留空間給真人與網頁請求。", sims=len(crowd.sims), connections=total)
            crowd.sims.add(sid)
            return {"ok": True, "sims": len(crowd.sims), "server_time": live_room.now_ms()}

    def sim_cheer(data=None):
        """模擬觀眾的應援：只在人海裡閃一下（統計只送總數）；ack 的往返時間是控制台的「伺服器回應」。"""
        crowd = state()
        with crowd.lock:
            if request.sid not in crowd.sims:
                return _failure("SIM_REQUIRED", "只有模擬觀眾會送應援。")
            if not crowd.cheer_limiter.allow(request.sid):
                return _failure("RATE_LIMITED", "應援太頻繁。")
            crowd.sim_cheer += 1
        return {"ok": True, "server_time": room().now_ms()}

    def sim_leave(data=None):
        crowd = state()
        with crowd.lock:
            crowd.leave(request.sid)
        return {"ok": True}

    def is_sim(sid):
        """webrtc.viewer_join 在 room.lock 內呼叫：模擬觀眾不能加入影音。"""
        crowd = state()
        with crowd.lock:
            return sid in crowd.sims

    app.extensions["crowd_tick"] = tick
    app.extensions["crowd_action"] = action
    app.extensions["crowd_stream_changed"] = stream_changed
    app.extensions["crowd_connection_closed"] = connection_closed
    app.extensions["crowd_is_sim"] = is_sim
    socketio.on_event("crowd:state", set_state, namespace=WEBRTC_NAMESPACE)
    socketio.on_event("crowd:sync", sync, namespace=WEBRTC_NAMESPACE)
    # 模擬觀眾沒有登入，不列入帳號寫入額度；多房間的外層每連線限流照常（預設每 10 秒 60 次）。
    socketio.on_event("crowd:sim_join", sim_join, namespace=WEBRTC_NAMESPACE)
    socketio.on_event("crowd:cheer", sim_cheer, namespace=WEBRTC_NAMESPACE)
    socketio.on_event("crowd:sim_leave", sim_leave, namespace=WEBRTC_NAMESPACE)
