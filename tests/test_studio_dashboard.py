"""主播後台三欄儀表板（STUDIO-DASHBOARD.md，#112）：範本掛勾、版面、按鈕分主次與打包清單。只讀檔案與暫存 SQLite。"""

from pathlib import Path
import re
import tempfile
import unittest

from app import create_app
from deploy import package_release
from tests.helpers import login_user


BASE_DIR = Path(__file__).resolve().parent.parent
ASSETS = ("static/js/studio-dashboard.js", "static/css/studio-dashboard.css")


def read(path):
    return (BASE_DIR / path).read_text(encoding="utf-8")


def ids(html):
    return re.findall(r'\sid="([^"]+)"', html)


def between(html, start, end):
    return html.split(start, 1)[1].split(end, 1)[0]


def config(path, **extra):
    return {"TESTING": True, "SECRET_KEY": "studio-dashboard-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(path), "MULTIROOM_ENABLED": False, "WEBRTC_STUN_URLS": "",
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None, **extra}


class StudioDashboardTemplateTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app(config(Path(directory.name) / "studio-dashboard.sqlite3"))
        self.page = login_user(self.app, username="主播甲").get("/broadcast").get_data(as_text=True)
        self.head = self.page.split("</head>", 1)[0]
        self.tools = between(self.page, '<section class="studio-tools', '<div class="studio-cards">')

    def group(self, name):
        return between(self.tools, f'data-group="{name}"', "\n          </details>")

    def test_module_and_styles_load_once_in_order(self):
        self.assertEqual(self.head.count("js/studio-dashboard.js"), 1)
        self.assertEqual(self.head.count("css/studio-dashboard.css"), 1)
        self.assertIn('<script type="module" src="/static/js/studio-dashboard.js">', self.head)
        self.assertLess(self.head.index("css/studio.css"), self.head.index("css/studio-dashboard.css"), "覆寫 studio.css")
        # polish.css 仍是最後一個（tests/test_ui_polish.py）。
        self.assertLess(self.head.index("css/studio-dashboard.css"), self.head.index("css/polish.css"))

    def test_top_row_has_status_stats_and_the_only_primary_button(self):
        header = between(self.page, '<header class="studio-header">', "</header>")
        for name in ("broadcast-audience", "broadcast-viewers", "studio-uptime", "studio-peak", "studio-unique",
                     "start-broadcast", "stop-broadcast", "status-heading", "broadcast-status", "broadcast-error"):
            with self.subTest(id=name):
                self.assertIn(f'id="{name}"', header)
        self.assertIn('class="badge badge-live"', header, "直播狀態")
        golive = between(header, 'class="media-controls studio-controls studio-golive"', "</div>")
        self.assertEqual(ids(golive), ["start-broadcast", "stop-broadcast"], "上方一列只放開始／停止直播")
        self.assertIn('aria-label="直播控制"', header)
        self.assertRegex(golive, r'<button id="start-broadcast" type="button">開始直播</button>', "主按鈕：沒有 secondary-button")
        self.assertRegex(golive, r'<button id="stop-broadcast" class="secondary-button" type="button" disabled>')

    def test_mic_and_camera_are_icon_buttons_in_the_left_column(self):
        av = self.group("av")
        for name in ("toggle-mic", "toggle-camera", "switch-camera"):
            with self.subTest(id=name):
                button = re.search(rf'<button id="{name}"[^>]*>([^<]*)</button>', av)
                self.assertIsNotNone(button)
                self.assertIn("av-button", button.group(0))
                self.assertTrue(button.group(1), "按鈕文字是無障礙名稱（broadcast.js 會改成目前的動作）")
        self.assertRegex(av, r'<button id="switch-camera"[^>]*\shidden[\s>]', "只有一個鏡頭時隱藏（camera-switch.js）")
        self.assertIn('id="switch-camera-note"', av)
        self.assertIn('data-chip="av"', self.tools.split('data-group="av"', 1)[1].split("</summary>", 1)[0])

    def test_left_column_groups_hold_the_moved_controls(self):
        expected = {
            "screen": ["stream-source", "toggle-screen", "screen-pip", "screen-audio"],
            "effects": ["ar-toggle", "gift-fx-toggle"],
            "info": ["stream-title", "update-title", "stream-category"],
            "latency": ["latency-mode", "latency-test", "latency-test-status"],
            "songs": ["song-queue", "song-queue-list", "song-finish"],
        }
        for group, members in expected.items():
            body = self.group(group)
            for name in members:
                with self.subTest(group=group, id=name):
                    self.assertIn(f'id="{name}"', body)
        # 畫面來源是第一個分區；AR 狀態與錯誤留在分區外面（收合時也看得到）。
        self.assertLess(self.tools.index('id="ar-status"'), self.tools.index("<details"))
        self.assertLess(self.tools.index('id="effects-error"'), self.tools.index("<details"))

    def test_preview_controls_are_below_the_preview(self):
        panel = between(self.page, '<section class="video-panel card"', "</section>")
        stage_end = panel.index('id="tts-unlock"')
        tools = panel.split('class="preview-tools" role="group" aria-label="預覽控制"', 1)
        self.assertEqual(len(tools), 2)
        self.assertLess(stage_end, panel.index('class="preview-tools"'), "在預覽畫面下方")
        self.assertEqual([name for name in ids(tools[1]) if name in ("danmaku-toggle", "tts-toggle", "gift-preview")],
                         ["danmaku-toggle", "tts-toggle", "gift-preview"])
        for name in ("ar-toggle", "gift-fx-toggle", "start-broadcast", "toggle-mic", "stream-title"):
            with self.subTest(id=name):
                self.assertNotIn(f'id="{name}"', panel, "移到上方一列或左欄")

    def test_right_column_has_activity_log_above_the_chat(self):
        side = between(self.page, '<aside class="studio-side"', "</aside>")
        self.assertIn('aria-label="活動紀錄與聊天室"', self.page)
        self.assertLess(side.index('id="studio-activity"'), side.index('id="host-chat"'))
        activity = between(side, 'id="studio-activity"', "</section>")
        self.assertIn('<ol id="activity-list" class="activity-list" aria-labelledby="activity-heading"></ol>', activity)
        self.assertIn('id="activity-empty"', activity)
        self.assertIn("最新在上", activity)

    def test_activity_log_subscribes_after_notify_loads(self):
        # 活動紀錄訂閱 notify.js 的同一批事件：notify.js 先載入（兩者都是 module，依出現順序執行）。
        self.assertLess(self.head.index("js/notify.js"), self.head.index("js/studio-dashboard.js"))
        self.assertLess(self.head.index("js/broadcast.js"), self.head.index("js/studio-dashboard.js"))

    def test_ids_are_unique(self):
        found = ids(self.page)
        self.assertEqual(sorted(found), sorted(set(found)))

    def test_without_cohost_the_group_is_absent_and_the_page_still_renders(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        app = create_app(config(Path(directory.name) / "no-cohost.sqlite3", COHOST_ENABLED=False))
        page = login_user(app, username="主播乙").get("/broadcast").get_data(as_text=True)
        self.assertNotIn('data-group="cohost"', page)
        self.assertIn('id="studio-activity"', page)
        self.assertIn('id="start-broadcast"', page)


class StudioDashboardStyleTests(unittest.TestCase):
    def setUp(self):
        self.css = read("static/css/studio-dashboard.css")
        self.script = read("static/js/studio-dashboard.js")

    def test_dashboard_breakpoint_matches_the_script(self):
        query = re.search(r'export const WIDE_QUERY = "([^"]+)";', self.script).group(1)
        self.assertEqual(query, "(min-width: 80rem)", "1280px")
        self.assertIn(f"@media {query} {{", self.css)

    def test_page_is_one_viewport_tall_and_columns_scroll(self):
        wide = self.css.split("@media (min-width: 80rem) {", 1)[1]
        page = between(wide, "  .studio-page {", "  }")
        self.assertIn("height: calc(100dvh - var(--topbar-h));", page)
        self.assertIn("overflow: hidden;", page)
        self.assertIn("grid-template-columns: 18.75rem minmax(0, 1fr) 21.25rem;", wide, "左欄約 300px、右欄約 340px")
        for column in (".studio-layout > .studio-tools {", ".studio-layout > .studio-cards {"):
            with self.subTest(column=column):
                self.assertIn("overflow-y: auto;", between(wide, column, "}"))
        # 1280px 以下沿用 studio.css：左欄跟著頁面一起捲動（tests/test_ui_round2.py 檢查的基本規則不變）。
        self.assertNotRegex(self.css.split("@media (min-width: 80rem) {", 1)[0], r"\.studio-tools \{[^}]*overflow")

    def test_only_one_primary_button_is_shown(self):
        self.assertRegex(self.css, r"\.studio-page #stop-broadcast:disabled \{\s*display: none;")
        self.assertRegex(self.css, r"\.studio-golive:has\(#stop-broadcast:not\(:disabled\)\) #start-broadcast \{\s*display: none;")
        # 其他原本實心的按鈕改成次要外觀；:where() 不增加權重。
        self.assertIn(".studio-page :where(button:not(.secondary-button, #start-broadcast, #stop-broadcast))", self.css)

    def test_notifications_do_not_cover_the_top_row(self):
        # 即時通知照常跳出；1280px 以上從上方一列的下面開始，建議動作不是實心主按鈕。
        wide = self.css.split("@media (min-width: 80rem) {", 1)[1]
        self.assertIn("top: calc(var(--topbar-h) + 6.5rem);", between(wide, "body:has(.studio-page) .notify-stack {", "}"))
        primary = between(self.css, "body:has(.studio-page) .notify-stack .notify-primary:not(:disabled) {", "}")
        self.assertIn("background: var(--accent-soft);", primary)

    def test_muted_or_off_icon_turns_red_with_a_slash(self):
        pressed = between(self.css, '.studio-page .av-button[aria-pressed="true"]:not(:disabled) {', "}")
        self.assertIn("color: var(--danger);", pressed)
        slash = between(self.css, '.studio-page .av-button[aria-pressed="true"]::after {', "}")
        self.assertIn("rotate(-45deg)", slash)
        for name in ("toggle-mic", "toggle-camera", "switch-camera"):
            self.assertIn(f"#{name} {{ --av-icon: url(\"data:image/svg+xml,", self.css)
        self.assertEqual(re.findall(r'url\((?!"data:image/svg\+xml,)', self.css), [], "不載入外部圖檔，只用內嵌的 SVG")

    def test_activity_log_has_no_socket_of_its_own(self):
        # 不另接 socket：上台申請、點歌、連麥進出來自 notify.js，送禮沿用 broadcast.js 既有的 gift:show。
        self.assertNotRegex(self.script, r"\bsocket\.on\(|\bio\(|\.emit\(")
        broadcast = read("static/js/broadcast.js")
        handler = between(broadcast, 'socket.on("gift:show", (data) => {', "});")
        self.assertIn("globalThis.StreamTogetherActivity?.gift?.(data);", handler)
        self.assertEqual(broadcast.count("StreamTogetherActivity"), 1, "broadcast.js 只多這一行掛勾")
        notify = read("static/js/notify.js")
        for name in ("subscribe(listener)", "record({", 'this.emit({ type: "remove", key });'):
            self.assertIn(name, notify)

    def test_packaged(self):
        for name in ASSETS:
            with self.subTest(asset=name):
                self.assertTrue((BASE_DIR / name).is_file())
                self.assertIn(name, package_release.PRODUCTION_ASSET_FILES)
        self.assertIn("STUDIO-DASHBOARD.md", package_release.ROOT_FILES)


if __name__ == "__main__":
    unittest.main()
