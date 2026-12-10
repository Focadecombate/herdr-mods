#!/usr/bin/env -S python3 -I
"""Run one scenario through orch.ts and orch_store.py and diff every observable result.

Usage: orch_parity.py <path to orch.ts> [--real [<orchestrate dir>]]

Phase A runs the scenario through both implementations in separate temp stores and compares
stdout, the class of stderr (empty or not), the exit code and every store file after each
step. Steps marked loose also skip the exact stderr text, where commander and argparse word a
parse error differently. Phases B and C then run the first half of the scenario with one
implementation and the second half with the other, on the same store, and compare the second
half with the TypeScript-only run: a store written by one implementation must be read and
extended by the other. --real copies each real store and diffs the read-only commands, then
status on the copies.

Normalized before comparing: the store path becomes <STORE>; ISO timestamps become <TS>; uuids
become <UUID>; the pid inside an inbox file name becomes <PID>. Pids printed in lock messages
are compared as they are, because the scenario injects them.
Not covered: "frontier", which orch_store.py leaves out on purpose.
"""

import difflib
import functools
import os
import re
import resource
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

MAX_FILE_BYTES = 1 << 20
STEP_TIMEOUT = 20
MAX_STEPS = 600
MEMORY_LIMIT = 1 << 30
PY_SCRIPT = Path(__file__).resolve().with_name("orch_store.py")
BUN_DIR = Path.home() / ".bun" / "bin"
TIMESTAMP = re.compile(r"\d{4}-\d\d-\d\dT\d\d[:-]\d\d[:-]\d\d[.-]\d{3}Z")
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
NAME_PID = re.compile(r"(<TS>)-\d+-(<UUID>)")
UNIT_HEADER = "id\ttrack\tstate\tbranch\tpr\tsha\tbrief\n"
LEDGER_HEADER = "pr\tsha\tverdict\tevidence\tverifier\tts\n"
VERDICTS = [
    "live-ui-verified",
    "unit-test-verified",
    "type-check-only",
    "verifier-blocked",
]


@dataclass(frozen=True)
class Step:
    name: str
    kind: str = "cli"
    args: tuple[str, ...] = ()
    payload: str = ""
    loose: bool = False
    via: str = "env"


@dataclass(frozen=True)
class Outcome:
    code: int
    out: str
    err: str
    files: dict[str, str]


@dataclass(frozen=True)
class Context:
    ts_script: str
    store: Path
    dead_pid: int

    def fill(self, text: str) -> str:
        return (
            text.replace("{STORE}", str(self.store))
            .replace("{LIVE}", str(os.getpid()))
            .replace("{DEAD}", str(self.dead_pid))
        )


def cli(name: str, *args: str, loose: bool = False, via: str = "env") -> Step:
    return Step(name, "cli", args, loose=loose, via=via)


def inject(name: str, kind: str, path: str, payload: str = "") -> Step:
    return Step(name, kind, (path,), payload)


def normalize(text: str, store: Path) -> str:
    text = text.replace(str(store), "<STORE>")
    text = TIMESTAMP.sub("<TS>", UUID.sub("<UUID>", text))
    return NAME_PID.sub(r"\1-<PID>-\2", text)


def snapshot_entry(path: Path, store: Path) -> str:
    if path.is_symlink():
        return "-> " + normalize(os.readlink(path), store)
    with path.open("rb") as handle:
        return normalize(
            handle.read(MAX_FILE_BYTES).decode("utf-8", errors="replace"), store
        )


def snapshot(store: Path) -> dict[str, str]:
    """Store files only: the root, inbox/ and the lock claim directory. Other directories are
    named but not read, because real stores keep clones and reports there."""
    files: dict[str, str] = {}
    for path in sorted(store.glob("*")) + sorted(store.glob("*/*")):
        name = normalize(str(path.relative_to(store)), store)
        parent = path.parent.name
        if path.is_dir() and not path.is_symlink():
            files[name + "/"] = ""
        elif (
            path.parent == store
            or parent == "inbox"
            or parent.startswith(".orch.lock.takeover")
        ):
            files[name] = snapshot_entry(path, store)
    return files


