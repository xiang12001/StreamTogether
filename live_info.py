"""直播資訊：主播在直播中更新標題（broadcast:title），以及首頁直播卡片的公開資料（/api/live）。

標題：
- 開播時仍可在 broadcast:start 帶入標題（webrtc.py）；這裡處理「直播中」的修改。
- 只有目前開播的主播（同一條連線、同一次登入、同一個帳號、同一場直播）可以改。查登入是資料庫讀取，
  在鎖外完成；鎖內只核對連線、登入工作階段與場次，與 latency.py／quality.py 相同。
- 規則與開播時相同（webrtc.stream_title）：連續空白壓成一個、最多 40 字、不可含控制字元；空字串代表不用標題。
- 以既有的 SlidingWindowLimiter 限流：每次登入任意 30 秒內最多 5 次，通過主播檢查才計數。
- 標題真的改變時廣播 stream:state；stream_id 不變，觀眾頁只更新文字、不會重新連線。

延遲量測模式（LOW-LATENCY.md）：measure:state 記在房間狀態、放進 stream:state（觀看頁切到精簡顯示）；
measure:reconnect 通知本房觀眾各自重新連線，套用需要重新協商的設定。權限與限流和 arfx:state 相同，只在伺服器記憶體。

公開資料（public_live_info）只有直播狀態、標題、主播名稱、觀看人數、已直播時間與縮圖版本（thumbnail.py），
不含帳號 id、連線 SID 或場次編號。狀態只在伺服器記憶體，不寫資料庫、不需要遷移。

鎖：標題由 room.lock 保護（與開播、停播同一把鎖）。限流器有自己的小鎖，持有期間不取得其他鎖。
"""

import math

from flask import current_app, request

from auth import get_current_user, session_token_hash
from database import StorageError
from rooms import extension
from interactions import SlidingWindowLimiter
from latency_modes import latency_mode
from stream_categories import stream_category
from webrtc import WEBRTC_NAMESPACE, stream_title


# 改標題：每次登入任意 30 秒內最多 5 次；超過回 RATE_LIMITED，標題不變、不廣播。
TITLE_LIMIT = 5
TITLE_WINDOW_SECONDS = 30.0
# 改分類（#72）：規則與標題相同，額度分開計算（改分類不會用掉改標題的次數）。
CATEGORY_LIMIT = TITLE_LIMIT
CATEGORY_WINDOW_SECONDS = TITLE_WINDOW_SECONDS
# 改直播延遲模式（#80）：規則與標題相同，額度分開計算。
LATENCY_MODE_LIMIT = TITLE_LIMIT
LATENCY_MODE_WINDOW_SECONDS = TITLE_WINDOW_SECONDS
# AR 禮物特效（AR-GIFTS.md）的 arfx:state：規則與標題相同（每次登入任意 30 秒內最多 5 次），額度分開計算。
AR_STATE_LIMIT = TITLE_LIMIT
AR_STATE_WINDOW_SECONDS = TITLE_WINDOW_SECONDS
# 延遲量測模式（LOW-LATENCY.md、DEMO-LATENCY.md）的 measure:state：規則與 arfx:state 相同，額度分開計算。
MEASURE_STATE_LIMIT = TITLE_LIMIT
MEASURE_STATE_WINDOW_SECONDS = TITLE_WINDOW_SECONDS
# 「讓觀眾重新連線以套用」（measure:reconnect）：每次都讓觀眾中斷約 1～2 秒，所以每次登入任意 60 秒內最多 3 次。
MEASURE_RECONNECT_LIMIT = 3
MEASURE_RECONNECT_WINDOW_SECONDS = 60.0
MAX_ID_LENGTH = 128

HOST_REQUIRED_MESSAGE = "只有目前開播的主播可以修改直播標題。"
CATEGORY_HOST_REQUIRED_MESSAGE = "只有目前開播的主播可以修改直播分類。"
LATENCY_MODE_HOST_REQUIRED_MESSAGE = "只有目前開播的主播可以修改直播延遲。"
AR_HOST_REQUIRED_MESSAGE = "只有目前開播的主播可以切換 AR 禮物特效。"
MEASURE_HOST_REQUIRED_MESSAGE = "只有目前開播的主播可以切換延遲量測模式。"
MEASURE_RECONNECT_HOST_REQUIRED_MESSAGE = "只有目前開播的主播可以讓觀眾重新連線。"


