"""全新 TEMP 的聯合驗收 CLI 回歸；不代表 Chrome、攝影機或真實影音通過。"""

from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

from tools import joint_acceptance as joint


REPOSITORY = Path(__file__).resolve().parents[1]
CLI = REPOSITORY / "tools" / "joint_acceptance.py"
NAMES = {"JointHostA", "JointHostB", "JointA1", "JointA2", "JointB1", "JointB2"}
MIGRATIONS = ("channels_v1", "rooms_v1", "pages_v1")


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


class AcceptanceHarnessTests(unittest.TestCase):
    """子程序以 -I -B 啟動，從未使用舊驗收目錄或 instance 資料庫。"""

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="streamtogether-harness-test-")
        self.addCleanup(self.temporary.cleanup)
        self.folder = Path(self.temporary.name).resolve()
        self.environment = dict(os.environ, TMP=str(self.folder), TEMP=str(self.folder),
                                TMPDIR=str(self.folder), PYTHONDONTWRITEBYTECODE="1")

    def command(self, *arguments, success=True, environment=None):
        completed = subprocess.run(
            [sys.executable, "-I", "-B", str(CLI), *map(str, arguments)],
            cwd=REPOSITORY, env=environment or self.environment,
            capture_output=True, timeout=120,
        )
        # CLI 必須只輸出可解析 JSON；Flask banner／traceback 不可混入 stdout。
        try:
            payload = json.loads(completed.stdout.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError, TypeError):
            self.fail(f"CLI did not return JSON (exit {completed.returncode}): "
                      f"{completed.stdout[:200]!r}; stderr={completed.stderr[:200]!r}")
        self.assertIsInstance(payload, dict)
        if success is True:
            self.assertEqual(completed.returncode, 0, payload)
        elif success is False:
            self.assertNotEqual(completed.returncode, 0, payload)
            self.assertIn("error", payload)
        return payload

    def fresh(self, environment=None):
        payload = self.command("init", environment=environment)
        self.assertEqual(payload["status"], "PASS")
        root = Path(payload["workspace"]).resolve()
        # 僅允許測試自建的 TMP parent，防止測試 cleanup 觸及其他驗收成果。
        self.assertTrue(root.is_relative_to(self.folder), "CLI ignored the isolated TMP parent")
        self.assertTrue(root.name.startswith("StreamTogether-Joint-"))
        self.assertTrue((root / ".streamtogether-acceptance.json").is_file())
        self.assert_no_credentials(root, payload)
        return root

    def database(self, root):
        return root / "db" / "acceptance.sqlite3"

    def read_database(self, root):
        with closing(sqlite3.connect(self.database(root).as_uri() + "?mode=ro", uri=True)) as db:
            db.row_factory = sqlite3.Row
            return [dict(row) for row in db.execute(
                "SELECT u.id user_id, u.username, c.id channel_id, c.owner_user_id, "
                "c.slug, c.display_name, c.description, p.stream_title, p.category "
                "FROM users u JOIN channels c ON c.owner_user_id=u.id "
                "LEFT JOIN channel_profiles p ON p.channel_id=c.id ORDER BY u.id")]

    def assert_no_credentials(self, root, payload):
        credentials = json.loads((root / "credentials.json").read_text(encoding="utf-8"))

        def secrets(value):
            if isinstance(value, dict):
                for key, item in value.items():
                    if "password" in key.lower() and isinstance(item, str):
                        yield item
                    else:
                        yield from secrets(item)
            elif isinstance(value, list):
                for item in value:
                    yield from secrets(item)

        output = json.dumps(payload, ensure_ascii=False)
        for password in secrets(credentials):
            if password:
                self.assertNotIn(password, output)

    def migration_manifest(self, root):
        return {str(path.relative_to(root)): digest(path)
                for area in ("audit/migrations", "backups")
                for path in (root / area).rglob("*") if path.is_file()}

    def assert_ready(self, root):
        payload = self.command("verify", "--workspace", root)
        self.assertEqual(payload["status"], "PASS")
        self.assert_no_credentials(root, payload)
        with closing(sqlite3.connect(self.database(root).as_uri() + "?mode=ro", uri=True)) as db:
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            for table, version in (("channel_schema_migrations", "channels_v1"),
                                   ("room_schema_migrations", "rooms_v1"),
                                   ("page_schema_migrations", "pages_v1")):
                self.assertEqual(db.execute(f"SELECT version FROM {table}").fetchall(), [(version,)])

    def test_init_has_six_real_accounts_owned_channels_and_correct_watch_targets(self):
        root = self.fresh()
        self.assert_ready(root)
        rows = {row["username"]: row for row in self.read_database(root)}
        self.assertEqual(set(rows), NAMES)
        self.assertEqual(len({row["slug"] for row in rows.values()}), 6)
        self.assertTrue(all(row["user_id"] == row["owner_user_id"] for row in rows.values()))
        self.assertEqual(rows["JointHostA"]["display_name"], "A 頻道 🧑‍💻")
        self.assertEqual(rows["JointHostA"]["stream_title"], "PR20-A")
        self.assertEqual(rows["JointHostA"]["category"], "technology")
        self.assertEqual(rows["JointHostB"]["display_name"], "B 音樂頻道 🎵")
        self.assertEqual(rows["JointHostB"]["stream_title"], "PR20-B")
        self.assertEqual(rows["JointHostB"]["category"], "music")
        roles = json.loads((root / "roles.json").read_text(encoding="utf-8"))
        role_rows = roles["roles"] if isinstance(roles, dict) else roles
        self.assertEqual({role["username"] for role in role_rows}, NAMES)
        for role in role_rows:
            host = "JointHost" + role["room"]
            self.assertEqual(role["owned_slug"], rows[role["username"]]["slug"])
            self.assertEqual(role["watch_slug"], rows[host]["slug"])
            self.assertEqual(role["user_id"], rows[role["username"]]["user_id"])
            self.assertEqual(role["test_role"], "host" if role["username"].startswith("JointHost")
                             else "viewer")

    def test_repeated_seed_and_verify_do_not_write_database_or_repeat_migrations(self):
        root = self.fresh()
        before = digest(self.database(root))
        logs_before = self.migration_manifest(root)
        self.assertGreaterEqual(len(logs_before), 12)
        for _ in range(2):
            result = self.command("seed", "--workspace", root)
            self.assertEqual(result["status"], "PASS")
            self.assert_no_credentials(root, result)
            self.assert_ready(root)
        self.assertEqual(digest(self.database(root)), before)
        self.assertEqual(self.migration_manifest(root), logs_before)

    def test_each_init_uses_a_new_workspace_and_database(self):
        first = self.fresh()
        before = digest(self.database(first))
        self.command("init", "--workspace", first, success=False)
        self.assertEqual(digest(self.database(first)), before)
        second = self.fresh()
        self.assertNotEqual(first, second)
        self.assertEqual(digest(self.database(first)), before)
        self.assertEqual(len(self.read_database(second)), 6)

    def test_workspace_without_marker_or_outside_temp_is_refused(self):
        for path in (self.folder / "unmarked", REPOSITORY):
            if path != REPOSITORY:
                path.mkdir()
            result = self.command("verify", "--workspace", path, success=False)
            self.assertIn("error", result)

    def test_tampered_marker_database_escape_is_refused_without_touching_target(self):
        root = self.fresh()
        marker_path = root / ".streamtogether-acceptance.json"
        marker = json.loads(marker_path.read_text(encoding="utf-8"))
        outside = self.folder / "must-not-open.sqlite3"
        outside.write_bytes(b"test-only-external-sentinel")
        marker["database"] = str(outside)
        marker_path.write_text(json.dumps(marker), encoding="utf-8")
        before = digest(outside)
        for operation in ("verify", "seed", "start"):
            result = self.command(operation, "--workspace", root, success=False)
            self.assert_no_credentials(root, result)
        self.assertEqual(digest(outside), before)

    def test_marker_root_and_source_manifest_are_not_trusted_when_modified(self):
        root = self.fresh()
        marker_path = root / ".streamtogether-acceptance.json"
        marker = json.loads(marker_path.read_text(encoding="utf-8"))
        marker["root"] = str(self.folder)
        marker_path.write_text(json.dumps(marker), encoding="utf-8")
        self.command("verify", "--workspace", root, success=False)
        marker["root"] = str(root)
        marker["phase"] = "created"
        marker_path.write_text(json.dumps(marker), encoding="utf-8")
        self.command("verify", "--workspace", root, success=False)
        marker["phase"] = "ready"
        marker_path.write_text(json.dumps(marker), encoding="utf-8")
        source = root / "source" / "app.py"
        source.write_text(source.read_text(encoding="utf-8") + "\n# test-only-manifest-change\n",
                          encoding="utf-8")
        before = digest(self.database(root))
        self.command("seed", "--workspace", root, success=False)
        self.assertEqual(digest(self.database(root)), before)

    def test_source_directory_symlink_is_rejected(self):
        root = self.fresh()
        source = root / "source"
        moved = self.folder / "external-source"
        source.rename(moved)
        try:
            source.symlink_to(moved, target_is_directory=True)
        except OSError as error:
            # Windows 未啟用 symlink 權限時不能假稱已驗證。
            self.skipTest(f"Windows does not permit a test symlink: {error.winerror}")
        self.command("verify", "--workspace", root, success=False)

    def test_linked_runtime_state_cannot_target_another_service(self):
        root = self.fresh()
        outside = self.folder / "unowned-server-state.json"
        outside.write_text(json.dumps({"run_id": "0" * 32, "pid": 12345,
                                      "nonce": "test-only-not-an-instance", "status": "running"}),
                           encoding="utf-8")
        before = digest(outside)
        try:
            (root / "runtime" / "server.json").symlink_to(outside)
        except OSError as error:
            self.skipTest(f"Windows does not permit a test symlink: {error.winerror}")
        for operation in ("status", "stop"):
            self.command(operation, "--workspace", root, success=False)
        self.assertEqual(digest(outside), before)
        self.assertFalse(any((root / "runtime").glob("stop-*.json")))

    def test_poison_database_env_and_dotenv_do_not_escape_new_workspace(self):
        outside = self.folder / "outside.sqlite3"
        outside.write_bytes(b"test-only-not-a-database")
        poison = self.folder / ".env"
        poison.write_text("DATABASE_BACKEND=mysql\nMYSQL_HOST=127.0.0.1\n"
                          f"SQLITE_PATH={outside}\nSECRET_KEY=poison-test-only-secret\n",
                          encoding="utf-8")
        before = digest(outside)
        environment = dict(self.environment, DATABASE_BACKEND="mysql", MYSQL_HOST="127.0.0.1",
                           SQLITE_PATH=str(outside), DOTENV_PATH=str(poison),
                           SECRET_KEY="poison-test-only-secret", MULTIROOM_ENABLED="0")
        root = self.fresh(environment=environment)
        self.assert_ready(root)
        self.assertEqual(digest(outside), before)
        self.assertNotIn("poison-test-only-secret", (root / "credentials.json").read_text(encoding="utf-8"))

    def test_conflicting_host_profile_is_not_silently_repaired(self):
        root = self.fresh()
        with closing(sqlite3.connect(self.database(root))) as db:
            db.execute("UPDATE channel_profiles SET stream_title=? WHERE channel_id="
                       "(SELECT c.id FROM channels c JOIN users u ON u.id=c.owner_user_id "
                       "WHERE u.username='JointHostA')", ("test-only-preserve-this-conflict",))
            db.commit()
        before = digest(self.database(root))
        result = self.command("seed", "--workspace", root, success=False)
        self.assert_no_credentials(root, result)
        self.assertEqual(digest(self.database(root)), before)

    def test_unexpected_avatar_is_not_erased_by_seed(self):
        root = self.fresh()
        with closing(sqlite3.connect(self.database(root))) as db:
            db.execute("UPDATE channel_profiles SET avatar=?, avatar_mime='image/jpeg' "
                       "WHERE channel_id=(SELECT c.id FROM channels c JOIN users u "
                       "ON u.id=c.owner_user_id WHERE u.username='JointHostA')",
                       (b"test-only-existing-image",))
            db.commit()
        before = digest(self.database(root))
        result = self.command("seed", "--workspace", root, success=False)
        self.assert_no_credentials(root, result)
        self.assertEqual(digest(self.database(root)), before)

    def remove_one_new_test_viewer(self, root):
        """只改本測試剛 init 的合成資料；原 SQL 重建 history trigger。"""
        self.assertTrue(root.is_relative_to(self.folder))
        with closing(sqlite3.connect(self.database(root))) as db:
            db.execute("PRAGMA foreign_keys=ON")
            db.execute("BEGIN IMMEDIATE")
            trigger = db.execute("SELECT sql FROM sqlite_master WHERE type='trigger' "
                                 "AND name='channels_keep_history'").fetchone()[0]
            user_id, channel_id = db.execute(
                "SELECT u.id,c.id FROM users u JOIN channels c ON c.owner_user_id=u.id "
                "WHERE u.username='JointB2'").fetchone()
            db.execute("DELETE FROM auth_sessions WHERE user_id=?", (user_id,))
            db.execute("DELETE FROM channel_follows WHERE user_id=? OR channel_id=?",
                       (user_id, channel_id))
            db.execute("DELETE FROM channel_profiles WHERE channel_id=?", (channel_id,))
            db.execute("DROP TRIGGER channels_keep_history")
            db.execute("DELETE FROM channels WHERE id=?", (channel_id,))
            db.execute("DELETE FROM users WHERE id=?", (user_id,))
            db.execute(trigger)
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            db.commit()

    def test_partial_roles_can_be_completed_without_changing_existing_owners(self):
        root = self.fresh()
        self.remove_one_new_test_viewer(root)
        before = self.read_database(root)
        self.assertEqual(len(before), 5)
        migration_before = self.migration_manifest(root)
        self.command("seed", "--workspace", root)
        self.assert_ready(root)
        after = {row["username"]: row for row in self.read_database(root)}
        self.assertEqual(set(after), NAMES)
        for row in before:
            self.assertEqual(after[row["username"]], row)
        # 補齊後 roles.json／roles 命令不能繼續提供已刪除角色的舊固定網址。
        published_roles = self.command("roles", "--workspace", root)["roles"]
        for role in published_roles:
            self.assertEqual(role["owned_slug"], after[role["username"]]["slug"])
            self.assertEqual(role["watch_slug"], after["JointHost" + role["room"]]["slug"])
        self.assertEqual(self.migration_manifest(root), migration_before)

    def test_seed_preflight_refuses_conflict_before_filling_missing_role(self):
        root = self.fresh()
        self.remove_one_new_test_viewer(root)
        with closing(sqlite3.connect(self.database(root))) as db:
            db.execute("UPDATE channels SET display_name='test-only-conflicting-host' "
                       "WHERE owner_user_id=(SELECT id FROM users WHERE username='JointHostA')")
            db.commit()
        before = digest(self.database(root))
        self.command("seed", "--workspace", root, success=False)
        self.assertEqual(digest(self.database(root)), before)
        self.assertEqual(len(self.read_database(root)), 5)

    def test_record_keeps_history_and_rejects_unknown_status(self):
        root = self.fresh()
        database_before = digest(self.database(root))
        first_note, second_note = "test-only-first-evidence", "test-only-second-evidence"
        self.command("record", "--workspace", root, "--case", "P01", "--status", "BLOCKED",
                     "--note", first_note)
        first_events = (root / "events.jsonl").read_bytes()
        self.command("record", "--workspace", root, "--case", "P01", "--status", "NOT_TESTED",
                     "--note", second_note)
        events = (root / "events.jsonl").read_bytes()
        self.assertTrue(events.startswith(first_events))
        records = [json.loads(line) for line in events.decode("utf-8").splitlines() if line]
        self.assertIn(first_note, json.dumps(records, ensure_ascii=False))
        self.assertIn(second_note, json.dumps(records, ensure_ascii=False))
        before = (root / "results.json").read_bytes(), events
        self.command("record", "--workspace", root, "--case", "P01", "--status", "SUCCESS",
                     "--note", "invalid-status-test", success=False)
        self.assertEqual((root / "results.json").read_bytes(), before[0])
        self.assertEqual((root / "events.jsonl").read_bytes(), before[1])
        self.assertEqual(digest(self.database(root)), database_before)

    def test_explicit_roles_command_is_separate_from_noncredential_outputs(self):
        root = self.fresh()
        payload = self.command("roles", "--workspace", root)
        self.assertEqual({row["username"] for row in payload["roles"]}, NAMES)
        self.assertEqual(payload["password"], json.loads(
            (root / "credentials.json").read_text(encoding="utf-8"))["password"])
        self.assertTrue(all(row.get("owned_slug") and row.get("watch_slug")
                            for row in payload["roles"]))
        self.assert_no_credentials(root, self.command("status", "--workspace", root))

    def test_occupied_port_start_and_unowned_stop_do_not_close_other_listener(self):
        root = self.fresh()
        with closing(socket.socket(socket.AF_INET, socket.SOCK_STREAM)) as listener:
            try:
                listener.bind(("127.0.0.1", 5050))
            except OSError:
                self.skipTest("Port 5050 is already occupied; do not alter its existing service")
            listener.listen(4)
            before = digest(self.database(root))
            self.command("start", "--workspace", root, success=False)
            # 沒有本 run 的服務紀錄時 stop 只能回報未啟動／拒絕，不能按埠或 PID 殺程序。
            self.command("stop", "--workspace", root, success=None)
            with closing(socket.create_connection(("127.0.0.1", 5050), timeout=2)):
                pass
            self.assertEqual(digest(self.database(root)), before)