def command_line(impl: str, ctx: Context, args: list[str]) -> list[str]:
    if impl == "ts":
        return ["bun", ctx.ts_script, *args]
    return [sys.executable, "-I", str(PY_SCRIPT), *args]


def run_cli(impl: str, ctx: Context, step: Step) -> Outcome:
    args = [ctx.fill(arg) for arg in step.args]
    env = {k: v for k, v in os.environ.items() if k != "ORCH_STORE"}
    env["PATH"] = f"{BUN_DIR}:{env.get('PATH', '')}"
    if step.via == "env":
        env["ORCH_STORE"] = str(ctx.store)
    if step.via == "flag":
        args = ["--store", str(ctx.store), *args]
    try:
        done = subprocess.run(
            command_line(impl, ctx, args), capture_output=True, text=True, env=env,
            cwd=ctx.store.parent, check=False, timeout=STEP_TIMEOUT,
        )  # fmt: skip
    except subprocess.TimeoutExpired:
        return Outcome(124, "", "timeout\n", snapshot(ctx.store))
    out, err = normalize(done.stdout, ctx.store), normalize(done.stderr, ctx.store)
    return Outcome(done.returncode, out, err, snapshot(ctx.store))


def apply_injection(ctx: Context, step: Step) -> Outcome:
    if step.kind == "split":
        return Outcome(0, "", "", {})
    target = ctx.store / ctx.fill(step.args[0])
    if step.kind == "write":
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(ctx.fill(step.payload))
    elif step.kind == "mkdir":
        target.mkdir(parents=True, exist_ok=True)
    elif step.kind == "symlink":
        target.symlink_to(ctx.store / "missing")
    elif step.kind == "rm" and target.is_dir() and not target.is_symlink():
        shutil.rmtree(target)
    elif step.kind == "rm":
        target.unlink(missing_ok=True)
    return Outcome(0, "", "", snapshot(ctx.store))


def run_step(impl: str, ctx: Context, step: Step) -> Outcome:
    if step.kind == "cli":
        return run_cli(impl, ctx, step)
    return apply_injection(ctx, step)


@functools.cache
def dead_process_id() -> int:
    child = subprocess.Popen([sys.executable, "-c", "pass"])
    child.wait()
    return child.pid


def run_steps(
    steps: list[Step],
    impl_for: Callable[[int], str],
    base: Path,
    label: str,
    ts_script: str,
) -> list[Outcome]:
    (base / label).mkdir(parents=True)
    ctx = Context(ts_script, (base / label).resolve() / "store", dead_process_id())
    return [run_step(impl_for(index), ctx, step) for index, step in enumerate(steps)]


def text_diff(left: str, right: str) -> str:
    lines = difflib.unified_diff(
        left.splitlines(), right.splitlines(), "ts", "py", lineterm="", n=0
    )
    return "\n".join(list(lines)[:12])


def file_problems(left: dict[str, str], right: dict[str, str]) -> list[str]:
    problems = []
    for name in sorted(left.keys() | right.keys()):
        if left.get(name) != right.get(name):
            problems.append(
                f"file {name}: ts={left.get(name)!r} other={right.get(name)!r}"
            )
    return problems


def compare(step: Step, expected: Outcome, actual: Outcome) -> list[str]:
    problems = []
    if expected.code != actual.code:
        problems.append(f"exit code ts={expected.code} other={actual.code}")
    if expected.out != actual.out:
        problems.append("stdout differs:\n" + text_diff(expected.out, actual.out))
    if bool(expected.err) != bool(actual.err):
        problems.append(f"stderr class ts={expected.err!r} other={actual.err!r}")
    elif not step.loose and expected.err != actual.err:
        problems.append(f"stderr text ts={expected.err!r} other={actual.err!r}")
    return problems + file_problems(expected.files, actual.files)


