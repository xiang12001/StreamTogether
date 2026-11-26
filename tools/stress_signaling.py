"""伺服器端 Socket.IO 壓力工具（#40）：在同一個行程內模擬一位主播、多位觀眾與聊天帳號。

- 量每種事件的處理時間（從送出到收到 ACK）的 p50／p95／最大值與錯誤率：開播、加入觀眾、
  WebRTC 訊號（offer／answer／ICE）、表情、聊天、停播。
- 只用 Flask-SocketIO 的測試用 client，不開網路連線、不對任何服務送流量、沒有影音；
  量到的是伺服器處理事件（含鎖與 SQLite 寫入）的時間，不含網路與瀏覽器。
- 每次執行都用新的暫存資料夾與 SQLite，不讀專案的 .env，結束後刪除；不需要新套件。
- 限流是正常保護：工具把表情與聊天控制在上限內，並在每一輪之間把限流用的時鐘往前撥，
  所以錯誤率反映的是伺服器拒絕或沒有回應，而不是故意觸發限流。

用法（在 repo 根目錄）：
    .venv\\Scripts\\python.exe tools\\stress_signaling.py --viewers 50 --chatters 10 --rounds 3 --markdown 報告.md
"""

import argparse
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import platform
import secrets
import sys
import tempfile
import threading
import time

REPO = Path(__file__).resolve().parents[1]
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))

NS = "/webrtc"
CHAT_NS = "/chat"
MAX_VIEWERS = 500
MAX_CHATTERS = 100
MAX_ROUNDS = 20
REACTIONS_PER_ROUND = 3   # 與 webrtc.REACTION_LIMIT 相同：每秒最多 3 次
MESSAGES_PER_ROUND = 2    # 低於聊天限流（每帳號 5 秒 3 則）
ICE_PER_SIDE = 4
PASSWORD = "stress-only-password-123"
FAKE_SDP = "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=stress\r\n"


def percentile(values, fraction):
    """nearest-rank 百分位數；沒有資料時回傳 None。"""
    if not values:
        return None
    ordered = sorted(values)
    rank = max(1, math.ceil(fraction * len(ordered)))
    return ordered[rank - 1]


class FakeClock:
    def __init__(self):
        self.now = time.monotonic()

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


class Recorder:
    def __init__(self):
        self.lock = threading.Lock()
        self.durations = defaultdict(list)
        self.errors = defaultdict(Counter)

    def call(self, client, event, data=None, namespace=NS):
        started = time.perf_counter()
        try:
            result = client.emit(event, {} if data is None else data, namespace=namespace, callback=True)
        except Exception as error:  # 伺服器處理時丟出例外也算錯誤，繼續量其他事件。
            result = {"ok": False, "code": type(error).__name__}
        elapsed = (time.perf_counter() - started) * 1000
        ok = isinstance(result, dict) and result.get("ok") is True
        with self.lock:
            self.durations[event].append(elapsed)
            if not ok:
                code = result.get("code", "REJECTED") if isinstance(result, dict) else "NO_ACK"
                self.errors[event][code] += 1
        return result if ok else None

    def summary(self):
        events = {}
        total = failed = 0
        for event, values in sorted(self.durations.items()):
            errors = sum(self.errors[event].values())
            total += len(values)
            failed += errors
            events[event] = {
                "count": len(values), "errors": errors, "error_codes": dict(self.errors[event]),
                "p50_ms": round(percentile(values, 0.5), 2), "p95_ms": round(percentile(values, 0.95), 2),
                "max_ms": round(max(values), 2),
            }
        return events, total, failed


def build_app(directory, viewer_limit=0):
    """隔離的 app：暫存 SQLite、隨機 SECRET_KEY、不讀專案的 .env、不開 TURN 與多房間。"""
    import app as app_module
    original = app_module.dotenv_values
    app_module.dotenv_values = lambda *args, **kwargs: {}
    try:
        application = app_module.create_app({
            "TESTING": True, "SECRET_KEY": secrets.token_hex(32), "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory) / "stress.sqlite3"), "WEBRTC_STUN_URLS": "",
            "TURN_ENABLED": "0", "TURN_URLS": "", "TURN_SHARED_SECRET": "", "TURN_RELAY_ONLY": "0",
            "MULTIROOM_ENABLED": False, "VIEWER_LIMIT": viewer_limit,
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None,
        })
    finally:
        app_module.dotenv_values = original
    return application, app_module.socketio


