"""點歌系統（#57）：觀眾花點數點歌，主播開始唱或跳過（跳過退點），觀看頁顯示正在唱與接下來的歌。

- 每首固定 SONG_PRICE 點；扣點沿用 users.points 的條件式扣點（database.spend_points，與送禮相同的交易做法），
  不新增或修改資料表。清單只在伺服器記憶體（多房間每個頻道一份）。
- 跳過（排隊中或正在唱）退回點數；停播或換場時，還沒唱到的歌全部退點、清單清空；正在唱的不退。
  伺服器重新啟動時清單消失（記憶體），排隊中的點數不會自動退回——這是刻意的簡化，寫在 SONGS.md。
- 點歌：登入、已加入觀看、目前直播中、不是主播帳號、沒有被禁言（#31）；歌名 1～40 字、壓成一行。
  每帳號同時最多 MAX_PER_USER 首、全場最多 MAX_QUEUE 首；每帳號 60 秒最多 5 次。
- 主播操作（開始唱、跳過、唱完）：目前開播的主播（同連線、同登入、同帳號、同一場）。
- 廣播 song:queue {stream_id, price, current, queue}：只有編號、歌名與點歌人名稱，不含帳號 id。
- 鎖：清單在 room.lock 內修改；扣點與退點（資料庫）都在鎖外。
"""

import time

from flask import current_app, request

from auth import get_current_user, session_token_hash
from chat import clean_text, is_muted
from database import GiftError, StorageError
from interactions import SlidingWindowLimiter
from rooms import extension
from webrtc import WEBRTC_NAMESPACE


SONG_PRICE = 100
MAX_TITLE_LENGTH = 40
MAX_QUEUE = 30
MAX_PER_USER = 3
REQUEST_LIMIT = (5, 60)
ACTION_LIMIT = (30, 10)
SYNC_LIMIT = (20, 10)
MAX_ID_LENGTH = 128


def _failure(code, message, **extra):
    return {"ok": False, "code": code, "error": message, **extra}


def song_title(value):
    """歌名：去頭尾空白、換行與連續空白壓成一個，1～40 字。格式不符時丟出 ValueError。"""
    text = clean_text(value, MAX_TITLE_LENGTH * 4, label="歌名")
    text = " ".join(text.split())
    if any(ord(char) < 32 for char in text):
        raise ValueError("歌名包含無法顯示的字元。")
    if not text:
        raise ValueError("歌名不可為空白。")
    if len(text) > MAX_TITLE_LENGTH:
        raise ValueError(f"歌名最多 {MAX_TITLE_LENGTH} 字。")
    return text


class SongState:
    def __init__(self, clock=time.monotonic):
        self.clock = clock
        now = lambda: self.clock()  # noqa: E731 - 限流器跟著測試替換的時鐘
        self.stream_id = None
        self.queue = []
        self.current = None
        self.next_id = 1
        # 正在扣點的請求數：一起算進上限，避免同時送出時超過。
        self.inflight = 0
        # 背景退點（停播時）還沒做完的批次數；測試與維運用來確認退點已完成。
        self.pending_refunds = 0
        self.request_limiter = SlidingWindowLimiter(*REQUEST_LIMIT, clock=now)
        self.action_limiter = SlidingWindowLimiter(*ACTION_LIMIT, clock=now)
        self.sync_limiter = SlidingWindowLimiter(*SYNC_LIMIT, clock=now)


def _public(entry):
    return {"id": entry["id"], "title": entry["title"], "name": entry["name"]} if entry else None


def song_view(songs):
    return {"stream_id": songs.stream_id, "price": SONG_PRICE, "current": _public(songs.current),
            "queue": [_public(entry) for entry in songs.queue]}


