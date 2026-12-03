"""UI 第二輪（#78）：主播後台左欄與分頁、觀看頁卡片順序、圖示、登入頁兩欄、圖表高度。只檢查頁面結構與樣式檔，不檢查外觀數值。"""

import re
import tempfile
import unittest
from pathlib import Path

from app import create_app
from tests.helpers import login_user
from tests.test_ui_refresh import STUDIO_IDS, WATCH_IDS, ids

BASE_DIR = Path(__file__).resolve().parent.parent
# 三欄儀表板（#112，STUDIO-DASHBOARD.md）的左欄順序：畫面來源 → 麥克風與鏡頭 → 濾鏡 → AR 禮物與禮物特效 → 背景音樂與演出模式 → 其他設定。
# 應援棒人海（#114）的總開關在「AR 禮物、禮物特效」之後。
STUDIO_ORDER = ["screen", "av", "filters", "effects", "crowd", "music", "performance", "cohost", "songs", "poll",
                "thumbnail", "info", "latency", "lyrics", "captions"]
# 小標不是 data-chip 的分區：演出模式沿用 performance.js 的開／關，點歌清單沿用 songs.js 寫入的等待數量。
OWN_STATE = {"performance": "performance-state", "songs": "song-queue-count"}
TABS = {
    # 點歌清單（song-queue）在 #112 移到左欄「點歌清單」，見 test_song_queue_moved_to_the_left_column。
    "interact": ["superchat-heading", "gift-board-heading"],
    "audience": ["audience", "dashboard"],
    "quality": ["quality-heading", "broadcast-quality"],
    "tips": ["guidance-heading"],
}
# emoji 只留在禮物和表情反應（以及聊天室的表情選單按鈕）。
EMOJI = re.compile("[\U0001F300-\U0001FAFF☀-➿⭐⭕▶⏰-⏿]")
EMOJI_ALLOWED = ("reaction-button", "gift-jump", "emoji-toggle")


def read(path):
    return (BASE_DIR / path).read_text(encoding="utf-8")


def app_for(directory, **extra):
    return create_app({
        "TESTING": True, "SECRET_KEY": "ui-round2-test-only-key", "DATABASE_BACKEND": "sqlite",
        "SQLITE_PATH": str(Path(directory) / "ui2.sqlite3"), "MULTIROOM_ENABLED": False,
        "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None, **extra,
    })


def emoji_outside_allowed(page):
    """回傳不在禮物、表情反應或表情選單元素裡的 emoji（以所在的那一行判斷）。"""
    body = page.split("<body", 1)[1]
    return [line.strip()[:80] for line in body.splitlines()
            if EMOJI.search(line) and not any(name in line for name in EMOJI_ALLOWED)]


class StudioLayoutTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = app_for(directory.name)
        self.page = login_user(self.app, username="主播甲").get("/broadcast").get_data(as_text=True)
        start = self.page.index('<section class="studio-tools')
        self.tools = self.page[start:self.page.index('<div class="studio-cards">', start)]

    def test_left_column_order_and_all_collapsed(self):
        self.assertEqual(re.findall(r'<details[^>]*data-group="([\w-]+)"', self.tools), STUDIO_ORDER)
        for tag in re.findall(r"<details\b[^>]*>", self.tools):
            with self.subTest(tag=tag):
                self.assertNotRegex(tag, r"\sopen\b", "預設全部收合（展開狀態由 studio-layout.js 依記憶恢復）")

    def test_every_group_has_a_status_chip(self):
        chips = re.findall(r'data-chip="([\w-]+)"', self.tools)
        self.assertEqual(chips, [name for name in STUDIO_ORDER if name not in OWN_STATE])
        self.assertIn('id="performance-state"', self.tools, "演出模式沿用原本的開／關小標")
        for group, state in OWN_STATE.items():
            with self.subTest(group=group):
                summary = self.tools.split(f'data-group="{group}"', 1)[1].split("</summary>", 1)[0]
                self.assertIn(f'id="{state}"', summary, "小標在分區標題列")
        for chip in re.findall(r"<span[^>]*data-chip=[^>]*>", self.tools):
            self.assertIn(" hidden", chip, "沒在用時不顯示")

    def test_song_queue_moved_to_the_left_column(self):
        # #112：點歌清單從「互動」分頁搬到左欄（節點本身，id 不變），等待數量是分區標題旁的小標。
        group = self.tools.split('data-group="songs"', 1)[1].split("</details>", 1)[0]
        for name in ("song-queue", "song-queue-heading", "song-queue-count", "song-queue-now", "song-finish",
                     "song-skip-current", "song-queue-list", "song-queue-empty", "song-queue-status"):
            with self.subTest(id=name):
                self.assertIn(f'id="{name}"', group)
                self.assertEqual(ids(self.page).count(name), 1)

    def test_all_ids_are_kept_and_unique(self):
        found = ids(self.page)
        self.assertEqual(sorted(found), sorted(set(found)))
        for name in STUDIO_IDS:
            with self.subTest(id=name):
                self.assertEqual(found.count(name), 1)

    def test_cards_are_split_into_tabs_without_removing_elements(self):
        tablist = self.page.split('class="studio-tabs" role="tablist"', 1)[1].split("</div>", 1)[0]
        self.assertEqual(re.findall(r'data-tab="(\w+)"', tablist), list(TABS))
        self.assertEqual(re.findall(r'aria-selected="(\w+)"', tablist), ["true", "false", "false", "false"])
        # 觀眾（連麥申請）有提示點；點歌清單在 #112 移到左欄，新的點歌改在右欄活動紀錄，「互動」不再有提示點。
        self.assertEqual(re.findall(r'class="tab-dot" data-dot="(\w+)"', tablist), ["audience"])
        for key, members in TABS.items():
            with self.subTest(tab=key):
                opening = re.search(rf'<div id="studio-panel-{key}" class="studio-tab-panel" role="tabpanel"[^>]*>', self.page)
                self.assertIsNotNone(opening)
                self.assertEqual(" hidden" in opening.group(0), key != "interact", "預設顯示「互動」")
                start = opening.end()
                following = [self.page.find(f'id="studio-panel-{other}"', start) for other in TABS if other != key]
                end = min([index for index in following if index > 0] or [self.page.index("</aside>", start)])
                for member in members:
                    self.assertIn(f'id="{member}"', self.page[start:end])
        self.assertLess(self.page.index('id="stream-summary"'), self.page.index('class="studio-tabs"'), "本場摘要在分頁上方")

    def test_layout_script_is_loaded(self):
        self.assertIn("js/studio-layout.js", self.page)

    def test_left_column_scrolls_with_the_page(self):
        css = read("static/css/studio.css")
        rule = re.search(r"\n\.studio-tools \{([^}]*)\}", css).group(1)
        self.assertNotIn("overflow", rule)
        self.assertNotIn("max-height", rule)
        self.assertNotRegex(css, r"\.studio-tools,\s*\.studio-side \{[^}]*sticky", "只有聊天室固定在視窗內")

    def test_no_emoji_in_section_headings(self):
        self.assertEqual(emoji_outside_allowed(self.page), [])
        self.assertIn('class="section-icon"', self.page)

    def test_dashboard_chart_is_shorter(self):
        self.assertIn('id="dashboard-chart" class="dashboard-chart" viewBox="0 0 600 108"', self.page)
        self.assertIn("height: 108,", read("static/js/connection-dashboard.js"))


class WatchLayoutTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = app_for(directory.name)
        self.pages = {
            "guest": self.app.test_client().get("/watch").get_data(as_text=True),
            "user": login_user(self.app, username="觀眾甲").get("/watch").get_data(as_text=True),
        }

    def test_request_button_is_next_to_gift_in_the_info_bar(self):
        for role, page in self.pages.items():
            with self.subTest(role=role):
                actions = page.split('<div class="stream-actions">', 1)[1].split("</section>", 1)[0]
                self.assertLess(actions.index('class="button gift-jump"'), actions.index('id="cohost-request"'))
                self.assertIn('id="cohost-login"', actions)
                card = page.split('id="cohost-guest"', 1)[1].split("</section>", 1)[0]
                self.assertNotIn("cohost-request", card)

    def test_card_order(self):
        # 質感播放器（PREMIUM-PLAYER.md）：「播放狀態」卡片拿掉（狀態與重新連線在影片中央），
        # 「實測延遲」與「連線數據」搬進播放器的「詳細統計資料」面板；影片下方其餘卡片的順序不變。
        markers = ['class="interact-card card"', 'id="song-panel"', 'id="poll-panel"', 'id="gift-board-heading"']
        for role, page in self.pages.items():
            details = page.split('<div class="watch-details">', 1)[1]
            positions = [details.index(marker) for marker in markers]
            with self.subTest(role=role):
                self.assertEqual(positions, sorted(positions))
                self.assertLess(details.index('id="cohost-guest"'), positions[0], "連麥卡片（只在連麥時顯示）在最前面")
                player = page.split('id="watch-player"', 1)[1].split('class="player-bar"', 1)[0]
                self.assertIn('id="playback-heading"', player)
                panel = player.split('id="stats-panel"', 1)[1]
                self.assertLess(panel.index('id="latency-card"'), panel.index('id="watch-stats"'))
                for moved in ('id="playback-heading"', 'id="latency-card"', 'id="watch-stats"'):
                    self.assertNotIn(moved, details)

    def test_stats_collapsed_and_latency_help_folded(self):
        for role, page in self.pages.items():
            with self.subTest(role=role):
                self.assertRegex(page, r'<details id="watch-stats" class="media-stats card">')
                latency = page.split('id="latency-card"', 1)[1].split("</section>", 1)[0]
                help_block = latency.split('<details class="latency-help">', 1)[1].split("</details>", 1)[0]
                self.assertIn("<summary>這是什麼？</summary>", help_block)
                self.assertIn("不含鏡頭感光", help_block)
                self.assertNotIn("不含鏡頭感光", latency.split('<details class="latency-help">', 1)[0])

    def test_ids_kept_and_no_emoji_outside_gifts_and_reactions(self):
        for role, page in self.pages.items():
            with self.subTest(role=role):
                found = ids(page)
                self.assertEqual(sorted(found), sorted(set(found)))
                for name in WATCH_IDS:
                    self.assertEqual(found.count(name), 1, name)
                self.assertEqual(emoji_outside_allowed(page), [])


class HomeAndAuthTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = app_for(directory.name)

    def test_home_uses_line_icons(self):
        page = self.app.test_client().get("/").get_data(as_text=True)
        self.assertEqual(emoji_outside_allowed(page), [])
        # 首頁整理（PREMIUM-PLAYER.md）後「平台功能」三張卡片拿掉了：改檢查留下來的區塊標題（精選直播、瀏覽分類）都是線條圖示。
        titles = re.findall(r'<h2[^>]*class="home-section-title"[^>]*>(.*?)</h2>', page, re.S)
        self.assertEqual(len(titles), 2)
        for title in titles:
            self.assertIn('class="section-icon"', title)

    def test_home_default_title_uses_host_name(self):
        room = self.app.extensions["webrtc_room"]
        room.broadcaster_id, room.stream_id = "dummy-host-sid", "dummy-stream-id"
        room.host_name = "<b>主播乙</b>"
        page = self.app.test_client().get("/").get_data(as_text=True)
        self.assertIn("&lt;b&gt;主播乙&lt;/b&gt; 的直播", page, "跳脫後顯示")

    def test_login_and_register_have_brand_column_and_password_toggles(self):
        for path, fields in (("/login", ["password"]), ("/register", ["password", "password-confirm"])):
            page = self.app.test_client().get(path).get_data(as_text=True)
            with self.subTest(path=path):
                self.assertIn('class="auth-page auth-split"', page)
                brand = page.split('class="auth-brand"', 1)[1].split("</section>", 1)[0]
                self.assertIn("StreamTogether", brand)
                self.assertEqual(brand.count("<li>"), 3)
                for word in ("低延遲", "即時互動", "表情與禮物"):
                    self.assertIn(word, brand)
                self.assertLess(page.index('class="auth-brand"'), page.index('class="auth-card"'), "品牌區在表單左邊（前面）")
                toggles = re.findall(r'<button class="secondary-button password-toggle" type="button" aria-controls="([\w-]+)" aria-pressed="false" hidden>', page)
                self.assertEqual(toggles, fields)
                self.assertIn("js/auth-ui.js", page)
                self.assertEqual(emoji_outside_allowed(page), [])

    def test_auth_layout_collapses_on_narrow_screens(self):
        css = read("static/css/auth.css")
        self.assertRegex(css, r"\.auth-page\.auth-split \{[^}]*grid-template-columns: minmax\(0, 1fr\) minmax\(0, 26rem\)")
        narrow = css.split("@media (max-width: 52rem)", 1)[1]
        self.assertRegex(narrow, r"\.auth-features \{\s*display: none;")
        self.assertRegex(css, r"\.password-field \.password-toggle \{[^}]*min-height: 2\.75rem")

    def test_release_package_includes_new_files(self):
        package = read("deploy/package_release.py")
        for name in ("static/js/studio-layout.js", "static/js/auth-ui.js", "templates/_icons.html", "templates/_auth_brand.html"):
            self.assertIn(f'"{name}"', package)


if __name__ == "__main__":
    unittest.main()
