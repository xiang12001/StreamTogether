"""建立可供人工上傳的原始碼 ZIP；固定允許清單，不包含秘密或使用者資料。"""

import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import stat
import zipfile


PROJECT_ROOT = Path(__file__).resolve().parents[1]
ROOT_FILES = ("AGENTS.md", "README.md", "app.py", "auth.py", "chat.py", "database.py", "check.py",
              "gifts.py", "webrtc.py", "turn.py", "schema.sql", "schema.mysql.sql", "requirements.txt",
              "interactions.py", "interaction_store.py", "HOST-INTERACTIONS.md",
              "latency.py", "LATENCY-TEST.md", "quality.py", "VIEWER-QUALITY.md", "TWITCH-UI.md",
              "PERFORMANCE-MODE.md",
              "GIFT-3D.md",
              "live_info.py", "LIVE-INFO.md", "thumbnail.py", "PINNED-THUMBNAIL.md",
              "PIP-CAMERA.md",
              "channel_identity.py", "channel_store.py", "channel_migration.py", "MULTIROOM.md",
              "storage_errors.py",
              "rooms.py", "room_migration.py", "ROOM-ISOLATION.md",
              "channel_catalog.py", "channel_pages.py", "channel_page_migration.py", "CHANNEL-PAGES.md",
              "captions.py", "CAPTIONS.md",
              "cohost.py", "COHOST.md",
              "connection_stats.py", "CONNECTION-DASHBOARD.md",
              "audience.py", "AUDIENCE.md", "STRESS-TEST.md", "songs.py", "SONGS.md", "hype.py", "HYPE-TRAIN.md", "FILTERS-PLUS.md", "MUSIC-EXTRAS.md", "CAMERA-SWITCH.md", "LOW-LATENCY.md", "stream_categories.py", "latency_modes.py", "STREAM-CATEGORIES.md", "SCREEN-ONLY.md", "CAMERA-ADJUST.md",
              "SHARE-QR.md",
              "AR-GIFTS.md",
              "STUDIO-DASHBOARD.md",
              "WATCH-LAYOUT.md",
              # 應援棒人海（#114）：伺服器模組與說明文件。
              "crowd.py", "CROWD-LIGHTSTICKS.md",
              # 質感主題與分類封面：說明文件（設計稿 docs/design/premium/ 只是參考，不打包）。
              "PREMIUM-THEME.md",
              # 質感播放器：控制列與觀看頁整理的說明。
              "PREMIUM-PLAYER.md",
              # Demo 現場延遲檢查表（#124）。
              "DEMO-LATENCY.md",
              ".env.example", ".gitignore")
DEPLOY_FILES = ("__init__.py", "README.md", "DEPLOY.md", "setup.sh", "Caddyfile",
                "gunicorn.conf.py", "streamtogether.service", ".env.example", "caddy.env.example",
                "caddy.service.d/streamtogether.conf", "mysql/streamtogether.cnf", "requirements.txt",
                "wsgi.py", "check_config.py", "validate_caddy.py", "package_release.py",
                "backup_sqlite.py", "init_mysql.py", "migrate_sqlite_to_mysql.py",
                "coturn/turnserver.conf.example", "coturn/PORTS.md",
                "migrate_gifts.py", "rollback_gifts.py",
                "migrate_points_superchat.py", "rollback_points_superchat.py", "migrate_interactions.py",
                # 多房間 MySQL 遷移（docs/MULTIROOM-MYSQL.md）。
                "migrate_multiroom.py")

# 正式封裝不攜帶測試、開發指南或重新封裝工具；新增網站資源時須同步維護清單。
PRODUCTION_ROOT_FILES = ("app.py", "auth.py", "chat.py", "database.py", "check.py", "gifts.py", "webrtc.py", "turn.py",
                         "interactions.py", "interaction_store.py", "latency.py", "quality.py",
                         "live_info.py", "thumbnail.py", "channel_identity.py", "channel_store.py", "rooms.py",
                         "room_migration.py", "channel_migration.py", "storage_errors.py",
                         "channel_catalog.py", "channel_pages.py", "channel_page_migration.py", "captions.py",
                         "cohost.py", "connection_stats.py", "audience.py", "songs.py", "hype.py", "stream_categories.py", "latency_modes.py",
                         "crowd.py",
                         "schema.sql", "schema.mysql.sql", "requirements.txt")
