"""直播分類（#72）：開播帶分類、直播中修改、限流、停播清除、公開資料與首頁畫面；只用暫存 SQLite。"""

from pathlib import Path
import re
import tempfile
import unittest

from app import create_app, socketio
import channel_migration
import channel_page_migration
import room_migration
from live_info import CATEGORY_LIMIT, CATEGORY_WINDOW_SECONDS, TITLE_LIMIT, TITLE_WINDOW_SECONDS
from stream_categories import DEFAULT_STREAM_CATEGORY, STREAM_CATEGORIES, STREAM_CATEGORY_CODES, stream_category
from tests.helpers import login_user


NS = "/webrtc"
MEDIA = {"camera_enabled": True, "mic_enabled": True}


class FakeClock:
    def __init__(self, seconds):
        self.seconds = seconds

    def __call__(self):
        return self.seconds


class CategoryListTests(unittest.TestCase):
    def test_fixed_list_and_validation(self):
        self.assertEqual(STREAM_CATEGORY_CODES, ("singing", "instrument", "chatting", "gaming", "learning", "other"))
        self.assertEqual([label for _code, label in STREAM_CATEGORIES], ["唱歌", "樂器演奏", "聊天", "遊戲", "學習", "其他"])
        self.assertEqual(DEFAULT_STREAM_CATEGORY, "chatting")
        self.assertEqual(stream_category(None), "chatting")
        self.assertEqual(stream_category("singing"), "singing")
        for value in ("", "Singing", "music", 3, ["singing"], "__proto__"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                stream_category(value)

    def test_frontend_list_matches_server(self):
        source = (Path(__file__).resolve().parents[1] / "static/js/stream-categories.js").read_text(encoding="utf-8")
        for code, label in STREAM_CATEGORIES:
            with self.subTest(code=code):
                self.assertIn(f'code: "{code}", label: "{label}"', source)


class StreamCategoryTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "stream-category-test-only-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "category.sqlite3"),
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None,
        })
        self.limit_clock = FakeClock(100.0)
        self.app.extensions["live_info"].category_limiter.clock = self.limit_clock
        self.clients = []
        self.addCleanup(self.disconnect_clients)

    def disconnect_clients(self):
        for client in self.clients:
            if client.is_connected(NS):
                client.disconnect(namespace=NS)

    def connect(self, http=None):
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=http or self.app.test_client())
        self.clients.append(client)
        return client

    def send(self, client, event, data=None):
        return client.emit(event, data, namespace=NS, callback=True)

    def states(self, client):
        return [item["args"][0] for item in client.get_received(NS) if item["name"] == "stream:state"]

    def host(self, username="主播甲", **extra):
        http = login_user(self.app, username=username)
        client = self.connect(http)
        client.get_received(NS)
        result = self.send(client, "broadcast:start", dict(MEDIA, **extra))
        return http, client, result

    def test_start_uses_default_or_chosen_category_and_rejects_unknown(self):
        _http, client, result = self.host(category="nope")
        self.assertFalse(result["ok"])
        self.assertIn("分類", result["error"])
        self.assertFalse(self.app.extensions["webrtc_room"].state()["live"])
        result = self.send(client, "broadcast:start", dict(MEDIA, category="singing"))
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["state"]["category"], "singing")
        self.assertEqual(self.app.test_client().get("/api/live").get_json()["category"], "singing")

        other = self.app.test_client()
        self.assertEqual(self.send(client, "broadcast:stop", {"stream_id": result["state"]["stream_id"]})["ok"], True)
        self.assertEqual(self.app.extensions["webrtc_room"].category, DEFAULT_STREAM_CATEGORY, "停播後回到預設")
        self.assertEqual(other.get("/api/live").get_json(), {"live": False})

        _http2, client2, result2 = self.host(username="主播乙")
        self.assertTrue(result2["ok"], result2)
        self.assertEqual(result2["state"]["category"], "chatting", "沒帶分類時是聊天")

    def test_live_update_broadcasts_state_only_for_current_host(self):
        _http, client, result = self.host(category="gaming")
        stream_id = result["state"]["stream_id"]
        viewer = self.connect()
        self.assertTrue(self.send(viewer, "viewer:join")["ok"])
        viewer.get_received(NS)

        reply = self.send(client, "broadcast:category", {"stream_id": stream_id, "category": "learning"})
        self.assertEqual(reply, {"ok": True, "category": "learning", "changed": True})
        self.assertEqual(self.states(viewer)[-1]["category"], "learning")
        self.assertEqual(self.app.test_client().get("/api/live").get_json()["category"], "learning")

        same = self.send(client, "broadcast:category", {"stream_id": stream_id, "category": "learning"})
        self.assertEqual(same["changed"], False)
        self.assertEqual(self.states(viewer), [], "沒有改變不廣播")

        self.assertEqual(self.send(viewer, "broadcast:category", {"stream_id": stream_id, "category": "other"})["code"],
                         "HOST_REQUIRED")
        self.assertEqual(self.send(client, "broadcast:category", {"stream_id": "old", "category": "other"})["code"],
                         "HOST_REQUIRED")
        for payload in (None, {"stream_id": stream_id}, {"stream_id": stream_id, "category": "music"},
                        {"stream_id": stream_id, "category": None}, {"category": "other"}):
            with self.subTest(payload=payload):
                self.assertEqual(self.send(client, "broadcast:category", payload)["code"], "INVALID_INPUT")
        self.assertEqual(self.app.extensions["webrtc_room"].category, "learning")

    def test_rate_limit_matches_title_and_is_counted_separately(self):
        self.assertEqual((CATEGORY_LIMIT, CATEGORY_WINDOW_SECONDS), (TITLE_LIMIT, TITLE_WINDOW_SECONDS))
        _http, client, result = self.host()
        stream_id = result["state"]["stream_id"]
        choices = ["singing", "instrument"]
        for index in range(CATEGORY_LIMIT):
            reply = self.send(client, "broadcast:category", {"stream_id": stream_id, "category": choices[index % 2]})
            self.assertTrue(reply["ok"], reply)
        limited = self.send(client, "broadcast:category", {"stream_id": stream_id, "category": "other"})
        self.assertEqual(limited["code"], "RATE_LIMITED")
        self.assertNotEqual(self.app.extensions["webrtc_room"].category, "other")
        self.assertTrue(self.send(client, "broadcast:title", {"stream_id": stream_id, "title": "改標題"})["ok"],
                        "分類的額度用完不影響改標題")
        self.limit_clock.seconds += CATEGORY_WINDOW_SECONDS + 1
        self.assertTrue(self.send(client, "broadcast:category", {"stream_id": stream_id, "category": "other"})["ok"])

    def test_home_page_shows_categories_without_javascript(self):
        http = self.app.test_client()
        idle = http.get("/").get_data(as_text=True)
        self.assertIn('id="category-browser"', idle)
        for _code, label in STREAM_CATEGORIES:
            self.assertIn(label, idle)
        self.assertEqual(idle.count("目前沒有直播"), len(STREAM_CATEGORIES) + 1, "每張分類卡片＋精選直播卡片")
        _host_http, _client, result = self.host(category="singing")
        self.assertTrue(result["ok"])
        live = http.get("/").get_data(as_text=True)
        self.assertIn("1 個直播中", live)
        self.assertRegex(live, r'<span id="live-card-category" class="category-tag"><span>唱歌</span></span>')
        # 有直播的分類排在最前面，其餘照清單順序。
        order = re.findall(r'<button type="button" class="category-card[^"]*" data-category="(\w+)"', live)
        self.assertEqual(order, ["singing", "instrument", "chatting", "gaming", "learning", "other"])
        self.assertIn('class="category-card is-live" data-category="singing"', live)

    def test_broadcast_page_has_category_select_defaulting_to_chatting(self):
        http = login_user(self.app, username="主播丙")
        page = http.get("/broadcast").get_data(as_text=True)
        self.assertIn('<select id="stream-category"', page)
        self.assertRegex(page, r'<option value="chatting" selected>聊天</option>')
        self.assertLess(page.index("js/stream-category.js"), page.index("js/broadcast.js"))