def report(
    label: str,
    steps: list[Step],
    expected: list[Outcome],
    actual: list[Outcome],
    start: int,
) -> int:
    differences = 0
    for index in range(start, len(steps)):
        problems = compare(steps[index], expected[index], actual[index])
        status = "DIFF" if problems else "same"
        print(f"{label} {index + 1:03d} {steps[index].name}: {status}")
        for problem in problems:
            print("    " + problem.replace("\n", "\n    "))
        differences += bool(problems)
    return differences


def scenario() -> list[Step]:
    return [
        *first_half(),
        Step("split: later steps run on a store the other side wrote", "split"),
        *second_half(),
    ]


def first_half() -> list[Step]:
    return [
        *unit_steps(),
        *ledger_steps(),
        *inbox_and_gate_steps(),
        cli("standing add", "standing", "add", "Never force push."),
        cli("standing add padded", "standing", "add", "  Ask first.  "),
        cli("standing add blank", "standing", "add", "  "),
        cli("standing show", "standing", "show"),
        cli("status first", "status"),
        cli("status again", "status"),
        cli("status json", "--json", "status"),
    ]


def unit_steps() -> list[Step]:
    steps = [
        cli("init", "init"),
        cli("init again", "init"),
        cli("init json", "--json", "init"),
        cli("unit list empty", "unit", "list"),
        cli(
            "unit add",
            "unit",
            "add",
            "u1",
            "--track",
            "build",
            "--brief",
            "briefs/u1.md",
        ),
        cli("unit add json", "--json", "unit", "add", "u2", "--track", "test"),
        cli(
            "unit add formula",
            "unit",
            "add",
            "=SUM(A1)",
            "--track",
            "+x",
            "--brief",
            "'q",
            via="flag",
        ),
        cli("unit add control chars", "unit", "add", "a\tb\nc", "--track", "t\rt"),
        cli("unit add after dashes", "unit", "add", "--track", "t", "--", "-dash"),
        cli("unit add unicode", "unit", "add", "ünï 🚀", "--track", "日本"),
        cli("unit add dashed value", "unit", "add", "dv", "--track", "-x"),
        cli("unit add duplicate", "unit", "add", "u1", "--track", "other"),
        cli("unit add empty id", "unit", "add", "", "--track", "t"),
        cli("unit add blank track", "unit", "add", "u9", "--track", " "),
        cli("unit add empty brief", "unit", "add", "u9", "--track", "t", "--brief", ""),
        cli("unit add no track", "unit", "add", "u9", loose=True),
        cli(
            "unit set all",
            "unit",
            "set",
            "u1",
            "--state",
            "running",
            "--branch",
            "feature/x",
            "--pr",
            "12",
            "--sha",
            "abc123",
        ),
        cli("unit set partial", "unit", "set", "u2", "--state", "done"),
        cli(
            "unit set json",
            "--json",
            "unit",
            "set",
            "u2",
            "--state",
            "done",
            "--pr",
            "7",
        ),
        cli("unit set missing", "unit", "set", "nope", "--state", "done"),
        cli(
            "unit set bad pr",
            "unit",
            "set",
            "u1",
            "--state",
            "s",
            "--pr",
            "0",
            loose=True,
        ),
        cli(
            "unit set huge pr",
            "unit",
            "set",
            "u1",
            "--state",
            "s",
            "--pr",
            "9007199254740993",
            loose=True,
        ),
        cli("unit set empty state", "unit", "set", "u1", "--state", ""),
        cli(
            "unit set empty branch", "unit", "set", "u1", "--state", "s", "--branch", ""
        ),
        cli("unit set empty sha", "unit", "set", "u1", "--state", "s", "--sha", " "),
        cli("unit get", "unit", "get", "u1"),
        cli("unit get json", "--json", "unit", "get", "=SUM(A1)"),
        cli("unit get missing", "unit", "get", "nope"),
        cli("unit get missing json", "--json", "unit", "get", "nope"),
        cli("unit get empty", "unit", "get", ""),
    ]
    states = ["Blocked", "blocked", "alpha", "a-b", "a_b", "10", "9", "Zeta", "a b"]
    for number, state in enumerate(states):
        steps.append(
            cli(f"unit add s{number}", "unit", "add", f"s{number}", "--track", "t")
        )
        steps.append(
            cli(f"unit set s{number}", "unit", "set", f"s{number}", "--state", state)
        )
    return steps + [
        cli("unit list", "unit", "list"),
        cli("unit list json", "--json", "unit", "list"),
        cli("unit list state", "unit", "list", "--state", "done"),
        cli("unit list track", "unit", "list", "--track", "build"),
        cli("unit list both", "unit", "list", "--state", "running", "--track", "build"),
        cli("unit list empty state", "unit", "list", "--state", ""),
        cli("unit list none", "unit", "list", "--state", "zzz", "--json"),
        cli("unit counts", "unit", "counts"),
        cli("unit counts json", "unit", "counts", "--json"),
    ]