PRODUCTION_DEPLOY_FILES = tuple(name for name in DEPLOY_FILES if name not in (
    "README.md", "DEPLOY.md", "coturn/PORTS.md", "package_release.py",
))
PRODUCTION_ASSET_FILES = (
    "templates/index.html", "templates/chat.html", "templates/broadcast.html", "templates/watch.html",
    "templates/login.html", "templates/register.html", "templates/logout.html",
    "templates/check.html", "static/js/check.js", "static/css/check.css",
    "templates/_account_nav.html", "templates/_chat_panel.html",
    "templates/_poll_panel.html",
    "templates/directory.html", "templates/channel_settings.html", "templates/channel_error.html",
    "templates/_channel_card.html", "templates/_channel_profile.html", "templates/_channel_form.html",
    "templates/_platform_head.html", "templates/_sidebar.html", "templates/_category_browser.html", "templates/_icons.html", "templates/_auth_brand.html",
    "templates/_share.html",
    # 應援棒人海的壓力測試控制台（CROWD_STRESS_ENABLED=1 才有這一頁）。
    "templates/stress_crowd.html",
    "static/css/platform.css", "static/css/shell.css", "static/css/watch.css", "static/css/home.css", "static/css/studio.css", "static/css/polish.css", "static/css/categories.css",
    "static/css/chat-compact.css",
    # 質感主題（PREMIUM-THEME.md）：細節樣式與 Inter 4.1 可變字型（OFL，授權一起附上；雜湊由 tests/test_premium_theme.py 鎖定）。
    "static/css/premium.css", "static/fonts/InterVariable.woff2", "static/fonts/Inter-LICENSE.txt",
    # 直播分類的封面插畫（300×400 SVG，不含 script、外部連結或嵌入圖片；tests/test_premium_theme.py 檢查）。
    "static/img/categories/singing.svg", "static/img/categories/instrument.svg", "static/img/categories/chatting.svg",
    "static/img/categories/gaming.svg", "static/img/categories/learning.svg", "static/img/categories/other.svg",
    "static/js/shell.js", "static/js/sidebar.js", "static/js/watch-ui.js",
    "static/js/directory.js", "static/js/channel-settings.js", "static/js/platform.js",
    "static/css/style.css", "static/css/chat.css", "static/css/media.css", "static/css/auth.css",
    "static/js/chat.js", "static/js/broadcast.js", "static/js/watch.js",
    "static/js/webrtc-common.js", "static/js/gifts.js", "static/js/danmaku.js", "static/js/studio-effects.js",
    "static/js/pip.js",
    "static/js/speech.js",
    "static/js/interactions.js",
    "static/js/connection-type.js",
    "static/js/latency-test.js",
    "static/js/viewer-quality.js",
    "static/js/theater.js",
    # 播放器全螢幕：整個播放器（影片＋疊加圖層）全螢幕。
    "static/js/player-fullscreen.js", "static/css/player-fullscreen.css",
    # 觀看頁版面改版（WATCH-LAYOUT.md）：聊天室在右與收合、送禮彈出選單、劇場與全螢幕的聊天欄。
    "static/js/watch-layout.js", "static/css/watch-layout.css",
    # 質感播放器（PREMIUM-PLAYER.md）：自訂控制列、齒輪選單、詳細統計資料、環境光與觀看頁整理；
    # chat-tidy.js 是觀看頁與聊天室頁共用的聊天室整理。
    "static/js/player-controls.js", "static/js/ambient-light.js", "static/js/chat-tidy.js",
    "static/css/premium-player.css",
    "static/js/live-info.js",
    "static/js/home.js",
    "static/js/chat-compose.js",
    "static/js/thumbnail.js",
    "static/js/performance.js", "static/js/audio-stats.js",
    "static/js/captions.js", "static/css/captions.css",
    # 即時通知：右上角的通知堆疊（上台申請、邀請、點歌）。
    "static/js/notify.js", "static/css/notify.css",
    "static/js/lyrics.js",
    "static/js/cohost-host.js", "static/js/cohost-guest.js", "static/js/cohost-layout.js",
    "static/js/stats-report.js", "static/js/connection-dashboard.js",
    "static/js/audience.js", "static/js/broadcast-resume.js", "static/js/songs.js", "static/js/hype.js", "static/js/filters-plus.js", "static/js/music-extras.js", "static/js/camera-switch.js", "static/js/low-latency.js", "static/js/stream-categories.js", "static/js/stream-category.js", "static/js/category-browser.js", "static/js/latency-audio.js", "static/js/latency-audio-worklet.js", "static/js/studio-layout.js", "static/js/auth-ui.js", "static/js/latency-mode.js", "static/js/quality-badge.js", "static/js/stream-source.js", "static/js/camera-adjust.js",
    # 分享直播（SHARE-QR.md）：qrcode-generator 2.0.4 原檔（MIT，開頭保留授權聲明）。
    # 主播後台三欄儀表板（STUDIO-DASHBOARD.md）：版面、圖示按鈕與活動紀錄。
    "static/js/studio-dashboard.js", "static/css/studio-dashboard.css",
    # 應援棒人海（CROWD-LIGHTSTICKS.md）：觀看頁與主播預覽的畫面。
    "static/js/crowd-lightsticks.js", "static/css/crowd-lightsticks.css",
    "static/js/crowd-stress.js", "static/css/crowd-stress.css",
    # 延遲量測模式（#124，LOW-LATENCY.md）：主播後台的開關與觀看頁的精簡顯示、連線路徑提示的樣式。
    "static/js/measure-mode.js", "static/css/measure-mode.css",
    "static/js/share-qr.js", "static/css/share-qr.css", "static/js/vendor/qrcode.js",
    "static/vendor/socket.io-4.8.4.min.js",
    "static/vendor/socket.io-LICENSE.txt",
    # 3D 禮物特效（GIFT-3D.md）：gift-fx.js 調度；Three.js r185（npm three@0.185.1，MIT）頁面載入後閒置時才載入。
    "static/js/gift-fx.js", "static/js/gift-3d.js", "static/css/gift-fx.css",
    "static/js/vendor/three/three.module.min.js", "static/js/vendor/three/three.core.min.js",
    "static/js/vendor/three/LICENSE.txt",
    # AR 禮物特效（AR-GIFTS.md）：ar-gifts.js 純邏輯、ar-worker.js 偵測（module worker）；
    # MediaPipe tasks-vision 1.2.3（npm，Apache-2.0）的模組版 bundle 與 wasm、
    # FaceDetector 的 blaze_face_short_range 模型（Apache-2.0）；主播開 AR 時才在工作執行緒載入。
    "static/js/ar-gifts.js", "static/js/ar-worker.js", "static/js/ar-render.js", "static/js/ar-studio.js",
    "static/js/vendor/mediapipe/vision_bundle.mjs",
    "static/js/vendor/mediapipe/wasm/vision_wasm_module_internal.js",
    "static/js/vendor/mediapipe/wasm/vision_wasm_module_internal.wasm",
    "static/js/vendor/mediapipe/blaze_face_short_range.tflite",
    "static/js/vendor/mediapipe/LICENSE.txt",
)


