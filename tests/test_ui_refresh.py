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
# 首頁：home.js 依賴的 id（直播卡片）。首頁整理（PREMIUM-PLAYER.md）拿掉了頁尾的服務狀態（service-status 與只為它存在的
# app.js）與「平台功能」（home-features、feature-grid），頁尾（home-footer）沒有內容了一起移除；/health 路由不變。
HOME_IDS = (
    "home-heading", "live-card", "live-card-preview", "live-card-thumb", "live-card-dot", "live-card-badge",
    "live-card-heading", "live-card-meta", "live-card-host", "live-card-viewers", "live-card-uptime",
    "live-card-summary", "live-sidebar", "sidebar-toggle",
)
HOME_CLASSES = ("app-shell", "live-sidebar", "home-intro", "home-featured", "live-card-body", "live-card-cta")
REMOVED_HOME_PARTS = ('id="service-status"', "home-features", "feature-grid", "home-footer", "js/app.js")
# 改版前主播後台就有的 id：broadcast.js、captions.js、chat.js、interactions.js 依賴（多房間才有的頻道設定除外）。
STUDIO_IDS = (
    "preview-heading", "danmaku-toggle", "tts-toggle", "gift-fx-toggle", "local-video", "screen-video", "filter-canvas",
    "danmaku-layer", "reaction-layer", "gift-layer", "tts-unlock", "stream-title", "stream-title-count", "update-title",
    "stream-title-status", "start-broadcast", "stop-broadcast", "toggle-camera", "toggle-mic", "latency-test",
    "latency-test-status", "broadcast-error", "effects-heading", "toggle-screen", "screen-pip", "screen-audio",
    "screen-note", "filter-bar", "filter-note", "music-file", "music-name", "music-toggle", "music-volume",
    "music-volume-value", "mic-volume", "mic-volume-value", "music-monitor", "music-note", "effects-error",
    "thumbnail-heading", "thumbnail-preview", "thumbnail-empty", "thumbnail-auto", "thumbnail-fix", "thumbnail-upload",
    "thumbnail-file", "thumbnail-note", "thumbnail-status", "caption-panel", "caption-heading", "caption-start",
    "caption-lang", "caption-clear", "caption-status", "caption-preview", "quality-heading", "broadcast-quality",
    "host-chat", "host-chat-heading", "superchat-heading", "superchat-stage", "superchat-empty", "superchat-queue",
    "broadcast-audience", "broadcast-viewers", "status-heading", "studio-uptime", "broadcast-status",
    "gift-board-heading", "gift-leaderboard", "gift-leaderboard-empty", "guidance-heading", "poll-panel", "messages",
    "chat-form",
)
STUDIO_CLASSES = ("studio-page", "studio-stats", "studio-layout", "studio-main", "studio-tools", "studio-group",
                  "studio-group-body", "studio-slot", "studio-cards", "studio-side", "video-stage", "conversation")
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

    def test_player_bar_controls_have_names_and_tooltips(self):
        # 手機只顯示圖示：每個控制都要有名稱（aria-label）與滑鼠提示（title）。
        for role, page in self.pages.items():
            bar = page.split('class="player-bar"', 1)[1].split("</section>", 1)[0]
            controls = re.findall(r"<(?:button|summary)\b[^>]*>", bar)
            # 原本 6 個，加上即時通知的「提示音」（#104）與播放器全螢幕（#106）兩個按鈕；
            # 第 9 個是連麥同台版面（#116）的「同台」按鈕（cohost-layout-toggle，連麥開著時才有）。
            # 第 10、11 個是自訂控制列取代原生控制後新增的「播放／暫停」與「靜音」（PREMIUM-PLAYER.md）；
            # 「語音」「提示音」搬進齒輪選單，仍在控制列裡，所以數量不變。
            self.assertEqual(len(controls), 11)
            for control in controls:
                with self.subTest(role=role, control=control):
                    self.assertRegex(control, r'\saria-label="[^"]+"')
                    self.assertRegex(control, r'\stitle="[^"]+"')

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
            for removed in REMOVED_HOME_PARTS:
                with self.subTest(role=role, removed=removed):
                    self.assertNotIn(removed, page)


class StudioPageStructureTests(unittest.TestCase):
    """單房間主播後台：左欄功能分區、中間預覽、右欄聊天室管理。"""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "ui-refresh-studio-test-only-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "studio.sqlite3"), "MULTIROOM_ENABLED": False,
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None,
        })
        self.page = login_user(self.app, username="主播甲").get("/broadcast").get_data(as_text=True)

    def test_existing_ids_are_kept_and_unique(self):
        found = ids(self.page)
        self.assertEqual(sorted(found), sorted(set(found)))
        for name in STUDIO_IDS:
            with self.subTest(id=name):
                self.assertEqual(found.count(name), 1)

    def test_layout_classes_exist(self):
        names = classes(self.page)
        for name in STUDIO_CLASSES + NAV_CLASSES:
            with self.subTest(css_class=name):
                self.assertIn(name, names)

    def test_navigation_does_not_repeat_the_start_button(self):
        self.assertNotIn("nav-golive", classes(self.page))
        self.assertIn("account-menu", classes(self.page))
        self.assertEqual(ids(self.page).count("start-broadcast"), 1)

    def test_performance_mode_slot_has_its_controls(self):
        # 演出模式（#39）在改版時預留的位置上：開關、回音消除、狀態與錯誤訊息。
        slot = self.page.split('data-slot="performance-mode"', 1)[1].split("</details>", 1)[0]
        for name in ("performance-toggle", "performance-echo", "performance-status", "performance-bitrate", "performance-error"):
            with self.subTest(id=name):
                self.assertEqual(ids(slot).count(name), 1)


if __name__ == "__main__":
    unittest.main()
