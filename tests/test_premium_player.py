"""質感播放器（PREMIUM-PLAYER.md）：觀看頁的自訂控制列、齒輪選單、觀看頁整理與打包清單。"""

import re
import tempfile
import unittest
from pathlib import Path

from app import create_app
from tests.helpers import login_user

BASE_DIR = Path(__file__).resolve().parent.parent


def read(path):
    return (BASE_DIR / path).read_text(encoding="utf-8")


class PremiumPlayerPageTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "premium-player-test-only-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "premium-player.sqlite3"),
        })
        self.pages = {
            "guest": self.app.test_client().get("/watch").get_data(as_text=True),
            "user": login_user(self.app, username="premium_viewer").get("/watch").get_data(as_text=True),
        }

    def bar(self, page):
        return page.split('class="player-bar"', 1)[1].split("</section>", 1)[0]

    def test_scripts_and_styles_load_once_in_order(self):
        for role, page in self.pages.items():
            with self.subTest(role=role):
                head = page.split("</head>", 1)[0]
                self.assertEqual(head.count("js/player-controls.js"), 1)
                self.assertEqual(head.count("css/premium-player.css"), 1)
                # 在 watch-ui.js（淡出與名稱同步）之後；樣式在 watch-layout.css、crowd-lightsticks.css 之後、premium.css 之前。
                self.assertLess(head.index("js/watch-ui.js"), head.index("js/player-controls.js"))
                for before in ("css/watch.css", "css/watch-layout.css", "css/crowd-lightsticks.css"):
                    self.assertLess(head.index(before), head.index("css/premium-player.css"))
                self.assertLess(head.index("css/premium-player.css"), head.index("css/premium.css"))

    def test_native_controls_stay_until_the_script_takes_over(self):
        # 沒有 JavaScript 時仍有原生控制；player-controls.js 載入後才關掉（tests/test_premium_player_client.mjs）。
        video = re.search(r'<video id="remote-video"[^>]*>', self.pages["guest"]).group(0)
        self.assertIn(" controls", video)
        source = read("static/js/player-controls.js")
        self.assertIn("video.controls = false;", source)

    def test_control_bar_layout(self):
        for role, page in self.pages.items():
            with self.subTest(role=role):
                bar = self.bar(page)
                start = bar.split('class="player-bar-group player-bar-start"', 1)[1].split('class="player-bar-group player-bar-end"', 1)[0]
                end = bar.split('class="player-bar-group player-bar-end"', 1)[1]
                # 左：播放／暫停、靜音＋音量、直播中與已直播時間。
                order = [start.index(marker) for marker in
                         ('id="play-toggle"', 'id="mute-toggle"', 'id="volume-slider"', 'class="player-live"')]
                self.assertEqual(order, sorted(order))
                self.assertIn('<span id="player-uptime" class="player-uptime">', start)
                # 右：彈幕、字幕、禮物特效、同台、齒輪、劇場模式、全螢幕。
                order = [end.index(marker) for marker in
                         ('id="danmaku-toggle"', 'id="caption-toggle"', 'id="gift-fx-toggle"', 'id="cohost-layout-toggle"',
                          'id="quality-menu"', 'id="theater-toggle"', 'id="fullscreen-toggle"')]
                self.assertEqual(order, sorted(order))
                # 同台只在有來賓上台時出現（cohost-layout.js 決定），預設隱藏。
                self.assertRegex(end, r'<button id="cohost-layout-toggle"[^>]* hidden>')

    def test_icon_buttons_keep_their_text_as_hidden_labels(self):
        page = self.pages["user"]
        bar = self.bar(page)
        for name, label in (("danmaku-toggle", "彈幕：開"), ("caption-toggle", "字幕：開"), ("gift-fx-toggle", "禮物特效：開"),
                            ("theater-toggle", "劇場模式：關"), ("fullscreen-toggle", "全螢幕"), ("play-toggle", "播放"),
                            ("mute-toggle", "靜音"), ("tts-toggle", "語音：開"), ("notify-sound", "提示音：關")):
            with self.subTest(button=name):
                button = bar.split(f'<button id="{name}"', 1)[1].split("</button>", 1)[0]
                self.assertIn(f'<span class="control-label visually-hidden">{label}</span>', button)
                self.assertRegex(button, r'aria-label="[^"]+"')
                self.assertRegex(button, r'title="[^"]+"')
        # 控制列上的按鈕都有線條圖示（範本裡的 SVG，不是 emoji 或外部圖檔）。
        for name in ("play-toggle", "mute-toggle", "danmaku-toggle", "caption-toggle", "gift-fx-toggle", "theater-toggle",
                     "fullscreen-toggle"):
            with self.subTest(icon=name):
                button = bar.split(f'<button id="{name}"', 1)[1].split("</button>", 1)[0]
                self.assertIn('class="section-icon control-icon', button)

    def test_gear_menu_items(self):
        for role, page in self.pages.items():
            with self.subTest(role=role):
                menu = page.split('id="quality-menu"', 1)[1].split("</details>", 1)[0]
                self.assertIn('<summary class="quality-gear control-button" aria-label="播放設定" title="播放設定">', menu)
                for marker in ('id="quality-select"', 'id="tts-toggle"', 'id="notify-sound"', 'id="crowd-toggle"'):
                    self.assertEqual(menu.count(marker), 1, marker)
                    self.assertEqual(page.count(marker), 1, f"{marker} 只在齒輪選單裡")
                # 畫質徽章的舊開關留在 DOM 裡（quality-badge.js 照常運作），畫面上收起。
                self.assertRegex(menu, r'<label class="monitor-field quality-badge-toggle" for="quality-badge-toggle" hidden>')
                # 選單裡不能有 <section>：測試與版面都以控制列後的第一個 </section> 當作播放器的結尾。
                self.assertNotIn("<section", menu)

    def test_release_package_includes_new_files(self):
        package = read("deploy/package_release.py")
        for name in ("static/js/player-controls.js", "static/css/premium-player.css", "PREMIUM-PLAYER.md"):
            with self.subTest(name=name):
                self.assertIn(f'"{name}"', package)


