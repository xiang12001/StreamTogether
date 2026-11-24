"""有界的本機應用層 smoke；沒有影音媒體流，不對服務發送網路負載。"""

import argparse
from contextlib import closing
from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import threading
import time
import uuid

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO))


def worker(root, cycles):
    from tools.joint_acceptance import app_for, check_ready, credentials, read
    check_ready(root)
    app = app_for(root)  # 在匯入app之前隔離dotenv、SQLite、MySQL及網路。
    from app import socketio
    from tools.acceptance_fixture import _login, verify_roles
    roles = verify_roles(app, root, credentials(root)["password"])["roles"]
    http = {}
    for role in roles:
        client = app.test_client()
        _login(client, role["username"], credentials(root)["password"])
        http[role["username"]] = client
    registry = app.extensions["room_registry"]
    all_clients = []
    durations = []
    sent = {"chat": 0, "votes": 0, "gifts": 0, "switches": 0}
    baseline_threads = threading.active_count()

    def connect(name, room, ns):
        client = socketio.test_client(app, namespace=ns, flask_test_client=http[name],
                                     headers={"Host": "127.0.0.1"}, auth={"channel": slugs[room]})
        if not client.is_connected(ns):
            raise RuntimeError("Socket admission failed")
        all_clients.append((client, ns))
        return client

    def emit(client, event, data=None, ns="/webrtc"):
        started = time.perf_counter()
        result = client.emit(event, data, namespace=ns, callback=True)
        durations.append((time.perf_counter() - started) * 1000)
        if not isinstance(result, dict) or result.get("ok") is not True:
            code = result.get("code", "UNKNOWN") if isinstance(result, dict) else "MISSING_ACK"
            raise RuntimeError("Application event rejected: " + event + " / " + str(code))
        return result

    def drain():
        for client, ns in all_clients:
            if client.is_connected(ns):
                client.get_received(ns)

    def parallel(operations):
        barrier = threading.Barrier(len(operations), timeout=3)
        errors = []
        def run(operation):
            try:
                barrier.wait()
                operation()
            except BaseException as problem:
                errors.append(type(problem).__name__)
        threads = [threading.Thread(target=run, args=(op,), daemon=True) for op in operations]
        for thread in threads:
            thread.start()
        deadline = time.monotonic() + 8
        for thread in threads:
            thread.join(max(0, deadline - time.monotonic()))
        if errors or any(thread.is_alive() for thread in threads):
            raise RuntimeError("Bounded concurrent batch failed or timed out")

    slugs = {role["room"]: role["owned_slug"] for role in roles if role["test_role"] == "host"}
    viewers = [role for role in roles if role["test_role"] == "viewer"]
    hosts = {room: connect("JointHost" + room, room, "/webrtc") for room in ("A", "B")}
    media = {role["username"]: connect(role["username"], role["room"], "/webrtc") for role in viewers}
    chats = {role["username"]: connect(role["username"], role["room"], "/chat") for role in roles}
    peak_bindings = len(registry.bindings)
    started = time.monotonic()
    try:
        for cycle in range(cycles):
            states = {room: emit(host, "broadcast:start", {"camera_enabled": True,
                      "mic_enabled": True, "title": "Simulated " + room})["state"]
                      for room, host in hosts.items()}
            for client in media.values():
                emit(client, "viewer:join")
            drain()
            for room in ("A", "B"):
                group = [r for r in viewers if r["room"] == room]
                parallel([lambda r=r: emit(chats[r["username"]], "chat:send",
                    {"content": f"Application smoke {room} cycle {cycle}"}, "/chat") for r in group])
                sent["chat"] += len(group)
                for role in roles:
                    messages = [item for item in chats[role["username"]].get_received("/chat")
                                if item["name"] == "chat:message"]
                    if len(messages) != (len(group) if role["room"] == room else 0):
                        raise RuntimeError("Chat room isolation failed")
            polls = {room: emit(host, "poll:create", {"question": "Simulated " + room,
                       "options": ["Y", "N"]})["poll_id"] for room, host in hosts.items()}
            parallel([lambda r=r: emit(media[r["username"]], "poll:vote",
                      {"poll_id": polls[r["room"]], "option_id": 1}) for r in viewers])
            sent["votes"] += len(viewers)
            parallel([lambda r=r: emit(media[r["username"]], "gift:send", {"gift": "rose"})
                      for r in viewers])
            sent["gifts"] += len(viewers)
            for role in viewers:
                sync = emit(media[role["username"]], "gift:sync")
                if sync["balance"] != 1000 - 10 * (cycle + 1):
                    raise RuntimeError("Global points do not reconcile")
                expected = {r["username"] for r in viewers if r["room"] == role["room"]}
                if {row["username"] for row in sync["leaderboard"]["entries"]} != expected:
                    raise RuntimeError("Leaderboard crossed room boundaries")
            # 透過正常 admission 路徑切 A→B→A；沒有寫入client提供的owner。
            for room in ("B", "A"):
                media["JointA1"].disconnect(namespace="/webrtc")
                media["JointA1"] = connect("JointA1", room, "/webrtc")
                emit(media["JointA1"], "viewer:join")
                sent["switches"] += 1
            emit(hosts["A"], "broadcast:stop", {"stream_id": states["A"]["stream_id"]})
            if registry.contexts[slugs["B"]].extensions["webrtc_room"].stream_id != states["B"]["stream_id"]:
                raise RuntimeError("Stopping A changed B")
            emit(hosts["B"], "broadcast:stop", {"stream_id": states["B"]["stream_id"]})
            for context in registry.snapshot():
                context.extensions["poll_change_notifier"].flush()
            drain()
            peak_bindings = max(peak_bindings, len(registry.bindings))
    finally:
        for client, ns in reversed(all_clients):
            if client.is_connected(ns):
                client.disconnect(namespace=ns)
        for context in registry.snapshot():
            context.extensions["poll_change_notifier"].flush()
    # Notifier的有限背景task可能仍在完成finally；等待有界而不提早判洩漏。
    deadline = time.monotonic() + 2
    while (registry.bindings or any(context.members or context.tasks for context in registry.snapshot())) and time.monotonic() < deadline:
        time.sleep(0.02)
    if registry.bindings or any(context.members or context.tasks for context in registry.snapshot()):
        raise RuntimeError("Application Socket bindings/tasks were not released within 2 seconds")
    with closing(sqlite3.connect((root / "db" / "acceptance.sqlite3").as_uri() + "?mode=ro", uri=True)) as db:
        if db.execute("PRAGMA quick_check").fetchone()[0] != "ok" or db.execute("PRAGMA foreign_key_check").fetchall():
            raise RuntimeError("Database integrity failed")
        transactions, total = db.execute("SELECT COUNT(*),COALESCE(SUM(price),0) FROM gift_transactions").fetchone()
        if transactions != cycles * 4 or total != cycles * 40:
            raise RuntimeError("Gift ledger did not reconcile")
    ordered = sorted(durations)
    return {"status": "PASS", "scope": "application-layer simulated; NO media or browser",
            "hosts": 2, "viewers": 4, "cycles": cycles, "operations": sent,
            "peak_namespace_bindings": peak_bindings, "final_bindings": len(registry.bindings),
            "threads_before": baseline_threads, "threads_after": threading.active_count(),
            "duration_seconds": round(time.monotonic() - started, 3),
            "handler_ack_ms": {"samples": len(ordered), "max": round(max(ordered), 3),
                               "p95": round(ordered[max(0, (len(ordered)*95+99)//100-1)], 3)},
            "media_stress": "NOT_TESTED", "long_duration": "NOT_TESTED",
            "cpu_rss": "NOT_MEASURED", "transactions": transactions}


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    if not sys.flags.isolated or not sys.dont_write_bytecode:
        raise RuntimeError("Use -I -B")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("run", "_worker"))
    parser.add_argument("--cycles", type=int, default=2)
    parser.add_argument("--workspace", type=Path)
    args = parser.parse_args()
    if not 1 <= args.cycles <= 3:
        raise RuntimeError("Cycles must be 1..3; chat/gift/stop limits are preserved")
    if args.command == "_worker":
        if args.workspace is None:
            raise RuntimeError("Worker requires an isolated workspace")
        return worker(args.workspace, args.cycles)
    if args.workspace is not None:
        raise RuntimeError("run only creates a NEW workspace; existing data is never reused")
    from tools.joint_acceptance import init_workspace, save
    prepared = init_workspace()
    root = Path(prepared["workspace"])
    command = [sys.executable, "-I", "-B", str(root / "source" / "tools" / "demo_load.py"),
               "_worker", "--workspace", str(root), "--cycles", str(args.cycles)]
    # Worker不建立子程序；超時只終止本輪此一worker，不查殺其他PID。
    try:
        result = subprocess.run(command, capture_output=True, timeout=45)
        (root / "audit" / "load-worker.stdout.log").write_bytes(result.stdout)
        (root / "audit" / "load-worker.stderr.log").write_bytes(result.stderr)
        if result.returncode:
            raise RuntimeError("Application smoke failed; inspect preserved workspace: " + str(root))
        summary = json.loads(result.stdout)
    except subprocess.TimeoutExpired as error:
        (root / "audit" / "load-worker.stdout.log").write_bytes(error.stdout or b"")
        (root / "audit" / "load-worker.stderr.log").write_bytes(error.stderr or b"")
        summary = {"status": "TIMEOUT", "scope": "application-layer simulated; NO media", "deadline_seconds": 45}
    summary.update(workspace=str(root), utc=datetime.now(timezone.utc).isoformat())
    save(root / "audit" / "load-summary.json", summary, new=True)
    if summary["status"] != "PASS":
        raise RuntimeError("Application smoke TIMEOUT; preserved workspace: " + str(root))
    return summary


if __name__ == "__main__":
    try:
        print(json.dumps(main(), ensure_ascii=False))
    except Exception as error:
        print(json.dumps({"status": "FAIL", "error": str(error)}, ensure_ascii=True))
        raise SystemExit(1)
