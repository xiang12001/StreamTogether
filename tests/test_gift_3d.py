"""3D 禮物特效（GIFT-3D.md，#94）：Three.js vendor 檔的雜湊、範本掛勾與打包清單。只讀檔案與暫存 SQLite。"""

import hashlib
from pathlib import Path
import re
import tempfile
import unittest

from app import create_app
from deploy import package_release
from tests.helpers import login_user


BASE_DIR = Path(__file__).resolve().parent.parent
VENDOR_DIR = "static/js/vendor/three"
# npm three@0.185.1（dist.integrity 已在下載時核對），兩個 build 檔都未修改。改版本時要一起更新這裡、GIFT-3D.md 與 PR 說明。
VENDOR_SHA256 = {
    f"{VENDOR_DIR}/three.module.min.js": "86bcee248b64f44bcfc23c331ae74619061957d59cab040171dcb6fb5900beb6",
    f"{VENDOR_DIR}/three.core.min.js": "05b2609338c76cd65daf74f3ac515bc9a5045e1b3b33edc07d8c9bd55250fa90",
    f"{VENDOR_DIR}/LICENSE.txt": "8b378ebe60e2fe500158cb0ac71cb5e8b7d92953c2abcc63a0eb90499653b5bc",
}
# 第一個 3D 禮物的卡頓主要來自環境圖：RoomEnvironment.js 與 PMREMGenerator 已拿掉，改用程式畫的 matcap。
REMOVED_VENDOR_FILES = (f"{VENDOR_DIR}/RoomEnvironment.js",)
LICENSE_HEADER = "/**\n * @license\n * Copyright 2010-2026 Three.js Authors\n * SPDX-License-Identifier: MIT\n */\n"


def read_bytes(name):
    return (BASE_DIR / name).read_bytes()


class ThreeVendorTests(unittest.TestCase):
    def test_vendor_files_match_locked_sha256(self):
        for name, expected in VENDOR_SHA256.items():
            with self.subTest(file=name):
                self.assertEqual(hashlib.sha256(read_bytes(name)).hexdigest(), expected)

    def test_builds_keep_the_license_header_and_load_each_other_by_relative_path(self):
        module = read_bytes(f"{VENDOR_DIR}/three.module.min.js").decode("utf-8")
        core = read_bytes(f"{VENDOR_DIR}/three.core.min.js").decode("utf-8")
        self.assertTrue(module.startswith(LICENSE_HEADER))
        self.assertTrue(core.startswith(LICENSE_HEADER))
        self.assertIn('from"./three.core.min.js"', module, "three.module 需要同資料夾的 three.core")
        license_text = read_bytes(f"{VENDOR_DIR}/LICENSE.txt").decode("utf-8")
        self.assertTrue(license_text.startswith("The MIT License"))
        self.assertIn("three.js authors", license_text)

    def test_room_environment_and_pmrem_are_gone(self):
        for name in REMOVED_VENDOR_FILES:
            with self.subTest(file=name):
                self.assertFalse((BASE_DIR / name).exists())
                self.assertNotIn(name, package_release.PRODUCTION_ASSET_FILES)
        for name in GIFT_FX_ASSETS[:2]:
            source = (BASE_DIR / name).read_text(encoding="utf-8")
            with self.subTest(file=name):
                self.assertNotRegex(source, r"RoomEnvironment|PMREMGenerator|MeshStandardMaterial|MeshPhysicalMaterial",
                                    "金屬感改用 matcap，不需要環境圖與 PBR 材質")

    def test_documentation_records_version_and_hashes(self):
        guide = (BASE_DIR / "GIFT-3D.md").read_text(encoding="utf-8")
        self.assertIn("0.185.1", guide)
        for digest in VENDOR_SHA256.values():
            with self.subTest(digest=digest[:12]):
                self.assertIn(digest, guide)


GIFT_FX_ASSETS = ("static/js/gift-fx.js", "static/js/gift-3d.js", "static/css/gift-fx.css")
PAGES = {"watch": ("templates/watch.html", "js/watch.js", "static/js/watch.js"),
         "studio": ("templates/broadcast.html", "js/broadcast.js", "static/js/broadcast.js")}


