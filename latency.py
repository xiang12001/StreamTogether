"""一鍵延遲測試：時鐘校正、測試場次與標記轉發；量測本身在主播與觀眾的瀏覽器完成。

流程：主播與觀眾各以 latency:clock 向伺服器校正時差；主播 latency:start 後，在送出的畫面左上角
畫上編號標記，每個編號第一次畫上畫面時以 latency:mark 送出（換算成伺服器時間的）送出時間；
觀眾偵測到標記的顯示時間，換算成伺服器時間後相減，就是「畫面送出到觀眾顯示」的延遲。

鎖：進行中的測試存在 LiveRoom.latency_test，由 room.lock 保護（與開播／停播同一把鎖；
停播、主播斷線或登出時 webrtc.stop() 一併清除）。查登入是資料庫讀取，一律在鎖外完成，
鎖內只核對連線、登入工作階段與場次。限流器有自己的小鎖，持有期間不取得其他鎖。
latency:clock 不取任何鎖、不碰資料庫。
"""

import math
import time
from uuid import uuid4

from flask import current_app, request

from auth import get_current_user, session_token_hash
from database import StorageError
from rooms import extension
from interactions import SlidingWindowLimiter
from webrtc import WEBRTC_NAMESPACE


# 一次測 10 個樣本：先顯示 1 秒的準備標記（編號 0），之後每秒換一個編號，最後一個再停留 1 秒。
LATENCY_SAMPLES = 10
LATENCY_INTERVAL_MS = 1000
LATENCY_LEAD_IN_MS = 1000
LATENCY_TAIL_MS = 1000
LATENCY_DURATION_MS = LATENCY_LEAD_IN_MS + LATENCY_SAMPLES * LATENCY_INTERVAL_MS + LATENCY_TAIL_MS
# 超過預定長度再加上寬限仍未收到結束通知（例如主播頁當掉但連線還在），下一次收到測試事件時視為逾時結束。
LATENCY_GRACE_MS = 5000
# 照既有做法以滑動視窗限流：每位主播（登入工作階段）任意 60 秒內最多啟動 3 次。
START_LIMIT = 3
START_WINDOW_SECONDS = 60.0
# 時鐘校正：每個連線任意 10 秒內最多 16 次（每次測試需要 8 次）。
CLOCK_LIMIT = 16
CLOCK_WINDOW_SECONDS = 10.0
# 主播回報的時鐘校正誤差上限，以及送出時間與伺服器時間可接受的差距（毫秒）。
MAX_CLOCK_ERROR_MS = 10000
MAX_MARK_SKEW_MS = 10000
MAX_ID_LENGTH = 128
END_REASONS = frozenset({"done", "cancelled"})

HOST_REQUIRED_MESSAGE = "只有目前開播的主播可以進行延遲測試。"


class LatencyState:
    """每個應用程式一份，存在 app.extensions["latency"]；測試可替換 clock 與限流器的時鐘。"""

    def __init__(self, clock=time.perf_counter):
        # perf_counter：高解析度、不受系統校時影響（Windows 的 monotonic 只有約 15 ms 解析度）。
        self.clock = clock
        self.origin = clock()
        self.start_limiter = SlidingWindowLimiter(START_LIMIT, START_WINDOW_SECONDS)
        self.clock_limiter = SlidingWindowLimiter(CLOCK_LIMIT, CLOCK_WINDOW_SECONDS)

    def now_ms(self):
        """伺服器時鐘（自 App 啟動起的毫秒數）；只用來對齊各瀏覽器的時差，不是日期時間。"""
        return (self.clock() - self.origin) * 1000


def _failure(code, message):
    return {"ok": False, "code": code, "error": message}


def _number(value, low, high):
    """有限的數字（int／float，不含 bool）且在範圍內才回傳 True。"""
    return type(value) in (int, float) and math.isfinite(value) and low <= value <= high


def _identifier(value):
    return isinstance(value, str) and 0 < len(value) <= MAX_ID_LENGTH


def _sequence(value):
    return type(value) is int and 1 <= value <= LATENCY_SAMPLES


