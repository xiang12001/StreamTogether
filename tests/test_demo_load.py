"""只測新應用層smoke工具，不代表真實媒體負載。"""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "tools" / "demo_load.py"


class DemoLoadTests(unittest.TestCase):
    def invoke(self, *args):
        parent = tempfile.TemporaryDirectory(prefix="demo-load-test-")
        self.addCleanup(parent.cleanup)
        environment = os.environ.copy()
        environment.update(TEMP=parent.name, TMP=parent.name, TMPDIR=parent.name)
        result = subprocess.run([sys.executable, "-I", "-B", str(SCRIPT), *args],
                                env=environment, capture_output=True, timeout=100)
        return result, json.loads(result.stdout.decode("utf-8"))

    def test_unbounded_cycles_and_reused_workspace_are_refused_before_initialization(self):
        for arguments in (("run", "--cycles", "4"), ("run", "--cycles", "0"),
                          ("run", "--workspace", str(SCRIPT.parent))):
            with self.subTest(arguments=arguments):
                result, report = self.invoke(*arguments)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(report["status"], "FAIL")

    def test_bounded_three_cycle_application_simulation_reconciles_and_releases(self):
        result, report = self.invoke("run", "--cycles", "3")
        self.assertEqual(result.returncode, 0, report)
        self.assertEqual(report["status"], "PASS")
        self.assertEqual(report["operations"], {"chat": 12, "votes": 12, "gifts": 12, "switches": 6})
        self.assertEqual(report["transactions"], 12)
        self.assertEqual(report["final_bindings"], 0)
        self.assertEqual(report["media_stress"], "NOT_TESTED")
        self.assertEqual(report["long_duration"], "NOT_TESTED")
        root = Path(report["workspace"])
        self.assertTrue((root / "audit" / "load-summary.json").is_file())
        self.assertFalse((root / "runtime" / "server.json").exists())
        self.assertFalse((root / "audit" / "guard.jsonl").exists(), "Unexpected isolation violation")
        results = json.loads((root / "results.json").read_text(encoding="utf-8"))
        self.assertTrue(all(case["status"] == "NOT_TESTED" for case in results["cases"]))


if __name__ == "__main__":
    unittest.main()
