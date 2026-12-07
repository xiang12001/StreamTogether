"""唯讀檢查正式環境設定；不建立 Flask、不連線資料庫或開啟連接埠。"""

import argparse
import ast
import json
import os
from pathlib import Path
import re
import stat

from dotenv import dotenv_values

from channel_identity import canonicalize_slug
from turn import turn_urls_from_setting, valid_turn_secret, valid_turn_ttl


PROJECT_ROOT = Path(__file__).resolve().parents[1]


def load_settings(env_file=None, environ=None):
    settings = {}
    if env_file is not None:
        path = Path(env_file)
        if not path.is_file():
            raise ValueError("找不到環境設定檔。")
        settings.update(dotenv_values(path, interpolate=False))
    settings.update(os.environ if environ is None else environ)
    return settings


def valid_default_channel(value):
    """多房間的預設頻道：必須已是正規的頻道網址（不能是保留字，也不能依賴大小寫轉換）。"""
    if not isinstance(value, str):
        return False
    try:
        return canonicalize_slug(value) == value
    except ValueError:
        return False


def valid_domain(value):
    if not isinstance(value, str) or len(value) > 253 or value != value.strip():
        return False
    if value.endswith((".example", ".test", ".invalid", ".localhost")) or value in ("localhost", "example.com"):
        return False
    # 使用 DNS hostname，排除 scheme、port、path、萬用字元及 Caddyfile token 注入。
    labels = value.split(".")
    return len(labels) >= 2 and not all(label.isdigit() for label in labels) and all(
        re.fullmatch(r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?", label)
        for label in labels
    )


def valid_email(value):
    return isinstance(value, str) and re.fullmatch(
        r"[A-Za-z0-9._%+-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,}", value
    ) is not None


def validate_turn(settings):
    """TURN 關閉時要完全空白，開啟時要完整；錯誤訊息不含設定值。"""
    enabled = str(settings.get("TURN_ENABLED") or "0")
    relay_only = str(settings.get("TURN_RELAY_ONLY") or "0")
    if enabled == "0":
        if settings.get("TURN_SHARED_SECRET") or settings.get("TURN_URLS") or relay_only != "0":
            return ["TURN：TURN_ENABLED=0 時，TURN_URLS、TURN_SHARED_SECRET 保持空白，TURN_RELAY_ONLY 為 0。"]
        return []
    errors = []
    if enabled != "1":
        errors.append("TURN_ENABLED：只能是 0 或 1。")
    try:
        urls = turn_urls_from_setting(settings.get("TURN_URLS") or "")
        if not urls:
            errors.append("TURN_URLS：啟用 TURN 時必須填入 turn:／turns: 網址。")
    except RuntimeError as error:
        errors.append(str(error))
    if not valid_turn_secret(settings.get("TURN_SHARED_SECRET")):
        errors.append("TURN_SHARED_SECRET：需使用至少 32 字元的獨立隨機密鑰，且與 coturn 設定相同。")
    if settings.get("TURN_SHARED_SECRET") and settings.get("TURN_SHARED_SECRET") == settings.get("SECRET_KEY"):
        errors.append("TURN_SHARED_SECRET：不可與 SECRET_KEY 相同。")
    if settings.get("TURN_TTL_SECONDS") and valid_turn_ttl(settings.get("TURN_TTL_SECONDS")) is None:
        errors.append("TURN_TTL_SECONDS：必須介於 600 至 86400。")
    if relay_only not in ("0", "1"):
        errors.append("TURN_RELAY_ONLY：只能是 0 或 1。")
    return errors


def validate_settings(settings):
    errors = []
    if not valid_domain(settings.get("APP_DOMAIN")):
        errors.append("APP_DOMAIN：需填入已確認的公網 DNS 網域，不含協定、連接埠或路徑。")
    email = settings.get("ACME_EMAIL", "")
    if not valid_email(email):
        errors.append("ACME_EMAIL：需填入可收信的憑證聯絡信箱。")
    secret = settings.get("SECRET_KEY", "")
    if not isinstance(secret, str) or len(secret) < 32 or not secret.strip() or secret.lower().startswith(("change", "replace", "example")):
        errors.append("SECRET_KEY：需使用至少 32 字元的獨立隨機密鑰。")
    if str(settings.get("FLASK_DEBUG", "0")) != "0":
        errors.append("FLASK_DEBUG：正式環境必須為 0。")
    if str(settings.get("SESSION_COOKIE_SECURE", "0")) != "1":
        errors.append("SESSION_COOKIE_SECURE：HTTPS 正式環境必須為 1。")
    if str(settings.get("DATABASE_BACKEND", "")).lower() != "mysql":
        errors.append("DATABASE_BACKEND：此正式部署範本使用 mysql，本機 SQLite 設定不需更改。")
    elif settings.get("MULTIROOM_ENABLED") not in ("0", "1"):
        errors.append("MULTIROOM_ENABLED：正式 MySQL 部署必須明確設定為 0（單房間）或 1（多房間）。")
    elif settings.get("MULTIROOM_ENABLED") == "1" and not valid_default_channel(settings.get("DEFAULT_CHANNEL_SLUG")):
        # 遷移是否完成由網站啟動時檢查（deploy.migrate_multiroom）；這裡只看設定，不連資料庫。
        errors.append("DEFAULT_CHANNEL_SLUG：多房間必須指定 Demo 主播頻道的網址（小寫英數與連字號，3～48 字）；"
                      "舊的 /watch、QR、/check 與 smoke 都會用到。")
    if settings.get("MYSQL_HOST") != "127.0.0.1":
        errors.append("MYSQL_HOST：此單機範本只允許 127.0.0.1，不對外連線 MySQL。")
    if str(settings.get("MYSQL_PORT", "3306")) != "3306":
        errors.append("MYSQL_PORT：此部署範本預期 3306。")
    for name, limit in (("MYSQL_DATABASE", 64), ("MYSQL_USER", 32)):
        value = settings.get(name, "")
        if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0," + str(limit - 1) + r"}", value):
            errors.append(name + "：需使用英文字母開頭的文字、數字與底線。")
    mysql_user = settings.get("MYSQL_USER")
    if isinstance(mysql_user, str) and mysql_user.lower() in ("root", "mysql", "admin"):
        errors.append("MYSQL_USER：不可使用管理員帳號。")
    password = settings.get("MYSQL_PASSWORD", "")
    if not isinstance(password, str) or len(password) < 16 or not password.strip() or password.lower().startswith(("change", "replace", "example")):
        errors.append("MYSQL_PASSWORD：需使用至少 16 字元的獨立密碼。")
    try:
        if not 1 <= int(settings.get("SESSION_HOURS", "12")) <= 168:
            raise ValueError
    except (TypeError, ValueError):
        errors.append("SESSION_HOURS：必須介於 1 至 168。")
    if str(settings.get("PORT", "5000")) != "5000":
        errors.append("PORT：Gunicorn 與 Caddy 範本固定使用本機 5000。")
    errors += validate_turn(settings)
    if str(settings.get("COHOST_ENABLED") or "1") not in ("0", "1"):
        errors.append("COHOST_ENABLED：只能是 0 或 1（連麥功能開關，預設 1）。")
    limit = str(settings.get("VIEWER_LIMIT") or "0").strip()
    if not limit.isdigit() or not 0 <= int(limit) <= 1000:
        errors.append("VIEWER_LIMIT：必須是 0 至 1000 的整數（0 代表不限制，建議 12）。")
    grace = str(settings.get("BROADCAST_RESUME_GRACE_SECONDS") or "20").strip()
    if not grace.isdigit() or not 1 <= int(grace) <= 120:
        errors.append("BROADCAST_RESUME_GRACE_SECONDS：必須是 1 至 120 的整數秒（預設 20）。")
    # 應援棒人海的壓力測試（CROWD-LIGHTSTICKS.md）：範圍與 crowd.py 相同；正式範本預設關閉。
    if str(settings.get("CROWD_STRESS_ENABLED") or "0") not in ("0", "1"):
        errors.append("CROWD_STRESS_ENABLED：只能是 0 或 1（壓力測試的模擬觀眾，預設 0）。")
    sim_max = str(settings.get("CROWD_SIM_MAX") or "200").strip()
    if not sim_max.isdigit() or not 0 <= int(sim_max) <= 200:
        errors.append("CROWD_SIM_MAX：必須是 0 至 200 的整數（模擬觀眾上限，建議 60）。")
    capacity = str(settings.get("SOCKET_CAPACITY") or "100").strip()
    if not capacity.isdigit() or not 31 <= int(capacity) <= 10000:
        errors.append("SOCKET_CAPACITY：必須是 31 至 10000 的整數（對應 Gunicorn threads，預設 100）。")
    for name in ("SECRET_KEY", "MYSQL_PASSWORD", "APP_DOMAIN", "ACME_EMAIL"):
        value = settings.get(name)
        if isinstance(value, str) and any(ord(char) < 32 or ord(char) == 127 for char in value):
            errors.append(name + "：不可包含控制字元。")
    return errors


