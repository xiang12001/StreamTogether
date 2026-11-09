"""Step 04：帳號表單、Flask session 與可撤銷的登入狀態。"""

from functools import wraps
import hashlib
import hmac
import secrets
import time
import unicodedata
from urllib.parse import unquote, urlsplit

from flask import (
    Blueprint, abort, current_app, has_request_context, redirect,
    render_template, request, session, url_for,
)
from werkzeug.security import check_password_hash, generate_password_hash

from database import DuplicateUsername, StorageError


auth = Blueprint("auth", __name__)


def _store():
    return current_app.extensions["db_store"]


def session_token_hash():
    """資料庫只持有登入 Token 的雜湊，不保存 Cookie 內的原始 Token。"""
    token = session.get("login_token")
    if not isinstance(token, str) or not 32 <= len(token) <= 256:
        return None
    try:
        return hashlib.sha256(token.encode("ascii")).hexdigest()
    except UnicodeEncodeError:
        return None


def get_current_user():
    """每次向資料庫查詢，避免 Socket.IO 留存已登出的 session 副本。"""
    if not has_request_context():
        return None
    token_hash = session_token_hash()
    if token_hash is None:
        return None
    return _store().resolve_login_session(token_hash)


def csrf_token():
    token = session.get("csrf_token")
    if not isinstance(token, str) or len(token) < 32:
        token = secrets.token_urlsafe(32)
        session["csrf_token"] = token
    return token


def _csrf_valid():
    expected, supplied = session.get("csrf_token"), request.form.get("csrf_token")
    return (
        isinstance(expected, str) and isinstance(supplied, str)
        and hmac.compare_digest(expected.encode("utf-8"), supplied.encode("utf-8"))
    )


def _safe_next(value):
    """登入後只接受本站的絕對路徑，不接受外部網址或反斜線變體。"""
    if not isinstance(value, str):
        return url_for("index")
    decoded = value
    for _ in range(3):
        decoded = unquote(decoded)
    if (
        not decoded.startswith("/") or decoded.startswith("//")
        or "\\" in decoded or any(ord(char) < 32 for char in decoded)
    ):
        return url_for("index")
    parts = urlsplit(decoded)
    if parts.scheme or parts.netloc:
        return url_for("index")
    # 避免導回帳號表單形成循環；不保留 URL fragment。
    if parts.path in ("/login", "/register", "/logout"):
        return url_for("index")
    return parts.path + ("?" + parts.query if parts.query else "")


def _next_destination():
    return _safe_next(request.form.get("next", request.args.get("next", "/")))


def login_required(view):
    @wraps(view)
    def protected(*args, **kwargs):
        try:
            user = get_current_user()
        except StorageError:
            current_app.logger.error("無法驗證登入狀態，資料庫暫時無法使用。")
            abort(503, description="資料庫暫時無法使用，請稍後再試。")
        if user is None:
            destination = request.full_path.rstrip("?")
            return redirect(url_for("auth.login", next=_safe_next(destination)))
        return view(*args, **kwargs)
    return protected


def _normalize_username(value):
    if not isinstance(value, str):
        raise ValueError("請輸入帳號名稱。")
    username = unicodedata.normalize("NFKC", value.strip())
    try:
        username.encode("utf-8")
    except UnicodeEncodeError as error:
        raise ValueError("帳號名稱包含無效文字。") from error
    if not 1 <= len(username) <= 30 or any(not (char.isalnum() or char == "_") for char in username):
        raise ValueError("帳號名稱須為 1～30 字，只能使用中文字、其他文字、數字或底線。")
    return username, username.casefold()


def _validate_password(password):
    if not isinstance(password, str) or not 8 <= len(password) <= 128 or password.isspace():
        raise ValueError("密碼須為 8～128 字，且不可全部為空白。")
    try:
        password.encode("utf-8")
    except UnicodeEncodeError as error:
        raise ValueError("密碼包含無效文字。") from error
    if "\x00" in password:
        raise ValueError("密碼包含無效文字。")


def _revoke_current_login():
    token_hash = session_token_hash()
    if token_hash is not None:
        # 先撤銷 DB 狀態，再通知 signaling 清理；舊 Socket 無法再使用權限。
        _store().revoke_login_session(token_hash)
        callback = current_app.extensions.get("auth_revoked_callback")
        if callback is not None:
            callback(token_hash)


def _start_login(user):
    _revoke_current_login()
    token = secrets.token_urlsafe(32)
    token_hash = hashlib.sha256(token.encode("ascii")).hexdigest()
    hours = int(current_app.config.get("SESSION_HOURS", 12))
    _store().create_login_session(user["id"], token_hash, int(time.time()) + hours * 3600)
    # 登入時重建 session，同時換掉 CSRF Token，避免沿用登入前的狀態。
    session.clear()
    session["login_token"] = token
    session["user_id"] = user["id"]
    session.permanent = True
    csrf_token()


def _form_response(template, error=None, status=200, **values):
    return render_template(
        template, error=error, username=request.form.get("username", ""),
        next_destination=_next_destination(), **values,
    ), status


@auth.route("/register", methods=["GET", "POST"])
def register():
    if request.method == "GET":
        return _form_response("register.html")
    if not _csrf_valid():
        return _form_response("register.html", "表單已過期或驗證失敗，請重新送出。", 400)
    try:
        username, username_key = _normalize_username(request.form.get("username"))
        password = request.form.get("password")
        _validate_password(password)
        if password != request.form.get("password_confirm"):
            raise ValueError("兩次輸入的密碼不一致。")
        password_hash = generate_password_hash(password, method="scrypt")
        user = _store().create_user(username, username_key, password_hash)
        _start_login(user)
    except DuplicateUsername:
        return _form_response("register.html", "此帳號名稱已被使用，請選擇其他名稱。", 409)
    except ValueError as error:
        return _form_response("register.html", str(error), 400)
    except StorageError:
        current_app.logger.error("註冊服務暫時無法使用。")
        return _form_response("register.html", "資料庫暫時無法使用，請稍後再試。", 503)
    return redirect(_next_destination())


@auth.route("/login", methods=["GET", "POST"])
def login():
    if request.method == "GET":
        return _form_response("login.html")
    if not _csrf_valid():
        return _form_response("login.html", "表單已過期或驗證失敗，請重新送出。", 400)
    try:
        _, username_key = _normalize_username(request.form.get("username"))
        password = request.form.get("password")
        _validate_password(password)
        user = _store().find_user_by_key(username_key)
        if user is None or not check_password_hash(user["password_hash"], password):
            return _form_response("login.html", "帳號或密碼不正確。", 401)
        _start_login(user)
    except ValueError:
        return _form_response("login.html", "帳號或密碼不正確。", 401)
    except StorageError:
        current_app.logger.error("登入服務暫時無法使用。")
        return _form_response("login.html", "資料庫暫時無法使用，請稍後再試。", 503)
    return redirect(_next_destination())


@auth.route("/logout", methods=["GET", "POST"])
def logout():
    if request.method == "GET":
        return _form_response("logout.html")
    if not _csrf_valid():
        return _form_response("logout.html", "表單已過期或驗證失敗，請重新送出。", 400)
    try:
        _revoke_current_login()
    except StorageError:
        current_app.logger.error("登出服務暫時無法使用。")
        return _form_response("logout.html", "資料庫暫時無法使用，請稍後再試。", 503)
    session.clear()
    return redirect(url_for("index"))


def register_auth(app):
    app.register_blueprint(auth)

    @app.context_processor
    def account_context():
        try:
            user = get_current_user()
        except StorageError:
            user = None
        return {"current_user": user, "csrf_token": csrf_token}
