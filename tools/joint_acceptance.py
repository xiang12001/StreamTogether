"""Windows 本機六角色驗收；所有可變資料只在全新、已標記的 TEMP。"""

import argparse
from contextlib import closing
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import secrets
import shutil
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid


REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO))
from tools.acceptance_safety import KIND, MARKER, TEMP_BASE, install, require_workspace, workspace_port

STATUSES = ("PASS", "FAIL", "BLOCKED", "NOT_RUN", "UNKNOWN")
EXECUTION_STATUSES = ("COMPLETED", "NOT_RUN", "TIMEOUT")
CASES = {
    "P01": "首頁與空狀態", "P02": "六角色登入與身分隔離", "P03": "頻道設定與Unicode",
    "P04": "搜尋分類排序", "P05": "追蹤與取消追蹤", "P06": "圖片上傳移除與備援",
    "P07": "CSRF/IDOR/XSS權限", "P08": "超過24頻道的分頁",
    "R01": "雙主播同時開播", "R02": "四觀眾觀看與人數", "R03": "實際影像聲音隔離",
    "R04": "聊天室隔離", "R05": "即時投票隔離", "R06": "禮物與排行榜隔離",
    "R07": "全站點數與頻道帳本", "R08": "置頂與刪訊", "R09": "縮圖與直播資訊",
    "R10": "主播控制權限", "L01": "A→B→A切房", "L02": "斷線重連與重整",
    "L03": "BFCache真命中", "L04": "前背景切換", "L05": "多分頁與登出撤銷",
    "L06": "停播與重新開播", "L07": "Peer/track/timer清理", "V01": "攝影機與麥克風",
    "V02": "螢幕分享", "V03": "實際畫質", "V04": "實際延遲", "V05": "全螢幕劇場",
    "D01": "Chrome響應式模擬", "D02": "真手機/iPad/iPhone Safari", "D03": "跨網路TURN",
    "S60": "60分鐘影音穩定度",
}
# 保留既有短編號供歷史報告使用。Issue #33 用獨立前綴對應 PR20 表格。
CASES.update({
    "PR20-P01": "首頁離線與空狀態", "PR20-P02": "頻道名稱與固定網址", "PR20-P03": "不合法頻道名稱",
    "PR20-P04": "公開頁純文字顯示", "PR20-P05": "搜尋、分類與排序", "PR20-P06": "超過 24 頻道的分頁",
    "PR20-P07": "追蹤、取消與登出", "PR20-P08": "固定網址與 slug 正規化", "PR20-P09": "控制台所有權",
    "PR20-P10": "表單 CSRF 與所有權", "PR20-P11": "頭像與封面上傳及移除",
    "PR20-P12": "圖片載入與解碼失敗備援", "PR20-P13": "深淺模式、鍵盤與響應式",
    "PR20-L01": "切房 A→B→A", "PR20-L02": "重整與另一觀眾持續觀看", "PR20-L03": "返回上一頁",
    "PR20-L04": "BFCache 命中證據", "PR20-L05": "前背景切換", "PR20-L06": "斷線與重連",
    "PR20-L07": "同帳號多分頁人數與清理", "PR20-L08": "多分頁登出撤銷",
    "PR20-L09": "A 停播時 B 持續", "PR20-L10": "重新開播建立新場次", "PR20-L11": "主播離頁與重新開播",
})


