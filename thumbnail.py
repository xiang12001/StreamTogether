"""首頁直播縮圖：主播上傳（broadcast:thumbnail），首頁直播卡片讀圖（/api/live/thumbnail）。

主播後台有三種縮圖：自動（每 30 秒抓一次送給觀眾的畫面）、固定畫面、上傳圖片。三種都由瀏覽器
縮小並重新壓成 JPEG 後上傳，伺服器不分種類，一律做同樣的檢查：

- 只有目前開播的主播（同一條連線、同一次登入、同一個帳號、同一場直播）可以上傳，與 live_info.py 改標題相同：
  查登入是資料庫讀取，在鎖外完成；鎖內只核對連線、登入工作階段與場次。
- 大小與格式：只收 JPEG，最多 MAX_THUMBNAIL_BYTES、寬高不超過 MAX_THUMBNAIL_WIDTH × MAX_THUMBNAIL_HEIGHT。
  逐段檢查檔案結構，只留下解碼需要的段落；EXIF（含 GPS 位置）、XMP、ICC、內嵌小圖、註解等中繼資料段落，
  以及結尾標記之後的資料一律移除。瀏覽器重新壓縮時本來就不會留下這些資料，伺服器再刪一次，不依賴瀏覽器。
- 不解碼像素（不新增影像套件）：結構正確但內容壞掉的圖，首頁只會顯示破圖並退回預設畫面；
  讀圖回應固定 Content-Type: image/jpeg 與 nosniff，不會被當成網頁執行。
- 只存在伺服器記憶體（LiveRoom.thumbnail），只屬於這一場：停播、主播斷線或登出撤銷時由 webrtc.stop 清除，
  不寫資料庫、不寫檔案、不需要遷移。
- 每次上傳產生新的隨機版本字串，首頁讀圖時必須帶目前的版本；換圖或停播後，舊網址立即回 404。
- 以既有的 SlidingWindowLimiter 限流：每次登入任意 60 秒內最多 10 次，通過主播檢查才計數。

鎖：縮圖由 room.lock 保護（與開播、停播同一把鎖）；JPEG 檢查在鎖外完成。限流器有自己的小鎖，持有期間不取得其他鎖。
"""

import secrets

from flask import current_app, request

from auth import get_current_user, session_token_hash
from database import StorageError
from rooms import extension
from interactions import SlidingWindowLimiter
from webrtc import WEBRTC_NAMESPACE


# 瀏覽器縮成最多 640×360、品質約 0.8 時通常只有幾十 KB；上限保留空間給細節多的畫面。
MAX_THUMBNAIL_BYTES = 256 * 1024
MAX_THUMBNAIL_WIDTH = 1280
MAX_THUMBNAIL_HEIGHT = 720
# 每次登入任意 60 秒內最多 10 次：自動模式每分鐘 2 次，其餘留給「固定畫面」與「上傳圖片」。
THUMBNAIL_LIMIT = 10
THUMBNAIL_WINDOW_SECONDS = 60.0
# 漸進式 JPEG 也只有一、二十段；超過代表檔案異常，不再往下掃。
MAX_JPEG_SEGMENTS = 256
MAX_ID_LENGTH = 128

HOST_REQUIRED_MESSAGE = "只有目前開播的主播可以更新縮圖。"
NOT_JPEG_MESSAGE = "縮圖必須是 JPEG 圖片。"
BROKEN_MESSAGE = "縮圖檔案不完整或格式錯誤。"
UNSUPPORTED_MESSAGE = "不支援這種 JPEG 編碼，請改用一般的 JPEG。"

SOI = b"\xff\xd8"
EOI = 0xD9
SOS = 0xDA
# 保留的段落：瀏覽器 canvas 輸出的基線（SOF0）、延伸（SOF1）、漸進（SOF2）影像框架，
# 以及量化表（DQT）、霍夫曼表（DHT）、重新同步間隔（DRI）、掃描（SOS）。
FRAME_MARKERS = frozenset({0xC0, 0xC1, 0xC2})
KEPT_MARKERS = FRAME_MARKERS | {0xC4, 0xDB, 0xDD, SOS}
# 移除的中繼資料：APP0～APP15（JFIF 內嵌小圖、EXIF／GPS、XMP、ICC、Photoshop IPTC…）與 COM 註解。
STRIPPED_MARKERS = frozenset(range(0xE0, 0xF0)) | {0xFE}


def _restart(marker):
    """掃描資料中的重新同步標記 RST0～RST7，屬於影像資料的一部分。"""
    return 0xD0 <= marker <= 0xD7


