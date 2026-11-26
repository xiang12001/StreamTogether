"""多頻道 HTTP 介面；只有 pages_v1 已明確套用的隔離 SQLite 才會註冊。"""

from collections import Counter
import unicodedata

from flask import abort, g, jsonify, redirect, render_template, request, url_for

from auth import _csrf_valid, get_current_user, login_required, session_token_hash
from channel_catalog import CATEGORIES
from channel_identity import canonicalize_slug
from channel_store import ChannelAccessError
from database import StorageError
from interactions import SlidingWindowLimiter
from live_info import public_live_info
from stream_categories import category_cards
from thumbnail import MAX_THUMBNAIL_BYTES, clean_jpeg


CATEGORY_LABELS = {"just-chatting": "聊天", "gaming": "遊戲", "music": "音樂",
                   "education": "學習", "technology": "科技", "other": "其他"}


def register_channel_pages(app, select_room):
    store = app.extensions["db_store"]
    registry = app.extensions["room_registry"]
    limiter = SlidingWindowLimiter(30, 60)
    app.extensions["channel_page_limiter"] = limiter

    def require_pages():
        if not app.config.get("CHANNEL_PAGES_ENABLED"):
            abort(404)

    def template_user():
        # 只供本次 HTTP 頁面顯示使用；表單、Socket 與資料庫授權仍須即時驗證。
        key = "streamtogether.channel_template_user"
        if key not in request.environ:
            request.environ[key] = get_current_user()
        return request.environ[key]

    def slug_value(slug):
        try:
            return canonicalize_slug(slug)
        except ValueError:
            abort(404)

    def details(slug):
        row = store.channel_details(slug_value(slug), session_token_hash())
        if row is None:
            abort(404)
        return row

    def authorize_form():
        # 在 multipart / form 解析前限制整體請求；圖片再以串流讀取上限及結構檢查。
        request.max_content_length = 384 * 1024
        if request.content_length is not None and request.content_length > 384 * 1024:
            abort(413, "表單或圖片超過大小限制。")
        if not _csrf_valid():
            abort(400, "表單驗證失敗，請重新載入頁面。")
        user = get_current_user()
        if user is None:
            abort(403)
        if not limiter.allow(user["id"]):
            abort(429, "操作太頻繁，請稍後再試。")

    @app.errorhandler(ChannelAccessError)
    def channel_access_error(error):
        return render_template("channel_error.html", message=str(error)), 403

    def public(row, live=None):
        live = live or {"live": False}
        slug = row["slug"]
        # 明列公開欄位，不能直接序列化內含 owner / account id 的資料列。
        return {key: row[key] for key in (
            "slug", "display_name", "description", "host_name", "stream_title",
            "stream_description", "category", "tags", "following", "follower_count"
        )} | {
            "url": url_for("channel_page", slug=slug),
            "avatar_url": url_for("channel_media", slug=slug, kind="avatar") if row["has_avatar"] else None,
            "cover_url": url_for("channel_media", slug=slug, kind="cover") if row["has_cover"] else None,
            "live": live["live"], "title": live.get("title") or row["stream_title"],
            # 這一場直播的分類（#72，記憶體）；和上面頻道資料的 category（資料庫）不同。沒在直播時為 None。
            "stream_category": live.get("category") if live["live"] else None,
            "viewers": live.get("viewers", 0), "elapsed_ms": live.get("elapsed_ms"),
            "thumbnail_url": url_for("live_thumbnail", channel=slug, v=live["thumbnail"])
            if live.get("thumbnail") else None,
        }

    def directory():
        allowed = {"q", "category", "sort", "view", "page"}
        if set(request.args) - allowed or any(len(request.args.getlist(k)) != 1 for k in request.args):
            abort(400, "列表參數不正確。")
        query = unicodedata.normalize("NFC", request.args.get("q", "").strip())
        category, sort, view = (request.args.get("category", ""), request.args.get("sort", "recent"),
                                request.args.get("view", "live"))
        page = request.args.get("page", "1")
        if (len(query) > 80 or any(unicodedata.category(c).startswith("C") for c in query)
                or category not in ("", *CATEGORIES) or sort not in {"recent", "viewers", "name"}
                or view not in {"live", "all", "following"} or not page.isascii()
                or len(page) > 5 or not page.isdecimal() or not 1 <= int(page) <= 10000):
            abort(400, "搜尋、分類或排序格式不正確。")
        snapshots = {}
        for context in registry.snapshot():
            room = context.extensions["webrtc_room"]
            with room.lock:
                snapshots[context.slug] = public_live_info(room)
        rows = store.channel_directory(session_token_hash())
        rows.sort(key=lambda row: row["created_at"], reverse=True)
        items = []
        for row in rows:
            item = public(row, snapshots.get(row["slug"]))
            if view == "live" and not item["live"]:
                continue
            if view == "following" and not item["following"]:
                continue
            if category and item["category"] != category:
                continue
            haystack = " ".join([item["display_name"], item["host_name"], item["title"],
                                 *item["tags"]]).casefold()
            if query.casefold() not in haystack:
                continue
            items.append(item)
        if sort == "viewers":
            items.sort(key=lambda item: (not item["live"], -item["viewers"], item["slug"]))
        elif sort == "name":
            items.sort(key=lambda item: (item["display_name"].casefold(), item["slug"]))
        else:
            items.sort(key=lambda item: (not item["live"], item["elapsed_ms"] or 0))
        total, page = len(items), int(page)
        return {"items": items[(page - 1) * 24:page * 24], "total": total, "page": page,
                "pages": max(1, (total + 23) // 24)}, {"q": query, "category": category, "sort": sort, "view": view}

    def index():
        result, filters = directory()
        # 「瀏覽分類」（#72）：所有直播中頻道的這一場分類（記憶體），不受下面的搜尋與篩選影響。
        counts = Counter()
        for context in registry.snapshot():
            room = context.extensions["webrtc_room"]
            with room.lock:
                info = public_live_info(room)
            if info["live"]:
                counts[info["category"]] += 1
        return render_template("directory.html", **result, filters=filters,
                               categories=CATEGORY_LABELS, category_cards=category_cards(counts))

    @app.after_request
    def private_page_cache(response):
        if app.config.get("CHANNEL_PAGES_ENABLED") and request.endpoint in {
            "index", "channel_directory", "channel_page", "channel_settings", "my_studio", "channel_media",
            "watch", "broadcast", "channel_follow", "update_channel_media"
        }:
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.get("/api/channels")
    def channel_directory():
        require_pages()
        result, _ = directory()
        return jsonify(result)

    @app.get("/channels/<slug>")
    def channel_page(slug):
        require_pages()
        row = details(slug)
        if slug != row["slug"]:
            return redirect(url_for("channel_page", slug=row["slug"]), code=308)
        context = select_room(row["slug"])
        room = context.extensions["webrtc_room"]
        with room.lock:
            live = public_live_info(room)
        user = template_user()
        return render_template("watch.html", channel_profile=public(row, live), current_user=user,
                               channel_is_owner=user is not None and user["id"] == row["owner_user_id"],
                               categories=CATEGORY_LABELS)

    @app.get("/studio")
    @login_required
    def my_studio():
        require_pages()
        row = store.own_channel(session_token_hash())
        if row is None:
            abort(404)
        return redirect(url_for("broadcast", channel=row["slug"]))

    @app.route("/settings/channel", methods=["GET", "POST"])
    @login_required
    def channel_settings():
        require_pages()
        own = store.own_channel(session_token_hash())
        if own is None:
            abort(404)
        row, error, status = details(own["slug"]), None, 200
        if request.method == "POST":
            authorize_form()
            if request.form.get("slug") != row["slug"]:
                abort(403)
            try:
                tags = request.form.get("tags", "")
                store.update_channel_details(session_token_hash(), row["slug"],
                    request.form.get("display_name"), request.form.get("description", ""),
                    request.form.get("stream_title", ""), request.form.get("stream_description", ""),
                    request.form.get("category", "just-chatting"), tags.split(",") if tags.strip() else [])
                if request.accept_mimetypes.best == "application/json":
                    return jsonify(ok=True)
                if request.form.get("return_to") == "studio":
                    return redirect(url_for("broadcast", channel=row["slug"]))
                return redirect(url_for("channel_settings", saved="1"))
            except ValueError as problem:
                if isinstance(problem, ChannelAccessError):
                    raise
                error, status = str(problem), 400
        if error and request.accept_mimetypes.best == "application/json":
            return jsonify(ok=False, error=error), status
        return render_template("channel_settings.html", profile=row, categories=CATEGORY_LABELS,
                               error=error, saved=request.args.get("saved") == "1"), status

    @app.post("/channels/<slug>/follow")
    @login_required
    def channel_follow(slug):
        require_pages()
        authorize_form()
        slug = slug_value(slug)
        action = request.form.get("action")
        if action not in {"follow", "unfollow"}:
            abort(400)
        store.set_channel_follow(session_token_hash(), slug, action == "follow")
        return redirect(url_for("channel_page", slug=slug))

    @app.get("/channels/<slug>/media/<kind>")
    def channel_media(slug, kind):
        require_pages()
        if kind not in {"avatar", "cover"}:
            abort(404)
        image = store.channel_image(slug_value(slug), kind)
        if image is None:
            abort(404)
        response = app.response_class(image[0], mimetype="image/jpeg")
        response.headers.update({"X-Content-Type-Options": "nosniff",
                                 "Content-Security-Policy": "default-src 'none'", "Cache-Control": "no-store"})
        return response

    @app.post("/settings/channel/media/<kind>")
    @login_required
    def update_channel_media(kind):
        require_pages()
        authorize_form()
        if kind not in {"avatar", "cover"}:
            abort(404)
        own = store.own_channel(session_token_hash())
        if own is None:
            abort(404)
        if request.form.get("slug", own["slug"]) != own["slug"]:
            abort(403)
        data = None
        if request.form.get("remove") != "1":
            upload = request.files.get("image")
            if upload is None or upload.mimetype != "image/jpeg":
                abort(400, "請選擇 JPEG 圖片。")
            try:
                data, _, _ = clean_jpeg(upload.read(MAX_THUMBNAIL_BYTES + 1))
            except ValueError as problem:
                abort(400, str(problem))
        store.set_channel_image(session_token_hash(), own["slug"], kind, data, "image/jpeg" if data else None)
        return redirect(url_for("channel_settings", saved="1"))

    @app.context_processor
    def channel_page_context():
        context = getattr(g, "selected_room", None)
        if app.config.get("CHANNEL_PAGES_ENABLED") and context is not None:
            row = store.channel_details(context.slug, session_token_hash())
            if row is not None:
                user = template_user()
                room = context.extensions["webrtc_room"]
                with room.lock:
                    live = public_live_info(room)
                return {"channel_profile": public(row, live), "profile": row, "current_user": user,
                        "channel_is_owner": user is not None and user["id"] == row["owner_user_id"],
                        "categories": CATEGORY_LABELS}
        return {}

    @app.errorhandler(StorageError)
    def channel_storage_error(error):
        return render_template("channel_error.html", message="資料暫時無法使用，請稍後再試。"), 503

    return index