def now():
    return datetime.now(timezone.utc).isoformat()


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def read(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def save(path, value, *, new=False):
    path = Path(path)
    if new:
        with path.open("x", encoding="utf-8") as output:
            json.dump(value, output, ensure_ascii=False, indent=2)
        return
    pending = path.with_name(path.name + "." + uuid.uuid4().hex + ".pending")
    save(pending, value, new=True)
    os.replace(pending, path)


def event(root, kind, **data):
    with (root / "events.jsonl").open("a", encoding="utf-8") as output:
        output.write(json.dumps({"utc": now(), "event": kind, **data}, ensure_ascii=False) + "\n")


def git_snapshot():
    command = ["git", "--no-optional-locks", "-c", f"safe.directory={REPO.as_posix()}", "-C", str(REPO)]
    try:
        commit = subprocess.run([*command, "rev-parse", "--verify", "HEAD"], check=True,
                                capture_output=True, text=True, timeout=10).stdout.strip()
        dirty = bool(subprocess.run([*command, "status", "--porcelain"], check=True,
                                    capture_output=True, timeout=10).stdout.strip())
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return {"commit": None, "dirty": None}
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        return {"commit": None, "dirty": None}
    return {"commit": commit, "dirty": dirty}


def source_provenance(root):
    path = root / "audit" / "source-manifest.json"
    git = read(path).get("git", {})
    commit = git.get("commit")
    return {"git_commit": commit if isinstance(commit, str) and re.fullmatch(r"[0-9a-f]{40}", commit) else None,
            "git_dirty": git.get("dirty"), "source_manifest_sha256": digest(path)}


def verify_source(root):
    manifest = read(root / "audit" / "source-manifest.json")
    expected = set()
    for item in manifest["files"]:
        relative = item["path"]
        path = root / "source" / relative
        if (not path.resolve().is_relative_to(root / "source") or path.is_symlink()
                or digest(path) != item["sha256"]):
            raise RuntimeError("Acceptance source changed or escaped")
        expected.add(relative)
    actual = {p.relative_to(root / "source").as_posix()
              for p in (root / "source").rglob("*") if p.is_file()}
    if actual != expected or (root / "source" / ".env").exists():
        raise RuntimeError("Acceptance source file list changed")


def credentials(root):
    values = read(root / "credentials.json")
    if not all(isinstance(values.get(k), str) and 20 <= len(values[k]) <= 128
               for k in ("password", "session_key")):
        raise RuntimeError("Acceptance credentials invalid")
    return values


def check_ready(root):
    marker = require_workspace(root)
    if marker.get("phase") != "ready":
        raise RuntimeError("Workspace preparation did not finish; preserve it and create a fresh init")
    verify_source(root)
    return marker


def base_url(root):
    return "http://127.0.0.1:" + str(workspace_port(require_workspace(root)))


def app_for(root):
    marker = install(root)
    from app import create_app
    # 同一host的Cookie不分port；每個測試環境各用自己的名稱。
    cookie_name = "st_acceptance_" + marker["id"][:12]
    app = create_app({"TESTING": False, "SESSION_COOKIE_NAME": cookie_name})
    if (app.debug or app.config["DATABASE_BACKEND"] != "sqlite"
            or not app.config["CHANNEL_PAGES_ENABLED"]
            or app.config["PORT"] != workspace_port(marker)
            or app.config["SESSION_COOKIE_NAME"] != cookie_name):
        raise RuntimeError("Application did not retain safe multiroom configuration")
    return app


def init_workspace(port=5050):
    port = workspace_port({"port": port})  # 驗證通過前不建立任何目錄。
    identity = uuid.uuid4().hex
    root = TEMP_BASE / ("StreamTogether-Joint-" + identity)
    root.mkdir()
    for folder in ("source", "db", "tmp", "audit", "audit/migrations", "audit/evidence", "backups", "runtime"):
        (root / folder).mkdir(parents=True, exist_ok=True)
    save(root / MARKER, {"kind": KIND, "id": identity, "root": str(root),
         "database": "db/acceptance.sqlite3", "port": port,
         "phase": "created", "created_at": now()}, new=True)
    save(root / "credentials.json", {"test_only": True,
         "password": "Joint-test-" + secrets.token_urlsafe(18) + "!",
         "session_key": secrets.token_urlsafe(48)}, new=True)
    git = git_snapshot()
    paths = list(REPO.glob("*.py")) + list(REPO.glob("*.sql"))
    for folder in ("templates", "static", "tools"):
        paths += [p for p in (REPO / folder).rglob("*") if p.is_file()
                  and "__pycache__" not in p.parts and p.suffix != ".pyc"]
    files = []
    for path in sorted(set(paths)):
        relative = path.relative_to(REPO)
        if (path.is_symlink() or (hasattr(path, "is_junction") and path.is_junction())
                or not path.resolve().is_relative_to(REPO.resolve())):
            raise RuntimeError("Linked source refused; partial workspace retained")
        if path.name.startswith(".env"):
            raise RuntimeError("Environment files are never copied")
        target = root / "source" / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, target)
        files.append({"path": relative.as_posix(), "sha256": digest(target)})
    save(root / "audit" / "source-manifest.json", {"git": git, "files": files}, new=True)
    save(root / "results.json", {"kind": "manual-browser-media-acceptance",
         "allowed_statuses": STATUSES, "setup_status": "INCOMPLETE",
         "cases": [{"id": key, "title": title, "status": "NOT_RUN", "execution_status": "NOT_RUN", "history": []}
                   for key, title in CASES.items()]}, new=True)
    (root / "events.jsonl").touch(exist_ok=False)
    command = [sys.executable, "-I", "-B", str(root / "source" / "tools" / "joint_acceptance.py"),
               "_prepare", "--workspace", str(root)]
    try:
        result = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=180)
    except subprocess.TimeoutExpired as error:
        (root / "audit" / "prepare-worker.log").write_bytes(error.stdout or b"")
        marker = read(root / MARKER)
        marker["phase"] = "failed"
        save(root / MARKER, marker)
        event(root, "preparation_timeout", execution_status="TIMEOUT")
        raise RuntimeError("Preparation timed out; preserved workspace: " + str(root)) from None
    (root / "audit" / "prepare-worker.log").write_bytes(result.stdout)
    if result.returncode:
        marker = read(root / MARKER)
        marker["phase"] = "failed"
        save(root / MARKER, marker)
        event(root, "preparation_failed")
        raise RuntimeError("Initialization failed; preserved workspace: " + str(root))
    return {"status": "PASS", "workspace": str(root), "roles_file": str(root / "roles.json"),
            "credentials_file": str(root / "credentials.json"), "url": base_url(root) + "/"}


