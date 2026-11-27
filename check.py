"""連線自我檢查（/check，第 2 段 C6）：開播或觀看前，在瀏覽器裡檢查 HTTPS、瀏覽器、影音播放、H.264、
伺服器連線與時差、STUN／TURN、直連或中繼、UDP 或 TCP、來回時間與大概的頻寬。

- 不需要登入；**不收集任何資料**：伺服器不記錄結果，上傳測試讀完就丟掉，下載測試回傳固定的隨機位元組。
- 下載內容是隨機位元組（壓縮不了），Caddy 的 gzip／zstd 不會讓頻寬看起來比實際快。
- 頻寬測試會占用伺服器頻寬：全站 60 秒內最多 CHECK_LIMIT 次下載／上傳（正式環境在 Caddy 後面，看不到真正的來源位址，
  所以不分來源一起算），單次最多 1 MB。
"""

import os
import threading
import time

from flask import Blueprint, Response, jsonify, render_template, request


CHECK_BYTES = 1_000_000
CHECK_LIMIT = 30
CHECK_WINDOW_SECONDS = 60.0
# 隨機但固定的下載內容：啟動時產生一次，每次只切需要的長度。
PAYLOAD = os.urandom(CHECK_BYTES)
NO_STORE = {"Cache-Control": "no-store"}


class TransferLimiter:
    """全站的下載／上傳次數上限（滑動視窗）。"""

    def __init__(self, limit=CHECK_LIMIT, window=CHECK_WINDOW_SECONDS, clock=time.monotonic):
        self.limit = limit
        self.window = window
        self.clock = clock
        self.times = []
        self.lock = threading.Lock()

    def allow(self):
        with self.lock:
            now = self.clock()
            self.times = [stamp for stamp in self.times if now - stamp < self.window]
            if len(self.times) >= self.limit:
                return False
            self.times.append(now)
            return True


def requested_size(value):
    try:
        size = int(value)
    except (TypeError, ValueError):
        return 256_000
    return max(1_000, min(CHECK_BYTES, size))


def register_check(app):
    check = Blueprint("check", __name__)
    limiter = TransferLimiter()
    app.extensions["check_limiter"] = limiter

    def limited():
        return jsonify({"ok": False, "code": "RATE_LIMITED", "error": "檢查太頻繁，請 1 分鐘後再試。"}), 429, NO_STORE

    @check.get("/check")
    def check_page():
        return render_template("check.html")

    @check.get("/api/check/time")
    def server_time():
        return jsonify({"server_time": time.time() * 1000}), 200, NO_STORE

    @check.get("/api/check/download")
    def download():
        if not limiter.allow():
            return limited()
        size = requested_size(request.args.get("bytes"))
        return Response(PAYLOAD[:size], mimetype="application/octet-stream", headers=NO_STORE)

    @check.post("/api/check/upload")
    def upload():
        if not limiter.allow():
            return limited()
        # 只讀到上限為止；內容不保存、不記錄，讀完就丟掉。
        received = 0
        stream = request.stream
        while received <= CHECK_BYTES:
            chunk = stream.read(65536)
            if not chunk:
                break
            received += len(chunk)
        if received > CHECK_BYTES:
            return jsonify({"ok": False, "error": "上傳測試最多 1 MB。"}), 413, NO_STORE
        return jsonify({"ok": True, "bytes": received}), 200, NO_STORE

    app.register_blueprint(check)
