"""連線固定綁定頻道；ContextVar 只選擇本次事件的狀態，不改共用 app.extensions。"""

from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from functools import wraps
from threading import RLock
from uuid import uuid4

from flask import current_app, request
from flask_socketio import join_room

from channel_identity import canonicalize_slug


_scope = ContextVar("streamtogether_room", default=None)


def active_room():
    return _scope.get()


@contextmanager
def using_room(context):
    token = _scope.set(context)
    try:
        yield context
    finally:
        _scope.reset(token)


def room_extensions():
    context = active_room()
    return context.extensions if context is not None else current_app.extensions


def extension(name):
    context = active_room()
    if context is not None and name in context.extensions:
        return context.extensions[name]
    return current_app.extensions[name]


def chat_room():
    context = active_room()
    return context.key if context is not None else "main"


class RoomUnavailable(ValueError):
    pass


class ScopedStore:
    """只有明列的資料方法會帶入 channel；登入與全站虛擬餘額共用原交易介面。"""

    SCOPED = frozenset({"recent_messages", "save_message", "send_gift", "gift_leaderboard",
                        "moderate_message", "pinnable_message", "create_poll", "vote_poll",
                        "close_poll", "close_stale_polls", "latest_message_id", "public_poll", "poll_snapshot"})
    GLOBAL = frozenset({"resolve_login_session", "get_points", "get_points_status", "claim_daily_points",
                        "spend_points", "refund_points"})

    def __init__(self, store, channel_id):
        self.store = store
        self.channel_id = channel_id

    def __getattr__(self, name):
        if name not in self.SCOPED | self.GLOBAL:
            raise AttributeError("新增資料方法必須先明確宣告頻道或全站範圍。")
        method = getattr(self.store, name)
        if name not in self.SCOPED:
            return method

        @wraps(method)
        def scoped(*args, **kwargs):
            if "channel_id" in kwargs:
                raise ValueError("頻道由伺服器連線綁定。")
            return method(*args, channel_id=self.channel_id, **kwargs)
        return scoped


@dataclass
class RoomContext:
    channel_id: int
    slug: str
    owner_user_id: int
    key: str = field(default_factory=lambda: "channel:" + uuid4().hex)
    extensions: dict = field(default_factory=dict)
    members: int = 0  # 只由 registry.lock 保護；不在 room.lock 內修改。
    tasks: int = 0
    task_lock: RLock = field(default_factory=RLock)
    sids: dict = field(default_factory=dict)

    def task_delta(self, delta):
        with self.task_lock:
            self.tasks += delta

    def idle(self):
        with self.task_lock:
            return (self.members == 0 and self.tasks == 0
                    and self.extensions["webrtc_room"].broadcaster_id is None
                    and not self.extensions["interactions"].notifier.pending
                    and not self.extensions["interactions"].stale_retry_running)


@dataclass
class Binding:
    context: RoomContext
    lock: RLock = field(default_factory=RLock)
    active: bool = True
    limits: dict = field(default_factory=dict)


