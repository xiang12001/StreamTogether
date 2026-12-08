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

    def test_gear_menu_holds_every_player_setting(self):
        # 齒輪選單：畫質、低延遲播放、語音朗讀、提示音、顯示應援棒、環境光、詳細統計資料。
        for role, page in self.pages.items():
            with self.subTest(role=role):
                menu = page.split('id="quality-menu"', 1)[1].split("</details>", 1)[0]
                order = [menu.index(marker) for marker in ('id="quality-select"', 'id="low-latency"', 'id="tts-toggle"',
                                                         'id="notify-sound"', 'id="crowd-toggle"', 'id="ambient-toggle"',
                                                         'id="stats-toggle"')]
                self.assertEqual(order, sorted(order))
                for marker in ('id="low-latency"', 'id="low-latency-note"', 'id="stats-toggle"'):
                    self.assertEqual(page.count(marker), 1, f"{marker} 只在齒輪選單裡")
                self.assertRegex(menu, r'<input id="stats-toggle" type="checkbox" aria-controls="stats-panel">\s*<span>詳細統計資料</span>')

    def test_stats_panel_holds_the_latency_and_connection_cards(self):
        for role, page in self.pages.items():
            with self.subTest(role=role):
                stage = page.split('<div class="video-stage">', 1)[1].split('class="player-bar"', 1)[0]
                panel = stage.split('<div id="stats-panel" class="stats-panel"', 1)[1]
                self.assertTrue(panel.startswith(' role="group" aria-labelledby="stats-panel-heading" hidden>'), "預設關")
                self.assertRegex(panel, r'<button id="stats-close"[^>]*aria-label="關閉詳細統計資料"[^>]*title="關閉詳細統計資料"')
                for marker in ('id="latency-card"', 'id="latency-status"', 'id="latency-results"', 'id="watch-stats"',
                               'id="stat-latency"', 'id="stat-rtt"', 'id="stat-buffer-target"'):
                    self.assertIn(marker, panel)
                    self.assertEqual(page.count(marker), 1, marker)

    def test_playback_card_is_gone_and_its_parts_live_on_the_video(self):
        for role, page in self.pages.items():
            with self.subTest(role=role):
                stage = page.split('<div class="video-stage">', 1)[1].split('class="player-bar"', 1)[0]
                details = page.split('<div class="watch-details">', 1)[1]
                self.assertNotIn("streamer-card", details)
                self.assertNotIn("playback-note", page)
                alert = stage.split('<div class="stage-alert"', 1)[1].split("</div>", 1)[0]
                order = [alert.index(marker) for marker in ('id="playback-heading"', 'id="watch-status"', 'id="watch-error"',
                                                          'id="retry-watch"')]
                self.assertEqual(order, sorted(order))
                self.assertIn('<p id="media-state" class="stage-media-state">', stage)
                # 影片下方保留：資訊列、表情反應、點歌、投票、排行榜、頻道資料。
                for marker in ('class="interact-card card"', 'id="song-panel"', 'id="poll-panel"', 'id="gift-leaderboard"',
                               'class="details-top"'):
                    self.assertIn(marker, details)

    def assert_tidy_chat(self, chat, username):
        self.assertNotIn("history-note", chat)
        self.assertNotIn("進入時載入最近 50 則", chat)
        self.assertNotIn("chat-account", chat)
        self.assertNotIn("發言帳號", chat)
        self.assertIn(f'placeholder="以 {username} 的身分聊天…"', chat)
        self.assertIn('<p id="message-help" class="visually-hidden">', chat, "操作說明只留給螢幕閱讀器")
        # 「訊息」標籤留在 HTML（輸入框的名稱），畫面上由 premium.css 藏起來。
        self.assertIn('<label for="content">訊息</label>', chat)
        self.assertIn('<output id="character-count" for="content">0 / 200 字</output>', chat)
        # 連線狀態與字數由 data-tidy 決定顯示（premium.css、chat-tidy.js）。
        self.assertIn('<p id="connection-status" class="connection-status" role="status" data-tidy="true">', chat)
        self.assertIn(f'<form id="chat-form" data-username="{username}" data-tidy="true">', chat)

    def test_watch_and_chat_pages_tidy_the_chat(self):
        user = self.pages["user"]
        chat = user.split('id="watch-chat"', 1)[1].split('<div class="watch-details">', 1)[0]
        self.assert_tidy_chat(chat, "premium_viewer")
        # 送禮選單：底部說明縮成一行；餘額列不再重複。
        popover = chat.split('id="gift-panel"', 1)[1].split("</section>", 1)[0]
        self.assertIn('<p class="stats-note gift-demo-note">Demo 模擬金額，不會真的付款</p>', popover)
        self.assertNotIn("demo-money-note", popover)
        self.assertNotIn("每個帳號預設", popover)
        # 聊天室頁（/chat）比照觀看頁整理，字數顯示共用 chat-tidy.js。
        page = login_user(self.app, username="chat_page_viewer").get("/chat").get_data(as_text=True)
        self.assert_tidy_chat(page.split('class="chat-shell"', 1)[1], "chat_page_viewer")
        self.assertNotIn("想說些什麼？輸入 @ 可以提及最近發言的人", page)
        for html in (page, user):
            with self.subTest(page="chat" if html is page else "watch"):
                self.assertEqual(html.split("</head>", 1)[0].count("js/chat-tidy.js"), 1)
        # 觀看頁的訪客沒有發言表單（/chat 要先登入），連線狀態照樣只在沒連上時顯示。
        guest = self.pages["guest"]
        self.assertIn('<p id="connection-status" class="connection-status" role="status" data-tidy="true">', guest)
        self.assertNotIn('id="chat-form"', guest)

    def test_page_scripts_only_gain_hooks(self):
        watch = read("static/js/watch.js")
        # data-link（影片中央的播放狀態只在斷線時出現）與 data-camera／data-mic（主播關鏡頭或靜音的小提示）。
        self.assertIn("status.dataset.link = state;", watch)
        self.assertIn("mediaState.dataset.camera = String(cameraOn);", watch)
        self.assertEqual(watch.count('markLink("down")'), 7)
        # Codex 的 tests/test_media_pages.mjs 把 watch.js 當成 data: 模組載入，只認得原本的 import。
        self.assertNotIn("player-controls", watch)
        self.assertNotIn("control-label.js", watch)
        crowd = read("static/js/crowd-lightsticks.js")
        self.assertIn('this.el.root.dataset.sims = simCount > 0 ? "on" : "off";', crowd)
        chat = read("static/js/chat.js")
        self.assertIn('part("gift-line-amount"', chat)
        self.assertIn('icon.setAttribute?.("aria-hidden", "true");', chat)

    def test_ambient_light_hooks(self):
        for role, page in self.pages.items():
            with self.subTest(role=role):
                head = page.split("</head>", 1)[0]
                self.assertEqual(head.count("js/ambient-light.js"), 1)
                player = page.split('id="watch-player"', 1)[1].split('<div class="video-stage">', 1)[0]
                # 在影片區外面（影片區會裁切），有畫面後才顯示。
                self.assertIn('<canvas id="ambient-light" class="ambient-light" width="16" height="9" aria-hidden="true" hidden></canvas>',
                              player)
                menu = page.split('id="quality-menu"', 1)[1].split("</details>", 1)[0]
                self.assertRegex(menu, r'<input id="ambient-toggle" type="checkbox" checked>\s*<span>環境光</span>')
        source = read("static/js/ambient-light.js")
        self.assertIn("export const AMBIENT_INTERVAL_MS = 250;", source)
        self.assertIn("this.context.drawImage(this.video, 0, 0, AMBIENT_WIDTH, AMBIENT_HEIGHT);", source)
        self.assertNotIn("getImageData", source, "只畫、不讀像素")

    def test_release_package_includes_new_files(self):
        package = read("deploy/package_release.py")
        for name in ("static/js/player-controls.js", "static/js/ambient-light.js", "static/js/chat-tidy.js",
                     "static/css/premium-player.css", "PREMIUM-PLAYER.md"):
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

    def test_state_dependent_parts(self):
        css = self.css
        self.assertRegex(css, r'#watch-page:not\(\[data-stats="on"\]\) \.quality-badge \{\s*display: none;')
        self.assertRegex(css, r'#watch-page:not\(\[data-stats="on"\]\) \.crowd-layer:not\(\[data-sims="on"\]\) \.crowd-metrics \{\s*display: none;')
        self.assertIn('.stage-alert:not(:has(#watch-status[data-link="down"])) #retry-watch', css)
        self.assertIn('.stage-media-state:is([data-camera="false"], [data-mic="false"])', css)
        # 聊天室整理與聊天室頁共用，在 premium.css（兩頁都載入）。
        premium = read("static/css/premium.css")
        self.assertRegex(premium, r'#connection-status\[data-tidy="true"\]\[data-connected="true"\] \{\s*display: none;')
        self.assertIn('#chat-form[data-tidy="true"] .composer-footer:not(:has(#character-count[data-show="true"]))', premium)
        # 「訊息」標籤只是畫面上藏起來（不用 display: none 或 visibility: hidden），螢幕閱讀器仍讀得到。
        label = premium.split('#chat-form[data-tidy="true"] > label[for="content"] {', 1)[1].split("}", 1)[0]
        for rule in ("position: absolute;", "width: 1px;", "height: 1px;", "overflow: hidden;", "clip-path: inset(50%);"):
            self.assertIn(rule, label)
        self.assertNotIn("display", label)
        self.assertNotIn("visibility", label)
        self.assertNotIn("#connection-status", css)
        self.assertRegex(premium, r"\.chat-gift \.gift-line-icon \{\s*display: none;")
        self.assertRegex(premium, r"\.chat-gift \.gift-line-amount \{\s*white-space: nowrap;")

    def test_ambient_light_style(self):
        light = self.css.split("#watch-player .ambient-light {", 1)[1].split("}", 1)[0]
        self.assertIn("filter: blur(60px)", light)
        self.assertIn("opacity: 0.7;", light)
        self.assertIn("z-index: -1;", light)
        self.assertRegex(self.css, r':root\[data-theme="light"\] #watch-player \.ambient-light \{\s*opacity: 0\.45;')
        self.assertRegex(self.css, r"#watch-player\.is-fullscreen \.ambient-light \{\s*display: none;")

    def test_watch_css_no_longer_floats_the_old_bar(self):
        watch = read("static/css/watch.css")
        self.assertNotIn(".player-bar", watch)
        self.assertNotIn("--bar-icon", watch)
        self.assertNotIn("--bar-icon", read("static/css/player-fullscreen.css"))


class StudioPreviewToggleTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "premium-player-test-only-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "premium-player-studio.sqlite3"),
        })
        self.page = login_user(self.app, username="premium_host").get("/broadcast").get_data(as_text=True)

    def test_danmaku_and_voice_are_icon_toggles(self):
        tools = self.page.split('<div class="preview-tools"', 1)[1].split("</div>", 1)[0]
        for name, label, icon in (("danmaku-toggle", "彈幕：開", "control-icon"), ("tts-toggle", "語音：開", "control-icon")):
            with self.subTest(button=name):
                button = tools.split(f'<button id="{name}"', 1)[1].split("</button>", 1)[0]
                self.assertIn(f'aria-label="{label}"', button)
                self.assertIn(f'title="{label}"', button)
                self.assertIn('aria-pressed="true"', button)
                self.assertIn(f'class="section-icon {icon}"', button)
                self.assertIn(f'<span class="control-label visually-hidden">{label}</span>', button)

    def test_studio_loads_the_toggle_styles_and_helper(self):
        head = self.page.split("</head>", 1)[0]
        self.assertEqual(head.count("css/premium-player.css"), 1)
        self.assertLess(head.index("css/premium-player.css"), head.index("css/premium.css"))
        broadcast = read("static/js/broadcast.js")
        # 不 import 新檔案（Codex 的頁面測試只認得原本的 import）：輔助函式放在原本就 import 的 danmaku.js。
        self.assertIn('import { DanmakuLayer, loadDanmakuPreference, renderToggleLabel, storeDanmakuPreference } from "./danmaku.js";',
                      broadcast)
        self.assertIn('renderToggleLabel(danmakuToggle, danmakuEnabled ? "彈幕：開" : "彈幕：關");', broadcast)
        css = read("static/css/premium-player.css")
        self.assertIn('.studio-page .preview-tools .control-button[aria-pressed="true"]::after', css)
        self.assertIn('.studio-page .preview-tools .control-button[aria-pressed="false"]::after', css)
        self.assertIn(".studio-page .preview-tools .control-button:is(:hover, :focus-visible)::before", css)


class HomeCleanupTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "premium-player-test-only-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "premium-player-home.sqlite3"),
        })

    def test_home_drops_the_course_line_subtitle_features_and_footer(self):
        page = self.app.test_client().get("/").get_data(as_text=True)
        for removed in ("電子工程綜整課程專題", "低延遲 WebRTC 直播，邊看邊聊", "平台功能", "home-features", "home-footer",
                        "service-status", "正在檢查本機服務", "查看健康檢查結果", "js/app.js"):
            with self.subTest(removed=removed):
                self.assertNotIn(removed, page)
        # 主標與精選直播、瀏覽分類照舊。
        intro = page.split('<section class="home-intro"', 1)[1].split("</section>", 1)[0]
        self.assertIn('<h1 id="home-heading">Stream<span>Together</span></h1>', intro)
        for kept in ('id="live-card"', 'id="category-browser"'):
            self.assertIn(kept, page)
        self.assertFalse((BASE_DIR / "static/js/app.js").exists(), "只為首頁服務狀態存在的 app.js 一起移除")
        self.assertNotIn('"static/js/app.js"', read("deploy/package_release.py"))

    def test_health_route_is_unchanged(self):
        response = self.app.test_client().get("/health")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json().get("status"), "ok")


class ReviewFollowupTests(unittest.TestCase):
    """#120 審查後補的項目：齒輪圖示、首頁縮圖的留白、其他頁面的技術說明。"""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "premium-player-test-only-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "premium-player-followup.sqlite3"),
        })

    def test_settings_icon_is_a_gear_not_a_sun(self):
        icons = read("templates/_icons.html")
        self.assertEqual(icons.count("'gear':"), 1, "全站的「設定」共用同一個圖示")
        page = self.app.test_client().get("/watch").get_data(as_text=True)
        summary = page.split('<summary class="quality-gear control-button"', 1)[1].split("</summary>", 1)[0]
        # 有齒的圓環（8 個齒，每個齒頂一段圓弧）＋中心圓；不再是圓心加 8 條放射線。
        self.assertEqual(summary.count("A10.2 10.2 0 0 1"), 8)
        self.assertIn('<path d="M12 15a3 3 0 1 0 0-6a3 3 0 1 0 0 6z"></path>', summary)
        for ray in ("M12 2v3", "M2 12h3", "M4.9 4.9l2.1 2.1"):
            with self.subTest(ray=ray):
                self.assertNotIn(ray, summary)
                self.assertNotIn(ray, icons)

    def test_thumbnail_letterbox_uses_the_card_colour(self):
        style = read("static/css/style.css")
        root = style.split(":root {", 1)[1].split("}", 1)[0]
        surface = re.search(r"--surface: (#[0-9a-f]{6});", root).group(1)
        self.assertIn(f"--thumb-bg: {surface};", root, "黑色主題的卡片底色")
        home = read("static/css/home.css")
        self.assertRegex(home, r"\.home-featured \.live-card-preview:has\(> \.live-card-thumb:not\(\[hidden\]\)\) \{\s*"
                               r"background: var\(--thumb-bg\);")
        platform = read("static/css/platform.css")
        image = platform.split(".channel-card-preview > img {", 1)[1].split("}", 1)[0]
        self.assertIn("object-fit: contain;", image, "目錄卡片也完整顯示，連麥並排的縮圖不會被切掉半張臉")
        self.assertIn(".channel-card-preview:has(> img:not([hidden])) { background: var(--thumb-bg); }", platform)

    def test_side_by_side_cohost_thumbnail_drops_the_bars(self):
        # 連麥並排時送出的畫面上下各有四分之一高的底色；縮圖只取中間兩格（tests/test_premium_player_client.mjs）。
        broadcast = read("static/js/broadcast.js")
        self.assertIn("const region = source === filterCanvas ? pipeline?.contentRegion?.() ?? null : null;", broadcast)
        self.assertIn("return encodeThumbnail(source, { createCanvas: createThumbnailCanvas, region });", broadcast)
        effects = read("static/js/studio-effects.js")
        self.assertIn("const panel = this.splitGuest ? splitPanel(width, height) : null;", effects)

    def test_auth_pages_drop_technical_notes(self):
        for path in ("/login", "/register"):
            page = self.app.test_client().get(path).get_data(as_text=True)
            brand = page.split('class="auth-brand"', 1)[1].split("</section>", 1)[0]
            with self.subTest(path=path):
                self.assertNotIn("WebRTC", brand)
                self.assertNotIn("主播與觀眾以", brand)
                self.assertNotIn("低延遲", brand, "品牌區不再列「低延遲」")
                for word in ("即時互動", "表情與禮物"):
                    self.assertIn(f"<strong>{word}</strong>", brand)
        register = self.app.test_client().get("/register").get_data(as_text=True)
        self.assertIn('<p id="username-help" class="auth-help">1～30 字，限文字、數字或底線。英文字母不分大小寫；聊天室顯示此名稱。</p>',
                      register)
        self.assertNotIn("正規化", register)

    def test_channel_pages_drop_technical_notes(self):
        # 只改說明文字；伺服器對圖片格式、大小、尺寸的檢查與移除中繼資料都不變（tests/test_channel_catalog.py）。
        settings = read("templates/channel_settings.html")
        self.assertIn('<p class="muted">JPG 圖片，最大 256 KB。建議頭像使用正方形、封面使用橫幅。</p>', settings)
        for removed in ("EXIF", "1280 × 720", "每張最多"):
            with self.subTest(removed=removed):
                self.assertNotIn(removed, settings)
        self.assertIn('<p id="directory-status" class="muted" role="status">共 {{ total }} 個頻道</p>',
                      read("templates/directory.html"))
        for path in ("templates/directory.html", "static/js/directory.js"):
            with self.subTest(path=path):
                self.assertNotIn("每頁最多", read(path))


if __name__ == "__main__":
    unittest.main()
