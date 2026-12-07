"""StreamTogether 本機網站、即時聊天室與 WebRTC signaling。"""

import mimetypes
import os
import sqlite3
from threading import RLock
from datetime import timedelta
from pathlib import Path

from dotenv import dotenv_values
from flask import Flask, abort, g, jsonify, redirect, render_template, request, url_for
from flask_socketio import SocketIO

from auth import get_current_user, login_required, register_auth, session_token_hash
from check import register_check
from captions import register_caption_handlers
from cohost import register_cohost_handlers
from crowd import SOCKET_RESERVE, crowd_settings, issue_sim_token, register_crowd_handlers
from connection_stats import register_connection_stats_handlers
from audience import register_audience_handlers
from songs import register_song_handlers
from hype import register_hype_handlers
from chat import ChatRateLimiter, PinnedMessage, register_chat_handlers, sync_chat_host
from database import StorageError, create_store
from channel_pages import register_channel_pages
from gifts import register_gift_handlers
from interactions import register_interaction_handlers
from latency import register_latency_handlers
from live_info import format_elapsed, public_live_info, register_live_info_handlers
from stream_categories import DEFAULT_STREAM_CATEGORY, STREAM_CATEGORIES, STREAM_CATEGORY_LABELS, category_cards
from quality import register_quality_handlers
from thumbnail import register_thumbnail_handlers, thumbnail_data
from turn import ice_response, turn_from_settings
from webrtc import DEFAULT_STUN_URLS, LiveRoom, ice_servers_from_setting, register_webrtc_handlers
from rooms import RoomSocketIO, RoomUnavailable, using_room


BASE_DIR = Path(__file__).resolve().parent
# 固定 threading，避免本機額外安裝的非同步套件改變執行模式。
socketio = SocketIO(async_mode="threading")
# 靜態檔的 MIME 類型（AR 禮物特效，AR-GIFTS.md）：Windows 的 mimetypes 會讀登錄檔，其他程式可能把 .wasm、.mjs
# 改成別的類型或根本沒有。類型不對時瀏覽器拒絕把 .mjs 當模組執行（Caddy 另外送 nosniff），.wasm 也不能串流編譯。
STATIC_MIME_TYPES = {".wasm": "application/wasm", ".mjs": "text/javascript"}


def register_static_mime_types():
    """每次建立應用程式時重新登記；add_type 會先讀完系統設定，之後的查詢都用這裡的類型。"""
    for extension, mimetype in STATIC_MIME_TYPES.items():
        mimetypes.add_type(mimetype, extension)