class RoomRegistry:
    """registry 鎖只處理索引；離開鎖後才進入事件／房間／資料庫操作。"""

    def __init__(self, app, socketio):
        self.app = app
        self.socketio = socketio
        self.lock = RLock()
        self.contexts = {}
        self.bindings = {}
        self.max_rooms = app.config.get("MAX_ROOM_CONTEXTS", 64)
        self.max_connections = app.config.get("MAX_ROOM_CONNECTIONS", 2048)

    def get(self, slug):
        try:
            slug = canonicalize_slug(slug)
        except ValueError:
            raise RoomUnavailable("頻道不存在。") from None
        with self.lock:
            context = self.contexts.get(slug)
            if context is not None:
                return context
        # 讀取頻道不持 registry 鎖，訪客不能建立不存在的頻道。
        channel = self.app.extensions["db_store"].channel_by_slug(slug)
        if channel is None:
            raise RoomUnavailable("頻道不存在。")
        with self.lock:
            if slug in self.contexts:
                return self.contexts[slug]
            for key, context in list(self.contexts.items()):
                if context.idle():
                    del self.contexts[key]
            if len(self.contexts) >= self.max_rooms:
                raise RoomUnavailable("目前直播間容量已滿，請稍後再試。")
            context = RoomContext(channel["id"], slug, channel["owner_user_id"])
            self._initialize(context)
            self.contexts[slug] = context
            return context

    def _initialize(self, context):
        # 模組已完成註冊後才建立房間，延後 import 避免事件模組相互 import。
        from captions import CaptionState
        from chat import ChatRateLimiter, PinnedMessage
        from crowd import CrowdState
        from cohost import CohostState
        from songs import SongState
        from hype import HypeState
        from interactions import InteractionState, SlidingWindowLimiter
        from latency import LatencyState
        from live_info import LiveInfoState
        from quality import QualityState
        from thumbnail import ThumbnailState
        from webrtc import LiveRoom

        scoped_store = ScopedStore(self.app.extensions["db_store"], context.channel_id)
        context.extensions.update({
            "webrtc_room": LiveRoom(owner_user_id=context.owner_user_id), "chat_pinned": PinnedMessage(),
            "chat_message_lock": RLock(), "chat_rate_limiter": ChatRateLimiter(),
            "gift_lock": RLock(), "db_store": scoped_store, "chat_store": scoped_store,
            "socketio": self.socketio, "latency": LatencyState(), "live_info": LiveInfoState(),
            "viewer_quality": QualityState(), "thumbnail": ThumbnailState(), "captions": CaptionState(),
            "cohost": CohostState(), "songs": SongState(), "hype": HypeState(), "crowd": CrowdState(),
            "write_limiter": SlidingWindowLimiter(20, 10),
        })
        with using_room(context):
            state = InteractionState(self.socketio, self.app)
        context.extensions.update({"interactions": state, "interaction_sync_limiter": state.sync_limiter,
                                   "moderation_rate_limiter": state.moderation_limiter,
                                   "poll_change_notifier": state.notifier})

    def bind(self, namespace, sid, context):
        with self.lock:
            if (namespace, sid) in self.bindings:
                raise RoomUnavailable("連線已綁定頻道。")
            if len(self.bindings) >= self.max_connections:
                raise RoomUnavailable("目前連線容量已滿。")
            # get 與 bind 之間可能有最後一條連線離開；重新採用現行 generation，
            # 不讓兩個 context 同時代表同一頻道。
            current = self.contexts.get(context.slug)
            if current is not None:
                context = current
            elif len(self.contexts) < self.max_rooms:
                self.contexts[context.slug] = context
            else:
                raise RoomUnavailable("目前直播間容量已滿。")
            binding = Binding(context)
            self.bindings[namespace, sid] = binding
            context.members += 1
            with context.task_lock:
                context.sids.setdefault(namespace, set()).add(sid)
            return binding

    def binding(self, namespace, sid):
        with self.lock:
            return self.bindings.get((namespace, sid))

    def unbind(self, namespace, sid, binding):
        with self.lock:
            if self.bindings.get((namespace, sid)) is binding:
                del self.bindings[namespace, sid]
                binding.context.members -= 1
                with binding.context.task_lock:
                    binding.context.sids.get(namespace, set()).discard(sid)
                binding.active = False
                binding.limits.clear()
                if binding.context.idle() and self.contexts.get(binding.context.slug) is binding.context:
                    del self.contexts[binding.context.slug]

    def snapshot(self):
        with self.lock:
            return list(self.contexts.values())


