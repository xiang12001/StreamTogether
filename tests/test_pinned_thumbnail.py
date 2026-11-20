"""置頂訊息與首頁直播縮圖：真實 Socket.IO 事件與 HTTP 路徑，只用暫存 SQLite。"""

from contextlib import closing
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest
from unittest.mock import patch

from app import create_app, socketio
from chat import author_key, name_color
from interactions import MODERATION_LIMIT, MODERATION_WINDOW_SECONDS
from tests.helpers import csrf_from, login_user
import thumbnail as thumbnail_module
from thumbnail import (MAX_JPEG_SEGMENTS, MAX_THUMBNAIL_BYTES, MAX_THUMBNAIL_HEIGHT, MAX_THUMBNAIL_WIDTH,
                       THUMBNAIL_LIMIT, THUMBNAIL_WINDOW_SECONDS, clean_jpeg)


NS = "/webrtc"
CHAT = "/chat"
MEDIA = {"camera_enabled": True, "mic_enabled": True}


# ===== 測試用 JPEG：只組出段落結構（伺服器不解碼像素），內容都是虛構值 =====
def segment(marker, payload):
    return bytes((0xFF, marker)) + (len(payload) + 2).to_bytes(2, "big") + payload


JFIF = segment(0xE0, b"JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00")
# 虛構的 EXIF：含 GPS 位置與拍攝裝置字樣，用來確認伺服器會整段移除。
EXIF = segment(0xE1, b"Exif\x00\x00TEST-ONLY GPSLatitude 25.0330N GPSLongitude 121.5654E Model=TestPhone")
XMP = segment(0xE1, b"http://ns.adobe.com/xap/1.0/\x00<x:xmpmeta>TEST-ONLY-XMP-LOCATION</x:xmpmeta>")
ICC = segment(0xE2, b"ICC_PROFILE\x00\x01\x01TEST-ONLY-ICC")
COMMENT = segment(0xFE, b"TEST-ONLY-COMMENT")
DQT = segment(0xDB, bytes([0]) + bytes(range(1, 65)))
DHT = segment(0xC4, bytes([0x00]) + bytes([0, 1] + [0] * 14) + bytes([0]))
# 掃描資料含 0xFF00 跳脫與 RST0，都屬於影像資料，必須原樣保留。
SCAN = b"\x12\x34\xff\x00\x56\xff\xd0\x78\x9a"


def frame(width, height, components=3, precision=8, marker=0xC0):
    body = bytes([precision]) + height.to_bytes(2, "big") + width.to_bytes(2, "big") + bytes([components])
    body += b"".join(bytes([index + 1, 0x11, 0]) for index in range(components))
    return segment(marker, body)


def scan_header(components=3):
    return segment(0xDA, bytes([components]) + b"".join(bytes([index + 1, 0]) for index in range(components))
                   + b"\x00\x3f\x00")


def jpeg(width=64, height=36, *, metadata=(EXIF,), marker=0xC0, components=3, precision=8, trailer=b""):
    return b"".join([b"\xff\xd8", JFIF, *metadata, DQT, frame(width, height, components, precision, marker), DHT,
                     scan_header(components), SCAN, b"\xff\xd9", trailer])