def prepare(root):
    marker = require_workspace(root)
    database = root / "db" / "acceptance.sqlite3"
    if marker["phase"] != "created" or database.exists():
        raise RuntimeError("Refuse existing database or migration rerun")
    verify_source(root)
    install(root)
    from database import SQLiteStore
    SQLiteStore(database).initialize(root / "source" / "schema.sql")
    import channel_migration, room_migration, channel_page_migration
    for migration in (channel_migration, room_migration, channel_page_migration):
        before = migration.check(database)
        if before["status"] != "migration_needed":
            raise RuntimeError("Unexpected migration state")
        prefix = root / "audit" / "migrations" / migration.VERSION
        save(str(prefix) + "-check-plan.json", before, new=True)
        original_hash = digest(database)
        preview = migration.dry_run(database)
        if not preview["verified"] or digest(database) != original_hash:
            raise RuntimeError("Migration preview failed or changed the new database")
        save(str(prefix) + "-dry-run.json", preview, new=True)
        backup = root / "backups" / ("before-" + migration.VERSION + ".sqlite3")
        outcome = migration.apply(database, plan=before["plan"], backup=backup)
        if not outcome["applied"] or migration.check(database)["status"] != "ready":
            raise RuntimeError("Migration apply failed")
        save(str(prefix) + "-apply.json", {"result": outcome, "backup_sha256": digest(backup)}, new=True)
    from tools.acceptance_fixture import seed_roles
    app = app_for(root)
    roles = seed_roles(app, root, credentials(root)["password"])
    save(root / "roles.json", roles, new=True)
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as connection:
        if connection.execute("PRAGMA quick_check").fetchone()[0] != "ok" or connection.execute("PRAGMA foreign_key_check").fetchall():
            raise RuntimeError("Fixture database integrity failed")
    marker["phase"] = "ready"
    save(root / MARKER, marker)
    results = read(root / "results.json")
    results["setup_status"] = "PASS"
    # 初始化成功是資料驗證，不能把任何人工影音案例預填 PASS。
    save(root / "results.json", results)
    save(root / "audit" / "prepare-summary.json", {"status": "PASS", "utc": now(),
         "schema_versions": ["channels_v1", "rooms_v1", "pages_v1"],
         "database_sha256": digest(database), "roles": roles}, new=True)
    event(root, "prepared", setup_status="PASS", manual_cases="NOT_RUN")
    return {"status": "PASS"}


class NoRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise RuntimeError("Acceptance request redirect refused")


def instance(root, state=None):
    state = state or read(root / "runtime" / "server.json")
    port = workspace_port(require_workspace(root))
    if state.get("host", "127.0.0.1") != "127.0.0.1" or state.get("port", 5050) != port:
        raise RuntimeError("Server state origin differs from workspace")
    request = urllib.request.Request(base_url(root) + "/_acceptance/instance",
                                    headers={"X-Acceptance-Instance": state["nonce"]})
    # 不沿用呼叫端的HTTP代理，避免把本輪識別nonce送往外部。
    with urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirects()).open(request, timeout=2) as response:
        value = json.load(response)
    if value.get("run_id") != state["run_id"] or value.get("pid") != state["pid"]:
        raise RuntimeError("Port belongs to another server instance")
    return value


def available_port(port=5050):
    with socket.socket() as probe:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        probe.bind(("127.0.0.1", port))


def start(root):
    check_ready(root)
    port = workspace_port(require_workspace(root))
    available_port(port)  # 有既有服務就失敗，不停止它。
    run_id = uuid.uuid4().hex
    output = root / "audit" / ("server-" + run_id + ".log")
    with output.open("xb") as log:
        process = subprocess.Popen([sys.executable, "-I", "-B", str(root / "source" / "tools" / "joint_acceptance.py"),
            "_serve", "--workspace", str(root), "--run-id", run_id],
            stdout=log, stderr=subprocess.STDOUT,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError("Server failed to start; logs preserved")
        try:
            state = read(root / "runtime" / "server.json")
            if state["run_id"] == run_id:
                value = instance(root, state)
                return {"status": "PASS", "url": base_url(root) + "/", **value, "log": str(output)}
        except (OSError, KeyError, json.JSONDecodeError, RuntimeError):
            pass
        time.sleep(0.1)
    # 只寫本輪的停止請求，不 kill PID，不碰其他服務。
    try:
        state = read(root / "runtime" / "server.json")
        if state["run_id"] == run_id:
            save(root / "runtime" / ("stop-" + run_id + ".json"),
                 {"run_id": run_id, "nonce": state["nonce"]}, new=True)
    except (OSError, ValueError, KeyError):
        pass
    # 只處理本次 Popen 建立的程序；尚未寫出 server.json 的 worker 也要收回。
    try:
        process.wait(timeout=3)
    except subprocess.TimeoutExpired:
        process.terminate()
        try:
            process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=3)
    event(root, "server_readiness_timeout", execution_status="TIMEOUT", run_id=run_id)
    raise RuntimeError("Server readiness timeout; owned worker stopped and logs preserved")


