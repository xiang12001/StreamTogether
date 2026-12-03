"""單一主播、多位觀眾的 WebRTC signaling；影音不經過 Flask 傳送。"""

from collections import deque
from dataclasses import dataclass, field
import hmac
from ipaddress import IPv6Address
import re
import secrets
from threading import RLock
import time
import unicodedata
from uuid import uuid4

from flask import current_app, request

from auth import get_current_user, session_token_hash
from database import StorageError
from rooms import active_room, extension
from stream_categories import DEFAULT_STREAM_CATEGORY, stream_category
from latency_modes import DEFAULT_LATENCY_MODE, latency_mode


WEBRTC_NAMESPACE = "/webrtc"
DEFAULT_STUN_URLS = "stun:stun.l.google.com:19302"
MAX_SDP_LENGTH = 131072
MAX_CANDIDATE_LENGTH = 8192
# 表情反應只轉發這四種代號；畫面上的 emoji 由前端對照，不存資料庫。
REACTION_CODES = frozenset({"heart", "laugh", "clap", "wow"})
# 防洗版：每個連線在任意 1 秒內最多轉發 3 次，超過的直接丟掉。
REACTION_LIMIT = 3
REACTION_WINDOW_SECONDS = 1.0
# 直播標題只存在記憶體，停播即清除；以 Unicode code point 計數，與聊天訊息相同。
MAX_TITLE_LENGTH = 40
# 觀眾自選畫質（quality.py）的預設值；LiveRoom.viewer_quality 只記住不是「自動」的選擇。
AUTO_QUALITY = "auto"
# WebRTC signaling 限流（#20）：以「每一對配對（connection_id）、每個方向、每種事件」計數，任意 10 秒內的上限。
# 主播只有一條連線，開播時要同時為所有等待中的觀眾送 offer 與 ICE；按配對計數，總量才會隨觀眾數放大。
# 每一對的數值沿用原本每條連線的上限：ICE 120（一次協商約 10～15 個 candidate，重新協商仍有餘裕）、offer／answer 各 30。
SIGNAL_WINDOW_SECONDS = 10.0
SIGNAL_LIMITS = {"webrtc:ice": 120, "webrtc:offer": 30, "webrtc:answer": 30}
# 主播送給觀眾、觀眾送給主播各自計數，一方送太多不會用掉另一方的額度。
HOST_TO_VIEWER = "host_to_viewer"
VIEWER_TO_HOST = "viewer_to_host"
# 主播短暫斷線無感恢復（#22）：只有網路層的斷線才進入寬限（白名單），其他原因照舊立即停播。
GRACE_REASONS = frozenset({"transport close", "transport error", "ping timeout"})
DEFAULT_RESUME_GRACE_SECONDS = 20
MAX_RESUME_TOKEN_LENGTH = 128
HOST_RECONNECTING = {"ok": False, "code": "HOST_RECONNECTING", "error": "主播連線恢復中，請稍後再試。"}
# 應援棒人海（crowd.py）的預設顏色模式；每一場從關閉、紫色開始。
DEFAULT_CROWD_COLOR = "purple"


def ice_servers_from_setting(value):
    """只接受無帳密的 STUN URL；短時效的 TURN 帳密由 turn.py 另外加入。"""
    if not isinstance(value, str):
        raise RuntimeError("WEBRTC_STUN_URLS 必須是逗號分隔的 STUN URL。")
    urls = []
    for item in value.split(","):
        url = item.strip()
        if not url:
            continue
        match = re.fullmatch(
            r"stuns?:([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:]+\])(?::([0-9]{1,5}))?",
            url,
        )
        if not match or (match.group(2) and not 1 <= int(match.group(2)) <= 65535):
            raise RuntimeError("WEBRTC_STUN_URLS 包含不支援的 STUN URL。")
        if match.group(1).startswith("["):
            try:
                IPv6Address(match.group(1)[1:-1])
            except ValueError as error:
                raise RuntimeError("WEBRTC_STUN_URLS 包含無效的 IPv6 位址。") from error
        if url not in urls:
            urls.append(url)
    return [{"urls": urls}] if urls else []


