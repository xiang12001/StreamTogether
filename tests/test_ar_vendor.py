"""AR 禮物特效（AR-GIFTS.md）：MediaPipe vendor 檔的雜湊與授權、.wasm／.mjs 的 MIME、打包清單。只讀檔案與暫存 SQLite。"""

import hashlib
import mimetypes
from pathlib import Path
import re
import tempfile
import unittest

import app as app_module
from app import create_app
from deploy import package_release


BASE_DIR = Path(__file__).resolve().parent.parent
VENDOR_DIR = "static/js/vendor/mediapipe"
# npm @mediapipe/tasks-vision@1.2.3（壓縮檔 sha512 已和 dist.integrity 核對）與官方 blaze_face_short_range
# （float16/1）。檔案都未修改；改版本時一起更新這裡、AR-GIFTS.md 與 PR 說明。
VENDOR_FILES = {
    f"{VENDOR_DIR}/vision_bundle.mjs": (155990, "fb0c02c296f44ce0cc324ba16bd646d8773eb4a7847db4019cc4d0430db7a9b5"),
    f"{VENDOR_DIR}/wasm/vision_wasm_module_internal.js":
        (336662, "d29996249490361715c769c6a49b43ad47e6ac9a28a8e8bce8d02b238e897851"),
    f"{VENDOR_DIR}/wasm/vision_wasm_module_internal.wasm":
        (14665738, "a269e84b12aefc93c9d6a4d62b01f41e5434a9fa941533bb8e75b1e3d1669e46"),
    f"{VENDOR_DIR}/blaze_face_short_range.tflite":
        (229746, "b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f"),
    f"{VENDOR_DIR}/LICENSE.txt": (12331, "8707eef0533987efc5b155d64761eeb6e20793f50b9bd1a68dad1cf4719d0ed8"),
}
MODEL_URL = ("https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/"
             "blaze_face_short_range.tflite")


def read_bytes(name):
    return (BASE_DIR / name).read_bytes()


def test_config(path):
    return {"TESTING": True, "SECRET_KEY": "ar-vendor-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(path), "MULTIROOM_ENABLED": False, "WEBRTC_STUN_URLS": "",
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None}


class MediaPipeVendorTests(unittest.TestCase):
    def test_vendor_files_match_locked_size_and_sha256(self):
        for name, (size, digest) in VENDOR_FILES.items():
            with self.subTest(file=name):
                data = read_bytes(name)
                self.assertEqual(len(data), size)
                self.assertEqual(hashlib.sha256(data).hexdigest(), digest)

    def test_only_the_module_build_and_model_are_shipped(self):
        # 一般 worker 版 wasm、.cjs、source map、型別檔與 README 都不複製；偵測固定用 module worker。
        shipped = {path.relative_to(BASE_DIR).as_posix() for path in (BASE_DIR / VENDOR_DIR).rglob("*") if path.is_file()}
        self.assertEqual(shipped, set(VENDOR_FILES))

    def test_bundle_exports_face_detector_and_loader_is_a_module(self):
        bundle = read_bytes(f"{VENDOR_DIR}/vision_bundle.mjs").decode("utf-8")
        self.assertRegex(bundle, r"export\{[^}]*\bas FaceDetector\b[^}]*\bas FilesetResolver\b")
        loader = read_bytes(f"{VENDOR_DIR}/wasm/vision_wasm_module_internal.js").decode("utf-8")
        self.assertTrue(loader.rstrip().endswith("export default ModuleFactory;"))
        model = read_bytes(f"{VENDOR_DIR}/blaze_face_short_range.tflite")
        self.assertEqual(model[4:8], b"TFL3", "TFLite 模型的檔頭")

    def test_license_and_record_in_the_guide(self):
        license_text = read_bytes(f"{VENDOR_DIR}/LICENSE.txt").decode("utf-8")
        self.assertTrue(license_text.lstrip().startswith("Apache License"))
        self.assertIn("Version 2.0, January 2004", license_text)
        guide = (BASE_DIR / "AR-GIFTS.md").read_text(encoding="utf-8")
        self.assertIn("`@mediapipe/tasks-vision` **1.2.3**", guide)
        self.assertIn(MODEL_URL, guide)
        self.assertIn("Licensed under Apache License, Version 2.0", guide)
        self.assertIn("odml.pa.googleapis.com", guide, "寫明 MediaPipe 內建的使用統計與處理方式")
        for name, (size, digest) in VENDOR_FILES.items():
            with self.subTest(file=name):
                self.assertIn(digest, guide)
                self.assertIn(f"{size:,}", guide)

    def test_binary_files_skip_line_ending_conversion(self):
        attributes = (BASE_DIR / ".gitattributes").read_text(encoding="utf-8").splitlines()
        self.assertIn("*.wasm binary", attributes)
        self.assertIn("*.tflite binary", attributes)