def serve(root, run_id):
    check_ready(root)
    port = workspace_port(require_workspace(root))
    available_port(port)
    app = app_for(root)
    from flask import jsonify, request
    from werkzeug.serving import WSGIRequestHandler, make_server
    state = {"run_id": run_id, "pid": os.getpid(), "nonce": secrets.token_urlsafe(32),
             "started_at": now(), "status": "running", "host": "127.0.0.1", "port": port}

    @app.get("/_acceptance/instance")
    def identify_acceptance_instance():
        if not secrets.compare_digest(request.headers.get("X-Acceptance-Instance", ""), state["nonce"]):
            return jsonify(error="not found"), 404
        return jsonify(run_id=run_id, pid=os.getpid(), status="running")

    # Werkzeug 的 threaded server 支援目前 threading Socket.IO；無debug/reloader。
    class AcceptanceRequestHandler(WSGIRequestHandler):
        def log_request(self, code="-", size="-"):
            # Engine.IO 的 sid 及登入轉址參數都可能出現在查詢字串。
            self.log("info", '"%s %s %s" %s %s', self.command,
                     self.path.partition("?")[0], self.request_version, code, size)

    server = make_server("127.0.0.1", port, app, threaded=True,
                         request_handler=AcceptanceRequestHandler)
    stop_watch = threading.Event()

    def watch_stop():
        target = root / "runtime" / ("stop-" + run_id + ".json")
        while not stop_watch.wait(0.15):
            try:
                command = read(target)
                if (command.get("run_id") == run_id
                        and secrets.compare_digest(command.get("nonce", ""), state["nonce"])):
                    server.shutdown()
                    return
            except (OSError, ValueError, TypeError):
                continue

    save(root / "runtime" / "server.json", state)
    save(root / "audit" / ("server-start-" + run_id + ".json"),
         {key: value for key, value in state.items() if key != "nonce"}, new=True)
    thread = threading.Thread(target=watch_stop, daemon=True)
    thread.start()
    event(root, "server_started", run_id=run_id, pid=os.getpid(), bind="127.0.0.1:" + str(port))
    try:
        server.serve_forever()
    finally:
        stop_watch.set()
        server.server_close()
        thread.join(timeout=2)
        state["status"] = "stopped"
        state["stopped_at"] = now()
        save(root / "runtime" / "server.json", state)
        save(root / "audit" / ("server-end-" + run_id + ".json"),
             {key: value for key, value in state.items() if key != "nonce"}, new=True)
        event(root, "server_stopped", run_id=run_id, pid=os.getpid())
    return {"status": "PASS", "stopped": True}


def stop(root, *, expected_run_id=None):
    require_workspace(root)
    state_file = root / "runtime" / "server.json"
    if not state_file.exists():
        if expected_run_id is not None:
            raise RuntimeError("Expected server generation has no state")
        return {"status": "PASS", "stopped": False, "reason": "No server started by this workspace"}
    state = read(state_file)
    if expected_run_id is not None and state.get("run_id") != expected_run_id:
        raise RuntimeError("Refuse to stop a different server generation")
    if state["status"] == "stopped":
        return {"status": "PASS", "stopped": True, "run_id": state["run_id"]}
    instance(root, state)  # 拒絕把另一個5050服務當成本輪服務。
    path = root / "runtime" / ("stop-" + state["run_id"] + ".json")
    if not path.exists():
        save(path, {"run_id": state["run_id"], "nonce": state["nonce"]}, new=True)
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        latest = read(state_file)
        if latest["run_id"] != state["run_id"]:
            raise RuntimeError("Server generation changed; stop did not target the new run")
        if latest["status"] == "stopped":
            return {"status": "PASS", "stopped": True, "run_id": state["run_id"]}
        time.sleep(0.1)
    raise RuntimeError("Own server stop not confirmed; no other process was terminated")


TEXT_ARTIFACTS = {".log", ".txt", ".json", ".jsonl"}
IMAGE_ARTIFACTS = {".png", ".jpg", ".jpeg", ".webp"}
CREDENTIAL_FIELD = re.compile(
    r"""(?i)\b(?:set-cookie|cookie|authorization|password|session[_ -]?(?:token|key)|
        (?:access|refresh)[_ -]?token|secret[_ -]?key|api[_ -]?key|csrf[_ -]?token|csrfmiddlewaretoken)
        ["']?\s*[:=]""", re.VERBOSE
)


def reject_credentials(text, values):
    if (CREDENTIAL_FIELD.search(text) or "-----BEGIN PRIVATE KEY-----" in text
            or any(value in text for value in values)):
        raise RuntimeError("Remove credential fields and values from evidence before recording")


