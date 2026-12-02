"""應援棒人海（CROWD-LIGHTSTICKS.md，#114）伺服器：總開關的權限與限流、狀態同步、每秒統計的格式與上限、
真人動作、停播清空、多房間隔離。只用暫存 SQLite 與 Flask-SocketIO 測試用戶端，不開背景計時器（手動呼叫 crowd_tick）。"""

import json
import re
from pathlib import Path
import tempfile
import time
import unittest

from app import create_app, socketio
import channel_migration
from crowd import ACTIONS, CROWD_COLORS, MAX_LISTED, MAX_SIM_CHEERS, STATE_LIMIT, CrowdState, crowd_color
import room_migration
from rooms import using_room
from tests.helpers import login_user


NS = "/webrtc"
MEDIA = {"camera_enabled": True, "mic_enabled": True}
# 每秒統計的大小上限：1000 位真人、每人都有動作時仍要在這個範圍內。
MAX_STATS_BYTES = 8192


class CrowdStateTests(unittest.TestCase):
    def setUp(self):
        self.crowd = CrowdState()
        self.crowd.reset("s1")

    def test_positions_are_stable_and_reuse_the_smallest_free_number(self):
        self.crowd.sync_members({"a", "b", "c"})
        self.assertEqual(self.crowd.slots, {"a": 0, "b": 1, "c": 2})
        self.crowd.sync_members({"a", "c"})
        self.assertEqual(self.crowd.slots, {"a": 0, "c": 2}, "其他人的位置不變")
        self.crowd.sync_members({"a", "c", "z"})
        self.assertEqual(self.crowd.slots["z"], 1, "新來的拿最小的空號")
        self.crowd.sync_members({"a", "c", "z", "d"})
        self.assertEqual(self.crowd.slots["d"], 3)
        self.crowd.leave("a")
        self.crowd.sync_members({"c", "z", "d", "e"})
        self.assertEqual(self.crowd.slots, {"c": 2, "z": 1, "d": 3, "e": 0})

    def test_stats_format_actions_and_reset_each_second(self):
        self.crowd.sync_members({"a", "b"})
        self.assertTrue(self.crowd.record("chat", "a"))
        self.assertTrue(self.crowd.record("gift", "b"))
        self.assertTrue(self.crowd.record("reaction", "a"))
        self.assertFalse(self.crowd.record("vote", "a"), "只有留言、送禮、表情")
        self.assertFalse(self.crowd.record("chat", None))
        self.assertTrue(self.crowd.record("chat", "not-a-member"), "記下來，送出時只列成員")
        self.crowd.sim_cheer = 4
        stats = self.crowd.stats("rainbow")
        self.assertEqual(set(stats), {"stream_id", "seq", "color", "real", "real_count", "sim", "jump", "gold", "flash",
                                      "sim_cheer"})
        self.assertEqual(stats, {"stream_id": "s1", "seq": 1, "color": "rainbow", "real": [0, 1], "real_count": 2,
                                 "sim": 0, "jump": [0], "gold": [1], "flash": [0], "sim_cheer": 4})
        again = self.crowd.stats("rainbow")
        self.assertEqual((again["seq"], again["jump"], again["gold"], again["flash"], again["sim_cheer"]), (2, [], [], [], 0),
                         "動作只算這一秒")
        self.assertEqual(ACTIONS, {"chat": "jump", "gift": "gold", "reaction": "flash"})

    def test_payload_has_an_upper_bound(self):
        members = {f"sid-{index:04d}" for index in range(1000)}
        self.crowd.sync_members(members)
        for sid in members:
            for kind in ACTIONS:
                self.crowd.record(kind, sid)
        self.crowd.sims = {f"sim-{index}" for index in range(200)}
        self.crowd.sim_cheer = 10_000
        stats = self.crowd.stats("purple")
        self.assertEqual(len(stats["real"]), MAX_LISTED)
        self.assertEqual(stats["real"], list(range(MAX_LISTED)), "只列前 300 個位置")
        self.assertEqual(stats["real_count"], 1000)
        for name in ("jump", "gold", "flash"):
            self.assertEqual(len(stats[name]), MAX_LISTED, "動作只列畫得出來的位置")
        self.assertEqual((stats["sim"], stats["sim_cheer"]), (200, MAX_SIM_CHEERS))
        self.assertLessEqual(len(json.dumps(stats, separators=(",", ":"))), MAX_STATS_BYTES)
        text = json.dumps(stats)
        self.assertNotIn("sid-", text, "不送連線 SID")

    def test_simulated_members_have_no_positions_and_no_actions(self):
        self.crowd.sims = {"sim-1"}
        self.crowd.sync_members({"sim-1", "a"})
        self.assertEqual(self.crowd.slots, {"a": 0})
        self.assertFalse(self.crowd.record("chat", "sim-1"))
        self.crowd.leave("sim-1")
        self.assertEqual(self.crowd.sims, set())

    def test_packaged(self):
        from deploy import package_release
        self.assertIn("crowd.py", package_release.ROOT_FILES)
        self.assertIn("crowd.py", package_release.PRODUCTION_ROOT_FILES, "正式環境也需要")
        self.assertIn("CROWD-LIGHTSTICKS.md", package_release.ROOT_FILES)

    def test_color_modes(self):
        self.assertEqual(CROWD_COLORS, ("purple", "rainbow", "beat"))
        self.assertEqual(crowd_color(None), "purple")
        self.assertEqual(crowd_color("beat"), "beat")
        for bad in ("red", "", 3, ["purple"]):
            with self.assertRaises(ValueError):
                crowd_color(bad)