@dataclass
class LiveRoom:
    """每個應用程式一份；鎖保護同時加入、離開及換代的 signaling 狀態。"""

    broadcaster_id: str | None = None
    broadcaster_session_id: str | None = None
    # 主播帳號 id：禮物紀錄的 receiver_id，也用來拒絕主播送禮給自己；不放進 state()。
    broadcaster_user_id: int | None = None
    # 頻道擁有者（多房間由 rooms.py 帶入；單房間為 None）：自己的觀看頁不算觀看人數（#25）。
    owner_user_id: int | None = None
    # 主播的帳號名稱（與聊天室顯示的名稱相同）：直播資訊列與首頁卡片顯示用，不含帳號 id。停播時清除。
    host_name: str = ""
    # 開播時間（Unix 毫秒）：觀眾頁與首頁據此計算「已直播時間」。停播時清除。
    started_at: int | None = None
    stream_id: str | None = None
    # 主播填寫的標題；空字串代表未填，前端顯示預設名稱。開播時帶入，直播中可由 live_info.py 的 broadcast:title 更新。
    title: str = ""
    # 直播分類（#72，stream_categories.py 的代號）：開播時帶入，直播中可由 live_info.py 的 broadcast:category 更新。
    category: str = DEFAULT_STREAM_CATEGORY
    # 直播延遲模式（#80，latency_modes.py 的代號）：開播時帶入，直播中可由 live_info.py 的 broadcast:latency_mode 更新。
    latency_mode: str = DEFAULT_LATENCY_MODE
    camera_enabled: bool = False
    mic_enabled: bool = False
    # 主播正在分享螢幕；只影響觀眾頁的「螢幕分享中」標籤，影音換軌由主播端 replaceTrack 完成。
    screen_sharing: bool = False
    # AR 禮物特效（AR-GIFTS.md）：主播的 AR 正畫在送出的畫面上；觀眾頁據此把禮物改成精簡演出。
    # 由 live_info.py 的 arfx:state 更新；每一場從關閉開始。
    ar_effects: bool = False
    # 延遲量測模式（LOW-LATENCY.md）：主播直接送鏡頭、用最快的擷取；觀眾頁據此切到精簡顯示。
    # 由 live_info.py 的 measure:state 更新；每一場從關閉開始。
    measure_mode: bool = False
    # 應援棒人海（crowd.py，CROWD-LIGHTSTICKS.md）：主播的總開關與顏色模式；由 crowd:state 更新，每一場從關閉開始。
    crowd_enabled: bool = False
    crowd_color: str = DEFAULT_CROWD_COLOR
    connected: set = field(default_factory=set)
    # 已 viewer:join 的連線（含訪客、不含主播連線）；觀看人數由 audience() 依帳號去重後計算（#25）。
    viewers: set = field(default_factory=set)
    # 觀看連線 → {user_id, name, token}；訪客為 None。只在記憶體，不放進 state()，帳號 id 不送出去。
    viewer_accounts: dict = field(default_factory=dict)
    # 上一次廣播的觀看人數；人數沒變時不重送 viewers:count。
    last_count: int | None = None
    # 本場統計（#25）：峰值、累計不重複觀眾（帳號 "u:id"、訪客 "g:sid"）、本場留言數；開播時重設。
    stream_peak: int = 0
    stream_audience: set = field(default_factory=set)
    stream_chat: int = 0
    # 上一場的摘要（停播時留下，只給同一次登入的主播讀取；下一次開播時清除）。
    last_summary: dict | None = None
    # 主播斷線寬限（#22）：None，或 {generation, deadline（monotonic）, deadline_ms（Unix 毫秒）, event}。
    # 寬限期間 broadcaster_id 仍是已斷線的舊 SID，stream_id、配對、標題、縮圖等都保留。
    reconnecting: dict | None = None
    # 每次進入寬限加一；計時器以此判斷自己是否已經過期。
    resume_generation: int = 0
    # 開播時產生、只放在開播 ACK 給主播頁；恢復成功就換新，停播清除。不放進 state()。
    resume_token: str | None = None
    # 上一次恢復前的 token：恢復成功的 ACK 若因為又斷線而沒送到，主播頁手上仍是舊的；接受一次。
    previous_resume_token: str | None = None
    pairs: dict = field(default_factory=dict)
    # 每一對配對的 signaling 限流紀錄（#20）：connection_id → {(方向, 事件): deque[放行時間]}。
    # 只在 relay 通過配對驗證後建立，不以 target_id 為 key；remove_pair（觀眾離開、viewer:retry 換新
    # connection_id）與 stop（停播、主播斷線、登出撤銷）時清除，數量不會超過目前的配對數。
    signal_times: dict = field(default_factory=dict)
    # 每位觀眾最近幾次已轉發表情的時間；斷線時移除。
    reaction_times: dict = field(default_factory=dict)
    # 觀眾自選畫質：觀眾連線 sid → "high"／"medium"／"low"（「自動」不記）。跨場保留、斷線移除；
    # 配對時放進 viewer:joined 給主播，不放進 state()，其他觀眾看不到別人的選擇。
    viewer_quality: dict = field(default_factory=dict)
    # 進行中的延遲測試（latency.py）；只屬於這一場，停播時清除。不放進 state()，避免觀眾頁誤判換場。
    latency_test: dict | None = None
    # 首頁直播縮圖（thumbnail.py）：{data, version, width, height}，只在伺服器記憶體、只屬於這一場，停播時清除。
    # 不放進 state()；首頁卡片經 /api/live 取得版本，再向 /api/live/thumbnail 讀圖。
    thumbnail: dict | None = None
    # 測試可替換成假時鐘；monotonic 不受系統校時影響。
    clock: object = time.monotonic
    # 開播時間與觀眾校正時差用的牆上時鐘（Unix 秒）；測試可替換。
    wall_clock: object = time.time
    lock: RLock = field(default_factory=RLock)

    def now_ms(self):
        """伺服器目前的 Unix 毫秒；觀眾以 viewer:join 的 ACK 校正自己和伺服器的時差。"""
        return int(self.wall_clock() * 1000)

    def allow_reaction(self, sid):
        """滑動視窗限流：最近 3 次已轉發的第一筆距今不到 1 秒就丟棄。

        被丟棄的點擊不計入，因此持續連按仍能每秒送出 3 次。
        滑動視窗避免固定視窗在秒數交界前後放行 6 次。呼叫端須持有 lock。
        """
        now = self.clock()
        recent = self.reaction_times.setdefault(sid, deque(maxlen=REACTION_LIMIT))
        if len(recent) == REACTION_LIMIT and now - recent[0] < REACTION_WINDOW_SECONDS:
            return False
        recent.append(now)
        return True

    def allow_signal(self, connection_id, direction, event):
        """滑動視窗限流（#20）：同一對、同一方向、同一事件在 10 秒內超過上限就拒絕。

        只記錄放行的訊號，被拒的不延長等待。使用 self.clock，測試可替換成假時鐘。
        呼叫端須持有 lock，且 connection_id 已通過配對驗證。
        """
        now = self.clock()
        recent = self.signal_times.setdefault(connection_id, {}).setdefault((direction, event), deque())
        while recent and now - recent[0] >= SIGNAL_WINDOW_SECONDS:
            recent.popleft()
        if len(recent) >= SIGNAL_LIMITS[event]:
            return False
        recent.append(now)
        return True

    def audience(self):
        """呼叫端須持有 lock：目前觀眾的代號集合（#25）。

        同一帳號多個分頁算一人；目前開播的主播帳號與頻道擁有者自己的觀看頁不算；訪客依連線計算。
        """
        excluded = {self.broadcaster_user_id, self.owner_user_id} - {None}
        keys = set()
        for sid in self.viewers:
            account = self.viewer_accounts.get(sid)
            if account is None:
                keys.add(f"g:{sid}")
            elif account["user_id"] not in excluded:
                keys.add(f"u:{account['user_id']}")
        return keys

    def audience_count(self):
        return len(self.audience())

    def state(self):
        return {
            "live": self.broadcaster_id is not None,
            "broadcaster_id": self.broadcaster_id,
            "stream_id": self.stream_id,
            "title": self.title,
            "category": self.category,
            "latency_mode": self.latency_mode,
            # 主播名稱與開播時間都是公開資訊（聊天室本來就顯示帳號名稱）；帳號 id 不放進來。
            "host_name": self.host_name,
            "started_at": self.started_at,
            "camera_enabled": self.camera_enabled,
            "mic_enabled": self.mic_enabled,
            "screen_sharing": self.screen_sharing,
            "ar_effects": self.ar_effects,
            "measure_mode": self.measure_mode,
            # 應援棒人海（crowd.py）：觀看頁據此決定畫不畫、用什麼顏色；人海的成員與動作另由 crowd:stats 每秒送。
            "crowd": {"enabled": self.crowd_enabled, "color": self.crowd_color},
            # 主播斷線寬限（#22）：觀看頁據此顯示「正在恢復」與倒數，不關閉仍可用的影音。
            "reconnecting": self.reconnecting is not None,
            "resume_deadline": self.reconnecting["deadline_ms"] if self.reconnecting else None,
        }

    def host_reachable(self):
        """呼叫端須持有 lock：主播的連線仍在線上（寬限期間舊 SID 已斷線，送給它的事件會遺失；多房間會被拒）。"""
        return self.broadcaster_id is not None and self.broadcaster_id in self.connected


