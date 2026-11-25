"""UI 改版（#42）：只檢查頁面的 id 與 class 存在，不檢查文字與樣式數值。"""

import re
import tempfile
import unittest
from pathlib import Path

from app import create_app
from tests.helpers import login_user


# 改版前觀看頁就有的 id：JavaScript 與其他測試依賴，改版面時一個都不能少。
WATCH_IDS = (
    "watch-page", "watch-heading", "remote-video", "danmaku-layer", "caption-layer", "reaction-layer", "gift-layer",
    "tts-unlock", "host-avatar", "streamer-heading", "screen-badge", "stream-host", "stream-uptime", "viewer-count",
    "chat-heading", "danmaku-toggle", "caption-toggle", "tts-toggle", "gift-fx-toggle", "theater-toggle",
    "playback-heading", "media-state", "play-media", "retry-watch", "quality-select", "quality-note", "watch-status",
    "watch-error", "reaction-heart", "reaction-laugh", "reaction-clap", "reaction-wow", "gift-heading", "gift-balance",
    "daily-claim", "gift-message", "gift-message-count", "gift-bar", "gift-hint", "gift-error", "gift-board-heading",
    "gift-leaderboard", "gift-leaderboard-empty", "latency-card", "latency-heading", "latency-status",
    "latency-summary", "latency-results", "latency-error", "watch-stats", "stat-latency", "stat-resolution",
    "stat-fps", "stat-bitrate", "stat-route", "stat-buffer-target",
)
NEW_WATCH_IDS = ("watch-player", "stage-viewers", "quality-menu", "gift-panel", "live-sidebar", "sidebar-toggle")
WATCH_CLASSES = (
    "app-shell", "live-sidebar", "sidebar-section", "sidebar-list", "sidebar-empty", "player-bar", "quality-gear",
    "quality-panel", "stage-live", "stage-idle", "stage-play", "avatar-ring", "stream-actions", "details-top",
    "chat-points", "conversation",
)
# 首頁：home.js、app.js 依賴的 id（直播卡片與服務狀態）。
HOME_IDS = (
    "home-heading", "live-card", "live-card-preview", "live-card-thumb", "live-card-dot", "live-card-badge",
    "live-card-heading", "live-card-meta", "live-card-host", "live-card-viewers", "live-card-uptime",
    "live-card-summary", "service-status", "live-sidebar", "sidebar-toggle",
)
HOME_CLASSES = ("app-shell", "live-sidebar", "home-intro", "home-featured", "live-card-body", "live-card-cta",
                "home-features", "feature-grid", "home-footer")
NAV_CLASSES = ("account-nav", "brand-mark", "nav-links", "nav-account")


def ids(page):
    return re.findall(r'\sid="([^"]+)"', page)


def classes(page):
    return {name for value in re.findall(r'\sclass="([^"]*)"', page) for name in value.split()}


class WatchPageStructureTests(unittest.TestCase):
    """單房間（Demo 使用的模式）：訪客與登入者都要有完整的版面。"""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "ui-refresh-test-only-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "ui.sqlite3"), "MULTIROOM_ENABLED": False,
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None,
        })
        self.pages = {
            "guest": self.app.test_client().get("/watch").get_data(as_text=True),
            "user": login_user(self.app, username="觀眾甲").get("/watch").get_data(as_text=True),
        }

    def test_existing_ids_are_kept_and_unique(self):
        for role, page in self.pages.items():
            found = ids(page)
            for name in WATCH_IDS:
                with self.subTest(role=role, id=name):
                    self.assertEqual(found.count(name), 1)

    def test_new_layout_ids_and_classes_exist(self):
        for role, page in self.pages.items():
            found, names = ids(page), classes(page)
            for name in NEW_WATCH_IDS:
                with self.subTest(role=role, id=name):
                    self.assertEqual(found.count(name), 1)
            for name in WATCH_CLASSES + NAV_CLASSES:
                with self.subTest(role=role, css_class=name):
                    self.assertIn(name, names)

    def test_no_id_is_repeated_on_the_page(self):
        for role, page in self.pages.items():
            with self.subTest(role=role):
                found = ids(page)
                self.assertEqual(sorted(found), sorted(set(found)))

    def test_single_room_navigation_has_no_channel_search(self):
        for role, page in self.pages.items():
            with self.subTest(role=role):
                self.assertNotIn("nav-search", classes(page))
                self.assertIn("theme-toggle", ids(page))

    def test_account_menu_only_for_signed_in_users(self):
        self.assertIn("account-menu", classes(self.pages["user"]))
        self.assertIn("nav-golive", classes(self.pages["user"]))
        self.assertNotIn("account-menu", classes(self.pages["guest"]))


class HomePageStructureTests(unittest.TestCase):
    """單房間首頁：訪客與登入者都有左側欄、精選直播與功能介紹。"""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "ui-refresh-home-test-only-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "home.sqlite3"), "MULTIROOM_ENABLED": False,
        })
        self.pages = {
            "guest": self.app.test_client().get("/").get_data(as_text=True),
            "user": login_user(self.app, username="觀眾甲").get("/").get_data(as_text=True),
        }

    def test_ids_and_classes_exist_once(self):
        for role, page in self.pages.items():
            found, names = ids(page), classes(page)
            self.assertEqual(sorted(found), sorted(set(found)))
            for name in HOME_IDS:
                with self.subTest(role=role, id=name):
                    self.assertEqual(found.count(name), 1)
            for name in HOME_CLASSES + NAV_CLASSES:
                with self.subTest(role=role, css_class=name):
                    self.assertIn(name, names)


if __name__ == "__main__":
    unittest.main()
