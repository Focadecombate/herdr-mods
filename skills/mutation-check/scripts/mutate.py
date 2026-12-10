#!/usr/bin/env python3
"""Plant one bug at a time, run the tests, classify the result, restore the file.

Usage: mutate.py PLANTS.json [--root DIR] [--only ID ...] [--json OUT] [--state-dir DIR]

Exit codes: 0 every plant caught, 1 some plant not caught, 2 setup or baseline
failure (nothing planted), 3 a file could not be restored safely or the tree changed.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import signal
import subprocess
import sys
import time
from pathlib import Path

PRESETS = {
    "django": r"^(FAIL|ERROR): test_\w+ \((?!unittest\.loader\._FailedTest)",
    "pytest": r"^FAILED \S+::",
    "karma": r"Executed \d+ of \d+.*\(\d+ FAILED\)",
    "vitest": r"Tests\s+\d+ failed",
}
ANSI = re.compile(r"\x1b\[[0-9;]*m")


class Conflict(Exception):
    pass


class Interrupted(Exception):
    pass


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def run_cmd(cmd: str, root: Path, timeout: int) -> tuple[int | None, str]:
    """Return (exit code, output); exit code is None on timeout."""
    p = subprocess.Popen(
        ["bash", "-c", cmd],
        cwd=root,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        start_new_session=True,
    )
    try:
        out, _ = p.communicate(timeout=timeout)
        return p.returncode, ANSI.sub("", out)
    except (subprocess.TimeoutExpired, Interrupted) as e:
        os.killpg(p.pid, signal.SIGKILL)
        out, _ = p.communicate()
        if isinstance(e, Interrupted):
            raise
        return None, ANSI.sub("", out or "")


def write(f: Path, data: bytes) -> None:
    """Write and move mtime forward by at least a second: bytecode caches (.pyc) key on
    whole-second mtime and size, so a same-size plant in the same second would run stale code."""
    old = f.stat().st_mtime
    f.write_bytes(data)
    t = max(time.time(), old + 1.0)
    os.utime(f, (t, t))


def tail(out: str, n: int = 5) -> list[str]:
    return [line for line in out.splitlines() if line.strip()][-n:]


class Journal:
    """Holds the original of the file being planted, so a killed run can be undone."""

    def __init__(self, state_dir: Path, root: Path):
        self.path = state_dir / f"{sha(str(root).encode())[:16]}.json"
        self.root = root

    def recover(self) -> None:
        if not self.path.exists():
            return
        j = json.loads(self.path.read_text())
        f = self.root / j["file"]
        original = base64.b64decode(j["original_b64"])
        current = f.read_bytes() if f.exists() else None
        if current is not None and sha(current) == j["planted_sha256"]:
            write(f, original)
            print(f"restored {j['file']} from a plant a killed run left behind")
        if current in (original, None) or sha(current) == j["planted_sha256"]:
            self.path.unlink()
            return
        raise Conflict(
            f"{j['file']} changed since a killed run planted it. Its original is in {self.path}: "
            "restore it by hand, then delete that file."
        )

    def write(self, file: str, original: bytes, planted: bytes) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        data = {
            "root": str(self.root),
            "file": file,
            "original_b64": base64.b64encode(original).decode(),
            "planted_sha256": sha(planted),
        }
        self.path.write_text(json.dumps(data))

    def clear(self) -> None:
        self.path.unlink(missing_ok=True)


def snapshot(root: Path, files: list[str]) -> tuple[str, dict[str, str | None]]:
    status = subprocess.run(
        ["git", "status", "--porcelain=v1", "--untracked-files=all"],
        check=False,
        cwd=root,
        capture_output=True,
        text=True,
    ).stdout
    hashes = {
        f: sha((root / f).read_bytes()) if (root / f).exists() else None for f in files
    }
    return status, hashes


def classify(code: int | None, out: str, caught: re.Pattern) -> tuple[str, list[str]]:
    if code is None:
        return "timeout", tail(out)
    if code == 0:
        return "survived", tail(out)
    hits = [line for line in out.splitlines() if caught.search(line)]
    if hits:
        return "caught", hits[:3]
    return "invalid", tail(out)


def run_plant(
    p: dict, cfg: dict, root: Path, journal: Journal, caught: re.Pattern
) -> dict:
    result = {"id": p["id"], "criterion": p.get("criterion", ""), "file": p["file"]}
    f = root / p["file"]
    old, new = p["old"].encode(), p["new"].encode()
    original = f.read_bytes() if f.exists() else b""
    if not f.exists() or original.count(old) != 1:
        n = original.count(old) if f.exists() else "file missing"
        return {
            **result,
            "result": "bad-anchor",
            "evidence": [f"old text found {n} times, need exactly 1"],
        }
    planted = original.replace(old, new)
    journal.write(p["file"], original, planted)
    write(f, planted)
    try:
        status, evidence = "", []
        if cfg.get("check"):
            code, out = run_cmd(cfg["check"], root, cfg["timeout"])
            if code != 0:
                status, evidence = "invalid", ["check failed:", *tail(out)]
        if not status:
            code, out = run_cmd(p.get("test", cfg["test"]), root, cfg["timeout"])
            status, evidence = classify(code, out, caught)
    finally:
        if not f.exists() or f.read_bytes() != planted:
            raise Conflict(
                f"{p['file']} was edited while plant {p['id']} ran; left as is. Its original is in {journal.path}."
            )
        write(f, original)
        journal.clear()
    return {**result, "result": status, "evidence": evidence}


def baseline(
    cfg: dict, plants: list[dict], root: Path, caught: re.Pattern
) -> str | None:
    cmds = ([cfg["check"]] if cfg.get("check") else []) + list(
        dict.fromkeys(p.get("test", cfg["test"]) for p in plants)
    )
    for cmd in cmds:
        code, out = run_cmd(cmd, root, cfg["timeout"])
        if code != 0 or (
            cmd != cfg.get("check")
            and any(caught.search(line) for line in out.splitlines())
        ):
            return f"baseline is not green for `{cmd}` (exit {code}):\n" + "\n".join(
                tail(out, 15)
            )
    return None


def report(results: list[dict]) -> None:
    print("\n| Plant | Criterion | Result | Evidence |\n|---|---|---|---|")
    for r in results:
        ev = (r["evidence"][0] if r["evidence"] else "").replace("|", "\\|")[:100]
        print(f"| {r['id']} | {r['criterion']} | {r['result']} | {ev} |")
    counts = {
        k: sum(r["result"] == k for r in results)
        for k in ("caught", "survived", "invalid", "timeout", "bad-anchor")
    }
    print("\n" + ", ".join(f"{v} {k}" for k, v in counts.items() if v))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("plants")
    ap.add_argument("--root", default=".")
    ap.add_argument("--only", action="append", default=[])
    ap.add_argument("--json")
    ap.add_argument(
        "--state-dir", default=os.path.expanduser("~/.local/state/mutation-check")
    )
    a = ap.parse_args()

    root = Path(a.root).resolve()
    cfg = {"timeout": 900, **json.loads(Path(a.plants).read_text())}
    pattern = cfg.get("caught") or PRESETS.get(cfg.get("runner", ""))
    if not pattern or not cfg.get("test"):
        print(
            f"plants file needs `test` and either `caught` or `runner` ({', '.join(PRESETS)})",
            file=sys.stderr,
        )
        return 2
    caught = re.compile(pattern, re.MULTILINE)
    plants = [p for p in cfg["plants"] if not a.only or p["id"] in a.only]
    unknown = set(a.only) - {p["id"] for p in cfg["plants"]}
    if unknown or not plants:
        print(
            f"no plants to run; unknown ids: {sorted(unknown) or 'none'}",
            file=sys.stderr,
        )
        return 2

    results: list[dict] = []

    def save(**extra) -> None:
        if a.json:
            Path(a.json).write_text(json.dumps({"plants": results, **extra}, indent=1))

    def on_signal(*_):
        raise Interrupted()

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    journal = Journal(Path(a.state_dir), root)
    try:
        journal.recover()
        files = list(dict.fromkeys(p["file"] for p in plants))
        if err := baseline(cfg, plants, root, caught):
            print(err, file=sys.stderr)
            save(error="baseline")
            return 2
        before = snapshot(root, files)
        for p in plants:
            results.append(run_plant(p, cfg, root, journal, caught))
            print(f"{results[-1]['id']}: {results[-1]['result']}", flush=True)
            save()
        if snapshot(root, files) != before:
            print(
                "the tree is not the same as before the run: check `git status`",
                file=sys.stderr,
            )
            save(tree_unchanged=False)
            return 3
    except Conflict as e:
        print(f"STOPPED: {e}", file=sys.stderr)
        save(error="conflict")
        return 3
    except Interrupted:
        print("interrupted; the planted file was restored", file=sys.stderr)
        save(error="interrupted")
        return 3

    report(results)
    save(tree_unchanged=True)
    return 0 if all(r["result"] == "caught" for r in results) else 1


if __name__ == "__main__":
    sys.exit(main())