def _failure(message):
    return {"ok": False, "error": message}


def _valid_text(value, limit, allow_empty=False):
    if not isinstance(value, str) or len(value) > limit or "\x00" in value:
        return False
    if not allow_empty and not value.strip():
        return False
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def stream_title(value):
    """回傳正規化後的標題；未提供時為空字串，格式不符時丟出 ValueError。開播與直播中改標題共用。"""
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ValueError("直播標題格式不正確。")
    # 換行、Tab 與連續空白一律壓成單一空白，標題只會顯示成一行。
    title = " ".join(value.split())
    if len(title) > MAX_TITLE_LENGTH:
        raise ValueError(f"直播標題最多 {MAX_TITLE_LENGTH} 字。")
    if any(unicodedata.category(char) in ("Cc", "Cs") for char in title):
        raise ValueError("直播標題包含無法顯示的字元。")
    return title


def _media_flags(data):
    return isinstance(data, dict) and all(
        isinstance(data.get(key), bool) for key in ("camera_enabled", "mic_enabled")
    )


def _screen_flag(data):
    """選填的螢幕分享狀態：沒給視為 False（舊版主播頁），給了必須是布林值；格式不符回傳 None。"""
    value = data.get("screen_sharing", False)
    return value if isinstance(value, bool) else None


def _description(data, expected_type):
    description = data.get("description")
    if not isinstance(description, dict) or description.get("type") != expected_type:
        return None
    if not _valid_text(description.get("sdp"), MAX_SDP_LENGTH):
        return None
    return {"type": expected_type, "sdp": description["sdp"]}


def _candidate(data):
    """保留 null / 空 candidate 的 end-of-candidates 語意，拒絕無效欄位。"""
    if "candidate" not in data:
        raise ValueError("缺少 ICE candidate。")
    candidate = data["candidate"]
    if candidate is None:
        return None
    if not isinstance(candidate, dict) or not _valid_text(
        candidate.get("candidate"), MAX_CANDIDATE_LENGTH, allow_empty=True
    ):
        raise ValueError("ICE candidate 格式不正確。")
    mid, index = candidate.get("sdpMid"), candidate.get("sdpMLineIndex")
    if mid is not None and not _valid_text(mid, 256, allow_empty=True):
        raise ValueError("ICE sdpMid 格式不正確。")
    if index is not None and (type(index) is not int or not 0 <= index <= 65535):
        raise ValueError("ICE sdpMLineIndex 格式不正確。")
    if candidate["candidate"] and mid is None and index is None:
        raise ValueError("ICE candidate 必須指定媒體項目。")
    clean = {"candidate": candidate["candidate"], "sdpMid": mid, "sdpMLineIndex": index}
    if "usernameFragment" in candidate:
        fragment = candidate["usernameFragment"]
        if fragment is not None and not _valid_text(fragment, 256, allow_empty=True):
            raise ValueError("ICE usernameFragment 格式不正確。")
        clean["usernameFragment"] = fragment
    return clean