class LiveInfoState:
    """每個應用程式一份，存在 app.extensions["live_info"]；測試可替換限流器的時鐘。"""

    def __init__(self):
        self.title_limiter = SlidingWindowLimiter(TITLE_LIMIT, TITLE_WINDOW_SECONDS)
        self.category_limiter = SlidingWindowLimiter(CATEGORY_LIMIT, CATEGORY_WINDOW_SECONDS)
        self.latency_mode_limiter = SlidingWindowLimiter(LATENCY_MODE_LIMIT, LATENCY_MODE_WINDOW_SECONDS)
        self.ar_state_limiter = SlidingWindowLimiter(AR_STATE_LIMIT, AR_STATE_WINDOW_SECONDS)
        self.measure_state_limiter = SlidingWindowLimiter(MEASURE_STATE_LIMIT, MEASURE_STATE_WINDOW_SECONDS)
        self.measure_reconnect_limiter = SlidingWindowLimiter(MEASURE_RECONNECT_LIMIT, MEASURE_RECONNECT_WINDOW_SECONDS)


def format_elapsed(milliseconds):
    """已直播時間：未滿 1 小時為「分:秒」（5:07），之後為「時:分:秒」（1:05:07）；與 live-info.js 相同。

    首頁在 JavaScript 載入前先以這個格式顯示；不是數字時回傳「—」。
    """
    if type(milliseconds) not in (int, float) or not math.isfinite(milliseconds):
        return "—"
    total = max(0, int(milliseconds // 1000))
    hours, rest = divmod(total, 3600)
    minutes, seconds = divmod(rest, 60)
    return f"{hours}:{minutes:02d}:{seconds:02d}" if hours else f"{minutes}:{seconds:02d}"


def public_live_info(live_room):
    """呼叫端須持有 room.lock：首頁直播卡片與 /api/live 使用的公開資料。

    elapsed_ms 由伺服器計算，瀏覽器以自己的單調時鐘往上加，不受裝置時鐘誤差影響。
    """
    if live_room.broadcaster_id is None:
        return {"live": False}
    started_at = live_room.started_at
    elapsed = max(0, live_room.now_ms() - started_at) if started_at is not None else None
    thumbnail = live_room.thumbnail
    return {
        "live": True,
        "title": live_room.title,
        # 直播分類（#72）：stream_categories.py 的代號。
        "category": live_room.category,
        "host_name": live_room.host_name,
        # 和 viewers:count 相同（#25）：同帳號多個分頁算一人、主播自己的觀看頁不算、訪客依連線計算。
        "viewers": live_room.audience_count(),
        "elapsed_ms": elapsed,
        # 縮圖版本（thumbnail.py，每次上傳換一個隨機字串）；首頁以 /api/live/thumbnail?v=版本 讀圖。還沒有縮圖時為 None。
        "thumbnail": thumbnail["version"] if thumbnail is not None else None,
    }


def _failure(code, message):
    return {"ok": False, "code": code, "error": message}


def _identifier(value):
    return isinstance(value, str) and 0 < len(value) <= MAX_ID_LENGTH


def register_live_info_handlers(socketio):
    """須在 app context 內呼叫；處理函式一律經 current_app 取得該應用程式自己的狀態。"""
    app = current_app._get_current_object()
    app.extensions["live_info"] = LiveInfoState()

    def state():
        return extension("live_info")

    def room():
        return extension("webrtc_room")

    def is_current_host(live_room, user, token_hash, stream_id):
        # 呼叫端須持有 room.lock：必須是目前主播的這條連線、這次登入，而且是同一場直播。
        return bool(
            user is not None and token_hash is not None
            and live_room.broadcaster_id == request.sid
            and live_room.broadcaster_session_id == token_hash
            and live_room.broadcaster_user_id == user["id"]
            and live_room.stream_id is not None and stream_id == live_room.stream_id
        )

    def set_title(data=None):
        if not isinstance(data, dict) or not _identifier(data.get("stream_id")):
            return _failure("INVALID_INPUT", "直播場次格式不正確。")
        # 一定要明確給字串；少了 title 欄位不當作「清除標題」。
        if not isinstance(data.get("title"), str):
            return _failure("INVALID_INPUT", "直播標題格式不正確。")
        try:
            title = stream_title(data["title"])
        except ValueError as error:
            return _failure("INVALID_INPUT", str(error))
        try:
            user, token_hash = get_current_user(), session_token_hash()
        except StorageError:
            current_app.logger.error("修改直播標題時無法驗證主播登入。")
            return _failure("STORAGE_ERROR", "暫時無法驗證登入，請稍後再試。")
        live_room = room()
        with live_room.lock:
            if not is_current_host(live_room, user, token_hash, data["stream_id"]):
                return _failure("HOST_REQUIRED", HOST_REQUIRED_MESSAGE)
            # 通過主播檢查才計數：其他連線無法耗盡主播的額度。
            if not state().title_limiter.allow(token_hash):
                return _failure("RATE_LIMITED",
                                f"標題更新太頻繁，請稍候再試（每 {int(TITLE_WINDOW_SECONDS)} 秒最多 {TITLE_LIMIT} 次）。")
            changed = title != live_room.title
            if changed:
                live_room.title = title
                # 主播與場次都沒變：webrtc.emit_state 的聊天室徽章與投票換場回呼都不需要執行，只廣播新狀態。
                socketio.emit("stream:state", live_room.state(), namespace=WEBRTC_NAMESPACE)
            return {"ok": True, "title": title, "changed": changed}

    def set_category(data=None):
        # 直播中改分類（#72）：檢查與限流都和改標題相同；開播前的選擇由 broadcast:start 帶入。
        if not isinstance(data, dict) or not _identifier(data.get("stream_id")):
            return _failure("INVALID_INPUT", "直播場次格式不正確。")
        if not isinstance(data.get("category"), str):
            return _failure("INVALID_INPUT", "直播分類不正確。")
        try:
            category = stream_category(data["category"])
        except ValueError as error:
            return _failure("INVALID_INPUT", str(error))
        try:
            user, token_hash = get_current_user(), session_token_hash()
        except StorageError:
            current_app.logger.error("修改直播分類時無法驗證主播登入。")
            return _failure("STORAGE_ERROR", "暫時無法驗證登入，請稍後再試。")
        live_room = room()
        with live_room.lock:
            if not is_current_host(live_room, user, token_hash, data["stream_id"]):
                return _failure("HOST_REQUIRED", CATEGORY_HOST_REQUIRED_MESSAGE)
            if not state().category_limiter.allow(token_hash):
                return _failure("RATE_LIMITED",
                                f"分類更新太頻繁，請稍候再試（每 {int(CATEGORY_WINDOW_SECONDS)} 秒最多 {CATEGORY_LIMIT} 次）。")
            changed = category != live_room.category
            if changed:
                live_room.category = category
                socketio.emit("stream:state", live_room.state(), namespace=WEBRTC_NAMESPACE)
            return {"ok": True, "category": category, "changed": changed}

    def set_latency_mode(data=None):
        # 直播中改直播延遲模式（#80）：檢查與限流都和改標題相同；開播前的選擇由 broadcast:start 帶入。
        # 伺服器只轉給觀眾（stream:state），擷取、編碼與緩衝的調整都在瀏覽器，不重新協商。
        if not isinstance(data, dict) or not _identifier(data.get("stream_id")):
            return _failure("INVALID_INPUT", "直播場次格式不正確。")
        if not isinstance(data.get("latency_mode"), str):
            return _failure("INVALID_INPUT", "直播延遲模式不正確。")
        try:
            mode = latency_mode(data["latency_mode"])
        except ValueError as error:
            return _failure("INVALID_INPUT", str(error))
        try:
            user, token_hash = get_current_user(), session_token_hash()
        except StorageError:
            current_app.logger.error("修改直播延遲時無法驗證主播登入。")
            return _failure("STORAGE_ERROR", "暫時無法驗證登入，請稍後再試。")
        live_room = room()
        with live_room.lock:
            if not is_current_host(live_room, user, token_hash, data["stream_id"]):
                return _failure("HOST_REQUIRED", LATENCY_MODE_HOST_REQUIRED_MESSAGE)
            if not state().latency_mode_limiter.allow(token_hash):
                return _failure("RATE_LIMITED",
                                f"直播延遲切換太頻繁，請稍候再試（每 {int(LATENCY_MODE_WINDOW_SECONDS)} 秒最多 {LATENCY_MODE_LIMIT} 次）。")
            changed = mode != live_room.latency_mode
            if changed:
                live_room.latency_mode = mode
                socketio.emit("stream:state", live_room.state(), namespace=WEBRTC_NAMESPACE)
            return {"ok": True, "latency_mode": mode, "changed": changed}

    def set_ar_state(data=None):
        # AR 禮物特效（AR-GIFTS.md）：主播的 AR 是否正畫在送出的畫面上。偵測與繪製都在主播的瀏覽器，
        # 伺服器只記在房間狀態，放進 stream:state 給觀眾（加入時的同步與之後的廣播）；觀眾頁據此把禮物改成精簡演出。
        # 檢查與限流和改標題相同；不記錄任何影像或臉部資料。
        if not isinstance(data, dict) or not _identifier(data.get("stream_id")):
            return _failure("INVALID_INPUT", "直播場次格式不正確。")
        enabled = data.get("enabled")
        if type(enabled) is not bool:
            return _failure("INVALID_INPUT", "AR 禮物特效的狀態不正確。")
        try:
            user, token_hash = get_current_user(), session_token_hash()
        except StorageError:
            current_app.logger.error("切換 AR 禮物特效時無法驗證主播登入。")
            return _failure("STORAGE_ERROR", "暫時無法驗證登入，請稍後再試。")
        live_room = room()
        with live_room.lock:
            if not is_current_host(live_room, user, token_hash, data["stream_id"]):
                return _failure("HOST_REQUIRED", AR_HOST_REQUIRED_MESSAGE)
            if not state().ar_state_limiter.allow(token_hash):
                return _failure("RATE_LIMITED",
                                f"AR 禮物特效切換太頻繁，請稍候再試（每 {int(AR_STATE_WINDOW_SECONDS)} 秒最多 {AR_STATE_LIMIT} 次）。")
            changed = enabled != live_room.ar_effects
            if changed:
                live_room.ar_effects = enabled
                socketio.emit("stream:state", live_room.state(), namespace=WEBRTC_NAMESPACE)
            return {"ok": True, "enabled": enabled, "changed": changed}

    def verified_host():
        """查登入（資料庫讀取，在鎖外）；失敗時回傳 (None, None, 失敗回應)。"""
        try:
            return get_current_user(), session_token_hash(), None
        except StorageError:
            current_app.logger.error("延遲量測模式無法驗證主播登入。")
            return None, None, _failure("STORAGE_ERROR", "暫時無法驗證登入，請稍後再試。")

    def set_measure_state(data=None):
        # 延遲量測模式（LOW-LATENCY.md）：主播端直接送鏡頭、用最快的擷取；伺服器只記在房間狀態，放進 stream:state
        # 給觀眾（加入時的同步與之後的廣播），觀看頁據此切到精簡顯示。檢查與限流和 arfx:state 相同，額度分開。
        if not isinstance(data, dict) or not _identifier(data.get("stream_id")):
            return _failure("INVALID_INPUT", "直播場次格式不正確。")
        enabled = data.get("enabled")
        if type(enabled) is not bool:
            return _failure("INVALID_INPUT", "延遲量測模式的狀態不正確。")
        user, token_hash, failure = verified_host()
        if failure:
            return failure
        live_room = room()
        with live_room.lock:
            if not is_current_host(live_room, user, token_hash, data["stream_id"]):
                return _failure("HOST_REQUIRED", MEASURE_HOST_REQUIRED_MESSAGE)
            if not state().measure_state_limiter.allow(token_hash):
                return _failure("RATE_LIMITED", "延遲量測模式切換太頻繁，請稍候再試"
                                f"（每 {int(MEASURE_STATE_WINDOW_SECONDS)} 秒最多 {MEASURE_STATE_LIMIT} 次）。")
            changed = enabled != live_room.measure_mode
            if changed:
                live_room.measure_mode = enabled
                socketio.emit("stream:state", live_room.state(), namespace=WEBRTC_NAMESPACE)
            return {"ok": True, "enabled": enabled, "changed": changed}

    def request_measure_reconnect(data=None):
        # 「讓觀眾重新連線以套用」：需要重新協商才生效的設定（例如 Opus 每包 10 ms）只影響新的連線。
        # 主播按下才通知本房的觀眾各自重新連線（觀看頁的「重新連線」，約中斷 1～2 秒）；伺服器不會自動重連。
        if not isinstance(data, dict) or not _identifier(data.get("stream_id")):
            return _failure("INVALID_INPUT", "直播場次格式不正確。")
        user, token_hash, failure = verified_host()
        if failure:
            return failure
        live_room = room()
        with live_room.lock:
            if not is_current_host(live_room, user, token_hash, data["stream_id"]):
                return _failure("HOST_REQUIRED", MEASURE_RECONNECT_HOST_REQUIRED_MESSAGE)
            if not state().measure_reconnect_limiter.allow(token_hash):
                return _failure("RATE_LIMITED", "重新連線太頻繁，請稍候再試"
                                f"（每 {int(MEASURE_RECONNECT_WINDOW_SECONDS)} 秒最多 {MEASURE_RECONNECT_LIMIT} 次）。")
            socketio.emit("measure:reconnect", {"stream_id": live_room.stream_id}, namespace=WEBRTC_NAMESPACE)
            return {"ok": True, "viewers": len(live_room.viewers)}

    socketio.on_event("broadcast:title", set_title, namespace=WEBRTC_NAMESPACE)
    socketio.on_event("broadcast:category", set_category, namespace=WEBRTC_NAMESPACE)
    socketio.on_event("broadcast:latency_mode", set_latency_mode, namespace=WEBRTC_NAMESPACE)
    socketio.on_event("arfx:state", set_ar_state, namespace=WEBRTC_NAMESPACE)
    socketio.on_event("measure:state", set_measure_state, namespace=WEBRTC_NAMESPACE)
    socketio.on_event("measure:reconnect", request_measure_reconnect, namespace=WEBRTC_NAMESPACE)
