"""質感主題（PREMIUM-THEME.md）：深淺兩套主題的文字對比、Inter 字型的來源與雜湊、載入順序與打包清單。"""

import hashlib
import re
import unittest
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
PAGES = ("broadcast", "channel_settings", "chat", "directory", "index", "login", "logout", "register",
         "stress_crowd", "watch")

# Inter 4.1（https://github.com/rsms/inter/releases/tag/v4.1，Inter-4.1.zip 裡的 web/InterVariable.woff2，OFL 1.1）。
INTER_SHA256 = "693b77d4f32ee9b8bfc995589b5fad5e99adf2832738661f5402f9978429a8e3"
INTER_LICENSE_SHA256 = "262481e844521b326f5ecd053e59b98c8b2da78c8ee1bdbb6e8174305e54935a"

TEXT_TOKENS = ("text", "text-muted", "text-faint", "accent-text")
BACKGROUND_TOKENS = ("bg", "surface", "surface-2", "surface-3")


def read(path):
    return (BASE_DIR / path).read_text(encoding="utf-8")


def hex_variables(block):
    return {name: value.lower() for name, value in re.findall(r"--([\w-]+):\s*(#[0-9a-fA-F]{6})\b", block)}


def luminance(color):
    channels = [int(color[index:index + 2], 16) / 255 for index in (1, 3, 5)]
    linear = [value / 12.92 if value <= 0.03928 else ((value + 0.055) / 1.055) ** 2.4 for value in channels]
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]


def contrast(first, second):
    high, low = sorted((luminance(first), luminance(second)), reverse=True)
    return (high + 0.05) / (low + 0.05)


def dark_tokens():
    css = read("static/css/style.css")
    return hex_variables(css[css.index(":root {"):].split("}", 1)[0])


def light_blocks():
    css = read("static/css/platform.css")
    selected = re.search(r':root\[data-theme="light"\]\s*\{(.*?)\}', css, re.S).group(1)
    system = re.search(r'@media \(prefers-color-scheme: light\)\s*\{\s*:root:not\(\[data-theme="dark"\]\)\s*\{(.*?)\}',
                       css, re.S).group(1)
    return selected, system