def evidence_artifact(root, supplied, values):
    allowed = root / "audit" / "evidence"
    path = root / supplied
    absolute = path.absolute()
    resolved = absolute.resolve()
    if (absolute != resolved or not resolved.is_relative_to(allowed)
            or not resolved.is_file() or not resolved.stat().st_size
            or resolved.suffix.lower() not in TEXT_ARTIFACTS | IMAGE_ARTIFACTS):
        raise RuntimeError("Evidence must be a nonempty log or screenshot under audit/evidence")
    relative = resolved.relative_to(root).as_posix()
    reject_credentials(relative, values)
    with resolved.open("rb") as artifact:
        data = artifact.read()
    if any(value.encode("utf-8") in data for value in values):
        raise RuntimeError("Evidence includes a workspace credential")
    if resolved.suffix.lower() in TEXT_ARTIFACTS:
        try:
            content = data.decode("utf-8-sig")
        except UnicodeError:
            raise RuntimeError("Evidence logs must be sanitized UTF-8 text") from None
        reject_credentials(content, values)
    return {"path": relative, "sha256": hashlib.sha256(data).hexdigest()}


def record(root, case_id, status, note="", *, operator=None, tested_at=None, browser=None,
           browser_version=None, isolation=None, expected=None, actual=None, evidence=(),
           execution_status=None, redacted=False):
    # 舊指令仍可讀入，新紀錄一律輸出 NOT_RUN，保留既有 history 的原始值。
    status = "NOT_RUN" if status == "NOT_TESTED" else status
    if status not in STATUSES or case_id not in CASES:
        raise RuntimeError("Unknown case or status")
    ran = status in {"PASS", "FAIL", "UNKNOWN"}
    execution_status = execution_status or ("COMPLETED" if ran else "NOT_RUN")
    if (execution_status not in EXECUTION_STATUSES
            or (status == "PASS" and execution_status != "COMPLETED")
            or (status == "NOT_RUN" and execution_status != "NOT_RUN")
            or (ran and execution_status == "NOT_RUN")):
        raise RuntimeError("Result and execution status do not agree")
    fields = {"operator": operator, "browser": browser, "browser_version": browser_version,
              "role_isolation": isolation, "expected": expected, "actual": actual}
    if any(value is not None and (not isinstance(value, str) or len(value) > 2000)
           for value in (note, *fields.values(), tested_at)):
        raise RuntimeError("Invalid or overlong result metadata")
    if tested_at is not None:
        try:
            when = datetime.fromisoformat(tested_at)
        except ValueError:
            raise RuntimeError("Use an ISO 8601 test time with timezone") from None
        if when.utcoffset() is None:
            raise RuntimeError("Use an ISO 8601 test time with timezone")
        tested_at = when.astimezone(timezone.utc).isoformat()
    provenance = source_provenance(root)
    if status in {"PASS", "FAIL"} and (not provenance["git_commit"] or not tested_at
            or not all(value and value.strip() for value in fields.values()) or not evidence):
        raise RuntimeError("PASS/FAIL requires Git provenance, actual test time, complete metadata and evidence")
    if evidence and not redacted:
        raise RuntimeError("Confirm attached evidence has been redacted")
    secrets_to_remove = credentials(root)
    values = (secrets_to_remove["password"], secrets_to_remove["session_key"])
    reject_credentials(json.dumps({"note": note, **fields}, ensure_ascii=False), values)
    artifacts = [evidence_artifact(root, path, values) for path in evidence]

    results_path = root / "results.json"
    guard = root / "audit" / "record.lock"
    try:
        with guard.open("x", encoding="utf-8"):
            pass
    except FileExistsError:
        raise RuntimeError("Another result is being recorded or was interrupted; preserve its audit files") from None
    try:
        results = read(results_path)
        item = next((case for case in results["cases"] if case["id"] == case_id), None)
        if item is None:
            raise RuntimeError("Case is not in this workspace; keep old evidence and use a fresh init")
        snapshot = root / "audit" / ("results-before-" + uuid.uuid4().hex + ".json")
        save(snapshot, results, new=True)
        history = {"utc": now(), "tested_at": tested_at, "status": status, "execution_status": execution_status,
                   "note": note, "os": f"{platform.system()} {platform.release()} ({platform.machine()})",
                   "evidence_type": "manual operator attestation", **provenance, **fields, "artifacts": artifacts}
        item.update(status=status, execution_status=execution_status)
        item["history"].append(history)
        results["allowed_statuses"] = STATUSES
        event(root, "manual_result", case_id=case_id, **history)
        save(results_path, results)
    finally:
        guard.unlink()
    return {"status": "PASS", "case": case_id, "recorded_status": status,
            "execution_status": execution_status}