def config(path):
    return {"TESTING": True, "SECRET_KEY": "gift-3d-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(path), "MULTIROOM_ENABLED": False, "WEBRTC_STUN_URLS": "",
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None}


class TemplateHookTests(unittest.TestCase):
    """範本只加最小的掛勾：載入 gift-fx.js／gift-fx.css，主播後台多一個「預覽特效」選單。"""

    def test_gift_fx_loads_before_the_page_script_and_styles_before_polish(self):
        for page, (template, page_script, _) in PAGES.items():
            head = (BASE_DIR / template).read_text(encoding="utf-8").split("</head>", 1)[0]
            with self.subTest(page=page):
                self.assertLess(head.index("js/gift-fx.js"), head.index(page_script),
                                "gift-fx.js 要先建立 globalThis.StreamTogetherGiftFx")
                self.assertLess(head.index("css/gift-fx.css"), head.index("css/polish.css"))
                self.assertNotIn("vendor/three", head, "Three.js 由 gift-fx.js 在頁面載入後閒置時 dynamic import")

    def test_rendered_pages_carry_the_hooks_and_the_studio_preview_menu(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        app = create_app(config(Path(directory.name) / "gift3d.sqlite3"))
        watch = app.test_client().get("/watch").get_data(as_text=True)
        studio = login_user(app, username="特效主播").get("/broadcast").get_data(as_text=True)
        for page, html in (("watch", watch), ("studio", studio)):
            with self.subTest(page=page):
                self.assertIn("js/gift-fx.js", html)
                self.assertIn("css/gift-fx.css", html)
                self.assertEqual(html.count('id="gift-fx-toggle"'), 1)
                self.assertEqual(html.count('id="gift-layer"'), 1)
        self.assertEqual(studio.count('id="gift-preview"'), 1)
        menu = studio.split('id="gift-preview"', 1)[1].split("</select>", 1)[0]
        self.assertEqual(re.findall(r'<option value="(\w*)"', menu), ["", "crown", "rocket", "cake", "rose"])
        labels = re.findall(r'<option value="\w+">([^<]*)</option>', menu)
        self.assertEqual(labels, ["皇冠級", "火箭級", "蛋糕級", "玫瑰級"], "選項只寫等級，不寫點數")
        self.assertNotIn('id="gift-preview"', watch, "預覽特效只在主播後台")

    def test_page_scripts_only_use_the_global_hook(self):
        for page, (_, _, script) in PAGES.items():
            source = (BASE_DIR / script).read_text(encoding="utf-8")
            imports = "\n".join(line for line in source.splitlines() if line.startswith("import ") or " from \"" in line)
            with self.subTest(page=page):
                self.assertIn(f'globalThis.StreamTogetherGiftFx?.attach({{ page: "{page}"', source)
                self.assertNotRegex(imports, r"gift-fx|gift-3d|three", "Codex 的頁面測試只認既有的 import")

    def test_only_the_studio_passes_viewer_sessions_for_the_outbound_safeguard(self):
        def attach_call(script):
            source = (BASE_DIR / script).read_text(encoding="utf-8")
            return source.split("globalThis.StreamTogetherGiftFx?.attach(", 1)[1].split("?? null", 1)[0]

        self.assertIn("sessions: () => [...peers.values()].map((peer) => peer.session)",
                      attach_call(PAGES["studio"][2]), "主播頁的保險要讀每位觀眾連線的 getStats")
        self.assertNotIn("sessions", attach_call(PAGES["watch"][2]), "觀看頁不送影像，沒有保險")


class GiftEffectsReleaseTests(unittest.TestCase):
    def test_release_lists_include_vendor_files_and_guide(self):
        for name in [*VENDOR_SHA256, *GIFT_FX_ASSETS]:
            with self.subTest(asset=name):
                self.assertIn(name, package_release.PRODUCTION_ASSET_FILES)
        self.assertIn("GIFT-3D.md", package_release.ROOT_FILES)
        self.assertNotIn("GIFT-3D.md", package_release.PRODUCTION_ROOT_FILES, "正式封裝不帶開發文件")


if __name__ == "__main__":
    unittest.main()