def register_webrtc_handlers(socketio):
    """只傳送已配對的 signaling；SID 以伺服器 request.sid 為準。"""

    def room():
        return extension("webrtc_room")

    def emit(event, payload, target=None):
        socketio.emit(event, payload, to=target, namespace=WEBRTC_NAMESPACE)

    def emit_state(live_room):
        emit("stream:state", live_room.state())
        # 都在 room.lock 內呼叫：聊天室徽章（主播帳號改變時通知）、互動模組（換場時結束舊投票）
        # 與連麥（停播、換場或主播換連線時結束連麥，cohost.py）、點歌（換場退點，songs.py）、熱度列車（換場重設，hype.py）。
        # 應援棒人海（crowd.py）：停播、換場時清空成員與模擬觀眾，停止每秒統計。
        for name in ("chat_host_changed", "interaction_stream_changed", "cohost_stream_changed", "song_stream_changed",
                     "hype_stream_changed", "crowd_stream_changed"):
            callback = current_app.extensions.get(name)
            if callback is not None:
                callback(live_room)

    def emit_viewer_count(live_room, target=None):
        # 不放進 stream:state：觀眾頁收到 state 會判斷是否換場，人數變動不該觸發。
        emit("viewers:count", {"count": live_room.audience_count()}, target)

    def refresh_audience(live_room):
        """呼叫端須持有 lock：重算人數；直播中更新本場峰值與累計，人數有變才廣播 viewers:count。"""
        keys = live_room.audience()
        if live_room.stream_id is not None:
            live_room.stream_peak = max(live_room.stream_peak, len(keys))
            live_room.stream_audience |= keys
        # 還沒廣播過時視為 0：沒有觀眾就開播或停播時不多送一次 0。
        if len(keys) != (live_room.last_count or 0):
            live_room.last_count = len(keys)
            emit("viewers:count", {"count": len(keys)})

    def pair(live_room, viewer_id):
        connection_id = str(uuid4())
        live_room.pairs[viewer_id] = connection_id
        generation = {"stream_id": live_room.stream_id, "connection_id": connection_id}
        # 觀眾先準備好，才通知主播建立 offer；兩端用雙重世代識別過期封包。
        emit("peer:prepare", {"peer_id": live_room.broadcaster_id, **generation}, viewer_id)
        # 附上這位觀眾記住的畫質，主播建立連線時就直接套用（重新連線、重新開播都一樣）。
        # 寬限期間不會配對（viewer:join、viewer:retry 都延到恢復時），這裡的主播一定在線上。
        emit("viewer:joined", {
            "viewer_id": viewer_id, **generation,
            "quality": live_room.viewer_quality.get(viewer_id, AUTO_QUALITY),
        }, live_room.broadcaster_id)

    def remove_pair(live_room, viewer_id):
        connection_id = live_room.pairs.pop(viewer_id, None)
        # 這一對的限流紀錄跟著配對移除（觀眾離開；viewer:retry 先移除舊配對，再以新 connection_id 從零計數）。
        live_room.signal_times.pop(connection_id, None)
        # 寬限期間主播收不到（多房間也不允許送給已斷線的 SID）；恢復 ACK 的配對快照會補上。
        if connection_id and live_room.host_reachable():
            emit("viewer:left", {
                "viewer_id": viewer_id, "stream_id": live_room.stream_id,
                "connection_id": connection_id,
            }, live_room.broadcaster_id)

    def stop(live_room):
        # 本場摘要（#25）：停播、主播斷線或登出都留下，只有同一次登入的主播能讀取（audience.py）。
        if live_room.stream_id is not None:
            ended = live_room.now_ms()
            live_room.last_summary = {
                "token": live_room.broadcaster_session_id, "stream_id": live_room.stream_id,
                "title": live_room.title, "started_at": live_room.started_at, "ended_at": ended,
                "duration_ms": max(0, ended - live_room.started_at) if live_room.started_at is not None else None,
                "peak": live_room.stream_peak, "unique": len(live_room.stream_audience), "chat": live_room.stream_chat,
            }
        live_room.stream_peak = 0
        live_room.stream_audience = set()
        live_room.stream_chat = 0
        # 寬限計時器立即結束（房間的背景工作數歸零）；恢復用的 token 失效。
        cancel_grace(live_room)
        live_room.resume_token = None
        live_room.previous_resume_token = None
        live_room.broadcaster_id = None
        live_room.broadcaster_session_id = None
        live_room.broadcaster_user_id = None
        live_room.stream_id = None
        # 標題、主播名稱與開播時間只屬於這一場；停播、主播斷線或登出撤銷都經過這裡清除。
        live_room.title = ""
        live_room.category = DEFAULT_STREAM_CATEGORY
        live_room.latency_mode = DEFAULT_LATENCY_MODE
        live_room.host_name = ""
        live_room.started_at = None
        live_room.camera_enabled = False
        live_room.mic_enabled = False
        live_room.screen_sharing = False
        live_room.ar_effects = False
        live_room.measure_mode = False
        live_room.crowd_enabled = False
        live_room.crowd_color = DEFAULT_CROWD_COLOR
        # 延遲測試跟著這一場結束；觀眾頁收到停播的 stream:state 會自行中斷測試。
        live_room.latency_test = None
        # 縮圖只在這一場有效：停播、主播斷線或登出撤銷都在這裡釋放，舊網址立即失效。
        live_room.thumbnail = None
        live_room.pairs.clear()
        live_room.signal_times.clear()
        # 觀眾註冊保留；下次開播自動重新配對。
        emit_state(live_room)
        # 不再有開播主播：主播帳號另開的觀看頁（單房間）重新算進人數；沒有變化時不重送。
        refresh_audience(live_room)

    def cancel_grace(live_room):
        grace = live_room.reconnecting
        live_room.reconnecting = None
        if grace is not None:
            grace["event"].set()

    def grace_seconds():
        return current_app.config.get("BROADCAST_RESUME_GRACE_SECONDS", DEFAULT_RESUME_GRACE_SECONDS)

    def begin_grace(live_room):
        """呼叫端須持有 lock：主播網路斷線，保留這一場並開始倒數；期限到了才 stop()。"""
        seconds = grace_seconds()
        live_room.resume_generation += 1
        generation = live_room.resume_generation
        event = socketio.server.eio.create_event()
        live_room.reconnecting = {
            "generation": generation, "deadline": live_room.clock() + seconds,
            "deadline_ms": live_room.now_ms() + int(seconds * 1000), "event": event,
        }
        # 延遲測試需要主播持續畫標記：寬限開始時結束，通知各觀眾頁。
        test = live_room.latency_test
        if test is not None:
            live_room.latency_test = None
            emit("latency:test", {"phase": "end", "test_id": test["test_id"], "stream_id": test["stream_id"],
                                  "reason": "cancelled"})
        # 連麥（cohost.py）：主播進入寬限就直接結束，恢復後要重新邀請。
        end_cohost = current_app.extensions.get("cohost_end")
        if end_cohost is not None:
            end_cohost("host_unavailable")
        emit_state(live_room)
        socketio.start_background_task(grace_timer, live_room, generation, event, seconds)

    def grace_timer(live_room, generation, event, seconds):
        # 在背景工作執行（多房間時在房間 context 內，並計入 tasks）；恢復、停播或登出會提前叫醒。
        event.wait(seconds)
        with live_room.lock:
            grace = live_room.reconnecting
            if grace is not None and grace["generation"] == generation:
                stop(live_room)

    def expire_grace(live_room):
        """測試與維運用：寬限期限已過就停播；回傳是否停播。呼叫端不必持有 lock。"""
        with live_room.lock:
            grace = live_room.reconnecting
            if grace is None or live_room.clock() < grace["deadline"]:
                return False
            stop(live_room)
            return True

    def publisher_authorization(live_room, require_owner=False):
        """回傳 (failure, user)；通過時 failure 為 None，開播用 user 記錄主播帳號。"""
        # 在房間鎖內驗證：登出先撤銷資料庫 token，再取得此鎖停止直播。
        # 如此即使 HTTP 與 Socket.IO 同時執行，登出完成後也不會留下新直播。
        try:
            user = get_current_user()
        except StorageError:
            current_app.logger.error("無法驗證主播登入狀態。")
            return _failure("暫時無法驗證登入，請稍後再試。"), None
        token_hash = session_token_hash()
        if user is None or (require_owner and token_hash != live_room.broadcaster_session_id):
            if live_room.broadcaster_id == request.sid:
                stop(live_room)
            return {"ok": False, "code": "AUTH_REQUIRED", "error": "請登入後開始直播。"}, None
        context = active_room()
        if context is not None and user["id"] != context.owner_user_id:
            return {"ok": False, "code": "CHANNEL_OWNER_REQUIRED", "error": "只能管理自己的頻道。"}, None
        return None, user

    def connect(auth=None):
        live_room = room()
        with live_room.lock:
            live_room.connected.add(request.sid)
            emit("stream:state", live_room.state(), request.sid)
            emit_viewer_count(live_room, request.sid)

    def broadcast_start(data=None):
        if not _media_flags(data):
            return _failure("請提供攝影機與麥克風狀態。")
        try:
            title = stream_title(data.get("title"))
            # 分類（#72）：沒帶時是預設「聊天」；舊版主播頁不帶這個欄位也能開播。
            category = stream_category(data.get("category"))
            # 直播延遲模式（#80）：沒帶時是預設「低延遲」；舊版主播頁不帶這個欄位也能開播。
            mode = latency_mode(data.get("latency_mode"))
        except ValueError as error:
            return _failure(str(error))
        live_room = room()
        with live_room.lock:
            failure, user = publisher_authorization(live_room)
            if failure:
                return failure
            if request.sid not in live_room.connected:
                return _failure("此連線已離線，請重新連線。")
            if live_room.broadcaster_id:
                if live_room.broadcaster_id == request.sid:
                    return {"ok": True, "state": live_room.state(), **resume_fields(live_room)}
                # 寬限期間同一位主播重新開播（例如重新整理主播頁，新頁面沒有 resume_token）：結束舊場、開新場。
                if live_room.reconnecting is not None and user["id"] == live_room.broadcaster_user_id:
                    stop(live_room)
                else:
                    return _failure("目前已有主播正在直播。")
            live_room.viewers.discard(request.sid)
            live_room.viewer_accounts.pop(request.sid, None)
            # 主播連線不再是觀眾，畫質選擇也一併移除。
            live_room.viewer_quality.pop(request.sid, None)
            live_room.broadcaster_id = request.sid
            live_room.broadcaster_session_id = session_token_hash()
            live_room.broadcaster_user_id = user["id"]
            live_room.host_name = user["username"]
            live_room.started_at = live_room.now_ms()
            live_room.stream_id = str(uuid4())
            live_room.title = title
            live_room.category = category
            live_room.latency_mode = mode
            live_room.camera_enabled = data["camera_enabled"]
            live_room.mic_enabled = data["mic_enabled"]
            # 每一場都從鏡頭開始，開播後由 broadcast:media 更新。
            live_room.screen_sharing = False
            # AR 禮物也從關閉開始；主播頁開播後若開著 AR，會送 arfx:state。
            live_room.ar_effects = False
            # 延遲量測模式也從關閉開始；主播頁開播後若開著，會送 measure:state。
            live_room.measure_mode = False
            # 應援棒人海也從關閉開始；主播頁開播後若開著，會送 crowd:state。
            live_room.crowd_enabled = False
            live_room.crowd_color = DEFAULT_CROWD_COLOR
            # 新的一場從目前的觀眾開始統計（主播帳號自己的觀看頁不算）。
            live_room.last_summary = None
            live_room.stream_peak = 0
            live_room.stream_audience = set()
            live_room.stream_chat = 0
            emit_state(live_room)
            # 只放在 ACK 給這個主播頁：網路斷線後憑它恢復同一場（#22）。
            live_room.resume_token = secrets.token_urlsafe(24)
            for viewer_id in sorted(live_room.viewers):
                pair(live_room, viewer_id)
            refresh_audience(live_room)
            return {"ok": True, "state": live_room.state(), **resume_fields(live_room)}

    def broadcaster_matches(live_room, data):
        return (
            isinstance(data, dict) and live_room.broadcaster_id == request.sid
            and live_room.stream_id is not None and data.get("stream_id") == live_room.stream_id
        )

    def broadcast_stop(data=None):
        live_room = room()
        with live_room.lock:
            failure, _ = publisher_authorization(live_room, require_owner=True)
            if failure:
                return failure
            if not broadcaster_matches(live_room, data) and not token_matches(live_room, data):
                return _failure("直播已結束，或此連線不是目前主播。")
            stop(live_room)
            return {"ok": True}

    def broadcast_media(data=None):
        if not _media_flags(data):
            return _failure("請提供攝影機與麥克風狀態。")
        screen_sharing = _screen_flag(data)
        if screen_sharing is None:
            return _failure("螢幕分享狀態格式不正確。")
        live_room = room()
        with live_room.lock:
            failure, _ = publisher_authorization(live_room, require_owner=True)
            if failure:
                return failure
            if not broadcaster_matches(live_room, data):
                return _failure("直播已結束，或此連線不是目前主播。")
            live_room.camera_enabled = data["camera_enabled"]
            live_room.mic_enabled = data["mic_enabled"]
            # stream_id 不變，觀眾頁只更新標籤，不會重新連線。
            live_room.screen_sharing = screen_sharing
            emit_state(live_room)
            return {"ok": True}

    def viewer_join(data=None):
        live_room = room()
        with live_room.lock:
            if request.sid not in live_room.connected:
                return _failure("此連線已離線，請重新連線。")
            if live_room.broadcaster_id == request.sid:
                return _failure("主播不能使用相同連線加入觀眾。")
            # 應援棒人海的模擬觀眾（壓力測試，crowd.py）不能加入影音：主播不會對它們建立 WebRTC 連線。
            is_sim = current_app.extensions.get("crowd_is_sim")
            if is_sim is not None and is_sim(request.sid):
                return {"ok": False, "code": "SIM_NOT_ALLOWED", "error": "模擬觀眾不能加入影音。"}
            joined = request.sid not in live_room.viewers
            # 每場觀眾上限（#40）：以觀看連線計算（每個分頁都是主播的一條上傳）；0 代表不限制。已加入的觀眾不受影響。
            limit = current_app.config.get("VIEWER_LIMIT", 0)
            if joined and limit and len(live_room.viewers) >= limit:
                return {"ok": False, "code": "ROOM_FULL", "limit": limit,
                        "error": f"這場直播的觀眾已滿（最多 {limit} 個觀看分頁），有人離開後會自動幫你加入。"}
            if joined:
                # 依帳號計算人數（#25）：在房間鎖內查登入，與開播相同；登出時 revoke_broadcast 改回訪客。
                try:
                    user = get_current_user()
                except StorageError:
                    user = None
                live_room.viewer_accounts[request.sid] = {
                    "user_id": user["id"], "name": user["username"], "token": session_token_hash(),
                } if user is not None else None
            live_room.viewers.add(request.sid)
            # 寬限期間先不配對（主播的舊 SID 收不到 viewer:joined）；恢復時補配對。
            if live_room.broadcaster_id and request.sid not in live_room.pairs and live_room.reconnecting is None:
                pair(live_room, request.sid)
            # 重複 join 不改變人數，也不重發；同帳號的新分頁人數不變時也不重發。
            if joined:
                refresh_audience(live_room)
            # server_time：觀眾頁用來校正自己和伺服器的時差，「已直播時間」不受裝置時鐘誤差影響。
            return {"ok": True, "state": live_room.state(), "server_time": live_room.now_ms()}

    def viewer_retry(data=None):
        live_room = room()
        with live_room.lock:
            if request.sid not in live_room.viewers:
                return _failure("請先加入觀眾。")
            remove_pair(live_room, request.sid)
            if live_room.broadcaster_id and live_room.reconnecting is None:
                pair(live_room, request.sid)
            return {"ok": True, "state": live_room.state()}

    def reaction_send(data=None):
        # 訪客也能按：不查登入、不碰資料庫，只驗證代號並轉發給整個 namespace。
        code = data.get("reaction") if isinstance(data, dict) else None
        if not isinstance(code, str) or code not in REACTION_CODES:
            return _failure("不支援的表情。")
        live_room = room()
        with live_room.lock:
            if request.sid not in live_room.viewers:
                return _failure("請先加入觀眾，才能送出表情。")
            if live_room.broadcaster_id is None:
                return _failure("目前沒有直播，無法送出表情。")
            if not live_room.allow_reaction(request.sid):
                return {"ok": False, "code": "RATE_LIMITED", "error": "表情送出太快，請稍候。"}
            # 送出者自己也會收到，各頁顯示的表情一致。
            emit("reaction:show", {"reaction": code})
            # 熱度列車（hype.py，#59）：表情加熱度。
            hype_add = current_app.extensions.get("hype_add")
            if hype_add is not None:
                hype_add("reaction")
            # 應援棒人海（crowd.py）：表情讓自己的那根閃一下。
            crowd_action = current_app.extensions.get("crowd_action")
            if crowd_action is not None:
                crowd_action("reaction")
            return {"ok": True}

    def relay(event, data, direction=None):
        if not isinstance(data, dict):
            return _failure("WebRTC 訊號格式不正確。")
        target = data.get("target_id")
        if not _valid_text(target, 128):
            return _failure("WebRTC 目標格式不正確。")
        payload = {}
        if direction:
            description = _description(data, direction)
            if description is None:
                return _failure("WebRTC SDP 格式不正確。")
            payload["description"] = description
        else:
            try:
                payload["candidate"] = _candidate(data)
            except ValueError as error:
                return _failure(str(error))
        live_room = room()
        with live_room.lock:
            sender = request.sid
            if sender == live_room.broadcaster_id:
                failure, _ = publisher_authorization(live_room, require_owner=True)
                if failure:
                    return failure
                viewer_id = target
                allowed = direction != "answer"
                origin = HOST_TO_VIEWER
            elif target == live_room.broadcaster_id:
                # 寬限期間主播的舊 SID 已斷線：不轉發、不計入限流，觀看頁不顯示錯誤（#22）。
                if live_room.reconnecting is not None:
                    return dict(HOST_RECONNECTING)
                viewer_id = sender
                allowed = direction != "offer"
                origin = VIEWER_TO_HOST
            else:
                return _failure("WebRTC 訊號只能傳給已配對的另一端。")
            # 只讀 pairs，不為任意 target_id 建立狀態。
            connection_id = live_room.pairs.get(viewer_id)
            if (
                not allowed or not live_room.stream_id or not connection_id
                or data.get("stream_id") != live_room.stream_id
                or data.get("connection_id") != connection_id
            ):
                return _failure("WebRTC 連線已過期或傳送方向不正確。")
            # 通過配對驗證後才計數（#20）：被拒的訊號不占用任何一對的額度，限流紀錄也不會因假 target 增長。
            if not live_room.allow_signal(connection_id, origin, event):
                return {"ok": False, "code": "RATE_LIMITED", "error": "WebRTC 訊號太頻繁，請稍後再試。"}
            emit(event, {
                "sender_id": sender, "stream_id": live_room.stream_id,
                "connection_id": connection_id, **payload,
            }, target)
            return {"ok": True}

    def disconnect(reason=None):
        live_room = room()
        with live_room.lock:
            live_room.connected.discard(request.sid)
            live_room.reaction_times.pop(request.sid, None)
            live_room.viewer_quality.pop(request.sid, None)
            if request.sid == live_room.broadcaster_id:
                # 網路層斷線（白名單）進入寬限，保留同一場；其他原因（關頁、按停止、伺服器斷線）立即停播。
                if reason in GRACE_REASONS and live_room.stream_id is not None and live_room.reconnecting is None:
                    begin_grace(live_room)
                else:
                    stop(live_room)
            elif request.sid in live_room.viewers:
                live_room.viewers.discard(request.sid)
                live_room.viewer_accounts.pop(request.sid, None)
                remove_pair(live_room, request.sid)
                refresh_audience(live_room)
        # 互動、延遲測試與畫質模組的每連線限流紀錄在斷線時一併清除；連麥在來賓斷線時結束。不在房間鎖內呼叫。
        for name in ("interaction_connection_closed", "latency_connection_closed", "quality_connection_closed",
                     "cohost_connection_closed", "connection_stats_connection_closed", "audience_connection_closed",
                     "crowd_connection_closed"):
            closed = current_app.extensions.get(name)
            if closed is not None:
                closed(request.sid)

    def revoke_broadcast(token_hash):
        live_room = room()
        with live_room.lock:
            if live_room.broadcaster_session_id == token_hash:
                stop(live_room)
            # 登出的觀看分頁改算訪客（#25）：連線還在，但不再代表那個帳號。
            changed = False
            for sid, account in live_room.viewer_accounts.items():
                if account is not None and account["token"] == token_hash:
                    live_room.viewer_accounts[sid] = None
                    changed = True
            if changed:
                refresh_audience(live_room)

    def resume_fields(live_room):
        return {"resume_token": live_room.resume_token, "resume_grace_seconds": grace_seconds()}

    def token_matches(live_room, data):
        """主播頁本機寬限逾時後重新連上：同一次登入、同一場、帶著開播時的 resume_token 就能停播。"""
        token = data.get("resume_token") if isinstance(data, dict) else None
        return bool(
            isinstance(token, str) and live_room.resume_token and live_room.stream_id is not None
            and data.get("stream_id") == live_room.stream_id
            and session_token_hash() == live_room.broadcaster_session_id
            and hmac.compare_digest(token.encode(), live_room.resume_token.encode())
        )

    def broadcast_resume(data=None):
        """恢復同一場（#22）：同一次登入、同一個帳號（多房間是頻道擁有者）、同一場，並帶著 resume_token。

        寬限中（伺服器已發現舊 SID 斷線）或「搶先恢復」（伺服器還沒發現）都可以；成功後換成新 SID、換新 token，
        先廣播 stream:state 再回 ACK。active_connection_ids 是主播頁仍持有的配對：不在清單內的觀眾重新配對。
        """
        if not isinstance(data, dict):
            return _failure("恢復資料格式不正確。")
        token, active = data.get("resume_token"), data.get("active_connection_ids", [])
        if not _valid_text(data.get("stream_id"), 128) or not _valid_text(token, MAX_RESUME_TOKEN_LENGTH):
            return {"ok": False, "code": "RESUME_REJECTED", "error": "恢復資料格式不正確。"}
        if not isinstance(active, list) or not all(_valid_text(item, 128) for item in active[:2048]):
            return _failure("連線清單格式不正確。")
        live_room = room()
        with live_room.lock:
            if request.sid not in live_room.connected:
                return _failure("此連線已離線，請重新連線。")
            try:
                user = get_current_user()
            except StorageError:
                current_app.logger.error("恢復直播時無法驗證主播登入。")
                return _failure("暫時無法驗證登入，請稍後再試。")
            if user is None:
                return {"ok": False, "code": "AUTH_REQUIRED", "error": "請重新登入後開播。"}
            context = active_room()
            if context is not None and user["id"] != context.owner_user_id:
                return {"ok": False, "code": "CHANNEL_OWNER_REQUIRED", "error": "只能管理自己的頻道。"}
            if live_room.stream_id is None or data["stream_id"] != live_room.stream_id:
                return {"ok": False, "code": "RESUME_EXPIRED", "error": "直播已結束，請重新開播。"}
            # 目前的 token，或上一次恢復前的 token（ACK 沒送到時主播頁手上的那一個）；舊的只能用一次，
            # 而且只在寬限中（恢復後的那條連線已經斷了）才接受，不能拿來從還在線上的主播連線手上搶走直播。
            current = bool(live_room.resume_token) and hmac.compare_digest(token.encode(), live_room.resume_token.encode())
            previous = (not current and live_room.reconnecting is not None and bool(live_room.previous_resume_token)
                        and hmac.compare_digest(token.encode(), live_room.previous_resume_token.encode()))
            if (session_token_hash() != live_room.broadcaster_session_id or user["id"] != live_room.broadcaster_user_id
                    or not (current or previous)):
                return {"ok": False, "code": "RESUME_REJECTED", "error": "無法恢復這一場直播。"}
            grace = live_room.reconnecting
            if grace is not None and live_room.clock() >= grace["deadline"]:
                stop(live_room)
                return {"ok": False, "code": "RESUME_EXPIRED", "error": "恢復逾時，直播已結束，請重新開播。"}
            cancel_grace(live_room)
            live_room.broadcaster_id = request.sid
            live_room.viewers.discard(request.sid)
            live_room.viewer_accounts.pop(request.sid, None)
            live_room.viewer_quality.pop(request.sid, None)
            # 用目前的 token 恢復：記住它，萬一這次的 ACK 沒送到還能再用一次；用舊的恢復：舊的就作廢。
            live_room.previous_resume_token = live_room.resume_token if current else None
            live_room.resume_token = secrets.token_urlsafe(24)
            # 主播頁宣稱仍持有的配對，只採用目前真的存在的 connection_id（數量不超過配對數）。
            existing = set(live_room.pairs.values())
            kept = set(active[:len(existing)]) & existing
            snapshot = [{"viewer_id": viewer_id, "connection_id": connection_id,
                         "quality": live_room.viewer_quality.get(viewer_id, AUTO_QUALITY)}
                        for viewer_id, connection_id in sorted(live_room.pairs.items()) if connection_id in kept]
            emit_state(live_room)
            # 寬限期間加入、重試，或主播頁已經關掉的配對：重新配對，主播頁照常收到 viewer:joined 再送 offer。
            for viewer_id in sorted(live_room.viewers):
                if live_room.pairs.get(viewer_id) not in kept:
                    remove_pair(live_room, viewer_id)
                    pair(live_room, viewer_id)
            refresh_audience(live_room)
            return {"ok": True, "state": live_room.state(), "pairs": snapshot, **resume_fields(live_room)}

    # 測試與維運用：寬限期限已過就停播（計時器會自動呼叫，測試不必 sleep）。
    if getattr(socketio, "app", None) is not None:
        socketio.app.extensions["broadcast_resume_expire"] = expire_grace

    # 發送端的登入驗證在鎖內完成；資料庫連線有 timeout，影音資料不經過這裡。
    handlers = {
        "connect": connect, "disconnect": disconnect,
        "broadcast:start": broadcast_start, "broadcast:stop": broadcast_stop,
        "broadcast:resume": broadcast_resume,
        "broadcast:media": broadcast_media,
        "viewer:join": viewer_join, "viewer:retry": viewer_retry,
        "reaction:send": reaction_send,
        "webrtc:offer": lambda data=None: relay("webrtc:offer", data, "offer"),
        "webrtc:answer": lambda data=None: relay("webrtc:answer", data, "answer"),
        "webrtc:ice": lambda data=None: relay("webrtc:ice", data),
    }
    for event, handler in handlers.items():
        socketio.on_event(event, handler, namespace=WEBRTC_NAMESPACE)
    return revoke_broadcast