class MultiroomCategoryTests(unittest.TestCase):
    """多房間：每個頻道一份分類；/api/live?channel= 與頻道清單都帶這一場的分類。"""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        path = Path(temp.name) / "rooms.sqlite3"
        config = {"TESTING": True, "SECRET_KEY": "category-rooms-test-only-key", "DATABASE_BACKEND": "sqlite",
                  "SQLITE_PATH": str(path), "WEBRTC_STUN_URLS": "", "POLL_CHANGE_DELAY": None,
                  "STALE_POLL_RETRY_DELAY": None}
        create_app(config)
        # 頻道頁（/api/channels、頻道目錄）要另外套用 channel_page_migration。
        for index, migration in enumerate((channel_migration, room_migration, channel_page_migration)):
            migration.apply(path, plan=migration.check(path)["plan"], backup=Path(temp.name) / f"before-{index}.sqlite3")
        self.app = create_app({**config, "MULTIROOM_ENABLED": True, "CHANNEL_PAGES_ENABLED": True})
        self.http = [login_user(self.app, name) for name in ("HostA", "HostB")]
        self.channels = [client.get("/api/channel/me").get_json()["slug"] for client in self.http]
        self.clients = []
        self.addCleanup(self.cleanup)

    def cleanup(self):
        for client in self.clients:
            if client.is_connected(NS):
                client.disconnect(namespace=NS)
        for context in self.app.extensions["room_registry"].snapshot():
            context.extensions["poll_change_notifier"].flush()

    def test_each_room_keeps_its_own_category(self):
        hosts = []
        for index, category in enumerate(("singing", "gaming")):
            client = socketio.test_client(self.app, namespace=NS, flask_test_client=self.http[index],
                                          auth={"channel": self.channels[index]})
            self.clients.append(client)
            result = client.emit("broadcast:start", dict(MEDIA, category=category), namespace=NS, callback=True)
            self.assertTrue(result["ok"], result)
            hosts.append((client, result["state"]["stream_id"]))
        reply = hosts[0][0].emit("broadcast:category", {"stream_id": hosts[0][1], "category": "instrument"},
                                 namespace=NS, callback=True)
        self.assertTrue(reply["ok"], reply)
        public = self.app.test_client()
        self.assertEqual(public.get(f"/api/live?channel={self.channels[0]}").get_json()["category"], "instrument")
        self.assertEqual(public.get(f"/api/live?channel={self.channels[1]}").get_json()["category"], "gaming")
        items = {item["slug"]: item for item in public.get("/api/channels?view=live").get_json()["items"]}
        self.assertEqual(items[self.channels[0]]["stream_category"], "instrument")
        self.assertEqual(items[self.channels[1]]["stream_category"], "gaming")
        offline = public.get("/api/channels?view=all").get_json()["items"]
        self.assertTrue(all(item["stream_category"] in (None, "instrument", "gaming") for item in offline))
        # 頻道目錄（多房間首頁）的「瀏覽分類」：兩個分類各 1 場排在最前面，其餘寫「目前沒有直播」。
        page = public.get("/").get_data(as_text=True)
        self.assertIn('id="category-browser"', page)
        self.assertIn('data-source="channels"', page)
        order = re.findall(r'<button type="button" class="category-card[^"]*" data-category="(\w+)"', page)
        self.assertEqual(order[:2], ["instrument", "gaming"])
        self.assertEqual(len(order), 6)
        self.assertEqual(page.count("1 個直播中"), 2)


if __name__ == "__main__":
    unittest.main()