def _start_payload(test):
    return {
        "phase": "start", "test_id": test["test_id"], "stream_id": test["stream_id"],
        "samples": LATENCY_SAMPLES, "interval_ms": LATENCY_INTERVAL_MS,
        "lead_in_ms": LATENCY_LEAD_IN_MS, "tail_ms": LATENCY_TAIL_MS,
        "host_clock_error_ms": test["host_clock_error_ms"],
    }


def _end_payload(test, reason):
    return {"phase": "end", "test_id": test["test_id"], "stream_id": test["stream_id"], "reason": reason}


def register_latency_handlers(socketio):
    """須在 app context 內呼叫；處理函式一律經 current_app 取得該應用程式自己的狀態。"""
    app = current_app._get_current_object()
    app.extensions["latency"] = LatencyState()

    def state():
        return extension("latency")

    def room():
        return extension("webrtc_room")

    def emit(event, payload):
        socketio.emit(event, payload, namespace=WEBRTC_NAMESPACE)

    def identity():
        """查登入（資料庫）在鎖外；登出會先撤銷 token 再停播，鎖內的核對因此仍然正確。"""
        return get_current_user(), session_token_hash()

    def is_current_host(live_room, user, token_hash, stream_id):
        # 呼叫端須持有 room.lock：必須是目前主播的這條連線、這次登入，而且是同一場直播。
        return bool(
            user is not None and token_hash is not None
            and live_room.broadcaster_id == request.sid
            and live_room.broadcaster_session_id == token_hash
            and live_room.broadcaster_user_id == user["id"]
            and live_room.stream_id is not None and stream_id == live_room.stream_id
        )

    def expire(live_room):
        # 呼叫端須持有 room.lock：過了預定長度＋寬限仍未結束的測試直接清除並通知各頁。
        test = live_room.latency_test
        if test and state().now_ms() - test["started_at"] > LATENCY_DURATION_MS + LATENCY_GRACE_MS:
            live_room.latency_test = None
            emit("latency:test", _end_payload(test, "timeout"))

    def guarded(handler):
        def execute(data=None):
            try:
                return handler(data)
            except StorageError:
                current_app.logger.error("延遲測試無法驗證主播登入。")
                return _failure("STORAGE_ERROR", "暫時無法驗證登入，請稍後再試。")
        return execute

    def clock(data=None):
        # 訪客觀眾也要校正，所以不查登入；只限流。時間在回覆前一刻才讀取。
        current = state()
        if not current.clock_limiter.allow(request.sid):
            return _failure("RATE_LIMITED", "時鐘校正太頻繁，請稍候再試。")
        return {"ok": True, "server_time": current.now_ms()}

    def start(data=None):
        if not isinstance(data, dict) or not _identifier(data.get("stream_id")):
            return _failure("INVALID_INPUT", "延遲測試的直播場次格式不正確。")
        clock_error = data.get("clock_error_ms")
        if not _number(clock_error, 0, MAX_CLOCK_ERROR_MS):
            return _failure("INVALID_INPUT", "時鐘校正誤差格式不正確。")
        user, token_hash = identity()
        current = state()
        live_room = room()
        with live_room.lock:
            if not is_current_host(live_room, user, token_hash, data["stream_id"]):
                return _failure("HOST_REQUIRED", HOST_REQUIRED_MESSAGE)
            expire(live_room)
            if live_room.latency_test:
                return _failure("TEST_RUNNING", "延遲測試進行中，請等這次結束。")
            # 通過主播檢查、且沒有進行中的測試才計數。
            if not current.start_limiter.allow(token_hash):
                return _failure("RATE_LIMITED", f"延遲測試太頻繁，請稍候再試（每 {int(START_WINDOW_SECONDS)} 秒最多 {START_LIMIT} 次）。")
            test = {
                "test_id": str(uuid4()), "stream_id": live_room.stream_id,
                "started_at": current.now_ms(), "next_seq": 1,
                "host_clock_error_ms": round(float(clock_error), 1),
            }
            live_room.latency_test = test
            # 觀眾（含訪客）收到後各自校正時鐘並開始偵測標記；主播頁忽略這個廣播。
            emit("latency:test", _start_payload(test))
        payload = _start_payload(test)
        del payload["phase"], payload["host_clock_error_ms"]
        return {"ok": True, **payload}

    def mark(data=None):
        if not isinstance(data, dict) or not _identifier(data.get("test_id")) or not _sequence(data.get("seq")):
            return _failure("INVALID_INPUT", "延遲測試標記格式不正確。")
        sent_at = data.get("sent_at")
        if not _number(sent_at, -math.inf, math.inf):
            return _failure("INVALID_INPUT", "延遲測試標記時間格式不正確。")
        # 聲音延遲（選填）：主播在直播聲音裡送出測試音的時間（伺服器時間）；沒帶時與原本相同。
        audio_sent_at = data.get("audio_sent_at")
        if audio_sent_at is not None and not _number(audio_sent_at, -math.inf, math.inf):
            return _failure("INVALID_INPUT", "延遲測試音時間格式不正確。")
        user, token_hash = identity()
        live_room = room()
        with live_room.lock:
            test = live_room.latency_test
            if not is_current_host(live_room, user, token_hash, test["stream_id"] if test else live_room.stream_id):
                return _failure("HOST_REQUIRED", HOST_REQUIRED_MESSAGE)
            expire(live_room)
            test = live_room.latency_test
            if not test or test["test_id"] != data["test_id"]:
                return _failure("TEST_ENDED", "延遲測試已結束。")
            # 每個編號只轉發一次且必須遞增：一場最多 10 個標記，不需要另外限流。
            if data["seq"] < test["next_seq"]:
                return _failure("INVALID_INPUT", "延遲測試標記的順序不正確。")
            now = state().now_ms()
            if not test["started_at"] - MAX_MARK_SKEW_MS <= sent_at <= now + MAX_MARK_SKEW_MS:
                return _failure("INVALID_INPUT", "延遲測試標記時間不合理，請重新測試。")
            if audio_sent_at is not None and not test["started_at"] - MAX_MARK_SKEW_MS <= audio_sent_at <= now + MAX_MARK_SKEW_MS:
                return _failure("INVALID_INPUT", "延遲測試音時間不合理，請重新測試。")
            test["next_seq"] = data["seq"] + 1
            payload = {
                "test_id": test["test_id"], "stream_id": test["stream_id"],
                "seq": data["seq"], "sent_at": float(sent_at),
            }
            if audio_sent_at is not None:
                payload["audio_sent_at"] = float(audio_sent_at)
            emit("latency:mark", payload)
        return {"ok": True}

    def stop(data=None):
        if not isinstance(data, dict) or not _identifier(data.get("test_id")):
            return _failure("INVALID_INPUT", "延遲測試格式不正確。")
        reason = data.get("reason", "done")
        if reason not in END_REASONS:
            return _failure("INVALID_INPUT", "延遲測試結束原因格式不正確。")
        user, token_hash = identity()
        live_room = room()
        with live_room.lock:
            test = live_room.latency_test
            if not is_current_host(live_room, user, token_hash, test["stream_id"] if test else live_room.stream_id):
                return _failure("HOST_REQUIRED", HOST_REQUIRED_MESSAGE)
            # 已經結束（逾時或重複送出）時視為成功，不重複通知。
            if test and test["test_id"] == data["test_id"]:
                live_room.latency_test = None
                emit("latency:test", _end_payload(test, reason))
        return {"ok": True}

    def connection_closed(sid):
        # webrtc 斷線時呼叫（不在 room.lock 內），清除該連線的時鐘校正限流紀錄。
        state().clock_limiter.forget(sid)

    app.extensions["latency_connection_closed"] = connection_closed
    for event, handler in {
        "latency:clock": clock, "latency:start": start, "latency:mark": mark, "latency:stop": stop,
    }.items():
        socketio.on_event(event, guarded(handler), namespace=WEBRTC_NAMESPACE)