def ledger_steps() -> list[Step]:
    steps = [
        cli("ledger check miss", "ledger", "check", "12", "abc123"),
        cli("ledger check miss json", "--json", "ledger", "check", "12", "abc123"),
        cli("ledger check bad pr", "ledger", "check", "x", "abc", loose=True),
        cli("ledger check empty sha", "ledger", "check", "12", ""),
        cli(
            "ledger record",
            "ledger",
            "record",
            "12",
            "abc123",
            "unit-test-verified",
            "--evidence",
            "ev.md",
            "--verifier",
            "opus",
        ),
        cli(
            "ledger record replace",
            "ledger",
            "record",
            "12",
            "abc123",
            "live-ui-verified",
            "--evidence",
            "live.md",
        ),
        cli(
            "ledger record formula",
            "--json",
            "ledger",
            "record",
            "13",
            "def",
            "type-check-only",
            "--evidence",
            "=x",
            "--verifier",
            "@me",
        ),
        cli(
            "ledger record bad verdict",
            "ledger",
            "record",
            "1",
            "a",
            "looks-good",
            "--evidence",
            "e",
        ),
        cli(
            "ledger record bad pr",
            "ledger",
            "record",
            "0",
            "a",
            "type-check-only",
            "--evidence",
            "e",
            loose=True,
        ),
        cli(
            "ledger record no evidence",
            "ledger",
            "record",
            "1",
            "a",
            "type-check-only",
            loose=True,
        ),
        cli(
            "ledger record empty evidence",
            "ledger",
            "record",
            "1",
            "a",
            "type-check-only",
            "--evidence",
            "",
        ),
        cli(
            "ledger record tab sha",
            "ledger",
            "record",
            "14",
            "a\tb",
            "verifier-blocked",
            "--evidence",
            "e",
        ),
    ]
    steps += [
        cli(
            f"ledger verdict {name}",
            "ledger",
            "record",
            "20",
            name,
            name,
            "--evidence",
            "e",
        )
        for name in VERDICTS
    ]
    return steps + [
        cli("ledger check hit", "ledger", "check", "12", "abc123"),
        cli("ledger check hit json", "--json", "ledger", "check", "13", "def"),
        cli("ledger check other sha", "ledger", "check", "12", "zzz"),
        cli("ledger summary", "ledger", "summary"),
        cli("ledger summary json", "--json", "ledger", "summary"),
    ]


