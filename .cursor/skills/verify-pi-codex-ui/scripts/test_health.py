"""Check preflight failure evidence and refusal before an app can be driven."""
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from health import doctor, headless_preflight


class DoctorTest(unittest.TestCase):
    def run_doctor(self, result):
        root = Path(self.temp.name)
        with patch("health.subprocess.run", return_value=result) as run:
            name = doctor(root, root, "test")
            command = run.call_args
            self.assertEqual(command.args[0], ["node", str(root / ".cursor/skills/verify-pi-codex-ui/scripts/verify.mjs"), "doctor"])
            self.assertEqual(command.kwargs["cwd"], root)
            self.assertEqual(command.kwargs["env"]["pnpm_config_verify_deps_before_run"], "false")
            self.assertTrue(command.kwargs["capture_output"])
            self.assertTrue(command.kwargs["text"])
            return name

    def setUp(self):
        scratch = Path(__file__).resolve().parents[4] / ".tmp"
        scratch.mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=scratch)
        self.addCleanup(self.temp.cleanup)

    def test_success_retains_the_real_doctor_result(self):
        output = '{"lockPresent":false,"revision":"fixture"}'
        name = self.run_doctor(subprocess.CompletedProcess([], 0, output, "diagnostic"))
        self.assertEqual(name, "doctor-test.json")
        self.assertEqual((Path(self.temp.name) / name).read_text(), output)
        self.assertEqual((Path(self.temp.name) / "doctor-test.stderr").read_text(), "diagnostic")

    def test_headless_rechecks_lock_and_hashes_without_repeating_doctor(self):
        root = Path(self.temp.name)
        package = root / "extensions/codex-ui"
        package.mkdir(parents=True)
        (package / "package.json").write_text('{"files":["entry.js"]}')
        (package / "entry.js").write_text("built")
        lock = root / ".tmp/verify-pi-codex-ui.lock"
        lock.parent.mkdir()
        result = subprocess.CompletedProcess([], 0, '{"lockPresent":false}', "")
        with patch("health.subprocess.run", return_value=result) as run:
            check = headless_preflight(root, root)
            original = json.loads((root / check("first")).read_text())
            lock.touch()
            with self.assertRaisesRegex(RuntimeError, "lock is occupied"):
                check("locked")
            self.assertTrue(json.loads((root / "doctor-locked.json").read_text())["lockPresent"])
            lock.unlink()
            (package / "entry.js").write_text("other")
            with self.assertRaisesRegex(RuntimeError, "build changed"):
                check("changed")
            current = json.loads((root / "doctor-changed.json").read_text())
            self.assertNotEqual(original["filesSha256"], current["filesSha256"])
            run.assert_called_once()

    def test_nonzero_doctor_preserves_evidence_and_refuses_drive(self):
        with self.assertRaisesRegex(RuntimeError, "exit 7"):
            self.run_doctor(subprocess.CompletedProcess([], 7, "partial", "failed"))
        self.assertEqual((Path(self.temp.name) / "doctor-test.json").read_text(), "partial")
        self.assertEqual((Path(self.temp.name) / "doctor-test.stderr").read_text(), "failed")

    def test_occupied_lock_refuses_drive(self):
        with self.assertRaisesRegex(RuntimeError, "lock is occupied"):
            self.run_doctor(subprocess.CompletedProcess([], 0, '{"lockPresent":true}', ""))

    def test_malformed_doctor_is_not_healthy(self):
        with self.assertRaises(json.JSONDecodeError):
            self.run_doctor(subprocess.CompletedProcess([], 0, "not json", ""))

    def test_missing_lock_status_is_not_healthy(self):
        with self.assertRaises(KeyError):
            self.run_doctor(subprocess.CompletedProcess([], 0, "{}", ""))

    def test_nonboolean_lock_status_is_not_healthy(self):
        for value in [None, 0, "", [], {}]:
            with self.subTest(value=value), self.assertRaisesRegex(RuntimeError, "status is invalid"):
                self.run_doctor(subprocess.CompletedProcess([], 0, json.dumps({"lockPresent": value}), ""))


if __name__ == "__main__":
    unittest.main()