def release_files(root, *, production=False):
    root = Path(root).resolve()
    paths = [root / name for name in (PRODUCTION_ROOT_FILES if production else ROOT_FILES)]
    paths += [root / "deploy" / name for name in (PRODUCTION_DEPLOY_FILES if production else DEPLOY_FILES)]
    if production:
        paths += [root / name for name in PRODUCTION_ASSET_FILES]
    else:
        # .mjs／.wasm／.tflite：AR 禮物特效的 MediaPipe 模組、wasm 與模型（static/js/vendor/mediapipe）。
        # .woff2：Inter 字型（static/fonts）；.svg：分類封面插畫（static/img/categories）。
        for directory, suffixes in (("templates", {".html"}),
                                    ("static", {".css", ".js", ".md", ".txt", ".mjs", ".wasm", ".tflite",
                                                ".woff2", ".svg"}),
                                    ("tests", {".py", ".mjs"})):
            paths += [path for path in (root / directory).rglob("*") if path.is_file() and path.suffix in suffixes]
    for path in sorted(paths):
        relative = path.relative_to(root)
        linked_parent = production and any(parent.is_symlink() for parent in path.parents
                                          if parent != root and parent.is_relative_to(root))
        if not path.is_file() or path.is_symlink() or linked_parent or not path.resolve().is_relative_to(root):
            raise ValueError("發佈檔案缺少、為連結或超出專案範圍：" + relative.as_posix())
        if any(part in ("__pycache__", ".git", ".venv", "instance", "logs") for part in relative.parts):
            continue
        yield path, relative.as_posix()


def build_archive(root, destination, *, production=False):
    destination = Path(destination)
    if destination.suffix.lower() != ".zip":
        raise ValueError("發佈封裝必須使用新的 .zip 檔案。")
    # 先讀完固定清單，再建立輸出；缺少檔案不留下不完整封裝。
    payload = [(name, path.read_bytes()) for path, name in release_files(root, production=production)]
    manifest = {"format": 1, "profile": "production" if production else "development",
                "created_at": datetime.now(timezone.utc).isoformat(), "files": [
        {"path": name, "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data)}
        for name, data in payload
    ]}
    destination.parent.mkdir(parents=True, exist_ok=True)
    with destination.open("xb") as output:
        with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            for name, data in payload:
                _write_source(archive, name, data)
            _write_source(archive, "_release_manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8"))
    return {"files": len(payload), "sha256": hashlib.sha256(destination.read_bytes()).hexdigest()}


def _write_source(archive, name, data):
    # ZipFile.writestr 的預設為 0600；root 解壓後會讓服務帳號讀不到程式。
    # 封裝只有可發佈的原始碼及空白範本，明確指定 Unix 一般檔案 0644。
    info = zipfile.ZipInfo(name)
    info.create_system = 3
    info.external_attr = (stat.S_IFREG | 0o644) << 16
    info.compress_type = zipfile.ZIP_DEFLATED
    archive.writestr(info, data)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True)
    parser.add_argument("--production", action="store_true", help="僅封裝正式網站及部署必要檔案，排除測試與開發文件")
    args = parser.parse_args(argv)
    try:
        result = build_archive(PROJECT_ROOT, args.output, production=args.production)
    except FileExistsError:
        print("[FAIL] 輸出已存在，不覆蓋舊封裝；請使用另一個檔名。")
        return 1
    except (OSError, ValueError, zipfile.BadZipFile):
        print("[FAIL] 無法建立發佈封裝，請檢查完整檔案清單、輸出路徑與權限。")
        return 1
    print(json.dumps({"ok": True, **result}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