def inbox_and_gate_steps() -> list[Step]:
    return [
        cli(
            "inbox push",
            "inbox",
            "push",
            "worker-1",
            "u1",
            "done",
            "--report",
            "reports/u1.md",
        ),
        cli("inbox push json", "--json", "inbox", "push", "worker-2", "u2", "failed"),
        cli(
            "inbox push formula",
            "inbox",
            "push",
            "--report",
            "'q",
            "--",
            "@bot",
            "-x",
            "=done",
        ),
        cli("inbox push newline", "inbox", "push", "a\nb", "u\tv", "s"),
        cli("inbox push empty", "inbox", "push", "", "u", "s"),
        cli("inbox push empty report", "inbox", "push", "a", "u", "s", "--report", ""),
        cli("inbox count", "inbox", "count"),
        cli("inbox count json", "--json", "inbox", "count"),
        cli("inbox peek", "inbox", "drain", "--peek"),
        cli("inbox peek json", "--json", "inbox", "drain", "--peek"),
        cli("inbox count after peek", "inbox", "count"),
        cli(
            "gate park",
            "gate",
            "park",
            "g1",
            "--question",
            "Ship now?",
            "--options",
            "ship,wait",
            "--default",
            "wait",
        ),
        cli(
            "gate park second",
            "gate",
            "park",
            "g2",
            "--question",
            "Merge?",
            "--options",
            "y,n",
            "--default",
            "n",
        ),
        cli(
            "gate park replace",
            "--json",
            "gate",
            "park",
            "g1",
            "--question",
            "Ship today?",
            "--options",
            "ship,wait",
            "--default",
            "wait",
        ),
        cli(
            "gate park newlines",
            "gate",
            "park",
            "g3",
            "--question",
            " a\nb\r\nc ",
            "--options",
            "o",
            "--default",
            "d",
        ),
        cli(
            "gate park blank question",
            "gate",
            "park",
            "g4",
            "--question",
            " ",
            "--options",
            "o",
            "--default",
            "d",
        ),
        cli(
            "gate park missing option",
            "gate",
            "park",
            "g4",
            "--question",
            "q",
            loose=True,
        ),
        cli("gate list", "gate", "list"),
        cli("gate list json", "--json", "gate", "list"),
        cli("gate resolve", "gate", "resolve", "g2", "--answer", "y"),
        cli("gate resolve json", "--json", "gate", "resolve", "g3", "--answer", "d"),
        cli("gate resolve again", "gate", "resolve", "g2", "--answer", "n"),
        cli("gate resolve missing", "gate", "resolve", "nope", "--answer", "x"),
        cli("gate resolve blank answer", "gate", "resolve", "g1", "--answer", " "),
        cli("gate list after resolve", "gate", "list"),
    ]


def second_half() -> list[Step]:
    return [
        *reads_after_split(),
        *writes_after_split(),
        *damaged_file_steps(),
        *lock_steps(),
        *argument_steps(),
    ]


def reads_after_split() -> list[Step]:
    return [
        cli("status after split", "status"),
        cli("unit list after split", "unit", "list", "--json"),
        cli("unit counts after split", "unit", "counts"),
        cli("ledger summary after split", "ledger", "summary"),
        cli("ledger check after split", "ledger", "check", "12", "abc123"),
        cli("gate list after split", "gate", "list"),
        cli("standing show after split", "standing", "show"),
        cli("inbox peek after split", "inbox", "drain", "--peek"),
    ]


def writes_after_split() -> list[Step]:
    steps = [
        cli(
            "unit add after split",
            "unit",
            "add",
            "x1",
            "--track",
            "late",
            "--brief",
            "b.md",
        ),
        cli(
            "unit set after split",
            "unit",
            "set",
            "u1",
            "--state",
            "verified",
            "--sha",
            "ffff",
        ),
        cli(
            "ledger record after split",
            "ledger",
            "record",
            "30",
            "cafe",
            "type-check-only",
            "--evidence",
            "e",
        ),
        cli("gate resolve after split", "gate", "resolve", "g1", "--answer", "ship"),
        cli(
            "gate park after split",
            "gate",
            "park",
            "g5",
            "--question",
            "More?",
            "--options",
            "y,n",
            "--default",
            "y",
        ),
        cli("inbox push after split", "inbox", "push", "late", "x1", "done"),
        cli("inbox drain after split", "inbox", "drain"),
        cli("inbox drain empty", "inbox", "drain"),
        cli("inbox drain empty json", "--json", "inbox", "drain"),
        cli("status changes", "status"),
        cli("status changes again", "status"),
    ]
    for number in range(6):
        steps.append(cli(f"standing add {number}", "standing", "add", f"rule {number}"))
    steps += [
        cli("standing show many", "standing", "show"),
        cli("standing show json", "--json", "standing", "show"),
        cli("status many gates", "status"),
    ]
    steps += [
        cli(
            f"gate park many {n}",
            "gate",
            "park",
            f"m{n}",
            "--question",
            "q",
            "--options",
            "o",
            "--default",
            "d",
        )
        for n in (3, 1, 2, 4, 5)
    ]
    return steps + [
        cli("status with six open gates", "status"),
        cli("status json open gates", "--json", "status"),
    ]


