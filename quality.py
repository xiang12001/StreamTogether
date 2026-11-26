"""觀眾自選畫質：觀眾只送代號，伺服器記住並轉給主播；實際降低解析度與位元率在主播的瀏覽器完成。

流程：觀眾 quality:set → 伺服器記在 LiveRoom.viewer_quality 並以 viewer:quality 轉給主播
（之後配對時也放進 viewer:joined）→ 主播為「那位觀眾」的影像 sender 設定 scaleResolutionDownBy 與
maxBitrate → 主播 quality:report 回報是否成功 → 伺服器以 quality:status 只通知那位觀眾。
主播的瀏覽器不支援時回報失敗，伺服器把該觀眾改回「自動」，觀眾頁顯示提示。

身分：
- quality:set 以伺服器端的 request.sid 當作觀眾身分，必須是已 viewer:join 的連線；訪客也能看直播，
  所以不要求登入。payload 不帶觀眾 id，無法替其他觀眾設定；主播連線不在 viewers 內，不能使用。
- quality:report 必須是目前開播的主播（同一條連線、同一次登入、同一場直播），而且目標觀眾的
  配對（connection_id）要對得上；查登入是資料庫讀取，在鎖外完成。

鎖：偏好由 room.lock 保護（與配對、斷線同一把鎖）。限流器有自己的小鎖，持有期間不取得其他鎖。
狀態只在記憶體，不寫資料庫、不需要遷移。
"""

from flask import current_app, request

from auth import get_current_user, session_token_hash
from database import StorageError
from rooms import extension
from interactions import SlidingWindowLimiter
from webrtc import AUTO_QUALITY, WEBRTC_NAMESPACE


# 代號與前端 viewer-quality.js 的 QUALITY_LEVELS 一致；數值（解析度、位元率）只在主播端決定。
QUALITY_CODES = frozenset({AUTO_QUALITY, "high", "medium", "low"})
# 觀眾切換：每個連線任意 10 秒內最多 5 次；每次只讓主播對一個 sender 呼叫一次 setParameters。
SET_LIMIT = 5
SET_WINDOW_SECONDS = 10.0
# 主播回報：以目標觀眾計數，任意 10 秒內最多 10 次（正常情況每次切換或重新配對各一次）。
REPORT_LIMIT = 10
REPORT_WINDOW_SECONDS = 10.0
MAX_ID_LENGTH = 128

HOST_REQUIRED_MESSAGE = "只有目前開播的主播可以回報畫質。"


class QualityState:
    """每個應用程式一份，存在 app.extensions["viewer_quality"]；測試可替換限流器的時鐘。"""

    def __init__(self):
        self.set_limiter = SlidingWindowLimiter(SET_LIMIT, SET_WINDOW_SECONDS)
        self.report_limiter = SlidingWindowLimiter(REPORT_LIMIT, REPORT_WINDOW_SECONDS)


def _failure(code, message):
    return {"ok": False, "code": code, "error": message}


def _identifier(value):
    return isinstance(value, str) and 0 < len(value) <= MAX_ID_LENGTH