class PremiumPlayerStyleTests(unittest.TestCase):
    def setUp(self):
        self.css = read("static/css/premium-player.css")

    def test_on_off_and_tooltip(self):
        # 開：白色圖示＋下方 2px 紫線；關：灰色圖示＋斜線；滑過或鍵盤聚焦時顯示名稱與狀態（aria-label）。
        on = self.css.split('.control-button[aria-pressed="true"]::after', 1)[1].split("}", 1)[0]
        self.assertIn("height: 2px;", on)
        off = self.css.split(':not(#theater-toggle, #cohost-layout-toggle)::after {', 1)[1].split("}", 1)[0]
        self.assertIn("transform: rotate(-45deg);", off)
        self.assertIn("content: attr(aria-label);", self.css)
        self.assertRegex(self.css, r"\.control-button:focus-visible::before")

    def test_fade_and_reduced_motion(self):
        self.assertRegex(self.css, r"#watch-player\.is-idle \.player-bar \{\s*opacity: 0;")
        self.assertIn("transition: opacity var(--ease-duration) ease-out;", self.css)
        motion = self.css.split("@media (prefers-reduced-motion: reduce)", 1)[1]
        self.assertIn("transition: none;", motion)

    def test_crowd_dims_while_the_bar_is_visible(self):
        self.assertRegex(self.css, r"#watch-player:not\(\.is-idle\) \.crowd-canvas \{\s*opacity: 0\.45;")

    def test_watch_css_no_longer_floats_the_old_bar(self):
        watch = read("static/css/watch.css")
        self.assertNotIn(".player-bar", watch)
        self.assertNotIn("--bar-icon", watch)
        self.assertNotIn("--bar-icon", read("static/css/player-fullscreen.css"))


if __name__ == "__main__":
    unittest.main()
