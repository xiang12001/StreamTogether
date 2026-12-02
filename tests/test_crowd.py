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
                for name in ("crowd-canvas", "crowd-self", "crowd-counter", "crowd-overflow", "crowd-video-latency",
                             "crowd-server-latency"):
                    self.assertEqual(stage.count(f'id="{name}"'), 1)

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
        self.assertIn("--crowd-height: max(3.5rem, 18%);", css)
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


if __name__ == "__main__":
    unittest.main()
