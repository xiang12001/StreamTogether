"""分享直播 QR code（SHARE-QR.md）：頁面上新元素的 id、觀看路徑、函式庫的 SRI 與發布清單。

頁面結構只檢查新元素的 id 存在（而且只出現一次），不檢查版面與文字。只使用暫存 SQLite。
"""

import base64
import hashlib
from pathlib import Path
import re
import tempfile
import unittest

from app import create_app
import channel_migration
import channel_page_migration
from deploy import package_release
import room_migration
from tests.helpers import login_user


BASE_DIR = Path(__file__).resolve().parent.parent
SHARE_IDS = (
    "share-open", "share-dialog", "share-panel", "share-title", "share-close", "share-channel", "share-local-warning",
    "share-qr", "share-url", "share-copy", "share-fullscreen-open", "share-download", "share-status",
    "share-fullscreen", "share-fullscreen-warning", "share-fullscreen-qr", "share-fullscreen-url",
    "share-fullscreen-hint", "share-fullscreen-close",
)
ASSETS = ("templates/_share.html", "static/js/share-qr.js", "static/css/share-qr.css", "static/js/vendor/qrcode.js")


def ids(page):
    return re.findall(r'\sid="([^"]+)"', page)


def config(path, **extra):
    return {"TESTING": True, "SECRET_KEY": "share-qr-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(path), "MULTIROOM_ENABLED": False, "DEFAULT_CHANNEL_SLUG": None,
            "WEBRTC_STUN_URLS": "", "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None, **extra}


class ShareTestCase(unittest.TestCase):
    def assert_share_ids(self, page, label):
        found = ids(page)
        for name in SHARE_IDS:
            with self.subTest(page=label, id=name):
                self.assertEqual(found.count(name), 1)


class SingleRoomShareTests(ShareTestCase):
    """單房間（Demo 使用的模式）：觀看頁與主播後台。"""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app(config(Path(directory.name) / "share.sqlite3"))
        self.pages = {
            "watch-guest": self.app.test_client().get("/watch").get_data(as_text=True),
            "watch-user": login_user(self.app, username="分享觀眾").get("/watch").get_data(as_text=True),
            "broadcast": login_user(self.app, username="分享主播").get("/broadcast").get_data(as_text=True),
        }

    def test_new_ids_exist_once(self):
        for label, page in self.pages.items():
            self.assert_share_ids(page, label)

    def test_watch_path_is_plain_watch(self):
        for label, page in self.pages.items():
            with self.subTest(page=label):
                self.assertIn('data-share-path="/watch"', page)


class MultiroomShareTests(ShareTestCase):
    """多房間：頻道頁啟用時用頻道固定網址；只有 PR18 房間、沒有頻道頁時不顯示分享。"""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.folder = Path(directory.name)
        self.path = self.folder / "rooms.sqlite3"
        create_app(config(self.path))

    def migrate(self, *migrations):
        for index, migration in enumerate(migrations):
            migration.apply(self.path, plan=migration.check(self.path)["plan"],
                            backup=self.folder / f"before-{index}.sqlite3")

    def test_channel_page_watch_and_studio_share_the_fixed_channel_path(self):
        self.migrate(channel_migration, room_migration, channel_page_migration)
        app = create_app(config(self.path, MULTIROOM_ENABLED=True))
        self.assertTrue(app.config["CHANNEL_PAGES_ENABLED"])
        host = login_user(app, "ShareHost")
        slug = host.get("/api/channel/me").get_json()["slug"]
        responses = {
            "channel": app.test_client().get("/channels/" + slug),
            "watch": app.test_client().get("/watch?channel=" + slug),
            "broadcast": host.get("/broadcast?channel=" + slug),
        }
        for label, response in responses.items():
            page = response.get_data(as_text=True)
            self.assertEqual(response.status_code, 200, label)
            self.assert_share_ids(page, label)
            with self.subTest(page=label):
                self.assertIn(f'data-share-path="/channels/{slug}"', page)

    def test_rooms_without_channel_pages_do_not_offer_share(self):
        self.migrate(channel_migration, room_migration)
        app = create_app(config(self.path, MULTIROOM_ENABLED=True))
        self.assertFalse(app.config["CHANNEL_PAGES_ENABLED"])
        host = login_user(app, "ShareHost")
        slug = host.get("/api/channel/me").get_json()["slug"]
        for label, response in (("watch", app.test_client().get("/watch?channel=" + slug)),
                                ("broadcast", host.get("/broadcast?channel=" + slug))):
            page = response.get_data(as_text=True)
            self.assertEqual(response.status_code, 200, label)
            with self.subTest(page=label):
                # 這個狀態只有 /watch?channel= 這種帶查詢參數的網址，不符合「只放路徑」，所以不顯示分享。
                self.assertNotIn('id="share-open"', page)
                self.assertNotIn('id="share-dialog"', page)


class ShareLibraryAndReleaseTests(unittest.TestCase):
    def test_pages_load_the_vendored_library_with_matching_integrity(self):
        library = (BASE_DIR / "static/js/vendor/qrcode.js").read_bytes()
        digest = base64.b64encode(hashlib.sha384(library).digest()).decode("ascii")
        for template in ("watch.html", "broadcast.html"):
            head = (BASE_DIR / "templates" / template).read_text(encoding="utf-8").split("</head>", 1)[0]
            with self.subTest(template=template):
                self.assertIn(f'integrity="sha384-{digest}"', head)
                self.assertLess(head.index("js/vendor/qrcode.js"), head.index("js/share-qr.js"),
                                "函式庫要比 share-qr.js 先載入")

    def test_release_lists_include_new_files(self):
        for name in ASSETS:
            with self.subTest(asset=name):
                self.assertIn(name, package_release.PRODUCTION_ASSET_FILES)
        self.assertIn("SHARE-QR.md", package_release.ROOT_FILES)
        self.assertNotIn("SHARE-QR.md", package_release.PRODUCTION_ROOT_FILES, "正式封裝不帶開發文件")


if __name__ == "__main__":
    unittest.main()