def register(application, username):
    client = application.test_client()
    client.get("/register")
    with client.session_transaction() as session:
        token = session["csrf_token"]
    response = client.post("/register", data={
        "username": username, "password": PASSWORD, "password_confirm": PASSWORD, "csrf_token": token,
    })
    if response.status_code != 302:
        raise RuntimeError(f"無法建立測試帳號（HTTP {response.status_code}）")
    return client


def run(viewers=20, chatters=5, rounds=3, workers=8):
    if not (1 <= viewers <= MAX_VIEWERS and 0 <= chatters <= MAX_CHATTERS and 1 <= rounds <= MAX_ROUNDS
            and 1 <= workers <= 64):
        raise ValueError(f"範圍：觀眾 1～{MAX_VIEWERS}、聊天帳號 0～{MAX_CHATTERS}、輪數 1～{MAX_ROUNDS}、執行緒 1～64")
    started_at = datetime.now(timezone.utc).isoformat()
    began = time.perf_counter()
    recorder = Recorder()
    clients = []
    with tempfile.TemporaryDirectory(prefix="streamtogether-stress-") as directory:
        application, socketio = build_app(directory)
        live_room = application.extensions["webrtc_room"]
        clock = FakeClock()
        live_room.clock = clock
        application.extensions["chat_rate_limiter"].clock = clock

        def connect(http, namespace=NS):
            client = socketio.test_client(application, namespace=namespace, flask_test_client=http)
            if not client.is_connected(namespace):
                raise RuntimeError("Socket.IO 連線被拒")
            clients.append((client, namespace))
            return client

        try:
            host_http = register(application, "壓測主播")
            chat_http = [register(application, f"壓測聊天{index:03d}") for index in range(chatters)]
            host = connect(host_http)
            state = recorder.call(host, "broadcast:start", {"camera_enabled": True, "mic_enabled": True,
                                                            "title": "壓力測試"})
            if state is None:
                raise RuntimeError("無法開播")
            stream_id = state["state"]["stream_id"]
            audience = [connect(application.test_client()) for _ in range(viewers)]
            with ThreadPoolExecutor(max_workers=workers) as pool:
                list(pool.map(lambda client: recorder.call(client, "viewer:join"), audience))

            # 主播替每位觀眾送 offer 與 ICE，觀眾回 answer 與 ICE（假的 SDP，只量伺服器轉送）。
            joined = {item["args"][0]["connection_id"]: item["args"][0]["viewer_id"]
                      for item in host.get_received(NS) if item["name"] == "viewer:joined"}
            pairs = []
            for client in audience:
                prepare = [item["args"][0] for item in client.get_received(NS) if item["name"] == "peer:prepare"]
                if prepare and prepare[-1]["connection_id"] in joined:
                    pairs.append((client, joined[prepare[-1]["connection_id"]], prepare[-1]))

            def candidate(index):
                return {"candidate": f"candidate:{index} 1 udp 1 127.0.0.1 {9000 + index} typ host",
                        "sdpMid": "0", "sdpMLineIndex": 0}

            def signal(pair):
                client, viewer_id, prepare = pair
                ids = {"stream_id": stream_id, "connection_id": prepare["connection_id"]}
                recorder.call(host, "webrtc:offer", {**ids, "target_id": viewer_id,
                                                     "description": {"type": "offer", "sdp": FAKE_SDP}})
                recorder.call(client, "webrtc:answer", {**ids, "target_id": prepare["peer_id"],
                                                        "description": {"type": "answer", "sdp": FAKE_SDP}})
                for index in range(ICE_PER_SIDE):
                    recorder.call(host, "webrtc:ice", {**ids, "target_id": viewer_id, "candidate": candidate(index)})
                    recorder.call(client, "webrtc:ice", {**ids, "target_id": prepare["peer_id"],
                                                         "candidate": candidate(index)})

            with ThreadPoolExecutor(max_workers=workers) as pool:
                list(pool.map(signal, pairs))
            chats = [connect(http, CHAT_NS) for http in chat_http]
            for round_index in range(rounds):
                def react(client):
                    for _ in range(REACTIONS_PER_ROUND):
                        recorder.call(client, "reaction:send", {"reaction": "heart"})

                def talk(item):
                    index, client = item
                    for message in range(MESSAGES_PER_ROUND):
                        recorder.call(client, "chat:send", {"content": f"壓測 {round_index}-{index}-{message}"}, CHAT_NS)

                with ThreadPoolExecutor(max_workers=workers) as pool:
                    list(pool.map(react, audience))
                    list(pool.map(talk, enumerate(chats)))
                # 把限流的時鐘往前撥，下一輪不會被表情與聊天的限流擋下；同時清掉收到的廣播，避免佔記憶體。
                clock.advance(10)
                for client, namespace in clients:
                    client.get_received(namespace)
            recorder.call(host, "broadcast:stop", {"stream_id": stream_id})
        finally:
            for client, namespace in reversed(clients):
                if client.is_connected(namespace):
                    client.disconnect(namespace=namespace)
    events, total, failed = recorder.summary()
    return {
        "tool": "streamtogether-stress-signaling-v1",
        "started_at": started_at,
        "config": {"viewers": viewers, "chatters": chatters, "rounds": rounds, "workers": workers,
                   "reactions_per_round": REACTIONS_PER_ROUND, "messages_per_round": MESSAGES_PER_ROUND,
                   "ice_per_side": ICE_PER_SIDE},
        "environment": {"python": platform.python_version(), "system": f"{platform.system()} {platform.release()}",
                        "machine": platform.machine(), "cpu_count": __import__("os").cpu_count()},
        "events": events, "total_events": total, "failed_events": failed,
        "error_rate": round(failed / total, 4) if total else 0.0,
        "elapsed_s": round(time.perf_counter() - began, 2),
    }


