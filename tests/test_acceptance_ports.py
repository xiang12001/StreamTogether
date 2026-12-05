"""Isolated acceptance ports and cookie names; no media or existing database access."""

import hashlib
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import unittest
import uuid


REPOSITORY = Path(__file__).resolve().parents[1]
CLI = REPOSITORY / "tools" / "joint_acceptance.py"
MARKER = ".streamtogether-acceptance.json"


def unused_port():
    """Ask the OS for an available loopback port, without stopping a listener."""
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


class AcceptancePortTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="streamtogether-ports-test-")
        self.addCleanup(self.temporary.cleanup)
        self.parent = Path(self.temporary.name).resolve()
        self.environment = dict(os.environ, TMP=str(self.parent), TEMP=str(self.parent),
                                TMPDIR=str(self.parent), PYTHONDONTWRITEBYTECODE="1")

    def run_python(self, *arguments, success=True):
        result = subprocess.run([sys.executable, "-I", "-B", *map(str, arguments)],
                                cwd=REPOSITORY, env=self.environment,
                                capture_output=True, timeout=240)
        try:
            value = json.loads(result.stdout.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self.fail(f"Non-JSON child result: exit={result.returncode}; "
                      f"stdout={result.stdout[:300]!r}; stderr={result.stderr[:300]!r}")
        if success:
            self.assertEqual(result.returncode, 0, value)
        else:
            self.assertNotEqual(result.returncode, 0, value)
            self.assertEqual(value.get("status"), "FAIL", value)
        return value

    def command(self, *arguments, success=True):
        return self.run_python(CLI, *arguments, success=success)

    def fresh(self, port):
        result = self.command("init", "--port", port)
        self.assertEqual(result["status"], "PASS")
        root = Path(result["workspace"]).resolve()
        self.assertEqual(root.parent, self.parent)
        self.assertEqual(result["url"], f"http://127.0.0.1:{port}/")
        self.assertEqual(json.loads((root / MARKER).read_text(encoding="utf-8"))["port"], port)
        return root

    def synthetic_workspace(self, port=None):
        """Guard-only fixture; never imports the app or creates a database."""
        identity = uuid.uuid4().hex
        root = self.parent / ("StreamTogether-Joint-" + identity)
        root.mkdir()
        for name in ("db", "source", "audit", "backups", "runtime", "tmp"):
            (root / name).mkdir()
        marker = {"kind": "streamtogether-joint-acceptance-v1", "id": identity,
                  "root": str(root), "database": "db/acceptance.sqlite3", "phase": "created"}
        if port is not None:
            marker["port"] = port
        (root / MARKER).write_text(json.dumps(marker), encoding="utf-8")
        (root / "credentials.json").write_text(json.dumps({
            "test_only": True, "password": secrets.token_urlsafe(30),
            "session_key": secrets.token_urlsafe(48)}), encoding="utf-8")
        return root

    def module_script(self, body):
        return "import sys\nsys.path.insert(0, " + repr(str(REPOSITORY)) + ")\n" + body

    def test_invalid_init_port_is_rejected_before_creating_workspace(self):
        before = set(self.parent.iterdir())
        for port in ("0", "1023", "65536", "-1"):
            with self.subTest(port=port):
                self.command("init", "--port", port, success=False)
                self.assertEqual(set(self.parent.iterdir()), before)

    def test_port_validator_rejects_boolean_and_non_integer_marker_values(self):
        script = self.module_script(
            "import json\nfrom tools.acceptance_safety import workspace_port\n"
            "valid = [workspace_port({'port': n}) for n in (1024, 5051, 65535)]\n"
            "refused = []\n"
            "for value in (True, False, 0, 1023, 65536, 5051.0, '5051', None):\n"
            "    try:\n"
            "        workspace_port({'port': value})\n"
            "    except (RuntimeError, ValueError, TypeError):\n"
            "        refused.append(True)\n"
            "    else:\n"
            "        refused.append(False)\n"
            "print(json.dumps({'valid': valid, 'refused': refused}))\n")
        result = self.run_python("-c", script)
        self.assertEqual(result["valid"], [1024, 5051, 65535])
        self.assertEqual(result["refused"], [True] * 8)

    def test_legacy_marker_defaults_to_5050_without_changing_it(self):
        root = self.synthetic_workspace()
        marker_path = root / MARKER
        before = hashlib.sha256(marker_path.read_bytes()).hexdigest()
        script = self.module_script(
            "import json\nfrom pathlib import Path\n"
            "from tools.acceptance_safety import require_workspace, workspace_port\n"
            f"marker = require_workspace(Path({str(root)!r}))\n"
            "print(json.dumps({'port': workspace_port(marker)}))\n")
        self.assertEqual(self.run_python("-c", script), {"port": 5050})
        self.assertEqual(hashlib.sha256(marker_path.read_bytes()).hexdigest(), before)

    def test_guard_allows_only_the_selected_loopback_port(self):
        port = unused_port()
        root = self.synthetic_workspace(port)
        other = 5050 if port != 5050 else 5051
        script = self.module_script(
            "import json, os, socket\nfrom pathlib import Path\n"
            "from tools.acceptance_safety import install\n"
            f"install(Path({str(root)!r}))\n"
            "with socket.socket() as listener:\n"
            f"    listener.bind(('127.0.0.1', {port}))\n"
            "refused = []\n"
            f"for address in (('127.0.0.1', {other}), ('0.0.0.0', {port}), ('localhost', {port})):\n"
            "    try:\n"
            "        with socket.socket() as client:\n"
            "            client.connect(address)\n"
            "    except RuntimeError as error:\n"
            "        refused.append(str(error) == 'Acceptance isolation blocked non-acceptance-network')\n"
            "    else:\n"
            "        refused.append(False)\n"
            "print(json.dumps({'refused': refused, 'port': os.environ['PORT']}))\n")
        result = self.run_python("-c", script)
        self.assertEqual(result, {"refused": [True, True, True], "port": str(port)})
        events = [json.loads(line) for line in (root / "audit" / "guard.jsonl").read_text(
            encoding="utf-8").splitlines()]
        self.assertEqual([event["kind"] for event in events], ["non-acceptance-network"] * 3)

    def test_new_workspaces_use_different_session_cookie_names(self):
        roots = [self.fresh(unused_port()) for _ in range(2)]
        cookies = []
        for root in roots:
            script = self.module_script(
                "import json\nfrom pathlib import Path\n"
                "from tools.joint_acceptance import app_for\n"
                f"app = app_for(Path({str(root)!r}))\n"
                "print(json.dumps({'cookie': app.config['SESSION_COOKIE_NAME'], "
                "'debug': app.debug, 'backend': app.config['DATABASE_BACKEND']}))\n")
            result = self.run_python("-c", script)
            marker = json.loads((root / MARKER).read_text(encoding="utf-8"))
            self.assertEqual(result["cookie"], "st_acceptance_" + marker["id"][:12])
            self.assertFalse(result["debug"])
            self.assertEqual(result["backend"], "sqlite")
            cookies.append(result["cookie"])
        self.assertEqual(len(set(cookies)), 2)

    def test_selected_port_lifecycle_and_role_urls_are_consistent(self):
        port = unused_port()
        root = self.fresh(port)
        roles = self.command("roles", "--workspace", root)
        self.assertEqual(roles["login"], f"http://127.0.0.1:{port}/login")
        self.assertEqual(len(roles["roles"]), 6)
        self.assertEqual(self.command("status", "--workspace", root)["running"], False)
        started = False
        try:
            result = self.command("start", "--workspace", root)
            started = True
            self.assertEqual(result["url"], f"http://127.0.0.1:{port}/")
            state = json.loads((root / "runtime" / "server.json").read_text(encoding="utf-8"))
            self.assertEqual(state["port"], port)
            self.assertEqual(state["host"], "127.0.0.1")
            self.assertTrue(self.command("status", "--workspace", root)["running"])
            before = (root / MARKER).read_bytes()
            self.command("status", "--workspace", root, "--port", 5050, success=False)
            self.assertEqual((root / MARKER).read_bytes(), before)
        finally:
            # This authenticated stop command can address only this new workspace.
            if started or (root / "runtime" / "server.json").exists():
                stopped = self.command("stop", "--workspace", root)
                self.assertTrue(stopped["stopped"])
        self.assertFalse(self.command("status", "--workspace", root)["running"])
        with socket.socket() as listener:
            if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
                listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            listener.bind(("127.0.0.1", port))

    def test_occupied_selected_port_is_refused_without_stopping_its_listener(self):
        with socket.socket() as listener:
            if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
                listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            port = listener.getsockname()[1]
            root = self.fresh(port)
            self.command("start", "--workspace", root, success=False)
            self.assertFalse((root / "runtime" / "server.json").exists())
            self.assertFalse(self.command("status", "--workspace", root)["running"])
            with socket.create_connection(("127.0.0.1", port), timeout=2):
                accepted, _ = listener.accept()
                accepted.close()


if __name__ == "__main__":
    # PowerShell treats native stderr as an error record even when unittest passes.
    unittest.main(testRunner=unittest.TextTestRunner(stream=sys.stdout, verbosity=2))
