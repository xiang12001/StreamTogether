"""#67 全站 UI 打磨：polish.css 在每一頁最後載入、只用設計變數、文字對比與可點範圍。"""

import re
import unittest
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
POLISH = BASE_DIR / "static/css/polish.css"
PAGES = ("broadcast", "channel_settings", "chat", "directory", "index", "login", "logout", "register", "watch")


def read(path):
    return (BASE_DIR / path).read_text(encoding="utf-8")


def variables(block):
    return dict(re.findall(r"--([\w-]+):\s*(#[0-9a-fA-F]{6})\b", block))


def luminance(color):
    channels = [int(color[index:index + 2], 16) / 255 for index in (1, 3, 5)]
    linear = [value / 12.92 if value <= 0.03928 else ((value + 0.055) / 1.055) ** 2.4 for value in channels]
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]


def contrast(first, second):
    high, low = sorted((luminance(first), luminance(second)), reverse=True)
    return (high + 0.05) / (low + 0.05)


class PolishStylesheetTests(unittest.TestCase):
    def setUp(self):
        self.css = POLISH.read_text(encoding="utf-8")

    def test_every_page_loads_polish_last(self):
        for name in PAGES:
            with self.subTest(page=name):
                page = read(f"templates/{name}.html")
                head = page.split("</head>", 1)[0]
                links = re.findall(r'<link rel="stylesheet" href="[^"]*css/([\w-]+)\.css', head)
                self.assertEqual(links[-1], "polish", f"{name}.html 要在最後載入 polish.css")
                # _platform_head.html 的 platform.css／shell.css 也要在 polish.css 之前。
                self.assertLess(head.index("_platform_head.html"), head.index("css/polish.css"))

    def test_only_design_tokens_and_no_external_resources(self):
        body = re.sub(r"/\*.*?\*/", "", self.css, flags=re.S)
        self.assertIsNone(re.search(r"#[0-9a-fA-F]{3,8}\b", body), "顏色只用 style.css 的設計變數")
        self.assertNotRegex(body, r"rgba?\(|hsla?\(")
        self.assertNotIn("@import", body)
        self.assertNotRegex(body, r"url\(")
        self.assertNotIn("font-family", body)

    def test_id_selectors_exist_in_templates(self):
        markup = "".join(path.read_text(encoding="utf-8") for path in (BASE_DIR / "templates").glob("*.html"))
        body = re.sub(r"/\*.*?\*/", "", self.css, flags=re.S)
        ids = set(re.findall(r"#([a-z][\w-]*)", body))
        self.assertTrue(ids)
        for name in ids:
            self.assertIn(f'id="{name}"', markup, f"polish.css 的 #{name} 不存在")

    def test_text_contrast_in_both_themes(self):
        dark = variables(read("static/css/style.css").split("}", 1)[0])
        light = variables(re.search(r':root\[data-theme="light"\]\s*\{(.*?)\}', read("static/css/platform.css"), re.S).group(1))
        # polish.css 用到的文字與底色組合：空狀態、摘要列、輸入框與說明文字。
        pairs = [("text-faint", "surface"), ("text-faint", "surface-2"), ("text-muted", "surface"),
                 ("text-muted", "surface-2"), ("text", "surface-2")]
        for theme, tokens in (("dark", dark), ("light", light)):
            for text, background in pairs:
                with self.subTest(theme=theme, text=text, background=background):
                    self.assertGreaterEqual(contrast(tokens[text], tokens[background]), 4.5)

    def test_touch_targets_and_reduced_motion(self):
        self.assertRegex(self.css, r"\.auth-switch a \{[^}]*min-height: 2\.75rem", "登入／註冊的切換連結至少 44px")
        self.assertRegex(self.css, r"input\[type=\"text\"\][^{]*\{[^}]*min-height: 2\.75rem", "補上的輸入框至少 44px")
        motion = self.css.split("@media (prefers-reduced-motion: reduce)", 1)
        self.assertEqual(len(motion), 2)
        self.assertIn("transition: none", motion[1])
        self.assertIn("transform: none", motion[1])

    def test_new_feature_blocks_share_styles(self):
        for selector in ("#song-queue-empty", "#song-upcoming-empty", "#dashboard-empty", "#gift-leaderboard-empty",
                         "#cohost-requests-empty", "#cohost-online-empty"):
            self.assertIn(selector, self.css)
        self.assertRegex(self.css, r"\.dashboard-summary,\s*\.live-page \.audience-status \{")
        self.assertRegex(self.css, r"\.song-heading,\s*\.live-page \.cohost-guest-title \{")

    def test_release_package_includes_polish(self):
        self.assertIn('"static/css/polish.css"', read("deploy/package_release.py"))


if __name__ == "__main__":
    unittest.main()
