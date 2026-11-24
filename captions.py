"""即時字幕（#26）：主播瀏覽器的語音辨識結果（caption:send）經伺服器轉送給同一頻道的觀眾（caption:show）。

- 伺服器只驗證與轉送：不寫資料庫、不寫日誌、不保留字幕內容。狀態只有記憶體裡的限流紀錄，不需要遷移。
- 只有目前開播的主播（同一條連線、同一次登入、同一個帳號、同一場直播）可以送出，條件與 live_info.py 相同。
  查登入是資料庫讀取，在鎖外完成；鎖內只核對連線、登入工作階段與場次。
- 文字：去除控制字元、連續空白壓成一個之後最多 200 字（Unicode code point）；空字串必須搭配 final=true，
  代表清除字幕。HTML 不處理，觀看頁一律以 textContent 顯示。
- 限流：每次登入任意 10 秒內最多 60 則，通過主播檢查才計數，觀眾與其他連線無法耗盡主播的額度。
  多房間另有 rooms.py 的外層每連線上限（caption:send 同為 10 秒 60 則）。
- 轉送 caption:show {stream_id, seq, text, final} 給同一頻道的其他連線，不送回主播自己；多房間由 RoomSocketIO
  限定在本頻道。seq 由主播頁遞增，觀看頁用它丟掉晚到的舊訊息。

鎖：在 room.lock 內核對主播並送出（與開播、停播同一把鎖），停播之後不會再送出這一場的字幕。
限流器有自己的小鎖，持有期間不取得其他鎖。
"""

import unicodedata

from flask import current_app, request

from auth import get_current_user, session_token_hash
from database import StorageError
from interactions import SlidingWindowLimiter
from rooms import extension
from webrtc import WEBRTC_NAMESPACE


# 每次登入任意 10 秒內最多 60 則：主播頁的暫時文字最快每 250 ms 一則（每秒 4 則），其餘留給定稿句子。
CAPTION_LIMIT = 60
CAPTION_WINDOW_SECONDS = 10.0
MAX_CAPTION_LENGTH = 200
# 整理前的上限：過長的字串先擋下，不逐字處理（主播頁送出前已裁到 200 字以內）。
MAX_RAW_CAPTION_LENGTH = 1000
# JavaScript 能精確表示的最大整數；主播頁的 seq 從目前時間（毫秒）開始遞增。
MAX_SEQ = 2**53 - 1
MAX_ID_LENGTH = 128
# 去除控制字元與單獨的 surrogate；換行、Tab 等空白類的控制字元先當作空白。
REMOVED_CATEGORIES = frozenset({"Cc", "Cs"})

HOST_REQUIRED_MESSAGE = "只有目前開播的主播可以送出字幕。"


class CaptionState:
    """每個應用程式一份（多房間時每個頻道一份），存在 extensions["captions"]；測試可替換限流器的時鐘。"""

    def __init__(self):
        self.limiter = SlidingWindowLimiter(CAPTION_LIMIT, CAPTION_WINDOW_SECONDS)


def caption_text(value):
    """回傳整理後的字幕文字；空字串代表清除字幕。格式不符或太長時丟出 ValueError。"""
    if not isinstance(value, str):
        raise ValueError("字幕格式不正確。")
    if len(value) > MAX_RAW_CAPTION_LENGTH:
        raise ValueError(f"字幕最多 {MAX_CAPTION_LENGTH} 字。")
    kept = "".join(char for char in value
                   if char.isspace() or unicodedata.category(char) not in REMOVED_CATEGORIES)
    text = " ".join(kept.split())
    if len(text) > MAX_CAPTION_LENGTH:
        raise ValueError(f"字幕最多 {MAX_CAPTION_LENGTH} 字。")
    return text


def _failure(code, message):
    return {"ok": False, "code": code, "error": message}


def _identifier(value):
    return isinstance(value, str) and 0 < len(value) <= MAX_ID_LENGTH


def _sequence(value):
    # bool 是 int 的子類別，以 type() 排除 True／False。
    return type(value) is int and 0 <= value <= MAX_SEQ


def register_caption_handlers(socketio):
    """須在 app context 內呼叫；處理函式一律經 extension() 取得該應用程式（或頻道）自己的狀態。"""
    app = current_app._get_current_object()
    app.extensions["captions"] = CaptionState()

    def state():
        return extension("captions")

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

    def send_caption(data=None):
        if not isinstance(data, dict) or not _identifier(data.get("stream_id")):
            return _failure("INVALID_INPUT", "直播場次格式不正確。")
        if not _sequence(data.get("seq")):
            return _failure("INVALID_INPUT", "字幕序號格式不正確。")
        if type(data.get("final")) is not bool:
            return _failure("INVALID_INPUT", "字幕狀態格式不正確。")
        try:
            text = caption_text(data.get("text"))
        except ValueError as error:
            return _failure("INVALID_INPUT", str(error))
        if not text and not data["final"]:
            return _failure("INVALID_INPUT", "暫時字幕不可空白；清除字幕請送出 final 為 true 的空字串。")
        try:
            user, token_hash = get_current_user(), session_token_hash()
        except StorageError:
            current_app.logger.error("送出字幕時無法驗證主播登入。")
            return _failure("STORAGE_ERROR", "暫時無法驗證登入，請稍後再試。")
        live_room = room()
        with live_room.lock:
            if not is_current_host(live_room, user, token_hash, data["stream_id"]):
                return _failure("HOST_REQUIRED", HOST_REQUIRED_MESSAGE)
            # 通過主播檢查才計數：其他連線無法耗盡主播的額度。
            if not state().limiter.allow(token_hash):
                return _failure("RATE_LIMITED",
                                f"字幕送出太頻繁，請稍候再試（每 {int(CAPTION_WINDOW_SECONDS)} 秒最多 {CAPTION_LIMIT} 則）。")
            # 只轉送整理過的四個欄位；主播頁有自己的預覽，不送回主播的連線。
            caption = {"stream_id": live_room.stream_id, "seq": data["seq"], "text": text, "final": data["final"]}
            socketio.emit("caption:show", caption, namespace=WEBRTC_NAMESPACE, skip_sid=request.sid)
        return {"ok": True}

    socketio.on_event("caption:send", send_caption, namespace=WEBRTC_NAMESPACE)
