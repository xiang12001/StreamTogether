"""PR19 頻道頁、目錄與控制台：真實 HTTP／Socket.IO，僅使用隔離 SQLite。"""

from contextlib import closing
from io import BytesIO
from pathlib import Path
import sqlite3
import tempfile
import unittest
from urllib.parse import parse_qs, urlsplit

from app import create_app, socketio
import channel_migration
import channel_page_migration
import room_migration
from tests.helpers import login_user
from tests.test_pinned_thumbnail import jpeg


NS = "/webrtc"
MEDIA = {"camera_enabled": True, "mic_enabled": True}
PRIVATE_KEYS = {"id", "owner_user_id", "channel_id", "user_id", "token_hash", "login_token",
                "password_hash", "stream_id", "broadcaster_id", "connection_id", "sid", "points"}
PUBLIC_KEYS = {"slug", "display_name", "description", "host_name", "stream_title", "stream_description",
               "category", "tags", "following", "follower_count", "avatar_url", "cover_url", "url", "live",
               "title", "viewers", "elapsed_ms", "thumbnail_url"}


class ChannelPagesTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "pages.sqlite3"
        self.config = {"TESTING": True, "SECRET_KEY": "pages-test-only-dummy-key",
                       "DATABASE_BACKEND": "sqlite", "SQLITE_PATH": str(self.path),
                       "MULTIROOM_ENABLED": False, "DEFAULT_CHANNEL_SLUG": None,
                       "WEBRTC_STUN_URLS": "", "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None}
        create_app(self.config)
        for name, migration in (("channels", channel_migration), ("rooms", room_migration),
                                ("pages", channel_page_migration)):
            migration.apply(self.path, plan=migration.check(self.path)["plan"],
                            backup=Path(self.temp.name) / ("before-" + name + ".sqlite3"))
        self.app = create_app({**self.config, "MULTIROOM_ENABLED": True})
        self.registry = self.app.extensions["room_registry"]
        self.http = [login_user(self.app, name) for name in ("PageHostA", "PageHostB", "PageViewer")]
        self.channels = [client.get("/api/channel/me").get_json()["slug"] for client in self.http]
        self.guest = self.app.test_client()
        self.sockets = []
        self.addCleanup(self.cleanup_sockets)

    def cleanup_sockets(self):
        for client in reversed(self.sockets):
            if client.is_connected(NS):
                client.disconnect(namespace=NS)
        for context in self.registry.snapshot():
            context.extensions["poll_change_notifier"].flush()

    def token(self, client):
        with client.session_transaction() as state:
            return state["csrf_token"]

    def profile_data(self, user=0, **changes):
        return {"slug": self.channels[user], "display_name": "測試頻道 " + str(user),
                "description": "這是頻道介紹", "stream_title": "下一場直播 " + str(user),
                "stream_description": "這是直播說明", "category": "just-chatting", "tags": "Demo,多房間",
                "csrf_token": self.token(self.http[user]), **changes}

    def update_profile(self, user=0, **changes):
        response = self.http[user].post("/settings/channel", data=self.profile_data(user, **changes))
        self.assertEqual(response.status_code, 302, response.get_data(as_text=True))
        return response

    def follow(self, user=2, room=0, action="follow", **changes):
        return self.http[user].post("/channels/" + self.channels[room] + "/follow", data={
            "csrf_token": self.token(self.http[user]), "action": action, **changes})

    def items(self, client=None, query="?view=all"):
        response = (client or self.guest).get("/api/channels" + query)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        self.assertIn("no-store", response.headers.get("Cache-Control", ""))
        payload = response.get_json()
        self.assertIsInstance(payload["items"], list)
        self.assertIsInstance(payload["total"], int)
        self.assert_public(payload["items"])
        return payload["items"]

    def assert_public(self, value):
        if isinstance(value, dict):
            self.assertFalse(PRIVATE_KEYS.intersection(value), value.keys())
            for item in value.values():
                self.assert_public(item)
        elif isinstance(value, list):
            for item in value:
                self.assert_public(item)

    def connect(self, room=0, user=None):
        client = socketio.test_client(self.app, namespace=NS,
                                     flask_test_client=self.http[user] if user is not None else self.guest,
                                     auth={"channel": self.channels[room]})
        self.assertTrue(client.is_connected(NS))
        self.sockets.append(client)
        return client

    def start(self, room=0):
        client = self.connect(room, room)
        result = client.emit("broadcast:start", {**MEDIA, "title": "正在直播 " + str(room)},
                             namespace=NS, callback=True)
        self.assertTrue(result["ok"], result)
        return client, result["state"]

    def test_home_without_default_channel_has_offline_empty_state(self):
        response = self.guest.get("/")
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.get_data(as_text=True).strip())
        self.assertEqual(self.items(query=""), [])
        self.assertEqual(self.registry.contexts, {}, "瀏覽離線目錄不應建立 runtime 房間")

    def test_public_directory_allowlist_includes_offline_accounts_without_internal_ids(self):
        items = self.items()
        self.assertEqual({item["slug"] for item in items}, set(self.channels))
        for item in items:
            self.assertFalse(set(item) - PUBLIC_KEYS)
            self.assertEqual(item["url"], "/channels/" + item["slug"])
            self.assertFalse(item["live"])
            self.assertFalse(item["following"])
        self.assertEqual(self.registry.contexts, {})

    def test_two_hosts_cards_viewers_categories_and_stop_are_independent(self):
        self.update_profile(0, category="gaming")
        self.update_profile(1, category="education")
        host_a, state_a = self.start(0)
        self.start(1)
        viewer = self.connect(0, 2)
        self.assertTrue(viewer.emit("viewer:join", {}, namespace=NS, callback=True)["ok"])
        by_slug = {item["slug"]: item for item in self.items(query="?sort=viewers")}
        self.assertEqual(set(by_slug), set(self.channels[:2]))
        self.assertEqual((by_slug[self.channels[0]]["viewers"], by_slug[self.channels[1]]["viewers"]), (1, 0))
        self.assertEqual(by_slug[self.channels[0]]["category"], "gaming")
        self.assertEqual(by_slug[self.channels[1]]["category"], "education")
        self.assertEqual(by_slug[self.channels[0]]["title"], "正在直播 0")
        self.assertEqual(self.items(query="?sort=viewers")[0]["slug"], self.channels[0])
        self.assertTrue(host_a.emit("broadcast:stop", {"stream_id": state_a["stream_id"]},
                                    namespace=NS, callback=True)["ok"])
        self.assertEqual([item["slug"] for item in self.items(query="")], [self.channels[1]])

    def test_directory_thumbnails_keep_the_original_room_and_expire_on_stop(self):
        host_a, state_a = self.start(0)
        self.start(1)
        uploaded = host_a.emit("broadcast:thumbnail", {"stream_id": state_a["stream_id"], "image": jpeg()},
                               namespace=NS, callback=True)
        self.assertTrue(uploaded["ok"], uploaded)
        by_slug = {item["slug"]: item for item in self.items(query="")}
        url = by_slug[self.channels[0]]["thumbnail_url"]
        self.assertIsNone(by_slug[self.channels[1]]["thumbnail_url"])
        self.assertEqual(parse_qs(urlsplit(url).query)["channel"], [self.channels[0]])
        self.assertEqual(self.guest.get(url).status_code, 200)
        self.assertEqual(self.guest.get(url.replace(self.channels[0], self.channels[1])).status_code, 404)
        self.assertTrue(host_a.emit("broadcast:stop", {"stream_id": state_a["stream_id"]},
                                    namespace=NS, callback=True)["ok"])
        self.assertEqual(self.guest.get(url).status_code, 404)

    def test_directory_paginates_many_offline_channels_without_runtime_room_creation(self):
        store = self.app.extensions["db_store"]
        for number in range(26):
            name = f"DirectoryExtra{number:02d}"
            store.create_user(name, name.casefold(), "scrypt:pages-test-only-dummy-hash")
        first = self.guest.get("/api/channels?view=all&page=1").get_json()
        second = self.guest.get("/api/channels?view=all&page=2").get_json()
        self.assertEqual((first["total"], second["total"]), (29, 29))
        self.assertEqual((len(first["items"]), len(second["items"])), (24, 5))
        self.assertFalse({item["slug"] for item in first["items"]} & {item["slug"] for item in second["items"]})
        self.assertEqual(self.registry.contexts, {})

    def test_search_category_sort_and_filter_are_composable(self):
        self.update_profile(0, display_name="Alpha 中文頻道", category="gaming", tags="unique-tag,遊戲")
        self.update_profile(1, display_name="Beta 音樂頻道", category="music")
        self.assertEqual([item["slug"] for item in self.items(query="?view=all&q=Alpha&category=gaming")],
                         [self.channels[0]])
        self.assertEqual(self.items(query="?view=all&q=Alpha&category=music"), [])
        self.assertEqual([item["slug"] for item in self.items(query="?view=all&category=music")], [self.channels[1]])
        names = [item["display_name"] for item in self.items(query="?view=all&sort=name")]
        self.assertEqual(names, sorted(names, key=str.casefold))

    def test_query_validation_rejects_unknown_repeated_and_oversized_arguments(self):
        for query in ("?sort=sql", "?view=mine", "?category=not-a-category", "?owner_user_id=1",
                      "?q=one&q=two", "?view=live&view=all", "?sort=name&sort=recent",
                      "?page=0", "?page=-1", "?page=abc", "?q=" + "x" * 201):
            with self.subTest(query=query[:80]):
                response = self.guest.get("/api/channels" + query)
                self.assertEqual(response.status_code, 400)
                self.assertIn("no-store", response.headers.get("Cache-Control", ""))
        self.assertEqual(self.items(query="?view=all&q=%27%20OR%201%3D1--"), [])

    def test_fixed_channel_route_canonicalizes_case_and_rejects_invalid_urls(self):
        path = "/channels/" + self.channels[0]
        response = self.guest.get(path.upper().replace("/CHANNELS/", "/channels/"))
        self.assertIn(response.status_code, (301, 302, 308))
        self.assertEqual(response.headers["Location"], path)
        html = self.guest.get(path).get_data(as_text=True)
        self.assertIn('data-channel="' + self.channels[0] + '"', html)
        for slug in ("legacy-room", "not-found-channel", "bad%2Fpath", "bad%252Fpath", "%E4%B8%AD%E6%96%87"):
            with self.subTest(slug=slug):
                self.assertIn(self.guest.get("/channels/" + slug).status_code, (400, 404))

    def test_channel_and_studio_keep_existing_chat_poll_gift_and_media_controls(self):
        html = self.http[2].get("/channels/" + self.channels[0]).get_data(as_text=True)
        for element in ("remote-video", "chat-form", "poll-panel", "gift-bar", "gift-leaderboard"):
            self.assertIn('id="' + element + '"', html)
        response = self.http[0].get("/studio")
        self.assertEqual(response.status_code, 302)
        self.assertIn("/broadcast?channel=" + self.channels[0], response.headers["Location"])
        html = self.http[0].get(response.headers["Location"]).get_data(as_text=True)
        for element in ("local-video", "start-broadcast", "stop-broadcast", "chat-form", "poll-panel",
                        "gift-leaderboard"):
            self.assertIn('id="' + element + '"', html)
        self.assertEqual(self.http[1].get("/broadcast?channel=" + self.channels[0]).status_code, 403)

    def test_profile_saves_all_fields_without_changing_identity_or_other_channel(self):
        original_b = next(item for item in self.items() if item["slug"] == self.channels[1])
        self.update_profile(display_name="中文 Channel 😀", description="頻道簡介\n第二行", stream_title="新直播標題",
                            stream_description="直播描述", category="technology", tags="Python,WebRTC")
        profile = next(item for item in self.items() if item["slug"] == self.channels[0])
        self.assertEqual(profile["display_name"], "中文 Channel 😀")
        self.assertEqual(profile["description"], "頻道簡介\n第二行")
        self.assertEqual(profile["stream_title"], "新直播標題")
        self.assertEqual(profile["stream_description"], "直播描述")
        self.assertEqual(profile["category"], "technology")
        self.assertEqual(profile["tags"], ["Python", "WebRTC"])
        self.assertEqual(next(item for item in self.items() if item["slug"] == self.channels[1]), original_b)
        self.assertEqual(self.http[0].get("/api/channel/me").get_json()["slug"], self.channels[0])

    def test_profile_post_requires_csrf_and_ownership_not_payload_ids(self):
        for token in ("", "forged-token", self.token(self.http[1])):
            with self.subTest(token=bool(token)):
                response = self.http[0].post("/settings/channel", data=self.profile_data(csrf_token=token))
                self.assertEqual(response.status_code, 400)
        response = self.http[0].post("/settings/channel", data=self.profile_data(
            slug=self.channels[1], display_name="越權修改", owner_user_id="1", channel_id="1", user_id="1"))
        self.assertIn(response.status_code, (400, 403))
        self.assertFalse(any(item["display_name"] == "越權修改" for item in self.items()))

    def test_owner_can_remove_all_optional_tags(self):
        self.update_profile(tags="WebRTC,Demo")
        self.update_profile(tags="")
        self.assertEqual(next(item for item in self.items() if item["slug"] == self.channels[0])["tags"], [])

    def test_profile_validation_is_atomic_for_malicious_and_oversized_values(self):
        original = self.items()
        for change in ({"display_name": ""}, {"display_name": "x" * 81}, {"display_name": "bad\x00name"},
                       {"description": "x" * 2001}, {"stream_title": "x" * 41},
                       {"stream_description": "x" * 2001}, {"category": "<script>"},
                       {"tags": "x" * 5000}):
            with self.subTest(change=list(change)):
                response = self.http[0].post("/settings/channel", data=self.profile_data(**change))
                self.assertEqual(response.status_code, 400)
                self.assertEqual(self.items(), original)

    def test_stored_xss_is_text_in_home_profile_settings_and_directory(self):
        attack = "<img src=x onerror=alert(1)>"
        self.update_profile(display_name=attack, description="<script>alert(1)</script>", stream_title="<b>標題</b>",
                            stream_description="<svg onload=alert(1)>", tags="<script>,Demo")
        for client, path in ((self.guest, "/?view=all"), (self.guest, "/channels/" + self.channels[0]),
                             (self.http[0], "/settings/channel")):
            with self.subTest(path=path):
                response = client.get(path)
                self.assertEqual(response.status_code, 200)
                html = response.get_data(as_text=True)
                self.assertNotIn(attack, html)
                self.assertNotIn("<script>alert(1)</script>", html)
                self.assertIn("&lt;img", html)
        self.assertEqual(next(item for item in self.items() if item["slug"] == self.channels[0])["display_name"], attack)

    def test_follow_is_personalized_idempotent_and_not_triggered_by_get(self):
        path = "/channels/" + self.channels[0] + "/follow"
        self.assertEqual(self.http[2].get(path).status_code, 405)
        for _ in range(2):
            response = self.follow()
            self.assertEqual(response.status_code, 302)
            self.assertEqual(response.headers["Location"], "/channels/" + self.channels[0])
        viewer = next(item for item in self.items(self.http[2]) if item["slug"] == self.channels[0])
        other = next(item for item in self.items(self.http[1]) if item["slug"] == self.channels[0])
        anonymous = next(item for item in self.items() if item["slug"] == self.channels[0])
        self.assertTrue(viewer["following"])
        self.assertFalse(other["following"])
        self.assertFalse(anonymous["following"])
        self.assertEqual(viewer["follower_count"], 1)
        self.assertEqual([item["slug"] for item in self.items(self.http[2], "?view=following")], [self.channels[0]])
        self.assertEqual(self.items(self.http[1], "?view=following"), [])
        for _ in range(2):
            self.assertEqual(self.follow(action="unfollow").status_code, 302)
        self.assertEqual(self.items(self.http[2], "?view=following"), [])
        self.assertEqual(next(item for item in self.items() if item["slug"] == self.channels[0])["follower_count"], 0)

    def test_follow_rejects_bad_csrf_action_and_self_follow(self):
        for changes in ({"csrf_token": ""}, {"csrf_token": "wrong"}, {"csrf_token": self.token(self.http[1])},
                        {"action": "toggle"}, {"action": ""}):
            with self.subTest(changes=list(changes)):
                self.assertEqual(self.follow(**changes).status_code, 400)
        self.assertIn(self.follow(user=0).status_code, (400, 403))
        self.assertFalse(any(item["following"] for item in self.items(self.http[2])))

    def test_private_actions_redirect_guests_and_reject_revoked_sessions(self):
        for path in ("/studio", "/settings/channel"):
            response = self.guest.get(path)
            self.assertEqual(response.status_code, 302)
            self.assertIn("/login", response.headers["Location"])
        response = self.guest.post("/channels/" + self.channels[0] + "/follow", data={"action": "follow"})
        self.assertEqual(response.status_code, 302)
        self.assertIn("/login", response.headers["Location"])
        stale_token = self.token(self.http[0])
        with self.http[0].session_transaction() as state:
            login_token = state["login_token"]
        import hashlib
        self.app.extensions["db_store"].revoke_login_session(hashlib.sha256(login_token.encode("ascii")).hexdigest())
        response = self.http[0].post("/settings/channel", data=self.profile_data(csrf_token=stale_token))
        self.assertEqual(response.status_code, 302)
        self.assertIn("/login", response.headers["Location"])

    def test_media_upload_scopes_asset_and_strips_metadata(self):
        for kind in ("avatar", "cover"):
            with self.subTest(kind=kind):
                response = self.http[0].post("/settings/channel/media/" + kind, data={
                    "csrf_token": self.token(self.http[0]), "image": (BytesIO(jpeg()), "photo.jpg", "image/jpeg")})
                self.assertEqual(response.status_code, 302)
                response = self.guest.get("/channels/" + self.channels[0] + "/media/" + kind)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.mimetype, "image/jpeg")
                self.assertEqual(response.headers.get("X-Content-Type-Options"), "nosniff")
                self.assertNotIn(b"GPSLatitude", response.data)
                self.assertNotIn(b"Exif", response.data)
                self.assertEqual(self.guest.get("/channels/" + self.channels[1] + "/media/" + kind).status_code, 404)
                response = self.http[0].post("/settings/channel/media/" + kind,
                                           data={"csrf_token": self.token(self.http[0]), "remove": "1"})
                self.assertEqual(response.status_code, 302)
                self.assertEqual(self.guest.get("/channels/" + self.channels[0] + "/media/" + kind).status_code, 404)

    def test_media_upload_rejects_forged_types_bad_csrf_and_oversized_files(self):
        path = "/settings/channel/media/avatar"
        for content, name, mime in ((b"<svg onload=alert(1)>", "evil.svg", "image/svg+xml"),
                                    (b"<script>alert(1)</script>", "evil.jpg", "image/jpeg"),
                                    (jpeg(), "photo.svg", "image/svg+xml"),
                                    (b"x" * (2 * 1024 * 1024), "huge.jpg", "image/jpeg")):
            with self.subTest(name=name):
                response = self.http[0].post(path, data={"csrf_token": self.token(self.http[0]),
                                                       "image": (BytesIO(content), name, mime)})
                self.assertIn(response.status_code, (400, 413))
        response = self.http[0].post(path, data={"csrf_token": "forged", "image": (BytesIO(jpeg()), "photo.jpg")})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(self.guest.get("/channels/" + self.channels[0] + "/media/avatar").status_code, 404)
        self.assertEqual(self.http[0].post("/settings/channel/media/svg",
                                         data={"csrf_token": self.token(self.http[0])}).status_code, 404)

    def test_media_upload_rejects_another_channel_slug_even_with_valid_owner_session(self):
        response = self.http[0].post("/settings/channel/media/avatar", data={
            "csrf_token": self.token(self.http[0]), "slug": self.channels[1],
            "image": (BytesIO(jpeg()), "photo.jpg", "image/jpeg")})
        self.assertEqual(response.status_code, 403)
        for slug in self.channels[:2]:
            self.assertEqual(self.guest.get("/channels/" + slug + "/media/avatar").status_code, 404)

    def test_old_account_chat_and_point_rows_survive_profile_and_follow_updates(self):
        with closing(sqlite3.connect(self.path)) as connection:
            before = connection.execute("SELECT id, username, password_hash, points FROM users ORDER BY id").fetchall()
        self.update_profile()
        self.assertEqual(self.follow().status_code, 302)
        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute("SELECT id, username, password_hash, points FROM users ORDER BY id")
                             .fetchall(), before)
            self.assertEqual(connection.execute("PRAGMA foreign_key_check").fetchall(), [])


if __name__ == "__main__":
    unittest.main()