class CleanJpegTests(unittest.TestCase):
    def test_keeps_image_segments_and_strips_metadata_and_trailing_data(self):
        original = jpeg(640, 360, metadata=(EXIF, XMP, ICC, COMMENT), trailer=b"TEST-ONLY-APPENDED-ZIP")
        cleaned, width, height = clean_jpeg(original)
        self.assertEqual((width, height), (640, 360))
        self.assertTrue(cleaned.startswith(b"\xff\xd8") and cleaned.endswith(b"\xff\xd9"))
        for secret in (b"GPSLatitude", b"Model=TestPhone", b"TEST-ONLY-XMP", b"ICC_PROFILE", b"TEST-ONLY-COMMENT",
                       b"JFIF", b"APPENDED"):
            with self.subTest(secret=secret):
                self.assertNotIn(secret, cleaned)
        expected = b"".join([b"\xff\xd8", DQT, frame(640, 360), DHT, scan_header(), SCAN, b"\xff\xd9"])
        self.assertEqual(cleaned, expected, "解碼需要的段落與掃描資料原樣保留")
        self.assertEqual(clean_jpeg(cleaned)[0], cleaned, "已清理的檔案再清一次不變")

    def test_progressive_scans_and_metadata_between_scans(self):
        # 漸進式 JPEG：多段掃描之間夾霍夫曼表；夾在中間的中繼資料段落也要移除。
        original = b"".join([b"\xff\xd8", EXIF, DQT, frame(320, 180, marker=0xC2), DHT, scan_header(), SCAN,
                             DHT, COMMENT, scan_header(), SCAN, b"\xff\xff\xd9"])
        cleaned, width, height = clean_jpeg(original)
        self.assertEqual((width, height), (320, 180))
        self.assertNotIn(b"GPSLatitude", cleaned)
        self.assertNotIn(b"TEST-ONLY-COMMENT", cleaned)
        self.assertEqual(cleaned.count(b"\xff\xda"), 2)
        self.assertEqual(clean_jpeg(bytearray(original))[0], cleaned, "bytearray 也可以")

    def test_grayscale_and_size_limits(self):
        self.assertEqual(clean_jpeg(jpeg(1, 1, components=1))[1:], (1, 1))
        self.assertEqual(clean_jpeg(jpeg(MAX_THUMBNAIL_WIDTH, MAX_THUMBNAIL_HEIGHT))[1:],
                         (MAX_THUMBNAIL_WIDTH, MAX_THUMBNAIL_HEIGHT))
        for width, height in ((0, 10), (10, 0), (MAX_THUMBNAIL_WIDTH + 1, 10), (10, MAX_THUMBNAIL_HEIGHT + 1)):
            with self.subTest(size=(width, height)):
                with self.assertRaisesRegex(ValueError, "縮圖尺寸最多"):
                    clean_jpeg(jpeg(width, height))
        padded = jpeg(metadata=(segment(0xE1, b"x" * 65000),) * 5)
        self.assertGreater(len(padded), MAX_THUMBNAIL_BYTES)
        with self.assertRaisesRegex(ValueError, "縮圖最多 256 KB"):
            clean_jpeg(padded)

    def test_rejects_other_formats_and_broken_files(self):
        valid = jpeg()
        cases = {
            "不是位元組": ["\xff\xd8", None, 5, [255, 216]],
            "不是 JPEG": [b"", b"\xff", b"\x89PNG\r\n\x1a\n" + valid[2:], b"GIF89a", b"<svg onload=alert(1)>"],
            "不完整": [valid[:-2], valid[:40], valid.replace(SCAN + b"\xff\xd9", SCAN), b"\xff\xd8\xff"],
            "缺少影像框架": [valid.replace(frame(64, 36), b"")],
            "框架在掃描之後": [b"".join([b"\xff\xd8", DQT, scan_header(), SCAN, frame(64, 36), b"\xff\xd9"])],
            "兩個框架": [valid.replace(frame(64, 36), frame(64, 36) * 2)],
            "段落長度超出檔案": [b"\xff\xd8" + b"\xff\xdb\xff\xff" + bytes(10)],
            "長度小於 2": [b"\xff\xd8\xff\xdb\x00\x01" + valid[2:]],
            "段落外的 RST": [b"\xff\xd8\xff\xd0" + valid[2:]],
        }
        for label, values in cases.items():
            for value in values:
                with self.subTest(label=label, value=value[:12] if isinstance(value, (bytes, str)) else value):
                    with self.assertRaises(ValueError):
                        clean_jpeg(value)
        unsupported = {
            "無失真": jpeg(marker=0xC3), "算術編碼": jpeg(marker=0xC9), "12 位元": jpeg(precision=12),
            "CMYK 四色": jpeg(components=4), "未知段落": valid.replace(DQT, DQT + segment(0xF0, b"x")),
        }
        for label, value in unsupported.items():
            with self.subTest(label=label):
                with self.assertRaises(ValueError):
                    clean_jpeg(value)
        too_many = b"".join([b"\xff\xd8", DQT * (MAX_JPEG_SEGMENTS + 1), frame(64, 36), DHT, scan_header(), SCAN,
                             b"\xff\xd9"])
        with self.assertRaises(ValueError):
            clean_jpeg(too_many)