class MediaPipeReleaseTests(unittest.TestCase):
    def test_production_and_development_packages_include_the_vendor_files(self):
        development = {name for _path, name in package_release.release_files(BASE_DIR)}
        production = {name for _path, name in package_release.release_files(BASE_DIR, production=True)}
        for name in VENDOR_FILES:
            with self.subTest(file=name):
                self.assertIn(name, package_release.PRODUCTION_ASSET_FILES)
                self.assertIn(name, production)
                self.assertIn(name, development)
        self.assertIn("AR-GIFTS.md", package_release.ROOT_FILES)

    def test_production_package_includes_the_ar_scripts(self):
        for name in ("static/js/ar-gifts.js", "static/js/ar-worker.js"):
            with self.subTest(file=name):
                self.assertTrue((BASE_DIR / name).exists())
                self.assertIn(name, package_release.PRODUCTION_ASSET_FILES)

    def test_worker_loads_mediapipe_from_the_site_and_blocks_other_origins(self):
        # 偵測只在 module worker：MediaPipe 從同一個網站的 vendor 資料夾載入，外部請求（含使用統計）一律拒絕。
        worker = (BASE_DIR / "static/js/ar-worker.js").read_text(encoding="utf-8")
        self.assertIn('import("./vendor/mediapipe/vision_bundle.mjs")', worker)
        self.assertIn("installSameOriginGuard(globalThis);", worker)
        self.assertLess(worker.index("installSameOriginGuard(globalThis);"), worker.index("createDetectorHost({ scope: globalThis"))
        for name in ("ar-gifts.js", "ar-worker.js"):
            with self.subTest(file=name):
                source = (BASE_DIR / "static/js" / name).read_text(encoding="utf-8")
                self.assertNotRegex(source, r"https?://", "不從外部網址載入任何東西")


class StaticMimeTypeTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "ar-vendor.sqlite3"
        # 每個測試結束都登記回正確的類型，不影響其他測試。
        self.addCleanup(app_module.register_static_mime_types)

    def test_wasm_and_mjs_are_served_with_module_types_even_if_the_system_table_is_wrong(self):
        # 模擬 Windows 登錄檔把類型改掉：建立應用程式時要改回來。
        mimetypes.add_type("application/octet-stream", ".wasm")
        mimetypes.add_type("text/plain", ".mjs")
        client = create_app(test_config(self.path)).test_client()
        expected = {
            f"{VENDOR_DIR}/wasm/vision_wasm_module_internal.wasm": "application/wasm",
            f"{VENDOR_DIR}/vision_bundle.mjs": "text/javascript",
            f"{VENDOR_DIR}/wasm/vision_wasm_module_internal.js": "text/javascript",
        }
        for name, mimetype in expected.items():
            with self.subTest(file=name):
                response = client.get("/" + name)
                try:
                    self.assertEqual(response.status_code, 200)
                    self.assertEqual(response.mimetype, mimetype)
                finally:
                    response.close()
        model = client.get(f"/{VENDOR_DIR}/blaze_face_short_range.tflite")
        try:
            self.assertEqual(model.status_code, 200)
            self.assertEqual(model.get_data(), read_bytes(f"{VENDOR_DIR}/blaze_face_short_range.tflite"))
        finally:
            model.close()

    def test_caddy_proxies_static_files_without_changing_their_type(self):
        # Caddy 沒有 file_server、不改 Content-Type：類型由 Flask 決定；nosniff 讓瀏覽器不會自己猜。
        lines = [line.split("#", 1)[0].strip()
                 for line in (BASE_DIR / "deploy/Caddyfile").read_text(encoding="utf-8").splitlines()]
        directives = [line for line in lines if line]
        self.assertTrue(any(line.startswith("reverse_proxy 127.0.0.1:5000") for line in directives))
        self.assertFalse(any("file_server" in line for line in directives))
        # 只找設定 Content-Type 本身的指令；X-Content-Type-Options 不算。
        self.assertFalse(any(re.search(r"(?i)(?<![\w-])content-type(?![\w-])", line) for line in directives))
        self.assertIn("X-Content-Type-Options nosniff", directives)


if __name__ == "__main__":
    unittest.main()