class PremiumPaletteTests(unittest.TestCase):
    def test_palettes_match_the_design(self):
        dark = dark_tokens()
        self.assertEqual({name: dark[name] for name in ("bg", "surface", "surface-2", "surface-3", "text", "text-muted",
                                                        "text-faint", "accent", "accent-text", "live-badge", "gold")},
                         {"bg": "#07070a", "surface": "#0f0f14", "surface-2": "#16151d", "surface-3": "#1e1b2e",
                          "text": "#f4f4f6", "text-muted": "#a3a3b2", "text-faint": "#85859a", "accent": "#7c3aed",
                          "accent-text": "#c4b5fd", "live-badge": "#e11d48", "gold": "#e9c77b"})
        light = hex_variables(light_blocks()[0])
        self.assertEqual({name: light[name] for name in ("bg", "surface", "surface-2", "surface-3", "text", "text-muted",
                                                         "text-faint", "accent-text", "gold-ink", "gold-icon")},
                         {"bg": "#f3f1f7", "surface": "#ffffff", "surface-2": "#f3f1f7", "surface-3": "#ede9fe",
                          "text": "#120e1c", "text-muted": "#5e5870", "text-faint": "#6b6480", "accent-text": "#6d28d9",
                          "gold-ink": "#8a5a12", "gold-icon": "#a86b12"})

    def test_light_theme_blocks_are_identical(self):
        # 依系統主題與使用者選擇的淺色主題必須相同，切換時才不會跳色。
        selected, system = light_blocks()
        normalize = lambda block: sorted(re.findall(r"(--[\w-]+):\s*([^;]+);", block))
        self.assertEqual(normalize(selected), normalize(system))

    def test_text_contrast_on_backgrounds_and_cards(self):
        # 一般文字至少 4.5:1：每個文字色在頁面底色、卡片與兩層凸起的底色上都要夠。
        light = hex_variables(light_blocks()[0])
        for theme, tokens in (("dark", dark_tokens()), ("light", {**dark_tokens(), **light})):
            for text in TEXT_TOKENS:
                for background in BACKGROUND_TOKENS:
                    with self.subTest(theme=theme, text=text, background=background):
                        self.assertGreaterEqual(contrast(tokens[text], tokens[background]), 4.5)

    def test_gold_amounts_and_fixed_white_text(self):
        dark = dark_tokens()
        light = {**dark, **hex_variables(light_blocks()[0])}
        # 金額文字：黑色主題用香檳金，淺色主題用深金；兩者在卡片上都至少 4.5:1。
        for background in BACKGROUND_TOKENS:
            with self.subTest(theme="dark", background=background):
                self.assertGreaterEqual(contrast(dark["gold"], dark[background]), 4.5)
            with self.subTest(theme="light", background=background):
                self.assertGreaterEqual(contrast(light["gold-ink"], light[background]), 4.5)
                # #a86b12 只用在圖示與邊框：非文字元素至少 3:1。
                self.assertGreaterEqual(contrast(light["gold-icon"], light[background]), 3)
        # 白字：LIVE 標籤（兩套主題相同）與主要按鈕漸層的兩端。
        self.assertGreaterEqual(contrast("#ffffff", dark["live-badge"]), 4.5)
        gradient = re.search(r"--primary-gradient:\s*linear-gradient\(135deg,\s*(#[0-9a-f]{6}),\s*(#[0-9a-f]{6})\)",
                             read("static/css/style.css"))
        self.assertEqual(gradient.groups(), ("#7c3aed", "#c026d3"))
        for stop in gradient.groups():
            self.assertGreaterEqual(contrast("#ffffff", stop), 4.5)

    def test_gift_gold_styles(self):
        premium = read("static/css/premium.css")
        light = {**dark_tokens(), **hex_variables(light_blocks()[0])}

        def blend(rgba, background):
            *top, alpha = rgba
            base = [int(background[index:index + 2], 16) for index in (1, 3, 5)]
            return "#" + "".join(f"{round(alpha * value + (1 - alpha) * low):02x}" for value, low in zip(top, base))

        # 聊天室禮物膠囊（淺色主題）：深金文字在最金的一端（疊在白色與珍珠灰底上）至少 4.5:1。
        self.assertIn("rgba(212, 166, 81, 0.18), rgba(212, 166, 81, 0.05)", premium)
        for base in (light["surface"], light["bg"]):
            with self.subTest(capsule=base):
                self.assertGreaterEqual(contrast(light["gold-ink"], blend((212, 166, 81, 0.18), base)), 4.5)
        # 禮物名稱卡：金色漸層的兩端在玻璃底上（疊在白色影片畫面）至少 4.5:1。
        glass_on_white = blend((18, 14, 28, 0.88), "#ffffff")
        for stop in ("#f7e3b5", "#d4a651"):
            with self.subTest(gift_text=stop):
                self.assertGreaterEqual(contrast(stop, glass_on_white), 4.5)
        # 排行榜前三名的徽章：深色數字在漸層兩端都至少 4.5:1。
        for rank, digit, stops in ((1, "#2a1c02", ("#f7e3b5", "#d4a651")), (2, "#1b1d24", ("#f1f5f9", "#a3acbd")),
                                   (3, "#2b1206", ("#f3c4a0", "#b8703f"))):
            rule = premium.split(f".live-page .gift-rank:nth-child({rank})::before {{", 1)[1].split("}", 1)[0]
            self.assertIn(f"color: {digit};", rule)
            self.assertIn(f"linear-gradient(135deg, {stops[0]}, {stops[1]})", rule)
            for stop in stops:
                with self.subTest(rank=rank, stop=stop):
                    self.assertGreaterEqual(contrast(digit, stop), 4.5)

    def test_large_text_on_video_overlays(self):
        # 大字（禮物名稱卡的金色漸層、×N）浮在影片的玻璃底上：底色取最亮的情況（玻璃 0.7 不透明疊在白色畫面上）。
        glass = (18, 14, 28)
        brightest = "#" + "".join(f"{round(channel * 0.7 + 255 * 0.3):02x}" for channel in glass)
        for color in ("#f7e3b5", "#d4a651", "#e9c77b"):
            with self.subTest(color=color):
                self.assertGreaterEqual(contrast(color, brightest), 3)