def damaged_file_steps() -> list[Step]:
    frontier = (
        '{"generation": 2, "prs": [{"pr": 7, "branches": "a\\nb|c", "sha": "cafe\\tf00d", '
        '"state": "OPEN"}], "lowestUnmerged": 7}\n'
    )
    return [
        inject("frontier with data", "write", "frontier.json", frontier),
        cli("status frontier data", "status"),
        cli("status json frontier data", "--json", "status"),
        inject(
            "frontier invalid shape", "write", "frontier.json", '{"generation":"1"}\n'
        ),
        cli("status invalid frontier", "status"),
        inject("frontier not json", "write", "frontier.json", "nope\n"),
        cli("status frontier not json", "status"),
        inject("frontier array", "write", "frontier.json", "[]\n"),
        cli("status frontier array", "status"),
        inject("frontier restored", "write", "frontier.json", "{}\n"),
        cli("status frontier reset", "status"),
        inject("units header damaged", "write", "units.tsv", "wrong\n"),
        cli("unit list damaged header", "unit", "list"),
        cli("unit add damaged header", "unit", "add", "z", "--track", "t"),
        inject("units row damaged", "write", "units.tsv", UNIT_HEADER + "short\trow\n"),
        cli("unit list damaged row", "unit", "list"),
        inject(
            "units legacy quotes",
            "write",
            "units.tsv",
            UNIT_HEADER
            + "'=x\tt\tpending\t\t\t\t'quoted brief\n'foo\tt\tpending\t\t\t\t\nfoo\tt\tpending\t\t\t\t\n",
        ),
        cli("unit list legacy quotes", "unit", "list"),
        cli("unit set legacy quote", "unit", "set", "'foo", "--state", "done"),
        inject(
            "units crlf",
            "write",
            "units.tsv",
            UNIT_HEADER.replace("\n", "\r\n") + "c\tt\ts\t\t\t\t\r\n",
        ),
        cli("unit get crlf", "unit", "get", "c"),
        inject(
            "ledger invalid verdict",
            "write",
            "ledger.tsv",
            LEDGER_HEADER + "1\ts\tbad\te\t\tnow\n",
        ),
        cli("ledger summary invalid", "ledger", "summary"),
        inject("ledger restored", "write", "ledger.tsv", LEDGER_HEADER),
        inject("gates heading damaged", "write", "gates.md", "nonsense\n"),
        cli("gate list damaged", "gate", "list"),
        inject(
            "gates bad status",
            "write",
            "gates.md",
            "# Gates\n\n## g\n\n- Status: maybe\n- Question: q\n- Options: o\n- Default: d\n",
        ),
        cli("gate list bad status", "gate", "list"),
        inject("gates blank", "write", "gates.md", "\n \n"),
        cli("gate list blank", "gate", "list"),
        inject("standing numbering damaged", "write", "preferences.md", "1. a\n3. c\n"),
        cli("standing show damaged", "standing", "show"),
        cli("standing add damaged", "standing", "add", "x"),
        inject("standing reset", "write", "preferences.md", ""),
        inject("inbox pointer malformed", "write", "inbox/bad.tsv", "too\tshort\n"),
        cli("inbox peek malformed", "inbox", "drain", "--peek"),
        cli("inbox drain malformed", "inbox", "drain"),
        cli("inbox count malformed", "inbox", "count"),
        inject("inbox pointer removed", "rm", "inbox/bad.tsv"),
        inject(
            "inbox names order",
            "write",
            "inbox/B.tsv",
            "2026-01-01T00:00:00.000Z\tag\tcap\ts\t\n",
        ),
        inject(
            "inbox names order lower",
            "write",
            "inbox/a.tsv",
            "2026-01-01T00:00:00.000Z\tag\tlow\ts\t\n",
        ),
        cli("inbox peek ordering", "inbox", "drain", "--peek"),
        cli("inbox drain ordering", "inbox", "drain"),
        inject(
            "status.md damaged", "write", "status.md", "<!-- orch-summary {nope} -->\n"
        ),
        cli("status over damaged summary", "status"),
    ]


