#!/usr/bin/env python3
"""Record the environment once and recheck the lock and Codex UI build before each launch."""
import hashlib
import json
import os
import subprocess
import sys


def doctor(repo, evidence, label):
    command = ["node", str(repo / ".cursor/skills/verify-pi-codex-ui/scripts/verify.mjs"), "doctor"]
    env = {**os.environ, "pnpm_config_verify_deps_before_run": "false"}
    if sys.prefix != sys.base_prefix:
        env["VIRTUAL_ENV"] = sys.prefix
    result = subprocess.run(command, cwd=repo, env=env, capture_output=True, text=True)
    name = f"doctor-{label}.json"
    (evidence / name).write_text(result.stdout)
    (evidence / f"doctor-{label}.stderr").write_text(result.stderr)
    if result.returncode != 0:
        raise RuntimeError(f"Doctor failed before {label}: exit {result.returncode}; see {evidence / name}")
    if json.loads(result.stdout)["lockPresent"] is not False:
        raise RuntimeError("Verification lock is occupied or its status is invalid; inspect its owner before driving")
    return name


def headless_preflight(repo, evidence):
    baseline = doctor(repo, evidence, "headless")
    package = repo / "extensions/codex-ui"
    files = ["package.json", *json.loads((package / "package.json").read_text())["files"]]

    def hashes():
        return {file: hashlib.sha256((package / file).read_bytes()).hexdigest() for file in files}

    initial = hashes()

    def check(label):
        name = f"doctor-{label}.json"
        locked = (repo / ".tmp/verify-pi-codex-ui.lock").exists()
        current = hashes()
        (evidence / name).write_text(json.dumps({
            "baseline": baseline, "lockPresent": locked, "filesSha256": current,
        }, indent=2))
        if locked:
            raise RuntimeError(f"Verification lock is occupied before {label}")
        if current != initial:
            raise RuntimeError(f"Codex UI build changed before {label}")
        return name

    return check


if __name__ == "__main__":
    import argparse
    from pathlib import Path

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("repo", type=Path)
    parser.add_argument("evidence", type=Path)
    parser.add_argument("label")
    args = parser.parse_args()
    print(doctor(args.repo, args.evidence, args.label))