def create_app(test_config=None):
    """建立 Flask 與 Socket.IO；系統環境變數優先於專案的 .env。"""
    register_static_mime_types()
    settings = {**dotenv_values(BASE_DIR / ".env"), **os.environ}
    app = Flask(__name__)
    app.config.from_mapping(
        SECRET_KEY=settings.get("SECRET_KEY"),
        PORT=int(settings.get("PORT") or "5000"),
        DEBUG=settings.get("FLASK_DEBUG", "0") == "1",
        DATABASE_BACKEND=settings.get("DATABASE_BACKEND") or "sqlite",
        SQLITE_PATH=settings.get("SQLITE_PATH") or "instance/streamtogether.sqlite3",
        MYSQL_HOST=settings.get("MYSQL_HOST") or "127.0.0.1",
        MYSQL_PORT=int(settings.get("MYSQL_PORT") or "3306"),
        MYSQL_DATABASE=settings.get("MYSQL_DATABASE") or "streamtogether",
        MYSQL_USER=settings.get("MYSQL_USER") or "",
        MYSQL_PASSWORD=settings.get("MYSQL_PASSWORD") or "",
        SESSION_HOURS=int(settings.get("SESSION_HOURS") or "12"),
        SESSION_COOKIE_HTTPONLY=True,
        SESSION_COOKIE_SAMESITE="Lax",
        SESSION_COOKIE_SECURE=settings.get("SESSION_COOKIE_SECURE", "0") == "1",
        WEBRTC_STUN_URLS=settings.get("WEBRTC_STUN_URLS", DEFAULT_STUN_URLS),
        # TURN（turn.py）：TURN_ENABLED 不是 1 時完全不動作。
        TURN_ENABLED=settings.get("TURN_ENABLED") or "0",
        TURN_URLS=settings.get("TURN_URLS") or "",
        TURN_SHARED_SECRET=settings.get("TURN_SHARED_SECRET") or "",
        TURN_TTL_SECONDS=settings.get("TURN_TTL_SECONDS") or "",
        TURN_RELAY_ONLY=settings.get("TURN_RELAY_ONLY") or "0",
        # 連麥（cohost.py，#24）：預設開啟；設 0 時頁面不顯示連麥、伺服器拒絕所有 cohost:* 事件。
        COHOST_ENABLED=settings.get("COHOST_ENABLED") or "1",
        # 每場觀眾上限（#40）：觀看分頁數，0 代表不限制；部署範本建議 12（主播上傳 6 Mbps ÷ 每人至少 0.5 Mbps）。
        VIEWER_LIMIT=settings.get("VIEWER_LIMIT") or "0",
        # 主播網路斷線後保留同一場的寬限秒數（#22）。
        BROADCAST_RESUME_GRACE_SECONDS=settings.get("BROADCAST_RESUME_GRACE_SECONDS") or "20",
        # 應援棒人海的壓力測試（crowd.py，CROWD-LIGHTSTICKS.md）：模擬觀眾只在 1 時出現（預設 0）；
        # 模擬人數上限 0～200（本機預設 200，部署範本建議 60）；連線容量對應 Gunicorn threads（預設 100）。
        CROWD_STRESS_ENABLED=settings.get("CROWD_STRESS_ENABLED") or "0",
        CROWD_SIM_MAX=settings.get("CROWD_SIM_MAX") or "200",
        SOCKET_CAPACITY=settings.get("SOCKET_CAPACITY") or "100",
        MULTIROOM_ENABLED=settings.get("MULTIROOM_ENABLED", "0") == "1",
        DEFAULT_CHANNEL_SLUG=settings.get("DEFAULT_CHANNEL_SLUG") or None,
    )
    if test_config is not None:
        app.config.update(test_config)
    # 功能旗標由唯讀結構檢查決定，不能以環境或測試設定跳過檢查。
    app.config["CHANNEL_PAGES_ENABLED"] = False

    if not app.config["SECRET_KEY"] or not app.config["SECRET_KEY"].strip():
        raise RuntimeError("請依 README 在 .env 或環境變數設定 SECRET_KEY。")

    cohost_setting = app.config["COHOST_ENABLED"]
    if isinstance(cohost_setting, str):
        if cohost_setting.strip() not in {"0", "1"}:
            raise RuntimeError("COHOST_ENABLED 必須是 0 或 1。")
        cohost_setting = cohost_setting.strip() == "1"
    app.config["COHOST_ENABLED"] = bool(cohost_setting)
    try:
        viewer_limit = int(str(app.config["VIEWER_LIMIT"]).strip())
    except ValueError:
        viewer_limit = -1
    if not 0 <= viewer_limit <= 1000:
        raise RuntimeError("VIEWER_LIMIT 必須是 0 至 1000 的整數（0 代表不限制）。")
    app.config["VIEWER_LIMIT"] = viewer_limit
    try:
        grace = float(str(app.config["BROADCAST_RESUME_GRACE_SECONDS"]).strip())
    except ValueError:
        grace = -1
    if not 0 < grace <= 120:
        raise RuntimeError("BROADCAST_RESUME_GRACE_SECONDS 必須介於 1 至 120 秒。")
    app.config["BROADCAST_RESUME_GRACE_SECONDS"] = grace
    crowd_settings(app.config)

    if not 1 <= app.config["SESSION_HOURS"] <= 168:
        raise RuntimeError("SESSION_HOURS 必須介於 1 至 168 小時。")
    app.config["PERMANENT_SESSION_LIFETIME"] = timedelta(hours=app.config["SESSION_HOURS"])
    app.config["WEBRTC_ICE_SERVERS"] = ice_servers_from_setting(app.config["WEBRTC_STUN_URLS"])
    app.config["WEBRTC_TURN"] = turn_from_settings(app.config)
    app.extensions["webrtc_room"] = LiveRoom()
    # 聊天限流狀態只在記憶體；正式環境固定 1 個 worker，重新啟動即重設。
    app.extensions["chat_rate_limiter"] = ChatRateLimiter()
    app.extensions["chat_message_lock"] = RLock()
    # 置頂訊息只在記憶體、只屬於目前這一場；由 interactions.py 的主播管理設定，停播時清除。
    app.extensions["chat_pinned"] = PinnedMessage()
    if app.config["MULTIROOM_ENABLED"]:
        # 必須在 create_store 之前拒絕未遷移的庫，避免啟動順便補結構；遷移只由工具明確執行。
        backend = str(app.config["DATABASE_BACKEND"]).strip().lower()
        if backend == "mysql":
            # 正式 MySQL（docs/MULTIROOM-MYSQL.md）：deploy.migrate_multiroom 完成 channels_v1、rooms_v1，
            # 資料都有頻道，且 root 已授權兩張表的 DELETE；pages_v1 決定是否開頻道頁。只讀，不寫入。
            import pymysql
            from deploy.migrate_multiroom import startup_readiness
            from deploy.migrate_sqlite_to_mysql import MigrationError
            try:
                app.config["CHANNEL_PAGES_ENABLED"] = startup_readiness(app.config)
            except (MigrationError, StorageError) as error:
                raise RuntimeError("多房間（MySQL）尚未就緒：" + str(error)) from None
            except pymysql.MySQLError:
                raise RuntimeError("多房間（MySQL）尚未就緒：無法讀取遷移狀態，請以 deploy.migrate_multiroom --check 確認。") from None
        elif backend != "sqlite":
            raise RuntimeError("DATABASE_BACKEND 只支援 sqlite 或 mysql。")
    if app.config["MULTIROOM_ENABLED"] and str(app.config["DATABASE_BACKEND"]).strip().lower() == "sqlite":
        # 本機 SQLite：三個階段由 channel_migration、room_migration、channel_page_migration 明確套用。
        from room_migration import check
        path = Path(app.config["SQLITE_PATH"])
        if not path.is_absolute():
            path = BASE_DIR / path
        try:
            ready = check(path)["status"] == "ready"
        except (OSError, ValueError, sqlite3.Error):
            raise RuntimeError("請先對隔離 SQLite 完成 channels_v1 與 rooms_v1 明確遷移。") from None
        if not ready:
            raise RuntimeError("請先完成 rooms_v1 遷移。")
        from channel_page_migration import check as check_pages
        try:
            pages_status = check_pages(path)["status"]
            if pages_status not in {"ready", "migration_needed"}:
                raise ValueError("未知的 pages_v1 狀態。")
        except (OSError, ValueError, sqlite3.Error):
            raise RuntimeError("pages_v1 結構檢查失敗，請檢查隔離 SQLite；啟動不會自動遷移。") from None
        # 尚未遷移時保留 PR18；部分或遭修改的結構已在建立 store 前拒絕。
        app.config["CHANNEL_PAGES_ENABLED"] = pages_status == "ready"
    store = create_store(app.config, BASE_DIR)
    app.extensions["db_store"] = store
    app.extensions["chat_store"] = store
    register_auth(app)
    register_check(app)

    socketio.init_app(app)
    routed_socketio = RoomSocketIO(socketio, app)
    app.extensions["room_socketio"] = routed_socketio
    app.extensions["room_registry"] = routed_socketio.registry
    revoke_chat = register_chat_handlers(routed_socketio)
    # 開播、停播時通知聊天室目前的主播代號，用來顯示主播徽章（不存資料庫）。
    app.extensions["chat_host_changed"] = sync_chat_host
    revoke_broadcast = register_webrtc_handlers(routed_socketio)
    with app.app_context():
        register_gift_handlers(routed_socketio)
        register_interaction_handlers(routed_socketio)
        register_latency_handlers(routed_socketio)
        register_quality_handlers(routed_socketio)
        register_live_info_handlers(routed_socketio)
        register_thumbnail_handlers(routed_socketio)
        register_caption_handlers(routed_socketio)
        revoke_cohost = register_cohost_handlers(routed_socketio)
        register_connection_stats_handlers(routed_socketio)
        register_audience_handlers(routed_socketio)
        register_song_handlers(routed_socketio)
        register_hype_handlers(routed_socketio)
        # 應援棒人海（crowd.py）：總開關、每秒統計與成員。
        register_crowd_handlers(routed_socketio)

    def revoke_live_connections(token_hash):
        # HTTP 登出後，Socket.IO 的 session 副本仍存在；主動關閉相同登入的舊連線。
        revoke_chat(token_hash)
        if app.config["MULTIROOM_ENABLED"]:
            for context in routed_socketio.registry.snapshot():
                with using_room(context):
                    revoke_broadcast(token_hash)
                    revoke_cohost(token_hash)
        else:
            revoke_broadcast(token_hash)
            revoke_cohost(token_hash)

    app.extensions["auth_revoked_callback"] = revoke_live_connections
    # 首頁直播卡片的「已直播時間」在 JavaScript 載入前先由伺服器排好格式。
    app.jinja_env.filters["elapsed"] = format_elapsed
    # 直播分類（#72）：主播後台的下拉選單、首頁的分類卡片與標籤在 JavaScript 載入前先由伺服器畫好。
    app.jinja_env.globals["stream_categories"] = STREAM_CATEGORIES
    app.jinja_env.globals["stream_category_labels"] = STREAM_CATEGORY_LABELS
    app.jinja_env.globals["default_stream_category"] = DEFAULT_STREAM_CATEGORY

    def http_room():
        if not app.config["MULTIROOM_ENABLED"]:
            return None
        slug = request.args.get("channel") or app.config["DEFAULT_CHANNEL_SLUG"]
        if slug is None:
            abort(400, "請指定 channel。")
        return select_http_room(slug)

    def select_http_room(slug):
        # 固定頻道網址與既有 query 路由共用相同的房間選擇及錯誤處理。
        try:
            context = routed_socketio.registry.get(slug)
            g.selected_room = context
            return context
        except RoomUnavailable:
            abort(404)
        except StorageError:
            abort(503)

    @app.context_processor
    def room_template_context():
        context = getattr(g, "selected_room", None)
        return {"socket_channel": context.slug if context is not None else ""}

    @app.get("/api/channel/me")
    @login_required
    def my_channel():
        if not app.config["MULTIROOM_ENABLED"]:
            abort(404)
        channel = store.own_channel(session_token_hash())
        if channel is None:
            abort(404)
        response = jsonify(slug=channel["slug"], display_name=channel["display_name"])
        response.headers["Cache-Control"] = "no-store"
        return response

    def live_snapshot():
        # 直播卡片的公開資料：狀態、標題、主播名稱、觀看人數、已直播時間；不含帳號 id 或連線資訊。
        context = http_room()
        live_room = context.extensions["webrtc_room"] if context else app.extensions["webrtc_room"]
        with live_room.lock:
            return public_live_info(live_room)

    @app.get("/")
    def index():
        # 先以載入當下的狀態顯示（不需要 JavaScript）；home.js 之後定期向 /api/live 更新。
        live = live_snapshot()
        # 「瀏覽分類」（#72）：單房間最多一場，直播中的那個分類算 1。
        counts = {live["category"]: 1} if live.get("live") else {}
        return render_template("index.html", live=live, category_cards=category_cards(counts))

    @app.get("/api/live")
    def live_status():
        response = jsonify(live_snapshot())
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.get("/api/live/thumbnail")
    def live_thumbnail():
        # 首頁直播卡片的縮圖（thumbnail.py）：只讀記憶體。版本必須是這一場的最新版本，換圖或停播後舊網址回 404。
        # 不留在瀏覽器或代理的快取裡；固定以 JPEG 回應，不讓瀏覽器猜測內容類型。
        context = http_room()
        live_room = context.extensions["webrtc_room"] if context else app.extensions["webrtc_room"]
        with live_room.lock:
            data = thumbnail_data(live_room, request.args.get("v"))
        if data is None:
            return "", 404, {"Cache-Control": "no-store"}
        response = app.response_class(data, mimetype="image/jpeg")
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Content-Security-Policy"] = "default-src 'none'"
        return response

    @app.get("/chat")
    @login_required
    def chat():
        http_room()
        return render_template("chat.html")

    @app.get("/broadcast")
    @login_required
    def broadcast():
        context = http_room()
        if context is not None:
            user = get_current_user()
            if user is None:
                return redirect(url_for("auth.login", next=request.full_path.rstrip("?")))
            if context.owner_user_id != user["id"]:
                abort(403)
        return render_template("broadcast.html")

    @app.get("/watch")
    def watch():
        http_room()
        return render_template("watch.html")

    def crowd_room():
        context = http_room()
        extensions = context.extensions if context else app.extensions
        return extensions["webrtc_room"], extensions["crowd"]

    @app.get("/stress/crowd")
    @login_required
    def crowd_stress():
        # 應援棒人海的壓力測試控制台（CROWD-LIGHTSTICKS.md）：伺服器設定 CROWD_STRESS_ENABLED=1 才有這一頁，
        # 只有目前開播的主播能用（其他人看到說明、HTTP 403）。模擬連線的憑證另由 /api/crowd/sim-token 取得。
        if not app.config["CROWD_STRESS_ENABLED"]:
            abort(404)
        live_room, _ = crowd_room()
        user, token_hash = get_current_user(), session_token_hash()
        with live_room.lock:
            allowed = (user is not None and live_room.stream_id is not None
                       and live_room.broadcaster_user_id == user["id"] and live_room.broadcaster_session_id == token_hash)
            crowd_on = live_room.crowd_enabled
        response = app.make_response((render_template(
            "stress_crowd.html", allowed=allowed, crowd_on=crowd_on, sim_max=app.config["CROWD_SIM_MAX"],
            socket_capacity=app.config["SOCKET_CAPACITY"], socket_reserve=SOCKET_RESERVE,
        ), 200 if allowed else 403))
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.post("/api/crowd/sim-token")
    @login_required
    def crowd_sim_token():
        if not app.config["CROWD_STRESS_ENABLED"]:
            abort(404)
        # 只收 JSON：跨站表單送不出這種請求（另有 SameSite=Lax 的登入 cookie）。
        if not request.is_json:
            return jsonify(ok=False, code="JSON_REQUIRED", error="請用 JSON 送出。"), 415
        live_room, crowd = crowd_room()
        try:
            user, token_hash = get_current_user(), session_token_hash()
        except StorageError:
            return jsonify(ok=False, code="STORAGE_ERROR", error="暫時無法驗證登入，請稍後再試。"), 503
        payload, failure = issue_sim_token(live_room, crowd, user, token_hash, app.config)
        if failure is not None:
            code, message, status = failure
            response = jsonify(ok=False, code=code, error=message)
            response.status_code = status
        else:
            response = jsonify(payload)
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.get("/api/ice")
    def ice_configuration():
        # 統一前端取得 ICE 的入口：STUN 加上每次重新產生的短時效 TURN 帳密（訪客觀眾同樣需要）。
        response = jsonify(ice_response(app.config["WEBRTC_ICE_SERVERS"], app.config["WEBRTC_TURN"]))
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.get("/health")
    def health():
        # 僅檢查應用程式存活，不回傳環境設定、憑證或資料庫資訊。
        return jsonify(status="ok", service="streamtogether")

    if app.config["CHANNEL_PAGES_ENABLED"]:
        # 保留既有 index endpoint／URL，只在 readiness 通過時換成頻道目錄。
        app.view_functions["index"] = register_channel_pages(app, select_http_room)

    return app


if __name__ == "__main__":
    app = create_app()
    # 僅供本機開發，固定綁定 loopback；正式服務會另以部署設定啟動。
    socketio.run(
        app,
        host="127.0.0.1",
        port=app.config["PORT"],
        debug=app.debug,
        use_reloader=False,
        allow_unsafe_werkzeug=True,
    )
