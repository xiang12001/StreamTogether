"""驗收專用的 TEMP 邊界；必須在載入 app／dotenv 前安裝。"""

import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import tempfile
import types
from urllib.parse import unquote, urlsplit


TEMP_BASE = Path(tempfile.gettempdir()).resolve()
KIND = "streamtogether-joint-acceptance-v1"
MARKER = ".streamtogether-acceptance.json"


def workspace_port(marker):
    """埠號在建立環境時選定；舊標記保留5050相容性。"""
    port = marker.get("port", 5050)
    if type(port) is not int or not 1024 <= port <= 65535:
        raise RuntimeError("Acceptance port must be an integer from 1024 to 65535")
    return port


def _link(path):
    return path.is_symlink() or (hasattr(path, "is_junction") and path.is_junction())


def require_workspace(root):
    """不接受任意 SQLite 路徑、來源目錄或 symlink/junction。"""
    supplied = Path(root).absolute()
    resolved = supplied.resolve()
    if supplied != resolved or _link(supplied) or resolved.parent != TEMP_BASE:
        raise RuntimeError("Workspace must be a direct, real child of the system TEMP directory")
    match = re.fullmatch(r"StreamTogether-Joint-([0-9a-f]{32})", resolved.name)
    if not match:
        raise RuntimeError("Workspace name is not an acceptance workspace")
    marker_path = resolved / MARKER
    if _link(marker_path):
        raise RuntimeError("Workspace marker cannot be a link")
    marker = json.loads(marker_path.read_text(encoding="utf-8"))
    if (marker.get("kind") != KIND or marker.get("id") != match[1]
            or marker.get("root") != str(resolved)
            or marker.get("database") != "db/acceptance.sqlite3"):
        raise RuntimeError("Workspace marker identity/path mismatch")
    workspace_port(marker)
    for name in ("db", "source", "audit", "backups", "runtime", "tmp"):
        folder = resolved / name
        if _link(folder) or not folder.is_dir() or folder.resolve().parent != resolved:
            raise RuntimeError("Workspace directory boundary mismatch")
    # rglob 不跟隨一般 symlink；檢查每個列出的物件，亦拒絕 Windows junction。
    for folder in (resolved / name for name in ("source", "db", "audit", "backups", "runtime", "tmp")):
        for entry in folder.rglob("*"):
            if _link(entry) or not entry.resolve().is_relative_to(resolved):
                raise RuntimeError("Linked or escaped acceptance source/database refused")
    for name in ("credentials.json", "roles.json", "results.json", "events.jsonl"):
        if _link(resolved / name):
            raise RuntimeError("Linked acceptance state refused")
    return marker


def install(root):
    """只改本次子程序；阻擋 MySQL、外部 SQLite/.env 及外部網路。"""
    root = Path(root).resolve()
    marker = require_workspace(root)
    port = workspace_port(marker)
    safe = {key: value for key, value in os.environ.items()
            if key.upper() in {"SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT"}}
    os.environ.clear()
    os.environ.update(safe)
    credentials = json.loads((root / "credentials.json").read_text(encoding="utf-8"))
    os.environ.update({
        "TEMP": str(root / "tmp"), "TMP": str(root / "tmp"),
        "FLASK_SKIP_DOTENV": "1", "PYTHONDONTWRITEBYTECODE": "1",
        "DATABASE_BACKEND": "sqlite", "SQLITE_PATH": str(root / "db" / "acceptance.sqlite3"),
        "SECRET_KEY": credentials["session_key"], "MULTIROOM_ENABLED": "1",
        "FLASK_DEBUG": "0", "SESSION_COOKIE_SECURE": "0", "WEBRTC_STUN_URLS": "",
        "STREAMTOGETHER_TEST_MYSQL": "0", "PORT": str(port),
    })
    tempfile.tempdir = str(root / "tmp")
    sys.dont_write_bytecode = True

    def inside(path):
        return Path(path).resolve().is_relative_to(root)

    def deny(kind):
        with (root / "audit" / "guard.jsonl").open("a", encoding="utf-8") as output:
            output.write(json.dumps({"kind": kind, "pid": os.getpid()}) + "\n")
        raise RuntimeError("Acceptance isolation blocked " + kind)

    def audit(event, args):
        if event == "open" and isinstance(args[0], (str, bytes, os.PathLike)):
            path = Path(os.fsdecode(args[0]))
            if path.name.startswith(".env") and path.name != ".env.example":
                deny("dotenv-file-read")
            mode = args[1] or ""
            flags = args[2] if len(args) > 2 else 0
            writing = any(c in str(mode) for c in "wax+") or flags & (os.O_WRONLY | os.O_RDWR)
            if writing and not inside(path):
                deny("external-file-write")
        elif event == "sqlite3.connect":
            value = os.fsdecode(args[0])
            if value == ":memory:" or value.startswith("file::memory:"):
                return
            if value.startswith("file:"):
                parts = urlsplit(value)
                if parts.netloc:
                    deny("sqlite-network-path")
                value = unquote(parts.path)
                if os.name == "nt" and re.match(r"^/[A-Za-z]:", value):
                    value = value[1:]
            if not inside(value):
                deny("external-sqlite")
        elif event in {"socket.connect", "socket.bind"}:
            address = args[1]
            if (not isinstance(address, tuple) or address[0] != "127.0.0.1"
                    or address[1] != port):
                deny("non-acceptance-network")
        elif event in {"os.remove", "os.rmdir", "os.rename"}:
            paths = args[:2] if event == "os.rename" else args[:1]
            for path in paths:
                if isinstance(path, (str, bytes, os.PathLike)) and not inside(os.fsdecode(path)):
                    deny("external-file-mutation")

    sys.addaudithook(audit)
    # 不呼叫 dotenv 套件，連其尋找 .env 的機會都隔離。
    dotenv = types.ModuleType("dotenv")
    dotenv.dotenv_values = lambda *args, **kwargs: {}
    dotenv.load_dotenv = lambda *args, **kwargs: False
    dotenv.find_dotenv = lambda *args, **kwargs: ""
    sys.modules["dotenv"] = dotenv
    import pymysql
    pymysql.connect = lambda *args, **kwargs: deny("mysql-connect")
    pymysql.connections.Connection.connect = pymysql.connect
    sys.path.insert(0, str(root / "source"))
    # CLI 可由開發目錄呼叫；fixture 仍必須取自已驗 SHA256 的快照。
    if "tools" in sys.modules:
        sys.modules["tools"].__path__ = [str(root / "source" / "tools")]
    return marker