def lock_steps() -> list[Step]:
    return [
        inject("lock live", "write", ".orch.lock", "{LIVE}\n"),
        cli("locked unit add", "unit", "add", "l1", "--track", "t"),
        cli("locked status", "status"),
        cli("locked standing add", "standing", "add", "x"),
        cli("locked inbox drain", "inbox", "drain"),
        cli("locked init", "init"),
        cli("locked unit list still reads", "unit", "list"),
        cli("locked inbox peek still reads", "inbox", "drain", "--peek"),
        cli("force steals", "--force", "unit", "add", "l2", "--track", "t"),
        inject("lock dead", "write", ".orch.lock", "{DEAD}\n"),
        cli("dead lock replaced", "unit", "add", "l3", "--track", "t"),
        inject("lock dead again", "write", ".orch.lock", "{DEAD}\n"),
        cli(
            "dead lock replaced with force",
            "--force",
            "gate",
            "park",
            "lg",
            "--question",
            "q",
            "--options",
            "o",
            "--default",
            "d",
        ),
        cli("force without lock", "unit", "add", "l4", "--track", "t", "--force"),
        inject("lock unreadable", "symlink", ".orch.lock"),
        cli("unknown holder", "unit", "add", "l5", "--track", "t"),
        cli("unknown holder forced", "--force", "unit", "add", "l5", "--track", "t"),
        inject("unreadable lock removed", "rm", ".orch.lock"),
        inject("lock text", "write", ".orch.lock", "abc\n"),
        cli("non-pid holder", "unit", "add", "l6", "--track", "t"),
        inject("lock empty", "write", ".orch.lock", ""),
        cli("empty holder", "unit", "add", "l6", "--track", "t"),
        cli("empty holder forced", "--force", "unit", "add", "l6", "--track", "t"),
        inject("lock removed", "rm", ".orch.lock"),
        inject("lock dead with live claim", "write", ".orch.lock", "{DEAD}\n"),
        inject("live claim", "write", ".orch.lock.takeover/{LIVE}", ""),
        cli("claim held", "unit", "add", "l7", "--track", "t"),
        inject("claim removed", "rm", ".orch.lock.takeover"),
        inject("lock removed again", "rm", ".orch.lock"),
        inject("dead claim", "write", ".orch.lock.takeover/{DEAD}", ""),
        inject("lock dead again 2", "write", ".orch.lock", "{DEAD}\n"),
        cli("dead claim swept", "unit", "add", "l7", "--track", "t"),
    ]


def argument_steps() -> list[Step]:
    return [
        cli("no store", "unit", "list", via="none", loose=True),
        cli("blank store", "--store", "  ", "unit", "list", via="none", loose=True),
        cli(
            "uninitialized store add",
            "--store",
            "{STORE}/missing",
            "unit",
            "add",
            "x",
            "--track",
            "t",
            via="none",
        ),
        cli(
            "uninitialized store status",
            "--store",
            "{STORE}/missing",
            "status",
            via="none",
        ),
        cli(
            "uninitialized store list",
            "--store",
            "{STORE}/missing",
            "unit",
            "list",
            via="none",
        ),
        cli("unit without command", "unit", loose=True),
        cli("no command", loose=True),
        cli("unknown command", "bogus", loose=True),
        cli("unknown option", "--bogus", "status", loose=True),
        cli("excess argument", "unit", "get", "a", "b", loose=True),
        cli(
            "global flags after command",
            "unit",
            "counts",
            "--json",
            "--store",
            "{STORE}",
            via="none",
        ),
        cli("final status", "status"),
    ]