class LiveTestCase(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "pinned-thumbnail.sqlite3"
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "pinned-thumbnail-test-only-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(self.path), "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None,
        })
        self.room = self.app.extensions["webrtc_room"]
        self.clients = []
        self.addCleanup(self.disconnect_clients)

    def disconnect_clients(self):
        for client in self.clients:
            for namespace in (NS, CHAT):
                if client.is_connected(namespace):
                    client.disconnect(namespace=namespace)

    def connect(self, http=None, chat=False):
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=http or self.app.test_client())
        self.assertTrue(client.is_connected(NS))
        if chat:
            client.connect(namespace=CHAT)
        self.clients.append(client)
        return client

    def send(self, client, event, data=None, namespace=NS):
        return client.emit(event, data, namespace=namespace, callback=True)

    def start(self, username="主播甲"):
        http = login_user(self.app, username=username)
        client = self.connect(http, chat=True)
        result = self.send(client, "broadcast:start", MEDIA)
        self.assertTrue(result["ok"], result)
        return http, client, result["state"]["stream_id"]

    def stop(self, client, stream_id):
        self.assertTrue(self.send(client, "broadcast:stop", {"stream_id": stream_id})["ok"])

    def schema(self):
        with closing(sqlite3.connect(self.path)) as connection:
            return connection.execute("SELECT type, name, sql FROM sqlite_master ORDER BY name").fetchall()

    def user_id(self, username):
        with closing(sqlite3.connect(self.path)) as connection:
            return connection.execute("SELECT id FROM users WHERE username = ?", (username,)).fetchone()[0]