def register_quality_handlers(socketio):
    """須在 app context 內呼叫；處理函式一律經 current_app 取得該應用程式自己的狀態。"""
    app = current_app._get_current_object()
    app.extensions["viewer_quality"] = QualityState()

    def state():
        return extension("viewer_quality")

    def room():
        return extension("webrtc_room")

    def emit(event, payload, target):
        socketio.emit(event, payload, to=target, namespace=WEBRTC_NAMESPACE)

    def set_quality(data=None):
        quality = data.get("quality") if isinstance(data, dict) else None
        if not isinstance(quality, str) or quality not in QUALITY_CODES:
            return _failure("INVALID_INPUT", "不支援的畫質選項。")
        # 格式正確才計數；被擋下的請求不取得房間鎖。
        if not state().set_limiter.allow(request.sid):
            return _failure("RATE_LIMITED", "畫質切換太頻繁，請稍候再試。")
        live_room = room()
        with live_room.lock:
            if request.sid not in live_room.viewers:
                return _failure("VIEWER_REQUIRED", "請先加入觀眾，才能選擇畫質。")
            previous = live_room.viewer_quality.get(request.sid, AUTO_QUALITY)
            if quality == AUTO_QUALITY:
                live_room.viewer_quality.pop(request.sid, None)
            else:
                live_room.viewer_quality[request.sid] = quality
            connection_id = live_room.pairs.get(request.sid)
            # 只在直播中、已配對且真的改變時轉給主播；沒開播時只記住，下次配對放進 viewer:joined。
            # 主播斷線寬限中（#22）不轉給已斷線的舊 SID；恢復時由配對快照帶入目前的畫質。
            forwarded = bool(quality != previous and live_room.host_reachable()
                             and live_room.stream_id and connection_id)
            if forwarded:
                emit("viewer:quality", {
                    "viewer_id": request.sid, "stream_id": live_room.stream_id,
                    "connection_id": connection_id, "quality": quality,
                }, live_room.broadcaster_id)
            return {"ok": True, "quality": quality, "forwarded": forwarded}

    def is_current_host(live_room, user, token_hash, stream_id):
        # 呼叫端須持有 room.lock：必須是目前主播的這條連線、這次登入，而且是同一場直播。
        return bool(
            user is not None and token_hash is not None
            and live_room.broadcaster_id == request.sid
            and live_room.broadcaster_session_id == token_hash
            and live_room.broadcaster_user_id == user["id"]
            and live_room.stream_id is not None and stream_id == live_room.stream_id
        )

    def report(data=None):
        if not isinstance(data, dict) or not all(
            _identifier(data.get(key)) for key in ("target_id", "stream_id", "connection_id")
        ):
            return _failure("INVALID_INPUT", "畫質回報格式不正確。")
        quality, applied = data.get("quality"), data.get("applied")
        # 主播只回報觀眾自選的較低畫質；「自動」不需要確認。
        if not isinstance(quality, str) or quality not in QUALITY_CODES - {AUTO_QUALITY} or not isinstance(applied, bool):
            return _failure("INVALID_INPUT", "畫質回報格式不正確。")
        try:
            user, token_hash = get_current_user(), session_token_hash()
        except StorageError:
            current_app.logger.error("畫質回報無法驗證主播登入。")
            return _failure("STORAGE_ERROR", "暫時無法驗證登入，請稍後再試。")
        target = data["target_id"]
        live_room = room()
        with live_room.lock:
            if not is_current_host(live_room, user, token_hash, data["stream_id"]):
                return _failure("HOST_REQUIRED", HOST_REQUIRED_MESSAGE)
            if live_room.pairs.get(target) != data["connection_id"]:
                return _failure("PEER_CHANGED", "這位觀眾已離開或重新連線。")
            # 通過主播與配對檢查才計數，其他連線無法耗盡某位觀眾的額度。
            if not state().report_limiter.allow(target):
                return _failure("RATE_LIMITED", "畫質回報太頻繁。")
            # 觀眾在這之後又改了選擇：這份回報已過期，不轉發，等新選擇的回報。
            if live_room.viewer_quality.get(target, AUTO_QUALITY) != quality:
                return {"ok": True, "forwarded": False}
            if not applied:
                # 主播的瀏覽器不支援：改回「自動」，之後重新配對也不再嘗試。
                live_room.viewer_quality.pop(target, None)
            emit("quality:status", {
                "stream_id": live_room.stream_id, "connection_id": data["connection_id"],
                "quality": quality, "applied": applied,
            }, target)
            return {"ok": True, "forwarded": True}

    def connection_closed(sid):
        # webrtc 斷線時呼叫（不在 room.lock 內）；偏好本身已在 webrtc.disconnect 的鎖內移除。
        current = state()
        current.set_limiter.forget(sid)
        current.report_limiter.forget(sid)

    app.extensions["quality_connection_closed"] = connection_closed
    for event, handler in {"quality:set": set_quality, "quality:report": report}.items():
        socketio.on_event(event, handler, namespace=WEBRTC_NAMESPACE)