class PremiumFontTests(unittest.TestCase):
    def test_inter_is_served_locally_with_a_pinned_hash(self):
        font = (BASE_DIR / "static/fonts/InterVariable.woff2").read_bytes()
        self.assertEqual(font[:4], b"wOF2")
        self.assertEqual(hashlib.sha256(font).hexdigest(), INTER_SHA256)
        license_text = (BASE_DIR / "static/fonts/Inter-LICENSE.txt").read_bytes()
        self.assertEqual(hashlib.sha256(license_text).hexdigest(), INTER_LICENSE_SHA256)
        self.assertIn(b"SIL Open Font License, Version 1.1", license_text)

    def test_font_face_and_stacks(self):
        style = read("static/css/style.css")
        face = re.search(r"@font-face\s*\{(.*?)\}", style, re.S).group(1)
        self.assertIn('font-family: "Inter"', face)
        self.assertIn('url("../fonts/InterVariable.woff2") format("woff2")', face)
        self.assertIn("font-weight: 100 900", face)
        self.assertIn("font-display: swap", face)
        self.assertIn('--font-sans: "Inter", "PingFang TC", "Microsoft JhengHei", "Noto Sans TC", sans-serif;', style)
        # 不從外部網站載入字型或圖片。
        for path in ("static/css/style.css", "static/css/platform.css", "static/css/premium.css",
                     "static/css/categories.css"):
            with self.subTest(path=path):
                css = read(path)
                self.assertNotRegex(css, r"url\(\s*[\"']?(https?:)?//")
                self.assertNotIn("@import", css)

    def test_inter_version_is_documented(self):
        guide = read("PREMIUM-THEME.md")
        for fact in ("Inter 4.1", "https://github.com/rsms/inter/releases/tag/v4.1", INTER_SHA256, "OFL"):
            self.assertIn(fact, guide)


CATEGORY_COVERS = {"singing": "#e879f9", "instrument": "#f59e0b", "chatting": "#2dd4bf", "gaming": "#60a5fa",
                   "learning": "#34d399", "other": "#a78bfa"}