def run_scenario(ts_script: str, base: Path) -> int:
    steps = scenario()
    if len(steps) > MAX_STEPS:
        raise SystemExit(
            f"scenario has {len(steps)} steps, over the cap of {MAX_STEPS}"
        )
    split = next(i for i, step in enumerate(steps) if step.kind == "split")
    reference = run_steps(steps, lambda i: "ts", base, "ts", ts_script)
    python = run_steps(steps, lambda i: "py", base, "py", ts_script)
    ts_then_py = run_steps(
        steps, lambda i: "ts" if i < split else "py", base, "ts-then-py", ts_script
    )
    py_then_ts = run_steps(
        steps, lambda i: "py" if i < split else "ts", base, "py-then-ts", ts_script
    )
    print(f"steps: {len(steps) - 1}, split after step {split}")
    total = report("A", steps, reference, python, 0)
    total += report("B ts-then-py", steps, reference, ts_then_py, split + 1)
    return total + report("C py-then-ts", steps, reference, py_then_ts, split + 1)


# Real stores


def real_stores(root: Path) -> list[Path]:
    return sorted(p for p in root.iterdir() if (p / "units.tsv").is_file())


def read_only_steps(store: Path) -> list[Step]:
    steps = [
        cli("unit list", "unit", "list"),
        cli("unit list json", "unit", "list", "--json"),
        cli("unit counts", "unit", "counts"),
        cli("ledger summary", "ledger", "summary"),
        cli("standing show", "standing", "show"),
        cli("standing show json", "--json", "standing", "show"),
        cli("gate list", "gate", "list"),
        cli("inbox peek", "inbox", "drain", "--peek"),
        cli("ledger check miss", "ledger", "check", "999999", "nosuchsha"),
    ]
    ledger = (store / "ledger.tsv").read_text().splitlines()[1:]
    for row in ledger[:3]:
        pr, sha = row.split("\t")[:2]
        steps.append(cli(f"ledger check {pr} {sha}", "ledger", "check", pr, sha))
        steps.append(
            cli(f"ledger check json {pr}", "--json", "ledger", "check", pr, sha)
        )
    return steps


def copy_store(source: Path, target: Path) -> Path:
    def skip(directory: str, names: list[str]) -> list[str]:
        if Path(directory) != source:
            return []
        return [n for n in names if (source / n).is_dir() and n != "inbox"]

    shutil.copytree(source, target, symlinks=True, ignore=skip)
    return target.resolve()


def run_real_store(source: Path, ts_script: str, base: Path) -> int:
    steps = read_only_steps(source) + [
        cli("status", "status"),
        cli("status json", "--json", "status"),
    ]
    contexts = {
        impl: Context(ts_script, copy_store(source, base / impl / source.name), 0)
        for impl in ("ts", "py")
    }
    print(f"real store {source.name}: {len(steps)} commands")
    differences = 0
    for index, step in enumerate(steps):
        expected = run_step("ts", contexts["ts"], step)
        problems = compare(step, expected, run_step("py", contexts["py"], step))
        print(
            f"R {source.name} {index + 1:03d} {step.name}: {'DIFF' if problems else 'same'}"
        )
        for problem in problems:
            print("    " + problem.replace("\n", "\n    "))
        differences += bool(problems)
    return differences


def run_real(ts_script: str, root: Path, base: Path) -> int:
    return sum(run_real_store(store, ts_script, base) for store in real_stores(root))


def main(argv: list[str]) -> int:
    resource.setrlimit(resource.RLIMIT_AS, (MEMORY_LIMIT, MEMORY_LIMIT))
    if not argv or not Path(argv[0]).is_file():
        print(__doc__)
        return 2
    ts_script = str(Path(argv[0]).resolve())
    with tempfile.TemporaryDirectory(prefix="orch-parity-") as directory:
        base = Path(directory)
        if "--real" in argv:
            rest = argv[argv.index("--real") + 1 :]
            root = Path(rest[0]) if rest else Path.home() / ".herdr" / "orchestrate"
            total = run_real(ts_script, root, base)
        else:
            total = run_scenario(ts_script, base)
    print(f"differences: {total}")
    return 1 if total else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
