"""StreamTogether 本機網站、即時聊天室與 WebRTC signaling。"""

import os
from threading import RLock
from datetime import timedelta
from pathlib import Path

from dotenv import dotenv_values
from flask import Flask, jsonify, render_template, request
from flask_socketio import SocketIO

from auth import login_required, register_auth
from chat import ChatRateLimiter, PinnedMessage, register_chat_handlers, sync_chat_host
from database import create_store
from gifts import register_gift_handlers
from interactions import register_interaction_handlers
from latency import register_latency_handlers
from live_info import format_elapsed, public_live_info, register_live_info_handlers
from quality import register_quality_handlers
from thumbnail import register_thumbnail_handlers, thumbnail_data
from webrtc import DEFAULT_STUN_URLS, LiveRoom, ice_servers_from_setting, register_webrtc_handlers


BASE_DIR = Path(__file__).resolve().parent
# 固定 threading，避免本機額外安裝的非同步套件改變執行模式。
socketio = SocketIO(async_mode="threading")


def create_app(test_config=None):
    """建立 Flask 與 Socket.IO；系統環境變數優先於專案的 .env。"""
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
    )
    if test_config is not None:
        app.config.update(test_config)

    if not app.config["SECRET_KEY"] or not app.config["SECRET_KEY"].strip():
        raise RuntimeError("請依 README 在 .env 或環境變數設定 SECRET_KEY。")

    if not 1 <= app.config["SESSION_HOURS"] <= 168:
        raise RuntimeError("SESSION_HOURS 必須介於 1 至 168 小時。")
    app.config["PERMANENT_SESSION_LIFETIME"] = timedelta(hours=app.config["SESSION_HOURS"])
    app.config["WEBRTC_ICE_SERVERS"] = ice_servers_from_setting(app.config["WEBRTC_STUN_URLS"])
    app.extensions["webrtc_room"] = LiveRoom()
    # 聊天限流狀態只在記憶體；正式環境固定 1 個 worker，重新啟動即重設。
    app.extensions["chat_rate_limiter"] = ChatRateLimiter()
    app.extensions["chat_message_lock"] = RLock()
    # 置頂訊息只在記憶體、只屬於目前這一場；由 interactions.py 的主播管理設定，停播時清除。
    app.extensions["chat_pinned"] = PinnedMessage()
    store = create_store(app.config, BASE_DIR)
    app.extensions["db_store"] = store
    app.extensions["chat_store"] = store
    register_auth(app)

    socketio.init_app(app)
    revoke_chat = register_chat_handlers(socketio)
    # 開播、停播時通知聊天室目前的主播代號，用來顯示主播徽章（不存資料庫）。
    app.extensions["chat_host_changed"] = sync_chat_host
    revoke_broadcast = register_webrtc_handlers(socketio)
    register_gift_handlers(socketio)
    with app.app_context():
        register_interaction_handlers(socketio)
        register_latency_handlers(socketio)
        register_quality_handlers(socketio)
        register_live_info_handlers(socketio)
        register_thumbnail_handlers(socketio)

    def revoke_live_connections(token_hash):
        # HTTP 登出後，Socket.IO 的 session 副本仍存在；主動關閉相同登入的舊連線。
        revoke_chat(token_hash)
        revoke_broadcast(token_hash)

    app.extensions["auth_revoked_callback"] = revoke_live_connections
    # 首頁直播卡片的「已直播時間」在 JavaScript 載入前先由伺服器排好格式。
    app.jinja_env.filters["elapsed"] = format_elapsed

    def live_snapshot():
        # 直播卡片的公開資料：狀態、標題、主播名稱、觀看人數、已直播時間；不含帳號 id 或連線資訊。
        live_room = app.extensions["webrtc_room"]
        with live_room.lock:
            return public_live_info(live_room)

    @app.get("/")
    def index():
        # 先以載入當下的狀態顯示（不需要 JavaScript）；home.js 之後定期向 /api/live 更新。
        return render_template("index.html", live=live_snapshot())

    @app.get("/api/live")
    def live_status():
        response = jsonify(live_snapshot())
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.get("/api/live/thumbnail")
    def live_thumbnail():
        # 首頁直播卡片的縮圖（thumbnail.py）：只讀記憶體。版本必須是這一場的最新版本，換圖或停播後舊網址回 404。
        # 不留在瀏覽器或代理的快取裡；固定以 JPEG 回應，不讓瀏覽器猜測內容類型。
        live_room = app.extensions["webrtc_room"]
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
        return render_template("chat.html")

    @app.get("/broadcast")
    @login_required
    def broadcast():
        return render_template("broadcast.html")

    @app.get("/watch")
    def watch():
        return render_template("watch.html")

    @app.get("/api/ice")
    def ice_configuration():
        # 統一前端取得 ICE 的入口；未來可於此加入後端產生的短時效 TURN 憑證。
        response = jsonify(iceServers=app.config["WEBRTC_ICE_SERVERS"], iceTransportPolicy="all")
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.get("/health")
    def health():
        # 僅檢查應用程式存活，不回傳環境設定、憑證或資料庫資訊。
        return jsonify(status="ok", service="streamtogether")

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