class AcceptanceEvidenceTests(unittest.TestCase):
    case = "PR20-L07"
    commit = "c" * 40

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="streamtogether-record-test-")
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name).resolve()
        self.root = self.folder / "workspace"
        self.audit = self.root / "audit"
        self.artifact = self.audit / "evidence" / "count.log"
        self.artifact.parent.mkdir(parents=True)
        self.artifact.write_text("same account: 1, 1, 1, 0", encoding="utf-8")
        self.results = self.root / "results.json"
        self.events = self.root / "events.jsonl"
        self.manifest = self.audit / "source-manifest.json"
        self.original = {"id": self.case, "status": "NOT_TESTED", "history": [
            {"status": "NOT_TESTED", "note": "historical result"},
        ]}
        joint.save(self.results, {"cases": [self.original]}, new=True)
        joint.save(self.manifest, {"git": {"commit": self.commit, "dirty": True}, "files": []}, new=True)
        self.values = {
            "password": "fixture-only-" + os.urandom(16).hex(),
            "session_key": "fixture-only-" + os.urandom(16).hex(),
        }
        joint.save(self.root / "credentials.json", self.values, new=True)
        self.events.touch()
        self.details = {
            "operator": "reviewer-a", "tested_at": "2026-12-03T14:25:00+08:00",
            "browser": "Chrome", "browser_version": "158",
            "isolation": "Two hosts and four viewers in separate profiles",
            "expected": "same account: 1, 1, 1, 0", "actual": "same account: 1, 1, 1, 0",
            "evidence": [self.artifact.relative_to(self.root)], "redacted": True,
        }

    def record(self, status="PASS", **changes):
        return joint.record(self.root, self.case, status, **(self.details | changes))

    def assert_rejected(self, message, *, status="PASS", **changes):
        before = (self.results.read_bytes(), self.events.read_bytes())
        with self.assertRaisesRegex(RuntimeError, message):
            self.record(status, **changes)
        self.assertEqual((self.results.read_bytes(), self.events.read_bytes()), before)
        self.assertFalse((self.audit / "record.lock").exists())

    def test_pass_records_source_time_roles_and_hash_without_replacing_history(self):
        result = self.record()
        self.assertEqual(result["recorded_status"], "PASS")
        case = joint.read(self.results)["cases"][0]
        self.assertEqual(case["history"][0], self.original["history"][0])
        record = case["history"][1]
        expected = {
            "status": "PASS", "execution_status": "COMPLETED",
            "git_commit": self.commit, "git_dirty": True, "source_manifest_sha256": digest(self.manifest),
            "tested_at": "2026-12-03T06:25:00+00:00", "operator": "reviewer-a",
            "browser": "Chrome", "browser_version": "158",
            "role_isolation": self.details["isolation"], "expected": self.details["expected"],
            "actual": self.details["actual"],
            "artifacts": [{"path": "audit/evidence/count.log", "sha256": digest(self.artifact)}],
        }
        self.assertEqual({key: record[key] for key in expected}, expected)
        self.assertTrue(record["os"])
        snapshots = list(self.audit.glob("results-before-*.json"))
        self.assertEqual(len(snapshots), 1)
        self.assertEqual(joint.read(snapshots[0])["cases"], [self.original])

    def test_pass_requires_verified_metadata_redaction_and_evidence(self):
        self.assert_rejected("requires Git provenance", evidence=[])
        self.assert_rejected("requires Git provenance", actual=None)
        self.assert_rejected("timezone", tested_at="2026-12-03T14:25:00")
        self.assert_rejected("redacted", redacted=False)
        joint.save(self.manifest, {"files": []})
        self.assert_rejected("requires Git provenance")

    def test_timeout_is_separate_and_legacy_not_tested_records_as_not_run(self):
        self.assert_rejected("status do not agree", execution_status="TIMEOUT")
        timeout = joint.record(self.root, self.case, "BLOCKED", "worker timeout", execution_status="TIMEOUT")
        self.assertEqual((timeout["recorded_status"], timeout["execution_status"]), ("BLOCKED", "TIMEOUT"))
        pending = joint.record(self.root, self.case, "NOT_TESTED", "retry pending")
        self.assertEqual((pending["recorded_status"], pending["execution_status"]), ("NOT_RUN", "NOT_RUN"))
        history = joint.read(self.results)["cases"][0]["history"]
        self.assertEqual([item["status"] for item in history], ["NOT_TESTED", "BLOCKED", "NOT_RUN"])

    def test_refuses_external_artifacts_and_credentials_in_artifact_or_metadata(self):
        outside = self.folder / "out-of-workspace.log"
        outside.write_text("unrelated result", encoding="utf-8")
        self.assert_rejected("under audit/evidence", evidence=[outside])
        self.assert_rejected("under audit/evidence", evidence=[Path("../out-of-workspace.log")])
        self.assert_rejected("credential fields and values", actual="Cookie: test-only-header")
        self.artifact.write_text("Authorization: test-only-header", encoding="utf-8")
        self.assert_rejected("credential fields and values")
        self.artifact.write_text(self.values["session_key"], encoding="utf-8")
        self.assert_rejected("includes a workspace credential")

    def test_start_timeout_reaps_owned_worker_before_recording_timeout(self):
        (self.root / "runtime").mkdir()
        worker = Mock()
        timeout = subprocess.TimeoutExpired("synthetic-workspace-worker", 3)
        worker.wait.side_effect = [timeout, timeout, 0]
        with patch.object(joint, "check_ready"), patch.object(joint, "require_workspace", return_value={"port": 5050}), \
                patch.object(joint, "available_port"), patch.object(joint.subprocess, "Popen", return_value=worker), \
                patch.object(joint.time, "monotonic", side_effect=[0, 21]):
            with self.assertRaisesRegex(RuntimeError, "owned worker stopped"):
                joint.start(self.root)
        worker.terminate.assert_called_once_with()
        worker.kill.assert_called_once_with()
        self.assertEqual(worker.wait.call_count, 3)
        event = json.loads(self.events.read_text(encoding="utf-8"))
        self.assertEqual(event["execution_status"], "TIMEOUT")
        self.assertTrue((self.audit / f"server-{event['run_id']}.log").is_file())

    def test_expected_run_mismatch_does_not_contact_or_stop_server(self):
        (self.root / "runtime").mkdir()
        joint.save(self.root / "runtime" / "server.json", {"run_id": "new", "status": "running"}, new=True)
        with patch.object(joint, "require_workspace"), patch.object(joint, "instance") as identify:
            with self.assertRaisesRegex(RuntimeError, "different server generation"):
                joint.stop(self.root, expected_run_id="old")
        identify.assert_not_called()
        self.assertFalse(list((self.root / "runtime").glob("stop-*.json")))


if __name__ == "__main__":
    unittest.main()