def main(argv=None):
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    if not sys.flags.isolated or not sys.dont_write_bytecode:
        raise RuntimeError("Use existing Python with -I -B tools/joint_acceptance.py")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("init", "seed", "verify", "roles", "start", "status", "stop", "record", "_prepare", "_serve"))
    parser.add_argument("--workspace", type=Path)
    parser.add_argument("--port", type=int)
    parser.add_argument("--run-id")
    parser.add_argument("--case")
    parser.add_argument("--status")
    parser.add_argument("--note", default="")
    parser.add_argument("--operator")
    parser.add_argument("--tested-at")
    parser.add_argument("--browser")
    parser.add_argument("--browser-version")
    parser.add_argument("--isolation")
    parser.add_argument("--expected")
    parser.add_argument("--actual")
    parser.add_argument("--execution-status", choices=EXECUTION_STATUSES)
    parser.add_argument("--evidence", action="append", type=Path, default=[])
    parser.add_argument("--redacted", action="store_true")
    args = parser.parse_args(argv)
    if args.command == "init":
        if args.workspace is not None:
            raise RuntimeError("init always creates a new unique TEMP; no existing destination accepted")
        return init_workspace(5050 if args.port is None else args.port)
    if args.port is not None:
        raise RuntimeError("Port is fixed at init; create a new workspace to select another port")
    if args.workspace is None:
        raise RuntimeError("An explicitly marked --workspace is required")
    root = args.workspace.absolute()
    require_workspace(root)
    if args.command == "_prepare":
        return prepare(root)
    check_ready(root)
    if args.command == "roles":
        return {"status": "PASS", "test_only": True, "password": credentials(root)["password"],
                "roles": read(root / "roles.json")["roles"], "login": base_url(root) + "/login"}
    if args.command in {"seed", "verify"}:
        app = app_for(root)
        from tools.acceptance_fixture import seed_roles, verify_roles
        function = seed_roles if args.command == "seed" else verify_roles
        result = function(app, root, credentials(root)["password"])
        if args.command == "seed" and read(root / "roles.json") != result:
            save(root / "audit" / ("roles-before-" + uuid.uuid4().hex + ".json"),
                 read(root / "roles.json"), new=True)
            save(root / "roles.json", result)
        save(root / "audit" / (args.command + "-" + uuid.uuid4().hex + ".json"), result, new=True)
        event(root, args.command + "_verified", status="PASS")
        return result
    if args.command == "start":
        return start(root)
    if args.command == "_serve":
        if not args.run_id or len(args.run_id) != 32 or any(c not in "0123456789abcdef" for c in args.run_id):
            raise RuntimeError("Invalid server run identity")
        return serve(root, args.run_id)
    if args.command == "stop":
        return stop(root)
    if args.command == "status":
        state_file = root / "runtime" / "server.json"
        if not state_file.exists():
            return {"status": "PASS", "running": False}
        state = read(state_file)
        if state["status"] == "stopped":
            return {"status": "PASS", "running": False, "run_id": state["run_id"]}
        return {"status": "PASS", "running": True, **instance(root, state)}
    return record(root, args.case, args.status, args.note, operator=args.operator, tested_at=args.tested_at,
                  browser=args.browser, browser_version=args.browser_version, isolation=args.isolation,
                  expected=args.expected, actual=args.actual, execution_status=args.execution_status,
                  evidence=args.evidence, redacted=args.redacted)


if __name__ == "__main__":
    try:
        result = main()
        print(json.dumps(result, ensure_ascii=False))
    except Exception as problem:
        # 不輸出locals／env／credential values；完整資料留在私有TEMP。
        print(json.dumps({"status": "FAIL", "error": str(problem)}, ensure_ascii=False))
        raise SystemExit(1)
