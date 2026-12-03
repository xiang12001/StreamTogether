"""連線品質儀表板（#23）：觀看頁每 5 秒回報自己收到的品質，伺服器驗證後只轉給本房目前的主播。

- 回報 stats:report {stream_id, connection_id, rtt_ms, loss_pct, bitrate_kbps, fps, width, height, route, path?}：
  數值可以是 null（瀏覽器還沒有資料）；route 是 direct／relay／unknown。多出來的欄位一律拒絕。
  path（#124，可省略）是較細的連線路徑：local（直連、本機位址）、public（直連、公開位址）、direct（直連、分不出來）、
  relay-udp／relay-tcp／relay-tls（觀眾經 TURN，括號是連到 TURN 的方式）、relay（經 TURN、方式不明）、unknown；有帶才轉給主播。
- 只接受已 viewer:join、已與目前主播配對（connection_id 相符）、同一場的觀看連線；訪客也能回報。
- 轉送 stats:viewer 給目前主播：以觀眾連線 id（viewer_id，與 viewer:joined 相同）識別，不含帳號 id 或名稱。
- 伺服器不保存任何回報；只有記憶體裡的限流紀錄（每條連線 10 秒 3 次），斷線時清除。
"""

import math
import time

from flask import request

from interactions import SlidingWindowLimiter
from rooms import extension
from webrtc import WEBRTC_NAMESPACE


REPORT_LIMIT = 3
REPORT_WINDOW_SECONDS = 10
MAX_ID_LENGTH = 128
# 欄位 → (最小值, 最大值, 是否必須是整數)。
METRICS = {
    "rtt_ms": (0, 60_000, False),
    "loss_pct": (0, 100, False),
    "bitrate_kbps": (0, 200_000, False),
    "fps": (0, 240, False),
    "width": (0, 8192, True),
    "height": (0, 8192, True),
}
ROUTES = frozenset({"direct", "relay", "unknown"})
PATHS = frozenset({"local", "public", "direct", "relay-udp", "relay-tcp", "relay-tls", "relay", "unknown"})
ALLOWED = frozenset({"stream_id", "connection_id", "route", "path", *METRICS})


class ConnectionStatsState:
    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.limiter = SlidingWindowLimiter(REPORT_LIMIT, REPORT_WINDOW_SECONDS, clock=lambda: self.clock())


def _failure(code, message):
    return {"ok": False, "code": code, "error": message}


def clean_report(data):
    """回傳整理後的數值；格式不符時丟出 ValueError。"""
    if not isinstance(data, dict) or set(data) - ALLOWED:
        raise ValueError("連線品質回報格式不正確。")
    for key in ("stream_id", "connection_id"):
        value = data.get(key)
        if not isinstance(value, str) or not 0 < len(value) <= MAX_ID_LENGTH:
            raise ValueError("連線品質回報缺少場次或連線。")
    route = data.get("route", "unknown")
    if route not in ROUTES:
        raise ValueError("連線類型不正確。")
    metrics = {"route": route}
    if "path" in data:
        if not isinstance(data["path"], str) or data["path"] not in PATHS:
            raise ValueError("連線路徑不正確。")
        metrics["path"] = data["path"]
    for key, (low, high, integer) in METRICS.items():
        value = data.get(key)
        if value is None:
            metrics[key] = None
            continue
        # bool 是 int 的子類別，先排除。
        if type(value) not in (int, float) or not math.isfinite(value) or not low <= value <= high:
            raise ValueError(f"{key} 超出範圍。")
        if integer and value != int(value):
            raise ValueError(f"{key} 必須是整數。")
        metrics[key] = int(value) if integer else round(float(value), 1)
    return metrics


def register_connection_stats_handlers(socketio):
    from flask import current_app
    app = current_app._get_current_object()
    app.extensions["connection_stats"] = ConnectionStatsState()

    def state():
        return extension("connection_stats")

    def report(data=None):
        try:
            metrics = clean_report(data)
        except ValueError as error:
            return _failure("INVALID_INPUT", str(error))
        live_room = extension("webrtc_room")
        with live_room.lock:
            sid = request.sid
            # 主播斷線寬限中（#22）主播收不到，視同沒有配對。
            if (sid not in live_room.viewers or not live_room.host_reachable()
                    or data["stream_id"] != live_room.stream_id or live_room.pairs.get(sid) != data["connection_id"]):
                return _failure("NOT_PAIRED", "目前沒有和主播連線，不需要回報。")
            # 通過配對檢查才計數。
            if not state().limiter.allow(sid):
                return _failure("RATE_LIMITED", "回報太頻繁。")
            socketio.emit("stats:viewer", {
                "viewer_id": sid, "stream_id": live_room.stream_id, "connection_id": data["connection_id"], **metrics,
            }, to=live_room.broadcaster_id, namespace=WEBRTC_NAMESPACE)
        return {"ok": True}

    def connection_closed(sid):
        state().limiter.forget(sid)

    socketio.on_event("stats:report", report, namespace=WEBRTC_NAMESPACE)
    app.extensions["connection_stats_connection_closed"] = connection_closed