def validate_templates(root=PROJECT_ROOT):
    root = Path(root)
    errors = []
    try:
        config_path = root / "deploy" / "gunicorn.conf.py"
        tree = ast.parse(config_path.read_text(encoding="utf-8"))
        values = {}
        for node in tree.body:
            if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
                try:
                    values[node.targets[0].id] = ast.literal_eval(node.value)
                except (ValueError, TypeError):
                    pass
        expected = {"workers": 1, "worker_class": "gthread", "threads": 100,
                    "bind": "127.0.0.1:5000", "preload_app": False,
                    "wsgi_app": "deploy.wsgi:create_application()"}
        for key, expected_value in expected.items():
            if values.get(key) != expected_value:
                errors.append("Gunicorn 設定不符合單一 worker／loopback 部署：" + key)
        caddy = (root / "deploy" / "Caddyfile").read_text(encoding="utf-8")
        if "{$APP_DOMAIN}" not in caddy or "127.0.0.1:5000" not in caddy or "reverse_proxy" not in caddy:
            errors.append("Caddyfile 缺少網域或 loopback 反向代理。")
        if re.search(r"(?m)^\s*(?:auto_https\s+off|tls\s+internal|http://)", caddy):
            errors.append("Caddyfile 不得停用公網 HTTPS。")
        unit = (root / "deploy" / "streamtogether.service").read_text(encoding="utf-8")
        for setting in ("User=streamtogether", "Group=streamtogether", "EnvironmentFile=/etc/streamtogether/streamtogether.env",
                        "WorkingDirectory=/opt/streamtogether", "Restart=on-failure", "NoNewPrivileges=true"):
            if setting not in unit:
                errors.append("systemd 缺少必要設定：" + setting)
        if "allow_unsafe_werkzeug" in unit or "python app.py" in unit or "--preload" in unit:
            errors.append("正式服務不可使用開發伺服器或 preload。")
        for path in (root / "deploy").rglob("*.sh"):
            raw = path.read_bytes()
            if raw.startswith(b"\xef\xbb\xbf") or b"\r" in raw or not raw.startswith(b"#!/usr/bin/env bash\n"):
                errors.append("Bash 腳本必須使用 LF、UTF-8 無 BOM 與正確 shebang。")
    except (OSError, SyntaxError, UnicodeError):
        errors.append("無法讀取或解析部署範本。")
    return errors


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", required=True)
    parser.add_argument("--json", action="store_true", help="只輸出不含設定值的 JSON 結果")
    args = parser.parse_args(argv)
    try:
        settings = load_settings(args.env_file)
        errors = validate_settings(settings) + validate_templates()
        if os.name == "posix" and stat.S_IMODE(Path(args.env_file).stat().st_mode) & 0o007:
            errors.append("環境設定檔不可讓其他使用者讀寫，建議 root:streamtogether 0640。")
    except (OSError, ValueError):
        errors = ["無法讀取環境設定檔；未顯示其內容。"]
    result = {"ok": not errors, "errors": errors, "database_connected": False, "services_started": False}
    if args.json:
        print(json.dumps(result, ensure_ascii=False))
    elif errors:
        for error in errors:
            print("[FAIL] " + error)
    else:
        print("[PASS] 部署設定與範本靜態檢查通過；未連線資料庫、未啟動服務。")
    return 1 if errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
