"""虛擬禮物斗內與每日領點：只使用 Demo 點數，不接真實金流；價格與點數一律以伺服器為準。"""

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from threading import RLock
import time

from flask import current_app, request

from auth import session_token_hash
from chat import CHAT_NAMESPACE, CHAT_ROOM, author_fields, clean_text, name_color
from database import (
    DAILY_CLAIM_POINTS, GIFT_MESSAGE_MAX_LENGTH, GiftError, PointsClaimError, StorageError,
)
from webrtc import WEBRTC_NAMESPACE
from rooms import extension


# 台灣自 1979 年起不實施夏令時間，固定 UTC+8 即可；不依賴 Windows 需另裝 tzdata 的 zoneinfo。
TAIWAN_TZ = timezone(timedelta(hours=8), "Asia/Taipei")


@dataclass(frozen=True)
class Gift:
    code: str
    name: str
    emoji: str
    price: int

    def public(self):
        return {"code": self.code, "name": self.name, "emoji": self.emoji, "price": self.price}


# 由便宜到貴。瀏覽器只送代號；扣多少點只從這裡決定，不存資料庫，因此遷移不需寫入資料。
GIFT_CATALOG = (
    Gift("rose", "玫瑰", "🌹", 10),
    Gift("cake", "蛋糕", "🍰", 50),
    Gift("rocket", "火箭", "🚀", 200),
    Gift("crown", "皇冠", "👑", 500),
)
GIFTS = {gift.code: gift for gift in GIFT_CATALOG}


def catalog():
    return [gift.public() for gift in GIFT_CATALOG]


def lookup_gift(data):
    """只讀取 gift 代號；price、quantity 等其他欄位一律忽略，避免被前端竄改。"""
    code = data.get("gift") if isinstance(data, dict) else None
    if not isinstance(code, str):
        return None
    return GIFTS.get(code)


def gift_message(data):
    """選填的斗內留言：沒有、None 或只有空白都視為沒有留言（回傳 None）。

    驗證規則與聊天訊息相同（chat.clean_text），上限 50 字；格式錯誤丟 ValueError。
    """
    value = data.get("message") if isinstance(data, dict) else None
    if value is None:
        return None
    return clean_text(value, GIFT_MESSAGE_MAX_LENGTH, label="斗內留言", allow_empty=True)


def taiwan_today(now=None):
    """台灣日期 YYYY-MM-DD；now 為 Unix 秒數（測試用），預設為目前時間。"""
    now = time.time() if now is None else now
    return datetime.fromtimestamp(now, TAIWAN_TZ).date().isoformat()


def seconds_until_taiwan_midnight(now=None):
    """距離下一個台灣午夜（可再領點）的秒數，至少 1 秒。"""
    now = time.time() if now is None else now
    current = datetime.fromtimestamp(now, TAIWAN_TZ)
    midnight = datetime.combine(current.date() + timedelta(days=1), datetime.min.time(), TAIWAN_TZ)
    return max(1, int((midnight - current).total_seconds() + 0.999))


def daily_status(claimed, now=None):
    """前端顯示領點按鈕所需的狀態；reset_in 讓頁面在台灣午夜自動重新同步。"""
    return {
        "date": taiwan_today(now), "amount": DAILY_CLAIM_POINTS, "claimed": bool(claimed),
        "reset_in": seconds_until_taiwan_midnight(now),
    }


def _failure(code, message, **extra):
    return {"ok": False, "code": code, "error": message, **extra}