class PinnedMessageTests(LiveTestCase):
    def setUp(self):
        super().setUp()
        self.host_http, self.host, self.stream = self.start("主播甲")
        self.viewer_http = login_user(self.app, username="觀眾乙")
        self.viewer = self.connect(self.viewer_http, chat=True)
        self.guest = self.connect(chat=True)
        # 聊天限流（每帳號 5 秒 3 則）不是這裡要測的，放寬讓測試可以連續發言。
        self.app.extensions["chat_rate_limiter"].limit = 1000
        self.drain()

    def drain(self):
        for client in self.clients:
            for namespace in (NS, CHAT):
                if client.is_connected(namespace):
                    client.get_received(namespace)

    def say(self, client, content):
        result = self.send(client, "chat:send", {"content": content}, namespace=CHAT)
        self.assertTrue(result["ok"], result)
        return result["message"]

    def pin(self, message_id, client=None):
        return self.send(client or self.host, "moderation:pin", {"message_id": message_id})

    def unpin(self, message_id, client=None):
        return self.send(client or self.host, "moderation:unpin", {"message_id": message_id})

    def pinned_events(self, client):
        return [item["args"][0]["message"] for item in client.get_received(CHAT) if item["name"] == "chat:pinned"]

    def history(self, http=None):
        client = self.connect(http, chat=True)
        events = [item["args"][0] for item in client.get_received(CHAT) if item["name"] == "chat:history"]
        self.assertEqual(len(events), 1)
        return events[0]

    def test_host_pins_and_unpins_and_everyone_including_guests_sees_it(self):
        message = self.say(self.viewer, "<b>今天的流程</b>")
        self.drain()
        result = self.pin(message["id"])
        self.assertTrue(result["ok"], result)
        pinned = result["message"]
        self.assertEqual(pinned, message, "與一般訊息相同格式")
        with self.app.app_context():
            identity = (author_key(self.user_id("觀眾乙")), name_color(self.user_id("觀眾乙")))
        self.assertEqual((pinned["author"], pinned["color"]), identity)
        self.assertNotIn("user_id", pinned, "不含帳號 id")
        for client in (self.host, self.viewer, self.guest):
            with self.subTest(client=client):
                self.assertEqual(self.pinned_events(client), [pinned])
        # 新進來的訪客隨聊天紀錄一起收到目前的置頂。
        self.assertEqual(self.history()["pinned"], pinned)
        # 同一則再置頂一次不重送；取消置頂所有人收到 null。
        self.assertEqual(self.pin(message["id"])["changed"], False)
        self.assertEqual(self.pinned_events(self.guest), [])
        self.assertEqual(self.unpin(message["id"]), {"ok": True, "changed": True})
        self.assertEqual(self.pinned_events(self.guest), [None])
        self.assertIsNone(self.history()["pinned"])
        self.drain()
        self.assertEqual(self.unpin(message["id"]), {"ok": True, "changed": False}, "已經沒有置頂：不重送")
        self.assertEqual(self.pinned_events(self.viewer), [])

    def test_pinning_another_message_replaces_and_old_button_cannot_unpin_new_one(self):
        first = self.say(self.viewer, "第一則")
        own = self.say(self.host, "主播自己的公告")
        self.assertTrue(self.pin(first["id"])["ok"])
        result = self.pin(own["id"])
        self.assertTrue(result["ok"], "主播自己的留言也可以置頂")
        self.drain()
        # 舊畫面上「第一則」的取消按鈕不會取消已換成的新置頂。
        self.assertEqual(self.unpin(first["id"])["changed"], False)
        self.assertEqual(self.history()["pinned"]["id"], own["id"])

    def test_only_current_host_session_can_pin_or_unpin(self):
        message = self.say(self.viewer, "觀眾留言")
        other_login = self.app.test_client()
        other_login.post("/login", data={"username": "主播甲", "password": "test-only-password-123",
                                         "csrf_token": csrf_from(other_login)})
        # 主播自己另開的分頁（同一次登入）可以，與刪留言相同；另一次登入、觀眾、訪客都不行。
        same_login_tab = self.connect(self.host_http)
        for client in (self.viewer, self.guest, self.connect(other_login)):
            with self.subTest(client=client):
                self.assertEqual(self.pin(message["id"], client)["code"], "HOST_REQUIRED")
                self.assertEqual(self.unpin(message["id"], client)["code"], "HOST_REQUIRED")
        self.assertIsNone(self.history()["pinned"])
        self.assertTrue(self.pin(message["id"], same_login_tab)["ok"])
        self.assertEqual(self.unpin(message["id"], self.viewer)["code"], "HOST_REQUIRED")
        self.assertEqual(self.history()["pinned"]["id"], message["id"])

    def test_only_current_stream_messages_and_not_deleted_ones(self):
        self.stop(self.host, self.stream)
        earlier = self.say(self.viewer, "上一場的留言")
        self.assertEqual(self.pin(earlier["id"])["code"], "HOST_REQUIRED", "沒開播時不能置頂")
        result = self.send(self.host, "broadcast:start", MEDIA)
        self.stream = result["state"]["stream_id"]
        self.assertEqual(self.pin(earlier["id"])["code"], "NOT_CURRENT_STREAM")
        current = self.say(self.viewer, "本場留言")
        self.assertEqual(self.pin(current["id"] + 100)["code"], "NOT_FOUND")
        for value in (None, 0, -1, "1", 1.5, True, 2 ** 53):
            with self.subTest(value=value):
                self.assertEqual(self.send(self.host, "moderation:pin", {"message_id": value})["code"], "INVALID_INPUT")
        self.assertTrue(self.send(self.host, "moderation:delete", {"message_id": current["id"]})["ok"])
        self.assertEqual(self.pin(current["id"])["code"], "MESSAGE_DELETED")
        self.assertIsNone(self.history()["pinned"])

    def test_deleting_the_pinned_message_unpins_it_for_everyone(self):
        message = self.say(self.viewer, "會被刪掉的置頂")
        other = self.say(self.viewer, "沒被置頂的留言")
        self.assertTrue(self.pin(message["id"])["ok"])
        self.drain()
        self.assertTrue(self.send(self.host, "moderation:delete", {"message_id": other["id"]})["ok"])
        self.assertEqual(self.pinned_events(self.guest), [], "刪別則不影響置頂")
        self.assertTrue(self.send(self.host, "moderation:delete", {"message_id": message["id"]})["ok"])
        names = [item["name"] for item in self.guest.get_received(CHAT)]
        self.assertEqual(names, ["chat:deleted", "chat:pinned"], "先收到刪除，再收到取消置頂")
        history = self.history()
        self.assertIsNone(history["pinned"])
        self.assertNotIn("會被刪掉的置頂", str(history))

    def test_stop_disconnect_and_logout_clear_the_pin(self):
        for ending in ("stop", "disconnect", "logout"):
            with self.subTest(ending=ending):
                message = self.say(self.viewer, f"置頂：{ending}")
                self.assertTrue(self.pin(message["id"])["ok"])
                self.drain()
                if ending == "stop":
                    self.stop(self.host, self.stream)
                elif ending == "disconnect":
                    self.host.disconnect(namespace=NS)
                else:
                    self.host_http.post("/logout", data={"csrf_token": csrf_from(self.host_http, "/logout")})
                self.assertEqual(self.pinned_events(self.guest), [None])
                self.assertIsNone(self.history()["pinned"])
                # 下一場從沒有置頂開始。
                if ending != "logout":
                    if ending == "disconnect":
                        self.host = self.connect(self.host_http, chat=True)
                    result = self.send(self.host, "broadcast:start", MEDIA)
                    self.assertTrue(result["ok"], result)
                    self.stream = result["state"]["stream_id"]
                    self.assertIsNone(self.history()["pinned"])

    def test_pin_actions_are_rate_limited_separately_from_deletes(self):
        now = [1000.0]
        self.app.extensions["moderation_rate_limiter"].clock = lambda: now[0]
        messages = [self.say(self.viewer, f"留言 {index}")
                    for index in range(MODERATION_LIMIT + 1)]
        # 其他人被拒絕的請求不占主播的額度。
        for _ in range(10):
            self.assertEqual(self.pin(messages[0]["id"], self.viewer)["code"], "HOST_REQUIRED")
        for message in messages[:MODERATION_LIMIT]:
            self.assertTrue(self.pin(message["id"])["ok"])
        self.assertEqual(self.pin(messages[-1]["id"])["code"], "RATE_LIMITED")
        self.assertEqual(self.unpin(messages[MODERATION_LIMIT - 1]["id"])["code"], "RATE_LIMITED", "取消置頂共用額度")
        self.assertTrue(self.send(self.host, "moderation:delete", {"message_id": messages[0]["id"]})["ok"],
                        "刪留言另外計算")
        now[0] += MODERATION_WINDOW_SECONDS
        self.assertTrue(self.pin(messages[-1]["id"])["ok"])

    def test_pinning_never_touches_the_database_schema_or_rows(self):
        before = self.schema()
        message = self.say(self.viewer, "置頂不寫資料庫")
        with closing(sqlite3.connect(self.path)) as connection:
            rows = connection.execute("SELECT * FROM messages ORDER BY id").fetchall()
        self.assertTrue(self.pin(message["id"])["ok"])
        self.assertTrue(self.unpin(message["id"])["ok"])
        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute("SELECT * FROM messages ORDER BY id").fetchall(), rows)
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM message_moderations").fetchone()[0], 0)
        self.assertEqual(self.schema(), before)