class CrowdWatchPageTests(unittest.TestCase):
    """第 2 階段：觀看頁的掛勾、元素位置、個人開關、字幕讓位與打包。"""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        app = create_app({"TESTING": True, "SECRET_KEY": "crowd-page-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
                          "SQLITE_PATH": str(Path(directory.name) / "page.sqlite3"), "WEBRTC_STUN_URLS": "",
                          "MULTIROOM_ENABLED": False, "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None})
        self.pages = {"guest": app.test_client().get("/watch").get_data(as_text=True),
                      "user": login_user(app, "人海頁面").get("/watch").get_data(as_text=True)}
        self.base = Path(__file__).resolve().parent.parent

    def read(self, path):
        return (self.base / path).read_text(encoding="utf-8")

    def test_module_loads_before_watch_and_styles_before_polish(self):
        for role, page in self.pages.items():
            with self.subTest(role=role):
                head = page.split("</head>", 1)[0]
                self.assertEqual(head.count("js/crowd-lightsticks.js"), 1)
                self.assertLess(head.index("js/crowd-lightsticks.js"), head.index("js/watch.js"), "建立掛勾之後 watch.js 才呼叫")
                self.assertLess(head.index("css/watch-layout.css"), head.index("css/crowd-lightsticks.css"))
                self.assertLess(head.index("css/crowd-lightsticks.css"), head.index("css/polish.css"))

    def test_layer_is_inside_the_player_under_the_other_layers(self):
        for role, page in self.pages.items():
            with self.subTest(role=role):
                stage = page.split('id="watch-player"', 1)[1].split('class="player-bar"', 1)[0]
                self.assertIn('<div id="crowd-layer" class="crowd-layer" role="group" aria-label="應援棒人海" hidden>', stage)
                for later in ("danmaku-layer", "caption-layer", "reaction-layer", "gift-layer", "hype-layer", "quality-badge"):
                    self.assertLess(stage.index('id="crowd-layer"'), stage.index(f'id="{later}"'), f"{later} 疊在人海上面")
                for name in ("crowd-canvas", "crowd-self", "crowd-counter", "crowd-real", "crowd-sim", "crowd-overflow",
                             "crowd-video-latency", "crowd-server-latency"):
                    self.assertEqual(stage.count(f'id="{name}"'), 1)
                # 「真人 N＋模擬 M」的兩個數字各自是一個元素（人數增加時往上跳）。
                self.assertIn('真人 <strong id="crowd-real" class="crowd-number">0</strong>＋模擬 '
                              '<strong id="crowd-sim" class="crowd-number">0</strong>', stage)

    def test_personal_switch_is_in_the_settings_menu(self):
        for role, page in self.pages.items():
            with self.subTest(role=role):
                menu = page.split('id="quality-menu"', 1)[1].split("</details>", 1)[0]
                self.assertRegex(menu, r'<input id="crowd-toggle" type="checkbox" checked>\s*<span>顯示應援棒</span>')

    def test_watch_only_hands_over_the_socket(self):
        source = self.read("static/js/watch.js")
        self.assertEqual(source.count("StreamTogetherCrowd"), 1)
        self.assertIn("globalThis.StreamTogetherCrowd?.attach?.({ socket });", source)
        module = self.read("static/js/crowd-lightsticks.js")
        self.assertNotIn("innerHTML", module)
        # 只送兩種事件：觀看頁每秒的 crowd:sync、主播後台的總開關 crowd:state（不新增其他寫入）。
        self.assertEqual(sorted(set(re.findall(r'\.emit\("([\w:]+)"', module))), ["crowd:state", "crowd:sync"])

    def test_captions_and_danmaku_make_room(self):
        css = self.read("static/css/crowd-lightsticks.css")
        self.assertIn('.video-stage[data-crowd="on"] > :is(.caption-layer, .danmaku-layer) {\n  bottom: var(--crowd-height);', css)
        self.assertIn("--crowd-height: max(4rem, 28%);", css)
        # 觀眾席：由下往上從約 85% 的黑到透明（.crowd-layer 的背景），canvas 不再每格畫暗影。
        self.assertIn("background: linear-gradient(to top, rgba(4, 2, 10, 0.85) 0%,", css)
        module = self.read("static/js/crowd-lightsticks.js")
        self.assertFalse(".shadowBlur" in module, "光暈用預先畫好的圖，不用 shadowBlur")
        self.assertTrue('globalCompositeOperation = "lighter"' in module, "光暈相加混色")
        self.assertIn("#watch-page .video-stage > .crowd-layer {\n  right: var(--chat-cover, 0px);", css, "疊加的聊天欄讓位")
        rules = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
        self.assertNotIn("z-index", rules, "人海不設 z-index：其他圖層都在它上面")

    def test_assets_are_packaged(self):
        from deploy import package_release
        for name in ("static/js/crowd-lightsticks.js", "static/css/crowd-lightsticks.css"):
            with self.subTest(asset=name):
                self.assertIn(name, package_release.PRODUCTION_ASSET_FILES)


class CrowdStudioPageTests(unittest.TestCase):
    """第 3 階段：主播後台左欄的總開關與顏色模式、預覽區的人海（不畫進送出的畫面）。"""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        app = create_app({"TESTING": True, "SECRET_KEY": "crowd-studio-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
                          "SQLITE_PATH": str(Path(directory.name) / "studio.sqlite3"), "WEBRTC_STUN_URLS": "",
                          "MULTIROOM_ENABLED": False, "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None})
        self.page = login_user(app, "人海主播頁").get("/broadcast").get_data(as_text=True)
        self.base = Path(__file__).resolve().parent.parent

    def test_switch_is_in_the_left_column_and_off_by_default(self):
        tools = self.page.split('<section class="studio-tools', 1)[1].split('<div class="studio-cards">', 1)[0]
        groups = re.findall(r'<details[^>]*data-group="([\w-]+)"', tools)
        self.assertEqual(groups[groups.index("effects") + 1], "crowd", "在「AR 禮物、禮物特效」之後")
        group = tools.split('data-group="crowd"', 1)[1].split("</details>", 1)[0]
        self.assertIn('data-chip="crowd" hidden', group)
        self.assertIn('<button id="crowd-master" class="secondary-button crowd-master" type="button" aria-pressed="false" '
                      'aria-describedby="crowd-status">應援棒人海：關</button>', group)
        self.assertEqual(re.findall(r'<option value="(\w+)">', group.split('id="crowd-color"', 1)[1].split("</select>", 1)[0]),
                         ["purple", "rainbow", "beat"])
        self.assertIn('id="crowd-status"', group)

    def test_preview_crowd_is_a_page_layer_not_the_outgoing_canvas(self):
        stage = self.page.split('<section class="video-panel card"', 1)[1].split("</section>", 1)[0]
        self.assertLess(stage.index('id="filter-canvas"'), stage.index('id="crowd-layer"'), "疊在送出的畫面預覽上面")
        self.assertLess(stage.index('id="crowd-layer"'), stage.index('id="danmaku-layer"'))
        self.assertNotIn('id="crowd-self"', stage, "主播不是成員")
        self.assertIn('<strong id="crowd-sim" class="crowd-number">0</strong>', stage, "人數的數字和觀看頁一樣會跳")
        self.assertNotIn('id="crowd-toggle"', self.page, "主播預覽沒有個人開關")
        broadcast = (self.base / "static/js/broadcast.js").read_text(encoding="utf-8")
        self.assertEqual(broadcast.count("StreamTogetherCrowd"), 1)
        self.assertIn("globalThis.StreamTogetherCrowd?.attach?.({ socket });", broadcast)
        self.assertNotIn("crowd-canvas", broadcast, "送出的畫面不畫人海")
        effects = (self.base / "static/js/studio-effects.js").read_text(encoding="utf-8")
        self.assertNotIn("crowd", effects)

    def test_module_loads_before_broadcast_and_styles_before_polish(self):
        head = self.page.split("</head>", 1)[0]
        self.assertLess(head.index("js/crowd-lightsticks.js"), head.index("js/broadcast.js"))
        self.assertLess(head.index("css/studio-dashboard.css"), head.index("css/crowd-lightsticks.css"))
        self.assertLess(head.index("css/crowd-lightsticks.css"), head.index("css/polish.css"))


class CrowdScenarios:
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.app = self.make_app()
        self.host_http = login_user(self.app, "人海主播")
        self.after_login()
        self.clients = []
        self.addCleanup(self.cleanup)

    def config(self, path):
        return {"TESTING": True, "SECRET_KEY": "crowd-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
                "SQLITE_PATH": str(path), "WEBRTC_STUN_URLS": "", "POLL_CHANGE_DELAY": None,
                "STALE_POLL_RETRY_DELAY": None, "CROWD_TICK_SECONDS": None}

    def after_login(self):
        pass

    def cleanup(self):
        for client, namespace in reversed(self.clients):
            if client.is_connected(namespace):
                client.disconnect(namespace=namespace)

    def call(self, client, event, data=None, namespace=NS):
        result = client.emit(event, {} if data is None else data, namespace=namespace, callback=True)
        self.assertIsInstance(result, dict, f"{event} 沒有回 ACK")
        return result

    def events(self, client, name, namespace=NS):
        return [item["args"][0] for item in client.get_received(namespace) if item["name"] == name]

    def tick(self):
        with self.app.app_context(), using_room(self.context()):
            return self.app.extensions["crowd_tick"]()

    def crowd(self):
        return self.room_extensions()["crowd"]

    def live(self):
        host = self.connect(self.host_http)
        state = self.call(host, "broadcast:start", MEDIA)["state"]
        guest = self.connect(self.app.test_client())
        self.assertTrue(self.call(guest, "viewer:join")["ok"])
        # 登入觀眾：觀看與聊天在同一條連線（同一個分頁），留言才找得到自己的那根。
        member_http = login_user(self.app, "人海觀眾")
        member = self.connect(member_http)
        self.connect_more(member, "/chat")
        self.assertTrue(self.call(member, "viewer:join")["ok"])
        return host, state, guest, member

    def enable(self, host, state, enabled=True, color=None):
        data = {"stream_id": state["stream_id"], "enabled": enabled}
        if color is not None:
            data["color"] = color
        return self.call(host, "crowd:state", data)

    def test_switch_accepts_only_the_current_host_and_is_rate_limited(self):
        host, state, guest, member = self.live()
        # 訪客：多房間的外層先要求登入（crowd:state 列入帳號寫入額度）；單房間由主播檢查擋下。
        refused = self.enable(guest, state)
        self.assertEqual((refused["ok"], refused["code"]), (False, "AUTH_REQUIRED" if self.multiroom else "HOST_REQUIRED"))
        refused = self.enable(member, state)
        self.assertEqual((refused["ok"], refused["code"]), (False, "HOST_REQUIRED"), "登入的觀眾不是主播")
        self.assertEqual(self.enable(host, {"stream_id": "old-stream"})["code"], "HOST_REQUIRED", "別場不算")
        self.assertEqual(self.call(host, "crowd:state", {"stream_id": state["stream_id"], "enabled": "yes"})["code"],
                         "INVALID_INPUT")
        self.assertEqual(self.enable(host, state, color="red")["code"], "INVALID_INPUT")
        limiter = self.crowd().limiter
        clock = [100.0]
        limiter.clock = lambda: clock[0]
        results = [self.enable(host, state, index % 2 == 0) for index in range(STATE_LIMIT)]
        self.assertTrue(all(result["ok"] for result in results))
        self.assertEqual(self.enable(host, state)["code"], "RATE_LIMITED")
        clock[0] += 30.0
        self.assertTrue(self.enable(host, state, False)["ok"], "30 秒後恢復")

    def test_state_is_carried_in_stream_state_and_sync(self):
        host, state, guest, member = self.live()
        self.assertEqual(state["crowd"], {"enabled": False, "color": "purple"}, "每一場從關閉開始")
        before = self.call(guest, "crowd:sync")
        self.assertEqual((before["enabled"], before["slot"], before["stream_id"]), (False, None, state["stream_id"]))
        guest.get_received(NS)
        result = self.enable(host, state, color="rainbow")
        self.assertEqual((result["ok"], result["changed"], result["enabled"], result["color"]), (True, True, True, "rainbow"))
        states = self.events(guest, "stream:state")
        self.assertEqual([item["crowd"] for item in states], [{"enabled": True, "color": "rainbow"}])
        self.assertEqual(states[0]["stream_id"], state["stream_id"], "同一場：觀看頁不重新連線")
        self.assertFalse(self.enable(host, state, color="rainbow")["changed"])
        self.assertEqual(self.events(guest, "stream:state"), [], "沒變就不廣播")
        synced = {self.call(client, "crowd:sync")["slot"] for client in (guest, member)}
        self.assertEqual(synced, {0, 1}, "兩個觀看分頁各有一個位置")
        host_sync = self.call(host, "crowd:sync")
        self.assertEqual((host_sync["enabled"], host_sync["slot"]), (True, None), "主播頁不是成員")
        self.assertIsInstance(host_sync["server_time"], int)

    def test_stats_once_per_tick_with_real_actions(self):
        host, state, guest, member = self.live()
        self.assertIsNone(self.tick(), "沒開時不送")
        self.enable(host, state)
        guest_slot = self.call(guest, "crowd:sync")["slot"]
        member_slot = self.call(member, "crowd:sync")["slot"]
        for client in (host, guest, member):
            client.get_received(NS)
        self.assertTrue(self.call(guest, "reaction:send", {"reaction": "heart"})["ok"])
        self.assertTrue(self.call(member, "chat:send", {"content": "應援！"}, "/chat")["ok"])
        self.assertTrue(self.call(member, "gift:send", {"gift": "rose"})["ok"])
        payload = self.tick()
        self.assertEqual(payload["real"], sorted([guest_slot, member_slot]))
        self.assertEqual((payload["real_count"], payload["sim"], payload["sim_cheer"]), (2, 0, 0))
        self.assertEqual(payload["flash"], [guest_slot], "表情：閃一下")
        self.assertEqual(payload["jump"], [member_slot], "留言：同一個分頁的那根跳一下")
        self.assertEqual(payload["gold"], [member_slot], "送禮：變金色")
        for client in (host, guest, member):
            self.assertEqual(self.events(client, "crowd:stats"), [payload], "整個房間都收到，主播頁也收到（預覽區）")
        quiet = self.tick()
        self.assertEqual((quiet["seq"], quiet["jump"], quiet["gold"], quiet["flash"]), (payload["seq"] + 1, [], [], []))

    def test_chat_from_another_connection_does_not_move_anyone(self):
        host, state, guest, member = self.live()
        self.enable(host, state)
        self.call(member, "crowd:sync")
        # 同帳號另開的聊天室（不同的連線，例如獨立的 /chat 頁）：找不到觀看連線，不跳。
        other_chat = self.connect(login_user(self.app, "人海觀眾"), "/chat")
        self.assertTrue(self.call(other_chat, "chat:send", {"content": "從別的分頁"}, "/chat")["ok"])
        self.assertEqual(self.tick()["jump"], [])

    def test_disabling_stops_stats_and_stop_clears_everything(self):
        host, state, guest, member = self.live()
        self.enable(host, state)
        self.call(guest, "crowd:sync")
        self.assertIsNotNone(self.tick())
        self.enable(host, state, False)
        self.assertIsNone(self.tick(), "關閉後不送")
        self.assertEqual(self.crowd().slots, {}, "關閉時清空")
        self.enable(host, state)
        self.assertTrue(self.call(host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])
        self.assertIsNone(self.tick())
        self.assertEqual((self.crowd().stream_id, self.crowd().slots), (None, {}))
        room = self.room_extensions()["webrtc_room"]
        self.assertEqual((room.crowd_enabled, room.crowd_color), (False, "purple"))
        new_state = self.call(host, "broadcast:start", MEDIA)["state"]
        self.assertEqual(new_state["crowd"], {"enabled": False, "color": "purple"}, "下一場從關閉開始")
        self.assertIsNone(self.tick())

    def test_leaving_viewer_frees_the_position(self):
        host, state, guest, member = self.live()
        self.enable(host, state)
        guest_slot = self.call(guest, "crowd:sync")["slot"]
        member_slot = self.call(member, "crowd:sync")["slot"]
        guest.disconnect(namespace=NS)
        self.assertEqual(self.tick()["real"], [member_slot])
        newcomer = self.connect(self.app.test_client())
        self.call(newcomer, "viewer:join")
        self.assertEqual(self.call(newcomer, "crowd:sync")["slot"], guest_slot, "空出來的位置給新來的人")
        self.assertEqual(self.call(member, "crowd:sync")["slot"], member_slot, "原本的人位置不變")

    def test_crowd_does_not_change_viewer_counts_or_the_database(self):
        host, state, guest, member = self.live()
        room = self.room_extensions()["webrtc_room"]
        with room.lock:
            before = (room.audience_count(), room.stream_peak, len(room.viewers))
        rows = self.row_counts()
        self.enable(host, state)
        for client in (guest, member, host):
            self.call(client, "crowd:sync")
        self.tick()
        with room.lock:
            self.assertEqual((room.audience_count(), room.stream_peak, len(room.viewers)), before)
        self.assertEqual(self.row_counts(), rows, "開關與統計都不寫資料庫")

    def row_counts(self):
        import sqlite3
        connection = sqlite3.connect(self.app.config["SQLITE_PATH"])
        try:
            tables = [row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type = 'table'")]
            return {table: connection.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()[0] for table in tables}
        finally:
            connection.close()


class SingleRoomCrowdTests(CrowdScenarios, unittest.TestCase):
    multiroom = False

    def make_app(self):
        return create_app({**self.config(Path(self.temp.name) / "crowd.sqlite3"), "MULTIROOM_ENABLED": False})

    def connect(self, http, namespace=NS):
        client = socketio.test_client(self.app, namespace=namespace, flask_test_client=http)
        self.clients.append((client, namespace))
        return client

    def connect_more(self, client, namespace):
        client.connect(namespace=namespace)
        self.clients.append((client, namespace))

    def room_extensions(self):
        return self.app.extensions

    def context(self):
        return None

    def test_background_ticker_sends_about_once_per_second(self):
        app = create_app({**self.config(Path(self.temp.name) / "ticker.sqlite3"), "MULTIROOM_ENABLED": False,
                          "CROWD_TICK_SECONDS": 0.05})
        host_http = login_user(app, "計時主播")
        host = socketio.test_client(app, namespace=NS, flask_test_client=host_http)
        viewer = socketio.test_client(app, namespace=NS)
        try:
            state = host.emit("broadcast:start", MEDIA, namespace=NS, callback=True)["state"]
            viewer.emit("viewer:join", {}, namespace=NS, callback=True)
            host.emit("crowd:state", {"stream_id": state["stream_id"], "enabled": True}, namespace=NS, callback=True)
            received = []
            deadline = time.monotonic() + 3.0
            while len(received) < 3 and time.monotonic() < deadline:
                time.sleep(0.05)
                received += [item["args"][0] for item in viewer.get_received(NS) if item["name"] == "crowd:stats"]
            self.assertGreaterEqual(len(received), 3)
            self.assertEqual([item["seq"] for item in received[:3]], [1, 2, 3])
            host.emit("crowd:state", {"stream_id": state["stream_id"], "enabled": False}, namespace=NS, callback=True)
            time.sleep(0.2)
            viewer.get_received(NS)
            time.sleep(0.2)
            self.assertEqual([item for item in viewer.get_received(NS) if item["name"] == "crowd:stats"], [],
                             "關閉後背景工作結束")
            self.assertFalse(app.extensions["crowd"].ticking)
        finally:
            for client in (viewer, host):
                if client.is_connected(NS):
                    client.disconnect(namespace=NS)


class MultiroomCrowdTests(CrowdScenarios, unittest.TestCase):
    multiroom = True

    def make_app(self):
        path = Path(self.temp.name) / "rooms.sqlite3"
        config = self.config(path)
        create_app(config)
        channel_migration.apply(path, plan=channel_migration.check(path)["plan"],
                                backup=Path(self.temp.name) / "before-channels.sqlite3")
        room_migration.apply(path, plan=room_migration.check(path)["plan"],
                             backup=Path(self.temp.name) / "before-rooms.sqlite3")
        app = create_app({**config, "MULTIROOM_ENABLED": True})
        self.registry = app.extensions["room_registry"]
        return app

    def after_login(self):
        self.slug = self.host_http.get("/api/channel/me").get_json()["slug"]

    def connect(self, http, namespace=NS, slug=None):
        client = socketio.test_client(self.app, namespace=namespace, flask_test_client=http,
                                      auth={"channel": slug or self.slug})
        self.clients.append((client, namespace))
        return client

    def connect_more(self, client, namespace):
        client.connect(namespace=namespace, auth={"channel": self.slug})
        self.clients.append((client, namespace))

    def room_extensions(self):
        return self.registry.contexts[self.slug].extensions

    def context(self):
        return self.registry.contexts[self.slug]

    def cleanup(self):
        super().cleanup()
        for context in self.registry.snapshot():
            context.extensions["poll_change_notifier"].flush()

    def test_channels_have_separate_crowds(self):
        host, state, guest, member = self.live()
        self.enable(host, state, color="beat")
        self.call(guest, "crowd:sync")
        other_http = login_user(self.app, "另一頻道主播")
        other_slug = other_http.get("/api/channel/me").get_json()["slug"]
        other_host = self.connect(other_http, NS, other_slug)
        other_state = self.call(other_host, "broadcast:start", MEDIA)["state"]
        elsewhere = self.connect(self.app.test_client(), NS, other_slug)
        self.call(elsewhere, "viewer:join")
        self.assertEqual(other_state["crowd"], {"enabled": False, "color": "purple"})
        synced = self.call(elsewhere, "crowd:sync")
        self.assertEqual((synced["enabled"], synced["slot"]), (False, None), "另一個頻道沒開")
        elsewhere.get_received(NS)
        self.assertIsNotNone(self.tick())
        self.assertEqual(self.events(elsewhere, "crowd:stats"), [], "統計只送到自己的頻道")
        self.assertIsNot(self.registry.contexts[other_slug].extensions["crowd"], self.crowd())
        # 另一個頻道的主播不能切換這個頻道。
        self.assertEqual(self.call(other_host, "crowd:state", {"stream_id": state["stream_id"], "enabled": False})["code"],
                         "HOST_REQUIRED")



class CrowdStressSettingsTests(unittest.TestCase):
    """第 4 階段：CROWD_STRESS_ENABLED、CROWD_SIM_MAX、SOCKET_CAPACITY 的範圍（app.py 與 check_config.py 相同）。"""

    def make(self, **extra):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        return create_app({"TESTING": True, "SECRET_KEY": "crowd-settings-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
                           "SQLITE_PATH": str(Path(directory.name) / "settings.sqlite3"), "MULTIROOM_ENABLED": False,
                           "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None, **extra})

    def test_defaults_and_ranges(self):
        config = self.make().config
        self.assertEqual((config["CROWD_STRESS_ENABLED"], config["CROWD_SIM_MAX"], config["SOCKET_CAPACITY"]), (False, 200, 100))
        config = self.make(CROWD_STRESS_ENABLED="1", CROWD_SIM_MAX="60", SOCKET_CAPACITY="31").config
        self.assertEqual((config["CROWD_STRESS_ENABLED"], config["CROWD_SIM_MAX"], config["SOCKET_CAPACITY"]), (True, 60, 31))
        for bad in ({"CROWD_STRESS_ENABLED": "yes"}, {"CROWD_SIM_MAX": "201"}, {"CROWD_SIM_MAX": "-1"}, {"CROWD_SIM_MAX": "many"},
                    {"SOCKET_CAPACITY": "30"}, {"SOCKET_CAPACITY": "10001"}):
            with self.subTest(bad=bad), self.assertRaises(RuntimeError):
                self.make(**bad)

    def test_check_config_and_templates(self):
        from dotenv import dotenv_values
        from deploy import check_config
        base = Path(__file__).resolve().parent.parent
        production = dotenv_values(base / "deploy" / ".env.example")
        self.assertEqual((production["CROWD_STRESS_ENABLED"], production["CROWD_SIM_MAX"], production["SOCKET_CAPACITY"]),
                         ("0", "60", "100"), "正式範本：關閉壓力測試、上限建議 60、容量對應 100 threads")
        local = dotenv_values(base / ".env.example")
        self.assertEqual((local["CROWD_STRESS_ENABLED"], local["CROWD_SIM_MAX"], local["SOCKET_CAPACITY"]), ("0", "200", "100"))
        crowd_errors = [error for error in check_config.validate_settings(production) if "CROWD" in error or "SOCKET" in error]
        self.assertEqual(crowd_errors, [])
        for name, value in (("CROWD_STRESS_ENABLED", "2"), ("CROWD_SIM_MAX", "300"), ("SOCKET_CAPACITY", "10")):
            with self.subTest(name=name):
                errors = check_config.validate_settings({**production, name: value})
                self.assertTrue(any(error.startswith(name) for error in errors))


class CrowdStressTests(unittest.TestCase):
    """第 4 階段：控制台與憑證的權限、模擬連線的驗證與上限、不影響人數／排行榜／活動紀錄／資料庫。"""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.app = self.make_app()
        self.host_http = login_user(self.app, "壓測主播")
        self.clients = []
        self.addCleanup(self.cleanup)
        self.time = [1000.0]

    def make_app(self, **extra):
        return create_app({"TESTING": True, "SECRET_KEY": "crowd-stress-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
                           "SQLITE_PATH": str(Path(self.temp.name) / f"stress-{len(extra)}.sqlite3"), "WEBRTC_STUN_URLS": "",
                           "MULTIROOM_ENABLED": False, "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None,
                           "CROWD_TICK_SECONDS": None, "CROWD_STRESS_ENABLED": "1", **extra})

    def cleanup(self):
        for client in reversed(self.clients):
            if client.is_connected(NS):
                client.disconnect(namespace=NS)

    def connect(self, http=None):
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=http)
        self.clients.append(client)
        return client

    def call(self, client, event, data=None):
        result = client.emit(event, {} if data is None else data, namespace=NS, callback=True)
        self.assertIsInstance(result, dict, f"{event} 沒有回 ACK")
        return result

    def events(self, client, name):
        return [item["args"][0] for item in client.get_received(NS) if item["name"] == name]

    def crowd(self):
        crowd = self.app.extensions["crowd"]
        crowd.clock = lambda: self.time[0]
        crowd.cheer_limiter.clock = lambda: self.time[0]
        return crowd

    def live(self, crowd_on=True):
        host = self.connect(self.host_http)
        state = self.call(host, "broadcast:start", MEDIA)["state"]
        viewer = self.connect()
        self.assertTrue(self.call(viewer, "viewer:join")["ok"])
        if crowd_on:
            self.assertTrue(self.call(host, "crowd:state", {"stream_id": state["stream_id"], "enabled": True})["ok"])
        self.crowd()
        return host, state, viewer

    def token(self, http=None):
        return (http or self.host_http).post("/api/crowd/sim-token", json={})

    def sim(self, token):
        client = self.connect()
        return client, self.call(client, "crowd:sim_join", {"token": token})

    def tick(self):
        with self.app.app_context():
            return self.app.extensions["crowd_tick"]()

    def test_console_and_token_need_the_setting_and_the_live_host(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        disabled = create_app({"TESTING": True, "SECRET_KEY": "crowd-stress-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
                               "SQLITE_PATH": str(Path(directory.name) / "off.sqlite3"), "MULTIROOM_ENABLED": False,
                               "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None})
        off_http = login_user(disabled, "沒開壓測")
        self.assertEqual(off_http.get("/stress/crowd").status_code, 404, "CROWD_STRESS_ENABLED=0：沒有這一頁")
        self.assertEqual(off_http.post("/api/crowd/sim-token", json={}).status_code, 404)
        self.assertNotIn("crowd-stress-link", off_http.get("/broadcast").get_data(as_text=True))
        self.assertEqual(self.app.test_client().get("/stress/crowd").status_code, 302, "要登入")
        self.assertEqual(self.host_http.get("/stress/crowd").status_code, 403, "還沒開播")
        self.assertIn("crowd-stress-link", self.host_http.get("/broadcast").get_data(as_text=True), "開啟時主播後台有連結")
        host, state, viewer = self.live(crowd_on=False)
        response = self.token()
        self.assertEqual((response.status_code, response.get_json()["code"]), (409, "CROWD_OFF"))
        self.call(host, "crowd:state", {"stream_id": state["stream_id"], "enabled": True})
        self.assertEqual(self.host_http.post("/api/crowd/sim-token", data="{}").status_code, 415, "只收 JSON")
        response = self.token()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        payload = response.get_json()
        self.assertEqual((payload["stream_id"], payload["sim_max"], payload["socket_capacity"], payload["socket_reserve"]),
                         (state["stream_id"], 200, 100, 30))
        self.assertGreaterEqual(len(payload["token"]), 24)
        page = self.host_http.get("/stress/crowd")
        self.assertEqual(page.status_code, 200)
        html = page.get_data(as_text=True)
        for name in ("sim-target", "sim-ramp", "sim-clear", "sim-p50", "sim-p95", "sim-errors", "sim-chart", "js/crowd-stress.js"):
            self.assertIn(name, html)
        self.assertIn('max="200"', html)
        other_http = login_user(self.app, "別的帳號")
        self.assertEqual(other_http.get("/stress/crowd").status_code, 403, "只有目前開播的主播")
        self.assertEqual(self.token(other_http).get_json()["code"], "HOST_REQUIRED")

    def test_simulated_viewers_join_with_a_valid_token(self):
        host, state, viewer = self.live()
        _, refused = self.sim("not-a-token")
        self.assertEqual(refused["code"], "SIM_TOKEN_INVALID")
        token = self.token().get_json()["token"]
        sim, joined = self.sim(token)
        self.assertEqual((joined["ok"], joined["sims"]), (True, 1))
        self.assertEqual(self.call(sim, "crowd:sim_join", {"token": token})["sims"], 1, "重複加入不多算")
        self.assertEqual(self.tick()["sim"], 1)
        self.assertEqual(self.events(sim, "crowd:stats")[-1]["sim"], 1, "模擬連線和真人一樣收每秒統計")
        # 重新取得：舊的作廢；10 分鐘後過期。
        fresh = self.token().get_json()["token"]
        self.assertEqual(self.sim(token)[1]["code"], "SIM_TOKEN_INVALID")
        self.time[0] += 601
        self.assertEqual(self.sim(fresh)[1]["code"], "SIM_TOKEN_INVALID", "過期")
        self.assertEqual(self.call(viewer, "crowd:sim_join", {"token": fresh})["code"], "SIM_NOT_ALLOWED", "觀看中的連線不行")
        self.assertEqual(self.call(host, "crowd:sim_join", {"token": fresh})["code"], "SIM_NOT_ALLOWED", "主播連線不行")

    def test_sim_max_and_socket_capacity(self):
        self.app = self.make_app(CROWD_SIM_MAX="2")
        self.host_http = login_user(self.app, "上限主播")
        self.live()
        token = self.token().get_json()["token"]
        self.assertTrue(self.sim(token)[1]["ok"])
        self.assertTrue(self.sim(token)[1]["ok"])
        refused = self.sim(token)[1]
        self.assertEqual((refused["code"], refused["sims"]), ("SIM_LIMIT", 2))
        self.app.config["CROWD_SIM_MAX"] = 200
        # 連線數（engine.io）超過容量減 30（100 − 30 = 70）時拒絕新的模擬連線。
        self.app.extensions["crowd_connection_count"] = lambda: 71
        refused = self.sim(token)[1]
        self.assertEqual((refused["code"], refused["connections"]), ("SOCKET_CAPACITY", 71))
        self.app.extensions["crowd_connection_count"] = lambda: 70
        self.assertTrue(self.sim(token)[1]["ok"], "剛好 70 還可以")
        self.assertEqual(self.app.extensions["crowd"].sims.__len__(), 3)

    def test_simulated_viewers_do_not_count_join_webrtc_or_write(self):
        host, state, viewer = self.live()
        room = self.app.extensions["webrtc_room"]
        with room.lock:
            before = (room.audience_count(), room.stream_peak, len(room.viewers), len(room.pairs))
        hype_before = self.call(viewer, "hype:sync")["heat"]
        rows = CrowdScenarios.row_counts(self)
        token = self.token().get_json()["token"]
        host.get_received(NS)
        sims = [self.sim(token)[0] for _ in range(3)]
        refused = self.call(sims[0], "viewer:join")
        self.assertEqual(refused["code"], "SIM_NOT_ALLOWED", "不加入影音")
        for sim in sims:
            self.time[0] += 2
            self.assertTrue(self.call(sim, "crowd:cheer")["ok"])
        self.tick()
        with room.lock:
            self.assertEqual((room.audience_count(), room.stream_peak, len(room.viewers), len(room.pairs)), before)
        names = {item["name"] for item in host.get_received(NS)}
        self.assertFalse(names & {"viewer:joined", "viewers:count", "gift:show", "gift:leaderboard", "hype:state"},
                         "主播沒有收到加入、人數、送禮、排行榜或熱度的事件（活動紀錄也就不會有）")
        self.assertEqual(self.call(viewer, "hype:sync")["heat"], hype_before, "應援不加熱度")
        self.assertEqual(CrowdScenarios.row_counts(self), rows, "不寫資料庫、不建帳號、不扣款")

    def test_cheers_are_rate_limited_and_sent_as_a_total(self):
        host, state, viewer = self.live()
        token = self.token().get_json()["token"]
        sim, _ = self.sim(token)
        self.assertTrue(self.call(sim, "crowd:cheer")["ok"])
        self.assertEqual(self.call(sim, "crowd:cheer")["code"], "RATE_LIMITED", "每 1.5 秒最多 1 次")
        self.time[0] += 1.5
        self.assertTrue(self.call(sim, "crowd:cheer")["ok"])
        self.assertEqual(self.call(viewer, "crowd:cheer")["code"], "SIM_REQUIRED", "真人的動作沿用聊天、送禮、表情")
        stats = self.tick()
        self.assertEqual((stats["sim_cheer"], stats["flash"]), (2, []), "模擬觀眾只送總數")

    def test_switch_off_stop_and_disconnect_remove_sims(self):
        host, state, viewer = self.live()
        token = self.token().get_json()["token"]
        sim, _ = self.sim(token)
        other, _ = self.sim(token)
        sim.get_received(NS)
        self.call(host, "crowd:state", {"stream_id": state["stream_id"], "enabled": False})
        self.assertEqual(self.events(sim, "crowd:sim_end"), [{"reason": "disabled"}], "控制台收到後斷線")
        self.assertEqual(self.app.extensions["crowd"].sims, set())
        self.assertEqual(self.call(sim, "crowd:sim_join", {"token": token})["code"], "CROWD_OFF")
        self.call(host, "crowd:state", {"stream_id": state["stream_id"], "enabled": True})
        self.assertEqual(self.call(sim, "crowd:sim_join", {"token": token})["code"], "SIM_TOKEN_INVALID", "關閉時憑證作廢")
        token = self.token().get_json()["token"]
        self.assertTrue(self.call(sim, "crowd:sim_join", {"token": token})["ok"])
        self.assertTrue(self.call(other, "crowd:sim_join", {"token": token})["ok"])
        other.disconnect(namespace=NS)
        self.assertEqual(len(self.app.extensions["crowd"].sims), 1, "斷線就移除")
        sim.get_received(NS)
        self.call(host, "broadcast:stop", {"stream_id": state["stream_id"]})
        self.assertEqual(self.events(sim, "crowd:sim_end"), [{"reason": "stream_changed"}])
        self.assertEqual(self.app.extensions["crowd"].sims, set())

    def test_connection_count_ignores_closed_engineio_sockets(self):
        # engine.io 的背景工作要一段時間才把已關閉的連線移出表：計數只算還沒關閉的，剛斷開的模擬觀眾不會擋住新的。
        class FakeSocket:
            def __init__(self, closed):
                self.closed = closed

        self.live()
        token = self.token().get_json()["token"]
        server = socketio.server.eio
        saved = server.sockets
        server.sockets = {**{f"open-{index}": FakeSocket(False) for index in range(70)},
                          **{f"closed-{index}": FakeSocket(True) for index in range(60)}}
        try:
            self.assertTrue(self.sim(token)[1]["ok"], "70 條還開著、60 條已關閉：還在容量內")
            server.sockets["open-70"] = FakeSocket(False)
            self.assertEqual(self.sim(token)[1]["code"], "SOCKET_CAPACITY")
        finally:
            server.sockets = saved

    def test_disabled_setting_refuses_simulated_viewers(self):
        self.app = self.make_app(CROWD_STRESS_ENABLED="0")
        self.host_http = login_user(self.app, "關閉主播")
        self.live()
        self.assertEqual(self.sim("anything")[1]["code"], "STRESS_DISABLED")
        self.assertEqual(self.token().status_code, 404)


if __name__ == "__main__":
    unittest.main()