def register_gift_handlers(socketio):
    """在 /webrtc 註冊 gift:sync、gift:send 與 points:claim；送禮後同時通知影音頁與聊天室。"""
    # 正式環境固定 1 個 worker：把「交易 → 查排行榜 → 廣播」串在一起，
    # 讓廣播順序與資料庫 commit 順序一致，排行榜不會被較舊的結果覆蓋。
    current_app.extensions["gift_lock"] = RLock()

    def store():
        return extension("db_store")

    def room():
        return extension("webrtc_room")

    def sync(data=None):
        # 訪客也能看排行榜；balance 與 daily 只回給有效登入，訪客為 None。
        live_room = room()
        with live_room.lock:
            stream_id = live_room.stream_id if live_room.broadcaster_id else None
        now = time.time()
        try:
            status = store().get_points_status(session_token_hash(), taiwan_today(now))
            with extension("gift_lock"):
                leaderboard = store().gift_leaderboard(stream_id)
        except StorageError:
            current_app.logger.error("無法讀取禮物點數或排行榜。")
            return {"ok": False, "error": "暫時無法讀取禮物資料，請稍後再試。"}
        return {
            "ok": True, "catalog": catalog(), "leaderboard": leaderboard,
            "balance": status["balance"] if status else None,
            "daily": daily_status(status["claimed_today"], now) if status else None,
        }

    def claim(data=None):
        # 不需要直播中或已加入觀眾；只要有效登入。重複領取由資料庫唯一限制擋下。
        token_hash = session_token_hash()
        if token_hash is None:
            return _failure("AUTH_REQUIRED", "請登入後再領取。")
        now = time.time()
        try:
            record = store().claim_daily_points(token_hash, claim_date=taiwan_today(now),
                                                amount=DAILY_CLAIM_POINTS)
        except PointsClaimError as error:
            return _failure(error.code, str(error), balance=error.balance, daily=daily_status(True, now))
        except StorageError:
            current_app.logger.error("無法完成每日領點交易。")
            return _failure("STORAGE_ERROR", "今日金額未能領取，請重新整理後再試。")
        if record is None:
            return _failure("AUTH_REQUIRED", "登入已失效，請重新登入後再領取。")
        return {"ok": True, "balance": record["balance"], "amount": record["amount"],
                "daily": daily_status(True, now)}

    def send(data=None):
        gift = lookup_gift(data)
        if gift is None:
            return _failure("INVALID_GIFT", "不支援的禮物。")
        try:
            message = gift_message(data)
        except ValueError as error:
            return _failure("INVALID_MESSAGE", str(error))
        live_room = room()
        with live_room.lock:
            if request.sid not in live_room.viewers:
                return _failure("NOT_VIEWER", "請先加入觀眾，才能送禮。")
            if live_room.broadcaster_id is None or live_room.broadcaster_user_id is None:
                return _failure("NOT_LIVE", "目前沒有直播，無法送禮。")
            # 主播斷線寬限中（#22）：主播頁收不到斗內卡片與語音，先拒絕、不扣點。
            if live_room.reconnecting is not None:
                return _failure("HOST_RECONNECTING", "主播連線恢復中，請稍後再送；這次沒有扣款。")
            # 記下按下當時的場次；交易期間主播剛好停播，這筆仍算在原本那一場。
            stream_id = live_room.stream_id
            receiver_id = live_room.broadcaster_user_id
        token_hash = session_token_hash()
        if token_hash is None:
            return _failure("AUTH_REQUIRED", "請登入後送禮。")
        with extension("gift_lock"):
            try:
                # 交易內重新驗證登入、條件式扣點並寫入紀錄（含留言）；點數不足或送給自己會整筆回滾。
                record = store().send_gift(
                    token_hash, gift_code=gift.code, price=gift.price,
                    stream_id=stream_id, receiver_id=receiver_id, message=message,
                )
            except GiftError as error:
                return _failure(error.code, str(error), balance=error.balance)
            except StorageError:
                current_app.logger.error("無法完成送禮交易。")
                return _failure("STORAGE_ERROR", "禮物未能送出，請重新整理確認餘額後再試。")
            if record is None:
                return _failure("AUTH_REQUIRED", "登入已失效，請重新登入後送禮。")
            # color：送禮者的名字顏色（與聊天室相同），禮物特效用來顯示名字；不含帳號 id。
            show = {
                "id": record["id"], "stream_id": stream_id, "sender": record["username"],
                "color": name_color(record["sender_id"]),
                "gift": gift.public(), "message": message, "created_at": record["created_at"],
            }
            # 主播頁與所有觀眾（含訪客）都會收到；名稱、禮物與留言由前端以 textContent 顯示。
            socketio.emit("gift:show", show, namespace=WEBRTC_NAMESPACE)
            socketio.emit("chat:gift", {
                "id": record["id"], "nickname": record["username"], "gift_code": gift.code,
                "gift_name": gift.name, "emoji": gift.emoji, "price": gift.price,
                "message": message, "created_at": record["created_at"],
                # 與聊天訊息相同的徽章代號與名字顏色。
                **author_fields(record["sender_id"]),
            }, to=CHAT_ROOM, namespace=CHAT_NAMESPACE)
            try:
                leaderboard = store().gift_leaderboard(stream_id)
            except StorageError:
                # 送禮已 commit；排行榜會在下一筆送禮或重新整理時補上。
                current_app.logger.error("無法讀取禮物排行榜。")
            else:
                socketio.emit("gift:leaderboard", leaderboard, namespace=WEBRTC_NAMESPACE)
        # 熱度列車（hype.py，#59）：送禮依價格加熱度。
        hype_add = current_app.extensions.get("hype_add")
        if hype_add is not None:
            hype_add("gift", gift.price)
        # 應援棒人海（crowd.py）：送禮讓自己的那根變金色幾秒。
        crowd_action = current_app.extensions.get("crowd_action")
        if crowd_action is not None:
            crowd_action("gift")
        return {"ok": True, "balance": record["balance"], "gift": show}

    socketio.on_event("gift:sync", sync, namespace=WEBRTC_NAMESPACE)
    socketio.on_event("gift:send", send, namespace=WEBRTC_NAMESPACE)
    socketio.on_event("points:claim", claim, namespace=WEBRTC_NAMESPACE)