def markdown(report):
    config = report["config"]
    lines = [
        "## 伺服器 Socket.IO 壓力測試（行程內，沒有網路與影音）",
        "",
        f"- 時間：{report['started_at']}",
        f"- 環境：{report['environment']['system']}、Python {report['environment']['python']}、"
        f"{report['environment']['cpu_count']} 個邏輯處理器",
        f"- 設定：觀眾 {config['viewers']}、聊天帳號 {config['chatters']}、{config['rounds']} 輪、{config['workers']} 個執行緒",
        f"- 總事件 {report['total_events']}，失敗 {report['failed_events']}，錯誤率 {report['error_rate'] * 100:.2f}%，"
        f"耗時 {report['elapsed_s']} 秒",
        "",
        "| 事件 | 次數 | 失敗 | p50（ms） | p95（ms） | 最大（ms） |",
        "|---|---:|---:|---:|---:|---:|",
    ]
    for event, item in report["events"].items():
        lines.append(f"| `{event}` | {item['count']} | {item['errors']} | {item['p50_ms']} | {item['p95_ms']} | {item['max_ms']} |")
    lines += ["", "時間是伺服器處理事件到回 ACK 的時間（含鎖與 SQLite 寫入），不含網路與瀏覽器。"]
    return "\n".join(lines) + "\n"


def main(argv=None):
    parser = argparse.ArgumentParser(description="StreamTogether 伺服器端 Socket.IO 壓力測試（行程內，不連網路）")
    parser.add_argument("--viewers", type=int, default=20)
    parser.add_argument("--chatters", type=int, default=5)
    parser.add_argument("--rounds", type=int, default=3)
    parser.add_argument("--workers", type=int, default=8)
    parser.add_argument("--json", type=Path, help="另存 JSON（檔案不能已存在）")
    parser.add_argument("--markdown", type=Path, help="另存 Markdown（檔案不能已存在）")
    args = parser.parse_args(argv)
    for target in (args.json, args.markdown):
        if target is not None and target.exists():
            parser.error(f"{target} 已存在；每次量測請用新檔名，不覆寫舊紀錄。")
    try:
        report = run(args.viewers, args.chatters, args.rounds, args.workers)
    except ValueError as error:
        parser.error(str(error))
    text = markdown(report)
    if args.json is not None:
        args.json.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.markdown is not None:
        args.markdown.write_text(text, encoding="utf-8")
    sys.stdout.write(text)
    return 0 if report["failed_events"] == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