def register_song_handlers(socketio):
    app = current_app._get_current_object()
    app.extensions["songs"] = SongState()

    def state():
        return extension("songs")

    def room():
        return extension("webrtc_room")

    def store():
        return extension("db_store")

    def emit(event, payload, target=None):
        socketio.emit(event, payload, to=target, namespace=WEBRTC_NAMESPACE)

    def broadcast(songs):
        emit("song:queue", song_view(songs))

    def follow_stream(songs, live_room):
        """呼叫端須持有 room.lock：換場時回傳要退點的歌（還沒唱到的），清單換成新的一場。"""
        if songs.stream_id == live_room.stream_id:
            return []
        refunds = list(songs.queue)
        songs.queue = []
        songs.current = None
        songs.stream_id = live_room.stream_id
        return refunds

    def refund(entries, reason):
        """在鎖外退點並通知點歌人；退點失敗只記錄，不影響其他歌。"""
        for entry in entries:
            try:
                balance = store().refund_points(entry["user_id"], entry["price"])
            except StorageError:
                current_app.logger.error("點歌退點失敗，請人工確認。")
                continue
            live_room = room()
            with live_room.lock:
                if entry["sid"] in live_room.connected:
                    emit("song:refunded", {"id": entry["id"], "title": entry["title"], "amount": entry["price"],
                                           "balance": balance, "reason": reason}, entry["sid"])

    def current_user():
        try:
            return get_current_user(), session_token_hash(), None
        except StorageError:
            current_app.logger.error("點歌時無法驗證登入。")
            return None, None, _failure("STORAGE_ERROR", "暫時無法驗證登入，請稍後再試。")

    def stream_ok(data):
        return isinstance(data, dict) and isinstance(data.get("stream_id"), str) \
            and 0 < len(data["stream_id"]) <= MAX_ID_LENGTH

    # ===== 觀眾 =====

    def request_song(data=None):
        if not stream_ok(data):
            return _failure("INVALID_INPUT", "直播場次格式不正確。")
        try:
            title = song_title(data.get("title"))
        except ValueError as error:
            return _failure("INVALID_INPUT", str(error))
        user, token_hash, failure = current_user()
        if failure:
            return failure
        if user is None or token_hash is None:
            return _failure("AUTH_REQUIRED", "請登入後再點歌。")
        live_room, songs = room(), state()
        with live_room.lock:
            refunds = follow_stream(songs, live_room)
            if live_room.broadcaster_id is None or data["stream_id"] != live_room.stream_id:
                result = _failure("NOT_LIVE", "直播已結束或換場，請重新整理。")
            elif request.sid not in live_room.viewers:
                result = _failure("JOIN_REQUIRED", "請先進入觀看頁再點歌。")
            elif user["id"] == live_room.broadcaster_user_id:
                result = _failure("SELF_REQUEST", "主播不能幫自己點歌。")
            elif is_muted(user["id"]):
                result = _failure("MUTED", "主播已在本場禁止你發言，不能點歌。")
            elif len(songs.queue) + songs.inflight >= MAX_QUEUE:
                result = _failure("QUEUE_FULL", f"點歌清單已滿（最多 {MAX_QUEUE} 首），請等主播唱完幾首再點。")
            elif sum(1 for entry in songs.queue if entry["user_id"] == user["id"]) >= MAX_PER_USER:
                result = _failure("TOO_MANY", f"你已經點了 {MAX_PER_USER} 首還沒唱，請等一下再點。")
            elif not songs.request_limiter.allow(user["id"]):
                result = _failure("RATE_LIMITED", "點歌太頻繁，請稍後再試。")
            else:
                result = None
                songs.inflight += 1
                stream_id = live_room.stream_id
        refund(refunds, "stream_ended")
        if result is not None:
            return result
        try:
            spent = store().spend_points(token_hash, SONG_PRICE)
        except GiftError as error:
            spent = error
        except StorageError:
            spent = None
            current_app.logger.error("點歌扣點失敗。")
        entry = None
        with live_room.lock:
            songs.inflight -= 1
            refunds = follow_stream(songs, live_room)
            if isinstance(spent, dict) and live_room.stream_id == stream_id:
                entry = {"id": songs.next_id, "title": title, "user_id": spent["user_id"], "name": spent["username"],
                         "sid": request.sid, "price": SONG_PRICE}
                songs.next_id += 1
                songs.queue.append(entry)
                broadcast(songs)
        refund(refunds, "stream_ended")
        if isinstance(spent, GiftError):
            return _failure(spent.code, f"餘額不足，點歌需要 NT${SONG_PRICE:,}。", balance=spent.balance)
        if spent is None:
            return _failure("STORAGE_ERROR", "點歌未能完成，請稍後再試；這次沒有扣款。")
        if entry is None:
            # 扣點期間停播或換場：立即退回。
            refund([{"id": 0, "title": title, "user_id": spent["user_id"], "price": SONG_PRICE, "sid": request.sid}],
                   "stream_ended")
            return _failure("NOT_LIVE", f"直播已結束或換場，已退回 NT${SONG_PRICE:,}。")
        return {"ok": True, "song": _public(entry), "balance": spent["balance"], "price": SONG_PRICE}

    def sync(data=None):
        live_room, songs = room(), state()
        if not songs.sync_limiter.allow(request.sid):
            return _failure("RATE_LIMITED", "讀取太頻繁，請稍後再試。")
        with live_room.lock:
            refunds = follow_stream(songs, live_room)
            view = song_view(songs)
        refund(refunds, "stream_ended")
        return {"ok": True, **view}

    # ===== 主播 =====

    def host_action(handler):
        def wrapped(data=None):
            if not stream_ok(data):
                return _failure("INVALID_INPUT", "直播場次格式不正確。")
            user, token_hash, failure = current_user()
            if failure:
                return failure
            live_room, songs = room(), state()
            with live_room.lock:
                if not (user is not None and token_hash is not None and live_room.broadcaster_id == request.sid
                        and live_room.broadcaster_session_id == token_hash
                        and live_room.broadcaster_user_id == user["id"]
                        and live_room.stream_id is not None and data["stream_id"] == live_room.stream_id):
                    return _failure("HOST_REQUIRED", "只有目前開播的主播可以管理點歌。")
                if not songs.action_limiter.allow(token_hash):
                    return _failure("RATE_LIMITED", "操作太頻繁，請稍後再試。")
                refunds = follow_stream(songs, live_room)
                result, skipped = handler(data, songs)
                if result.get("ok"):
                    broadcast(songs)
                    result = {**result, **song_view(songs)}
            refund(refunds, "stream_ended")
            refund(skipped, "skipped")
            return result
        wrapped.__name__ = handler.__name__
        return wrapped

    def find(songs, data):
        song_id = data.get("song_id")
        if type(song_id) is not int:
            return None
        return next((entry for entry in songs.queue if entry["id"] == song_id), None)

    @host_action
    def start(data, songs):
        entry = find(songs, data)
        if entry is None:
            return _failure("NOT_FOUND", "這首歌已經不在清單上。"), []
        songs.queue.remove(entry)
        # 上一首視為唱完，不退點。
        songs.current = entry
        return {"ok": True}, []

    @host_action
    def skip(data, songs):
        entry = find(songs, data)
        if entry is None and songs.current is not None and data.get("song_id") == songs.current["id"]:
            entry, songs.current = songs.current, None
        elif entry is not None:
            songs.queue.remove(entry)
        else:
            return _failure("NOT_FOUND", "這首歌已經不在清單上。"), []
        return {"ok": True, "refunded": SONG_PRICE}, [entry]

    @host_action
    def finish(data, songs):
        songs.current = None
        return {"ok": True}, []

    def background_refund(songs, entries):
        try:
            refund(entries, "stream_ended")
        finally:
            with room().lock:
                songs.pending_refunds -= 1

    def stream_changed(live_room):
        """webrtc.emit_state 在 room.lock 內呼叫：停播或換場時清空清單；退點排到背景（資料庫不在鎖內）。"""
        songs = state()
        refunds = follow_stream(songs, live_room)
        if refunds:
            songs.pending_refunds += 1
            socketio.start_background_task(background_refund, songs, refunds)

    app.extensions["song_stream_changed"] = stream_changed
    for event, handler in {"song:request": request_song, "song:sync": sync, "song:start": start,
                           "song:skip": skip, "song:finish": finish}.items():
        socketio.on_event(event, handler, namespace=WEBRTC_NAMESPACE)