class RoomSocketIO:
    """所有已註冊事件共用固定綁定與輸出規則，避免新增事件忘記房間範圍。"""

    # WebRTC signaling 的每連線上限只當整體防洗版；真正的限制在 webrtc.relay，以「每一對配對、
    # 每個方向」計數（ICE 120、offer／answer 各 30，10 秒內；#20）。主播只有一條連線，開播時要同時為
    # 所有等待中的觀眾送訊號：每位觀眾約 1 個 offer、約 15 個 ICE（host／srflx candidate 與
    # end-of-candidates，依網卡數量而定），所以 ICE 1200、offer 120（10 秒內）約可承受 80 位觀眾
    # 同時開播（1200 ÷ 15 = 80）。answer 由觀眾送出（每次協商 1 個），與 offer 同為 120。
    LIMITS = {"webrtc:ice": (1200, 10), "webrtc:offer": (120, 10), "webrtc:answer": (120, 10),
              "viewer:retry": (10, 10), "broadcast:start": (5, 30), "broadcast:stop": (10, 10),
              "broadcast:media": (30, 10), "gift:send": (10, 5), "gift:sync": (10, 5),
              "points:claim": (5, 10), "poll:create": (5, 30), "poll:vote": (10, 5), "poll:close": (5, 10),
              # 即時字幕（captions.py）：主播頁的暫時文字最快每 250 ms 一則。不列入 WRITES：帳號寫入額度
              # （每個事件 10 秒 20 次）會先擋下字幕；登入與主播身分由 captions.py 的主播檢查保證。
              "caption:send": (60, 10)}
    # 連麥（cohost.py）的事件沿用預設的外層上限（每連線 10 秒 60 次）；一次協商約 10～15 個 ICE，足夠使用，
    # 真正的限制在 cohost.py（每條上行、每個方向）。
    # 連麥的申請、邀請、接受等會建立狀態的事件也列入帳號寫入額度；上行訊號（ICE 等）不列入。
    WRITES = frozenset({"chat:send", "gift:send", "points:claim", "poll:create", "poll:vote", "poll:close",
                        "moderation:delete", "moderation:pin", "moderation:unpin", "moderation:mute",
                        "moderation:unmute", "broadcast:start",
                        "broadcast:stop", "broadcast:media", "broadcast:title", "broadcast:category", "broadcast:latency_mode",
                        "broadcast:thumbnail",
                        # AR 禮物特效（AR-GIFTS.md）：主播切換 AR 的狀態，和 broadcast:latency_mode 相同列入帳號寫入額度。
                        "arfx:state",
                        # 應援棒人海（crowd.py）的主播總開關：和 arfx:state 相同列入帳號寫入額度。
                        "crowd:state",
                        # 延遲量測模式（live_info.py）的開關與「讓觀眾重新連線以套用」：和 arfx:state 相同。
                        "measure:state", "measure:reconnect",
                        "latency:start", "latency:mark", "latency:stop", "quality:report",
                        "cohost:request", "cohost:invite", "cohost:reject", "cohost:accept", "cohost:decline",
                        "song:request", "song:start", "song:skip", "song:finish"})

    def __init__(self, socketio, app):
        self.raw = socketio
        self.app = app
        self.registry = RoomRegistry(app, self)

    def __getattr__(self, name):
        return getattr(self.raw, name)

    def emit(self, event, data=None, *, to=None, namespace=None, **kwargs):
        if self.app.config["MULTIROOM_ENABLED"]:
            context = active_room()
            if to is None or to == "main":
                if context is None:
                    raise RuntimeError("多房間廣播缺少伺服器 context。")
                to = context.key
            elif context is None:
                raise RuntimeError("定向通知也必須有伺服器房間 context。")
            elif to != context.key:
                with context.task_lock:
                    if to not in context.sids.get(namespace, set()):
                        raise RuntimeError("拒絕跨房間定向通知。")
        return self.raw.emit(event, data, to=to, namespace=namespace, **kwargs)

    def start_background_task(self, target, *args, **kwargs):
        context = active_room()
        if context is not None:
            context.task_delta(1)

        def run():
            try:
                with self.app.app_context(), using_room(context):
                    return target(*args, **kwargs)
            finally:
                if context is not None:
                    context.task_delta(-1)
        try:
            return self.raw.start_background_task(run)
        except BaseException:
            if context is not None:
                context.task_delta(-1)
            raise

    def on_event(self, event, handler, namespace=None):
        @wraps(handler)
        def routed(*args, **kwargs):
            if not self.app.config["MULTIROOM_ENABLED"]:
                return handler(*args, **kwargs)
            if event == "connect":
                from database import StorageError
                auth = args[0] if args else None
                if auth is not None and (not isinstance(auth, dict)
                                         or set(auth) - {"channel"}):
                    return False
                slug = (auth or {}).get("channel", self.app.config.get("DEFAULT_CHANNEL_SLUG"))
                try:
                    context = self.registry.get(slug)
                    binding = self.registry.bind(namespace, request.sid, context)
                    context = binding.context
                except (RoomUnavailable, ValueError, StorageError):
                    return False
                try:
                    with binding.lock, using_room(context):
                        join_room(context.key, namespace=namespace)
                        result = handler(*args, **kwargs)
                    if result is False:
                        self.registry.unbind(namespace, request.sid, binding)
                    return result
                except BaseException:
                    self.registry.unbind(namespace, request.sid, binding)
                    raise
            binding = self.registry.binding(namespace, request.sid)
            if binding is None:
                return {"ok": False, "code": "ROOM_REQUIRED", "error": "請重新連線並選擇頻道。"}
            with binding.lock, using_room(binding.context):
                if not binding.active:
                    return {"ok": False, "code": "ROOM_REQUIRED", "error": "此連線已離開。"}
                if event == "disconnect":
                    try:
                        return handler(*args, **kwargs)
                    finally:
                        self.registry.unbind(namespace, request.sid, binding)
                if args and isinstance(args[0], dict) and set(args[0]) & {"channel", "channel_id", "room"}:
                    return {"ok": False, "code": "ROOM_IMMUTABLE", "error": "切換頻道請先斷線，再以新頻道重新連線。"}
                from interactions import SlidingWindowLimiter
                if event not in binding.limits:
                    binding.limits[event] = SlidingWindowLimiter(*self.LIMITS.get(event, (60, 10)))
                limiter = binding.limits[event]
                if not limiter.allow(request.sid):
                    return {"ok": False, "code": "RATE_LIMITED", "error": "操作太頻繁，請稍後再試。"}
                if event in self.WRITES:
                    from auth import get_current_user
                    from database import StorageError
                    try:
                        user = get_current_user()
                    except StorageError:
                        return {"ok": False, "code": "STORAGE_ERROR", "error": "暫時無法驗證登入。"}
                    if user is None:
                        return {"ok": False, "code": "AUTH_REQUIRED", "error": "請登入後操作。"}
                    # 同帳號的多分頁與重連共用房內寫入額度，不能只靠換 sid 洗版。
                    if not binding.context.extensions["write_limiter"].allow(user["id"], event):
                        return {"ok": False, "code": "RATE_LIMITED", "error": "帳號操作太頻繁。"}
                return handler(*args, **kwargs)
        self.raw.on_event(event, routed, namespace=namespace)