class ThumbnailTests(LiveTestCase):
    def setUp(self):
        super().setUp()
        self.now = [100.0]
        self.app.extensions["thumbnail"].limiter.clock = lambda: self.now[0]
        self.http = self.app.test_client()

    def upload(self, client, stream_id, image=None):
        return self.send(client, "broadcast:thumbnail", {"stream_id": stream_id, "image": jpeg() if image is None else image})

    def live(self):
        return self.http.get("/api/live").get_json()

    def picture(self, version):
        return self.http.get(f"/api/live/thumbnail?v={version}")

    def test_host_uploads_jpeg_without_metadata_and_home_page_serves_it(self):
        _, host, stream_id = self.start()
        self.assertIsNone(self.live()["thumbnail"], "開播後還沒有縮圖")
        result = self.upload(host, stream_id, jpeg(640, 360, metadata=(EXIF, XMP, COMMENT), trailer=b"TEST-ONLY-TAIL"))
        self.assertTrue(result["ok"], result)
        self.assertEqual((result["width"], result["height"]), (640, 360))
        version = result["version"]
        self.assertRegex(version, r"^[A-Za-z0-9_-]{16}$")
        self.assertEqual(self.live()["thumbnail"], version)
        response = self.picture(version)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.mimetype, "image/jpeg")
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.assertEqual(response.headers["X-Content-Type-Options"], "nosniff")
        self.assertEqual(response.headers["Content-Security-Policy"], "default-src 'none'")
        body = response.get_data()
        self.assertEqual(body, clean_jpeg(jpeg(640, 360))[0])
        self.assertEqual(result["bytes"], len(body))
        for secret in (b"GPSLatitude", b"TEST-ONLY-XMP", b"TEST-ONLY-COMMENT", b"TEST-ONLY-TAIL"):
            self.assertNotIn(secret, body)
        # 首頁一載入就有縮圖（不需要 JavaScript）。
        page = self.http.get("/").get_data(as_text=True)
        self.assertIn(f'src="/api/live/thumbnail?v={version}"', page)
        self.assertIn('<span id="live-card-dot" hidden>●</span>', page)

    def test_new_upload_gets_new_version_and_old_urls_stop_working(self):
        _, host, stream_id = self.start()
        first = self.upload(host, stream_id)["version"]
        second = self.upload(host, stream_id, jpeg(320, 180))["version"]
        self.assertNotEqual(first, second)
        self.assertEqual(self.picture(first).status_code, 404)
        self.assertEqual(self.picture(second).status_code, 200)
        for query in ("", "?v=", "?v=x", f"?v={second}x", f"?v={second}&v=other"):
            with self.subTest(query=query):
                response = self.http.get(f"/api/live/thumbnail{query}")
                self.assertEqual(response.status_code, 200 if query.endswith("&v=other") else 404)
                self.assertEqual(response.headers["Cache-Control"], "no-store")

    def test_only_current_host_connection_can_upload(self):
        viewer = self.connect()
        other = self.connect(login_user(self.app, username="另一個帳號"))
        self.assertEqual(self.upload(other, "none")["code"], "HOST_REQUIRED", "沒開播時沒有人能上傳")
        host_http, host, stream_id = self.start()
        for client in (viewer, other, self.connect(host_http)):
            with self.subTest(client=client):
                self.assertEqual(self.upload(client, stream_id)["code"], "HOST_REQUIRED")
        self.assertEqual(self.upload(host, "old-stream")["code"], "HOST_REQUIRED")
        self.assertIsNone(self.room.thumbnail)
        self.assertTrue(self.upload(host, stream_id)["ok"])

    def test_invalid_payloads_and_images_are_rejected_without_change(self):
        _, host, stream_id = self.start()
        version = self.upload(host, stream_id)["version"]
        for data in (None, "x", {"image": jpeg()}, {"stream_id": 5, "image": jpeg()}, {"stream_id": "", "image": jpeg()}):
            with self.subTest(data=repr(data)[:40]):
                self.assertEqual(self.send(host, "broadcast:thumbnail", data)["code"], "INVALID_INPUT")
        for image in ("\xff\xd8 not bytes", [255, 216], b"\x89PNG\r\n\x1a\n", jpeg()[:-2], jpeg(2000, 100),
                      jpeg(metadata=(segment(0xE1, b"x" * 65000),) * 5)):
            with self.subTest(image=repr(image)[:40]):
                result = self.upload(host, stream_id, image)
                self.assertEqual(result["code"], "INVALID_IMAGE", result)
                self.assertTrue(result["error"])
        self.assertEqual(self.live()["thumbnail"], version, "被拒絕時縮圖不變")

    def test_uploads_are_rate_limited_per_login_after_host_check(self):
        other = self.connect(login_user(self.app, username="另一個帳號"))
        _, host, stream_id = self.start()
        for _ in range(15):
            self.assertEqual(self.upload(other, stream_id)["code"], "HOST_REQUIRED")
        for _ in range(THUMBNAIL_LIMIT):
            self.assertTrue(self.upload(host, stream_id)["ok"])
        blocked = self.upload(host, stream_id)
        self.assertEqual(blocked["code"], "RATE_LIMITED")
        self.assertIn(str(THUMBNAIL_LIMIT), blocked["error"])
        version = self.live()["thumbnail"]
        self.now[0] += THUMBNAIL_WINDOW_SECONDS
        self.assertNotEqual(self.upload(host, stream_id)["version"], version)

    def test_thumbnail_is_cleared_on_stop_disconnect_and_logout(self):
        for ending in ("stop", "disconnect", "logout"):
            with self.subTest(ending=ending):
                http, host, stream_id = self.start(f"主播_{ending}")
                version = self.upload(host, stream_id)["version"]
                if ending == "stop":
                    self.stop(host, stream_id)
                elif ending == "disconnect":
                    host.disconnect(namespace=NS)
                else:
                    http.post("/logout", data={"csrf_token": csrf_from(http, "/logout")})
                self.assertIsNone(self.room.thumbnail, "記憶體已釋放")
                self.assertEqual(self.picture(version).status_code, 404)
                self.assertEqual(self.live(), {"live": False})
                self.assertNotIn("live-card-thumb\" class=\"live-card-thumb\" alt=\"\" src", self.http.get("/").get_data(as_text=True))
        # 下一場從沒有縮圖開始。
        _, host, stream_id = self.start("主播_下一場")
        self.assertIsNone(self.live()["thumbnail"])

    def room_lock_free(self):
        """從另一條執行緒試著取得 room.lock（RLock 在同一條執行緒一定拿得到）；拿得到才代表沒有人持鎖。"""
        acquired = []

        def other_thread():
            got = self.room.lock.acquire(timeout=1)
            if got:
                self.room.lock.release()
            acquired.append(got)

        thread = threading.Thread(target=other_thread)
        thread.start()
        thread.join(3)
        return bool(acquired and acquired[0])

    def test_thumbnail_check_runs_outside_room_lock_and_never_touches_database(self):
        before = self.schema()
        _, host, stream_id = self.start()
        observed = []
        original = thumbnail_module.clean_jpeg

        def probe(data):
            observed.append(self.room_lock_free())
            return original(data)

        with patch.object(thumbnail_module, "clean_jpeg", side_effect=probe):
            self.assertTrue(self.upload(host, stream_id)["ok"])
        self.assertEqual(observed, [True], "JPEG 檢查時沒有持有 room.lock")
        self.assertEqual(self.schema(), before)


if __name__ == "__main__":
    unittest.main()
