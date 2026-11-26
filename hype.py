"""熱度列車（#59）：表情、留言、送禮累積熱度，熱度條滿了升一級（最多 5 級），沒互動時慢慢下降。

- 只在伺服器記憶體（多房間每個頻道一份），停播或換場重設；不寫資料庫。
- 熱度：表情 +1、留言 +3、送禮 +max(5, 價格 ÷ 10)。每一級要填滿 THRESHOLDS[級數] 的熱度。
- 下降：最後一次互動 DECAY_AFTER 秒後，每秒減 DECAY_PER_SECOND；條空了而且還有級數時掉一級，條回到一半。
  伺服器不開計時器：收到互動或 hype:sync 時才結算；頁面用同樣的公式預測下降，條空了再 hype:sync 取得正確級數。
- 只有升級時廣播 hype:state（附 levelled_up），頁面立即播放慶祝特效；平常頁面每 3 秒 hype:sync 一次、
  中間用公式預測下降。這樣表情、留言、送禮原本的事件順序完全不變。內容只有級數與熱度，沒有誰送了什麼。
- 鎖：自己的 lock 是最內層的鎖，持有期間只送出事件、不取得其他鎖（表情在 room.lock 內呼叫）。
"""

import time
from threading import Lock

from flask import current_app

from rooms import extension
from webrtc import WEBRTC_NAMESPACE


MAX_LEVEL = 5
# 第 1～5 級各自要填滿的熱度；第 5 級之後條保持滿的。
THRESHOLDS = (30, 60, 100, 150, 200)
GAINS = {"reaction": 1, "chat": 3}
GIFT_MIN_GAIN = 5
DECAY_AFTER = 15.0
DECAY_PER_SECOND = 3.0


def gift_gain(price):
    return max(GIFT_MIN_GAIN, int(price) // 10) if isinstance(price, int) and price > 0 else GIFT_MIN_GAIN


def goal(level):
    return THRESHOLDS[min(level, MAX_LEVEL - 1)]


class HypeState:
    """呼叫端須持有 lock；clock（monotonic）與 wall_clock（Unix 秒）可在測試替換。"""

    def __init__(self, clock=time.monotonic, wall_clock=time.time):
        self.lock = Lock()
        self.clock = clock
        self.wall_clock = wall_clock
        self.reset(None)

    def reset(self, stream_id):
        self.stream_id = stream_id
        self.level = 0
        self.heat = 0.0
        now = self.clock()
        self.updated = now
        self.last_activity = now

    def wall_ms(self, monotonic):
        return int((self.wall_clock() - (self.clock() - monotonic)) * 1000)

    def settle(self):
        """把下降結算到現在。"""
        now = self.clock()
        start = max(self.updated, self.last_activity + DECAY_AFTER)
        if now > start:
            amount = (now - start) * DECAY_PER_SECOND
            while amount > 0:
                take = min(amount, self.heat)
                self.heat -= take
                amount -= take
                if self.heat > 0 or self.level == 0:
                    break
                # 條空了：掉一級，條回到該級的一半，繼續下降。
                self.level -= 1
                self.heat = goal(self.level) / 2
        self.heat = max(0.0, self.heat)
        self.updated = max(self.updated, now)

    def add(self, gain):
        """加熱度並結算升級；回傳這次升到的級數（沒有升級時為 None）。"""
        self.settle()
        now = self.clock()
        self.last_activity = now
        self.updated = now
        self.heat += gain
        levelled = None
        while self.level < MAX_LEVEL and self.heat >= goal(self.level):
            self.heat -= goal(self.level)
            self.level += 1
            levelled = self.level
        if self.level >= MAX_LEVEL:
            self.heat = min(self.heat, goal(self.level))
        return levelled

    def view(self, levelled=None):
        return {
            "stream_id": self.stream_id, "level": self.level, "max_level": MAX_LEVEL,
            "heat": round(self.heat, 1), "goal": goal(self.level),
            "updated_at": self.wall_ms(self.updated), "last_activity_at": self.wall_ms(self.last_activity),
            "decay_after_ms": int(DECAY_AFTER * 1000), "decay_per_second": DECAY_PER_SECOND,
            "server_time": int(self.wall_clock() * 1000), "levelled_up": levelled,
        }


def register_hype_handlers(socketio):
    app = current_app._get_current_object()
    app.extensions["hype"] = HypeState()

    def state():
        return extension("hype")


    def add(kind, price=None):
        """表情、留言、送禮成功後呼叫（在該房間的 context 內）；沒有直播時不累積。"""
        live_room = extension("webrtc_room")
        stream_id = live_room.stream_id
        if stream_id is None:
            return None
        gain = gift_gain(price) if kind == "gift" else GAINS.get(kind)
        if gain is None:
            return None
        hype = state()
        with hype.lock:
            if hype.stream_id != stream_id:
                hype.reset(stream_id)
            levelled = hype.add(gain)
            if levelled is not None:
                socketio.emit("hype:state", hype.view(levelled), namespace=WEBRTC_NAMESPACE)
        return levelled

    def sync(data=None):
        live_room = extension("webrtc_room")
        hype = state()
        with hype.lock:
            if hype.stream_id != live_room.stream_id:
                hype.reset(live_room.stream_id)
            hype.settle()
            return {"ok": True, **hype.view()}

    def stream_changed(live_room):
        """webrtc.emit_state 在 room.lock 內呼叫：換場（含停播）時重設。不另外廣播：頁面收到 stream:state 換場時
        自己歸零，避免在既有的開播事件順序中多插一個事件。"""
        hype = state()
        with hype.lock:
            if hype.stream_id != live_room.stream_id:
                hype.reset(live_room.stream_id)

    app.extensions["hype_add"] = add
    app.extensions["hype_stream_changed"] = stream_changed
    socketio.on_event("hype:sync", sync, namespace=WEBRTC_NAMESPACE)