class PremiumCategoryCoverTests(unittest.TestCase):
    def test_six_cover_svgs_are_safe_and_follow_the_design(self):
        import xml.etree.ElementTree as ElementTree

        folder = BASE_DIR / "static/img/categories"
        self.assertEqual(sorted(path.name for path in folder.iterdir()), sorted(f"{code}.svg" for code in CATEGORY_COVERS))
        for code, glow in CATEGORY_COVERS.items():
            with self.subTest(code=code):
                text = (folder / f"{code}.svg").read_text(encoding="utf-8")
                root = ElementTree.fromstring(text)
                self.assertEqual(root.tag, "{http://www.w3.org/2000/svg}svg")
                self.assertEqual(root.get("viewBox"), "0 0 300 400")
                # 深色底 #0F0A1C 在最下層，分類光色是放射漸層的中心。
                first = next(iter(root))
                self.assertEqual((first.tag.split("}")[1], first.get("fill").lower()), ("rect", "#0f0a1c"))
                self.assertIn(f'stop offset="0" stop-color="{glow.upper()}"', text)
                self.assertIn('fill="url(#glow)"', text)
                # 不含 script、事件、外部連結或嵌入圖片（xmlns 只是命名空間，不會載入）。
                lowered = text.lower()
                for forbidden in ("<script", "href", "<image", "<foreignobject", "javascript:", " on", "@import"):
                    self.assertNotIn(forbidden, lowered.replace("xmlns=", ""))
                self.assertEqual(re.findall(r"https?://", text), ["http://"])
                self.assertIn('xmlns="http://www.w3.org/2000/svg"', text)

    def test_categories_css_maps_each_cover_and_glow(self):
        css = read("static/css/categories.css")
        for code, glow in CATEGORY_COVERS.items():
            with self.subTest(code=code):
                rule = re.search(rf'\[data-category="{code}"\]\s*\{{([^}}]*)\}}', css).group(1)
                self.assertIn(f"--cat-glow: {glow};", rule)
                self.assertIn(f'--cat-cover: url("../img/categories/{code}.svg");', rule)
        # 寬版 6 欄、平板 3 欄、手機 2 欄（依區塊寬度）。
        self.assertIn("container-type: inline-size;", css.split(".category-browser {", 1)[1].split("}", 1)[0])
        self.assertIn("grid-template-columns: repeat(2, minmax(0, 1fr));", css.split(".category-grid {", 1)[1].split("}", 1)[0])
        self.assertRegex(css, r"@container \(min-width: 34rem\)\s*\{\s*\.category-grid\s*\{\s*grid-template-columns: repeat\(3,")
        self.assertRegex(css, r"@container \(min-width: 52rem\)\s*\{\s*\.category-grid\s*\{\s*grid-template-columns: repeat\(6,")
        # 有直播的分類浮起並發光；減少動態時不位移。
        live = css.split(".category-card.is-live {", 1)[1].split("}", 1)[0]
        self.assertIn("transform: translateY(-6px);", live)
        self.assertIn("var(--cat-glow)", live)
        motion = css.split("@media (prefers-reduced-motion: reduce)", 1)[1]
        self.assertIn(".category-card.is-live", motion)
        self.assertIn("transform: none;", motion)

    def test_cover_text_contrast(self):
        # 封面在兩套主題都是深色：卡片底部的字疊在 rgba(8,5,16,0.92) 的漸層上（下面是 #0F0A1C 的封面）。
        css = read("static/css/categories.css")
        bottom = "#" + "".join(f"{round(value * 0.92 + base * 0.08):02x}" for value, base in zip((8, 5, 16), (15, 10, 28)))
        for color in ("#ffffff", "#aaa4bd", "#ffb3c4"):
            with self.subTest(color=color):
                self.assertIn(color, css)
                self.assertGreaterEqual(contrast(color, bottom), 4.5)
        # 淺色主題的分類色只用在圖示與框線：在白底與珍珠灰底上至少 3:1。
        light = hex_variables(re.search(r':root\[data-theme="light"\]\s*\{(.*?)\}', css, re.S).group(1))
        for name, color in light.items():
            for background in ("#ffffff", "#f3f1f7"):
                with self.subTest(theme="light", token=name, background=background):
                    self.assertGreaterEqual(contrast(color, background), 3)

    def test_covers_are_wired_into_pages_and_packaged(self):
        index = read("templates/index.html")
        self.assertIn('{% if live.live and live.category in stream_category_labels %} data-category="{{ live.category }}"{% endif %}',
                      index.split('id="live-card-preview"', 1)[1].split(">", 1)[0])
        studio = read("templates/broadcast.html")
        self.assertIn('<label id="stream-category-label" for="stream-category">分類</label>', studio)
        self.assertIn('<div id="stream-category-covers" class="category-cover-picker" role="radiogroup" '
                      'aria-labelledby="stream-category-label" aria-describedby="stream-category-status" hidden></div>', studio)
        # 原本的 select 保留在 DOM 裡（tests/test_stream_category.py 也檢查）。
        self.assertIn('<select id="stream-category"', studio)
        package = read("deploy/package_release.py")
        for code in CATEGORY_COVERS:
            with self.subTest(code=code):
                self.assertIn(f'"static/img/categories/{code}.svg"', package)


