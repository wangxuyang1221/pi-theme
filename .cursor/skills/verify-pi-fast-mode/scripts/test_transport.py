"""Exercise the startup observer through Node's real fs.open overloads."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

BASE = Path(__file__).resolve().parent
sys.path.insert(0, str(BASE.parents[3] / "test-support/terminal"))
from live_event_records import read_records


class TransportTest(unittest.TestCase):
    def test_open_records_only_write_destinations(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            (root / "agent").mkdir()
            (root / "agent/auth.json").write_text("{}")
            (root / "transport.json").write_text("{}")
            (root / "read-only").touch()
            subprocess.run(
                ["node", "--import", (BASE / "transport.mjs").as_uri(), "--input-type=module", "-e", """
                    import fs from "node:fs";
                    function afterOpen(error, fd) {
                      if (error) throw error;
                      fs.closeSync(fd);
                    }
                    fs.open("read-only", afterOpen);
                    fs.open("created", "w", afterOpen);
                    fs.open("appended", fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_APPEND, afterOpen);
                """],
                cwd=root, env={"PATH": os.environ["PATH"], "AUDIT_ROOT": str(root), "VERIFY_CATALOG_STARTUP": "1"},
                check=True, timeout=10,
            )
            events = read_records(root / "events.jsonl", final=True)
            self.assertEqual([e["path"] for e in events if e["type"] == "file_write"], ["created", "appended"])


if __name__ == "__main__":
    unittest.main()