def clean_jpeg(data):
    """回傳 (去除中繼資料後的 JPEG, 寬, 高)；格式不符時丟出 ValueError，訊息可直接顯示給主播。"""
    if not isinstance(data, (bytes, bytearray)):
        raise ValueError(NOT_JPEG_MESSAGE)
    if len(data) > MAX_THUMBNAIL_BYTES:
        raise ValueError(f"縮圖最多 {MAX_THUMBNAIL_BYTES // 1024} KB。")
    data = bytes(data)
    end = len(data)
    if end < 4 or not data.startswith(SOI):
        raise ValueError(NOT_JPEG_MESSAGE)
    output = [SOI]
    size = None
    scanned = False
    segments = 0
    position = 2
    while True:
        if position >= end or data[position] != 0xFF:
            raise ValueError(BROKEN_MESSAGE)
        # 標記前可以有多個 0xFF 填充位元組。
        while position < end and data[position] == 0xFF:
            position += 1
        if position >= end:
            raise ValueError(BROKEN_MESSAGE)
        marker = data[position]
        position += 1
        if marker == EOI:
            break
        if marker not in KEPT_MARKERS and marker not in STRIPPED_MARKERS:
            # 算術編碼、無失真、階層式等瀏覽器不會產生的格式，以及段落外出現的 RST／SOI 等標記。
            raise ValueError(UNSUPPORTED_MESSAGE if 0xC0 <= marker <= 0xCF else BROKEN_MESSAGE)
        segments += 1
        if segments > MAX_JPEG_SEGMENTS or position + 2 > end:
            raise ValueError(BROKEN_MESSAGE)
        length = int.from_bytes(data[position:position + 2], "big")
        segment_end = position + length
        if length < 2 or segment_end > end:
            raise ValueError(BROKEN_MESSAGE)
        if marker in FRAME_MARKERS:
            body = data[position + 2:segment_end]
            if size is not None or len(body) < 6:
                raise ValueError(BROKEN_MESSAGE)
            precision, components = body[0], body[5]
            height = int.from_bytes(body[1:3], "big")
            width = int.from_bytes(body[3:5], "big")
            if precision != 8 or components not in (1, 3) or len(body) != 6 + 3 * components:
                raise ValueError(UNSUPPORTED_MESSAGE)
            if not (1 <= width <= MAX_THUMBNAIL_WIDTH and 1 <= height <= MAX_THUMBNAIL_HEIGHT):
                raise ValueError(f"縮圖尺寸最多 {MAX_THUMBNAIL_WIDTH}×{MAX_THUMBNAIL_HEIGHT}。")
            size = (width, height)
        if marker == SOS and size is None:
            raise ValueError(BROKEN_MESSAGE)
        if marker not in STRIPPED_MARKERS:
            output.append(bytes((0xFF, marker)) + data[position:segment_end])
        position = segment_end
        if marker == SOS:
            scanned = True
            # 掃描資料：0xFF 後面接 0x00（跳脫）或 RST 標記仍屬於資料；接其他值時就是下一個標記。
            start = position
            while True:
                index = data.find(b"\xff", position)
                if index < 0 or index + 1 >= end:
                    raise ValueError(BROKEN_MESSAGE)
                following = data[index + 1]
                if following == 0x00 or _restart(following):
                    position = index + 2
                    continue
                break
            output.append(data[start:index])
            position = index
    if size is None or not scanned:
        raise ValueError(BROKEN_MESSAGE)
    # 結尾標記之後的任何資料（附加檔案等）都不保留。
    output.append(bytes((0xFF, EOI)))
    return b"".join(output), size[0], size[1]


def thumbnail_version(live_room):
    """呼叫端須持有 room.lock：目前這一場的縮圖版本；沒有直播或還沒有縮圖時為 None。"""
    if live_room.broadcaster_id is None or live_room.thumbnail is None:
        return None
    return live_room.thumbnail["version"]


def thumbnail_data(live_room, version):
    """呼叫端須持有 room.lock：版本是目前這一場的最新版本時回傳 JPEG，否則 None（舊網址、停播後都讀不到）。"""
    current = thumbnail_version(live_room)
    if current is None or not isinstance(version, str) or version != current:
        return None
    return live_room.thumbnail["data"]


class ThumbnailState:
    """每個應用程式一份，存在 app.extensions["thumbnail"]；測試可替換限流器的時鐘。"""

    def __init__(self):
        self.limiter = SlidingWindowLimiter(THUMBNAIL_LIMIT, THUMBNAIL_WINDOW_SECONDS)


def _failure(code, message):
    return {"ok": False, "code": code, "error": message}


def _identifier(value):
    return isinstance(value, str) and 0 < len(value) <= MAX_ID_LENGTH


def register_thumbnail_handlers(socketio):
    """須在 app context 內呼叫；處理函式一律經 current_app 取得該應用程式自己的狀態。"""
    app = current_app._get_current_object()
    app.extensions["thumbnail"] = ThumbnailState()

    def state():
        return extension("thumbnail")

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

    def upload(data=None):
        if not isinstance(data, dict) or not _identifier(data.get("stream_id")):
            return _failure("INVALID_INPUT", "直播場次格式不正確。")
        # 先檢查格式（只看段落標頭，不解碼像素），格式錯誤的請求不查資料庫、不取得任何鎖。
        try:
            image, width, height = clean_jpeg(data.get("image"))
        except ValueError as error:
            return _failure("INVALID_IMAGE", str(error))
        try:
            user, token_hash = get_current_user(), session_token_hash()
        except StorageError:
            current_app.logger.error("更新縮圖時無法驗證主播登入。")
            return _failure("STORAGE_ERROR", "暫時無法驗證登入，請稍後再試。")
        live_room = room()
        with live_room.lock:
            if not is_current_host(live_room, user, token_hash, data["stream_id"]):
                return _failure("HOST_REQUIRED", HOST_REQUIRED_MESSAGE)
            # 通過主播檢查才計數：其他連線無法耗盡主播的額度。
            if not state().limiter.allow(token_hash):
                return _failure("RATE_LIMITED",
                                f"縮圖更新太頻繁，請稍候再試（每 {int(THUMBNAIL_WINDOW_SECONDS)} 秒最多 {THUMBNAIL_LIMIT} 次）。")
            version = secrets.token_urlsafe(12)
            live_room.thumbnail = {"data": image, "version": version, "width": width, "height": height}
        # 不廣播：首頁卡片下一次讀 /api/live 時拿到新版本。
        return {"ok": True, "version": version, "width": width, "height": height, "bytes": len(image)}

    socketio.on_event("broadcast:thumbnail", upload, namespace=WEBRTC_NAMESPACE)