class PremiumWiringTests(unittest.TestCase):
    def test_every_page_loads_premium_right_before_polish(self):
        for name in PAGES:
            with self.subTest(page=name):
                head = read(f"templates/{name}.html").split("</head>", 1)[0]
                links = re.findall(r'<link rel="stylesheet" href="[^"]*css/([\w-]+)\.css', head)
                # polish.css 仍是最後一個（tests/test_ui_polish.py）；premium.css 在它前面、其他樣式之後。
                self.assertEqual(links[-2:], ["premium", "polish"])
                self.assertLess(head.index("_platform_head.html"), head.index("css/premium.css"))

    def test_release_package(self):
        package = read("deploy/package_release.py")
        for name in ("static/css/premium.css", "static/fonts/InterVariable.woff2", "static/fonts/Inter-LICENSE.txt",
                     "PREMIUM-THEME.md"):
            with self.subTest(name=name):
                self.assertIn(f'"{name}"', package)
        self.assertIn('".woff2"', package)
        # 設計稿只是參考，不打包上線：開發與正式兩種封裝都不含 docs/。
        from deploy.package_release import release_files
        for production in (False, True):
            with self.subTest(production=production):
                names = [name for _path, name in release_files(BASE_DIR, production=production)]
                self.assertIn("static/fonts/InterVariable.woff2", names)
                self.assertFalse([name for name in names if name.startswith("docs/")])

    def test_design_references_are_kept_as_documents(self):
        folder = BASE_DIR / "docs/design/premium"
        self.assertEqual(sorted(path.name for path in folder.iterdir()),
                         ["Home.dc.html", "Light.dc.html", "Main.dc.html", "README.md"])
        self.assertIn("不打包上線", (folder / "README.md").read_text(encoding="utf-8"))

    def test_primary_buttons_use_the_gradient(self):
        premium = read("static/css/premium.css")
        block = premium.split("background: var(--primary-gradient);", 1)[0].rsplit("}", 1)[-1]
        for selector in (".nav-golive", "#start-broadcast", "#gift-open", "#send-button", ".live-card-cta",
                         '.auth-form button[type="submit"]'):
            with self.subTest(selector=selector):
                self.assertIn(selector, block)
        # 主播後台只有「開始直播」一個主按鈕（STUDIO-DASHBOARD.md）：聊天的「送出」不套漸層。
        self.assertNotIn(".studio-page #send-button", block)
        self.assertNotIn(".host-chat #send-button", block)

    def test_reduced_motion_turns_transitions_off(self):
        premium = read("static/css/premium.css")
        self.assertIn("--ease-duration: 180ms;", read("static/css/style.css"))
        motion = premium.split("@media (prefers-reduced-motion: reduce)", 1)
        self.assertEqual(len(motion), 2)
        self.assertIn("transition: none", motion[1])

    def test_glass_has_a_solid_fallback(self):
        premium = read("static/css/premium.css")
        self.assertIn("backdrop-filter: var(--glass-blur);", premium)
        fallback = premium.split("@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)))", 1)
        self.assertEqual(len(fallback), 2)
        self.assertIn("background: var(--glass-solid);", fallback[1].split("\n}\n", 1)[0])

    def test_gift_button_uses_a_line_icon(self):
        # 不用 emoji 當圖示：資訊列的「送禮」改用網站的線條圖示。
        page = read("templates/watch.html")
        button = page.split('<button id="gift-open"', 1)[1].split("</button>", 1)[0]
        self.assertIn("{{ icon('gift') }}送禮", button)
        self.assertNotIn("🎁", button)


if __name__ == "__main__":
    unittest.main()
