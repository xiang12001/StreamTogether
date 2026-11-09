"""僅供 Gunicorn 使用的正式入口，保留 Windows 的 python app.py。"""

import os

from werkzeug.middleware.proxy_fix import ProxyFix

from deploy.check_config import validate_settings


def create_application():
    # 不在匯入時建立資料庫；設定不完整時也不進入會初始化 schema 的工廠。
    if validate_settings(os.environ):
        raise RuntimeError("正式環境設定未通過；請先執行 python -m deploy.check_config。")
    from app import create_app

    application = create_app()
    # Caddy 保留原 Host；只信任單一 loopback 代理的來源 IP 與 HTTPS scheme。
    # 必須包住包含 Socket.IO middleware 的整個 WSGI 入口，才能正確檢查 wss Origin。
    application.wsgi_app = ProxyFix(application.wsgi_app, x_for=1, x_proto=1,
                                    x_host=0, x_port=0, x_prefix=0)
    return application
