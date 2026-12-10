# Target: herdr-orchestrate/scripts/test_orch_store.py
# Run: uv run --no-project --with pytest pytest herdr-orchestrate/scripts/test_orch_store.py -q
"""Behavior of orch_store.py, the Python port of pstack's orch store CLI.

Ported from the upstream orch.test.ts: round trips, validation, lock semantics and file formats.
The tests drive the CLI only, so any implementation that keeps the command line and the store
files passes them.
"""

import json
import os
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import pytest

SCRIPT = Path(__file__).with_name("orch_store.py")
UNIT_HEADER = "id\ttrack\tstate\tbranch\tpr\tsha\tbrief\n"
LEDGER_HEADER = "pr\tsha\tverdict\tevidence\tverifier\tts\n"
TIMESTAMP = r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"
VERDICTS = [
    "live-ui-verified",
    "unit-test-verified",
    "type-check-only",
    "verifier-blocked",
    "verifier-failed",
]


@dataclass
class Run:
    code: int
    out: str
    err: str


def orch(
    *args: str, store: Path | None = None, env: dict[str, str] | None = None
) -> Run:
    command = [sys.executable, "-I", str(SCRIPT)]
    if store is not None:
        command += ["--store", str(store)]
    environment = {k: v for k, v in os.environ.items() if k != "ORCH_STORE"}
    environment.update(env or {})
    done = subprocess.run(
        [*command, *args], capture_output=True, text=True, env=environment, check=False
    )
    return Run(done.returncode, done.stdout, done.stderr)


@pytest.fixture
def store(tmp_path: Path) -> Path:
    path = tmp_path / "store"
    assert orch("init", store=path).code == 0
    return path


def ok(store: Path, *args: str) -> str:
    done = orch(*args, store=store)
    assert done.code == 0, done.err
    return done.out


def text(store: Path, name: str) -> str:
    return (store / name).read_text()


def dead_pid() -> int:
    child = subprocess.Popen([sys.executable, "-c", "pass"])
    child.wait()
    return child.pid


def leftovers(store: Path) -> list[str]:
    return sorted(
        p.name for p in store.iterdir() if p.name.startswith(".") or p.suffix == ".tmp"
    )


# init


def test_init_creates_the_store_files_and_releases_the_lock(tmp_path: Path) -> None:
    path = tmp_path / "nested" / "store"
    done = orch("init", store=path)
    assert (done.code, done.err) == (0, "")
    assert done.out == f"initialized {path}\n"
    assert sorted(p.name for p in path.iterdir()) == [
        "frontier.json",
        "gates.md",
        "inbox",
        "ledger.tsv",
        "preferences.md",
        "units.tsv",
    ]
    assert text(path, "units.tsv") == UNIT_HEADER
    assert text(path, "ledger.tsv") == LEDGER_HEADER
    assert text(path, "frontier.json") == "{}\n"
    assert text(path, "gates.md") == ""
    assert text(path, "preferences.md") == ""
    assert (path / "inbox").is_dir()


def test_init_is_idempotent_and_keeps_existing_rows(store: Path) -> None:
    ok(store, "unit", "add", "u1", "--track", "build")
    before = text(store, "units.tsv")
    assert orch("init", store=store).code == 0
    assert text(store, "units.tsv") == before


def test_init_json(tmp_path: Path) -> None:
    path = tmp_path / "s"
    done = orch("--json", "init", store=path)
    assert json.loads(done.out) == {"store": str(path)}
    assert done.out == '{\n  "store": "' + str(path) + '"\n}\n'


def test_store_comes_from_the_environment(tmp_path: Path) -> None:
    path = tmp_path / "env-store"
    env = {"ORCH_STORE": str(path)}
    assert orch("init", env=env).code == 0
    done = orch("unit", "add", "u1", "--track", "build", "--json", env=env)
    assert done.code == 0
    assert json.loads(done.out)["id"] == "u1"


def test_global_flags_are_accepted_after_the_subcommand(store: Path) -> None:
    done = orch("unit", "add", "u1", "--track", "t", "--json", "--store", str(store))
    assert done.code == 0
    assert json.loads(done.out)["state"] == "pending"


def test_missing_store_is_a_usage_error() -> None:
    done = orch("unit", "list")
    assert done.code == 1
    assert done.err.startswith("error: set --store <dir> or ORCH_STORE\n")
    assert done.out == ""


def test_blank_store_is_a_usage_error() -> None:
    done = orch("unit", "list", store=Path("  "))
    assert done.code == 1
    assert "set --store <dir> or ORCH_STORE" in done.err


@pytest.mark.parametrize("group", ["unit", "ledger", "inbox", "gate", "standing"])
def test_a_group_without_a_command_is_a_usage_error(store: Path, group: str) -> None:
    done = orch(group, store=store)
    assert done.code == 1
    assert done.err.startswith("error: a valid command is required\n")


def test_no_command_at_all_is_a_usage_error(store: Path) -> None:
    done = orch(store=store)
    assert done.code == 1
    assert "a valid command is required" in done.err


def test_commands_on_an_uninitialized_store_name_orch_init(tmp_path: Path) -> None:
    path = tmp_path / "nothing"
    for args in (
        ["unit", "add", "u", "--track", "t"],
        ["status"],
        ["standing", "add", "x"],
    ):
        done = orch(*args, store=path)
        assert done.code == 1
        assert done.err == f"error: store is not initialized at {path}; run orch init\n"
    empty = tmp_path / "empty"
    empty.mkdir()
    done = orch("unit", "list", store=empty)
    assert done.err == f"error: store is not initialized at {empty}; run orch init\n"
    assert leftovers(empty) == []


def test_help_exits_zero() -> None:
    done = orch("--help")
    assert done.code == 0
    assert "unit" in done.out and "ledger" in done.out


# units


def test_unit_round_trip(store: Path) -> None:
    done = orch(
        "unit", "add", "u1", "--track", "build", "--brief", "briefs/u1.md", store=store
    )
    assert (done.code, done.out, done.err) == (
        0,
        "u1\tbuild\tpending\t\t\t\tbriefs/u1.md\n",
        "",
    )
    done = orch(
        "unit", "set", "u1", "--state", "done", "--branch", "poteto/u1", "--pr", "184530",
        "--sha", "abc123", store=store,
    )  # fmt: skip
    expected = "u1\tbuild\tdone\tpoteto/u1\t184530\tabc123\tbriefs/u1.md\n"
    assert (done.code, done.out) == (0, expected)
    assert ok(store, "unit", "get", "u1") == expected
    assert ok(store, "unit", "list", "--state", "done", "--track", "build") == expected
    assert ok(store, "unit", "list", "--state", "pending") == "(no units)\n"
    assert text(store, "units.tsv") == UNIT_HEADER + expected


def test_unit_set_keeps_fields_it_is_not_given(store: Path) -> None:
    ok(store, "unit", "add", "u1", "--track", "build", "--brief", "b.md")
    ok(
        store,
        "unit",
        "set",
        "u1",
        "--state",
        "running",
        "--branch",
        "br",
        "--sha",
        "s1",
    )
    out = ok(store, "unit", "set", "u1", "--state", "done")
    assert out == "u1\tbuild\tdone\tbr\t\ts1\tb.md\n"


def test_unit_json_key_order_and_strings(store: Path) -> None:
    out = ok(store, "--json", "unit", "add", "u1", "--track", "t")
    assert list(json.loads(out)) == [
        "id",
        "track",
        "state",
        "branch",
        "pr",
        "sha",
        "brief",
    ]
    out = ok(store, "--json", "unit", "set", "u1", "--state", "s", "--pr", "7")
    assert json.loads(out)["pr"] == "7"
    assert ok(store, "--json", "unit", "list", "--state", "none") == "[]\n"
    listed = json.loads(ok(store, "--json", "unit", "list"))
    assert [row["id"] for row in listed] == ["u1"]


def test_unit_add_rejects_a_duplicate_id(store: Path) -> None:
    ok(store, "unit", "add", "u1", "--track", "build")
    done = orch("unit", "add", "u1", "--track", "other", store=store)
    assert (done.code, done.out, done.err) == (1, "", "error: unit u1 already exists\n")


def test_unit_get_and_set_on_a_missing_unit_exit_2(store: Path) -> None:
    done = orch("unit", "get", "missing", store=store)
    assert (done.code, done.out, done.err) == (2, "", "error: unit missing not found\n")
    done = orch("unit", "set", "missing", "--state", "done", store=store)
    assert (done.code, done.err) == (2, "error: unit missing not found\n")


@pytest.mark.parametrize(
    ("args", "message"),
    [
        (["unit", "add", "", "--track", "build"], "unit id must not be empty"),
        (["unit", "add", "  ", "--track", "build"], "unit id must not be empty"),
        (["unit", "add", "u", "--track", " "], "track must not be empty"),
        (
            ["unit", "add", "u", "--track", "t", "--brief", ""],
            "brief must not be empty",
        ),
        (["unit", "set", "u", "--state", ""], "state must not be empty"),
        (
            ["unit", "set", "u", "--state", "s", "--branch", ""],
            "branch must not be empty",
        ),
        (["unit", "set", "u", "--state", "s", "--sha", " "], "SHA must not be empty"),
        (["unit", "list", "--state", ""], "state must not be empty"),
        (["unit", "list", "--track", ""], "track must not be empty"),
        (["unit", "get", ""], "unit id must not be empty"),
    ],
)
def test_unit_validation_errors(store: Path, args: list[str], message: str) -> None:
    ok(store, "unit", "add", "u", "--track", "t")
    done = orch(*args, store=store)
    assert (done.code, done.out, done.err) == (1, "", f"error: {message}\n")


@pytest.mark.parametrize(
    "value", ["0", "-1", "abc", "1.5", "01", "9007199254740992", ""]
)
def test_unit_set_pr_must_be_a_positive_integer(store: Path, value: str) -> None:
    ok(store, "unit", "add", "u", "--track", "t")
    done = orch("unit", "set", "u", "--state", "s", "--pr", value, store=store)
    assert done.code == 1
    assert done.out == ""
    assert "must be a positive integer" in done.err


def test_unit_add_requires_a_track(store: Path) -> None:
    done = orch("unit", "add", "u1", store=store)
    assert done.code == 1
    assert "required option '--track <track>' not specified" in done.err


def test_tabs_and_newlines_become_spaces(store: Path) -> None:
    out = ok(store, "unit", "add", "a\tb\nc\rd", "--track", "t\tt", "--brief", "x\ny")
    assert out == "a b c d\tt t\tpending\t\t\t\tx y\n"
    assert text(store, "units.tsv") == UNIT_HEADER + out


def test_cells_that_start_with_a_formula_character_are_quoted_on_disk(
    store: Path,
) -> None:
    ok(store, "unit", "add", "--track", "build", "--brief", "'quoted", "--", "-hotfix")
    out = ok(
        store,
        "unit",
        "set",
        "--state",
        "in-flight",
        "--branch",
        "@me/feat",
        "--",
        "-hotfix",
    )
    assert out == "-hotfix\tbuild\tin-flight\t@me/feat\t\t\t'quoted\n"
    assert ok(store, "unit", "get", "--", "-hotfix") == out
    assert text(store, "units.tsv") == (
        UNIT_HEADER + "'-hotfix\tbuild\tin-flight\t'@me/feat\t\t\t''quoted\n"
    )
    ok(store, "unit", "add", "=SUM(A1)", "--track", "+build")
    assert "\n'=SUM(A1)\t'+build\tpending\t" in text(store, "units.tsv")


def test_json_shows_the_unquoted_value(store: Path) -> None:
    out = ok(store, "--json", "unit", "add", "=x", "--track", "t")
    assert json.loads(out)["id"] == "=x"


def test_a_leading_quote_written_before_unquoting_is_kept(store: Path) -> None:
    (store / "units.tsv").write_text(
        UNIT_HEADER
        + "'=x\tt\tpending\t\t\t\t'quoted brief\n'foo\tt\tpending\t\t\t\t\nfoo\tt\tpending\t\t\t\t\n"
    )
    rows = [line.split("\t") for line in ok(store, "unit", "list").splitlines()]
    assert [(r[0], r[6]) for r in rows] == [
        ("=x", "'quoted brief"),
        ("'foo", ""),
        ("foo", ""),
    ]
    ok(store, "unit", "set", "'foo", "--state", "done")
    assert "\n''foo\tt\tdone\t" in text(store, "units.tsv")
    assert "\n'=x\t" in text(store, "units.tsv")


def test_unit_list_shows_four_rows_and_points_at_json(store: Path) -> None:
    for number in range(6):
        ok(store, "unit", "add", f"u{number}", "--track", "t")
    lines = ok(store, "unit", "list").splitlines()
    assert [line.split("\t")[0] for line in lines[:4]] == ["u0", "u1", "u2", "u3"]
    assert lines[4] == "... 2 more; use --json"
    assert len(json.loads(ok(store, "--json", "unit", "list"))) == 6


def test_unit_counts_are_sorted_by_name(store: Path) -> None:
    assert ok(store, "unit", "counts") == "none\n"
    for name, state in [
        ("a", "pending"),
        ("b", "done"),
        ("c", "done"),
        ("d", "Blocked"),
    ]:
        ok(store, "unit", "add", name, "--track", "t")
        ok(store, "unit", "set", name, "--state", state)
    assert ok(store, "unit", "counts") == "Blocked=1, done=2, pending=1\n"
    assert json.loads(ok(store, "--json", "unit", "counts")) == {
        "Blocked": 1,
        "done": 2,
        "pending": 1,
    }


def test_unit_counts_put_integer_like_names_first_in_json(store: Path) -> None:
    for name, state in [("a", "b"), ("b", "10"), ("c", "9")]:
        ok(store, "unit", "add", name, "--track", "t")
        ok(store, "unit", "set", name, "--state", state)
    assert ok(store, "unit", "counts") == "9=1, 10=1, b=1\n"
    assert list(json.loads(ok(store, "--json", "unit", "counts"))) == ["9", "10", "b"]


def test_rows_keep_their_insertion_order(store: Path) -> None:
    for name in ["z", "a", "m"]:
        ok(store, "unit", "add", name, "--track", "t")
    assert [line.split("\t")[0] for line in ok(store, "unit", "list").splitlines()] == [
        "z",
        "a",
        "m",
    ]


# ledger


def test_ledger_check_misses_then_hits(store: Path) -> None:
    done = orch("ledger", "check", "184530", "abc123", store=store)
    assert (done.code, done.out, done.err) == (2, "NOT-VERIFIED\n", "")
    done = orch("--json", "ledger", "check", "184530", "abc123", store=store)
    assert done.code == 2
    assert done.err == ""
    assert json.loads(done.out) == {
        "pr": "184530",
        "sha": "abc123",
        "verdict": "NOT-VERIFIED",
    }
    assert list(json.loads(done.out)) == ["pr", "sha", "verdict"]

    done = orch(
        "ledger", "record", "184530", "abc123", "unit-test-verified",
        "--evidence", "reports/verify.md", "--verifier", "opus", store=store,
    )  # fmt: skip
    assert (done.code, done.out) == (0, "184530\tabc123\tunit-test-verified\n")
    assert ok(store, "ledger", "check", "184530", "abc123") == "unit-test-verified\n"
    miss = orch("ledger", "check", "184530", "other", store=store)
    assert (miss.code, miss.out) == (2, "NOT-VERIFIED\n")
    miss = orch("ledger", "check", "184531", "abc123", store=store)
    assert miss.code == 2


def test_ledger_row_format(store: Path) -> None:
    ok(store, "ledger", "record", "7", "abc", "live-ui-verified", "--evidence", "e.md")
    ok(
        store,
        "ledger",
        "record",
        "8",
        "def",
        "type-check-only",
        "--evidence",
        "=e",
        "--verifier",
        "me",
    )
    lines = text(store, "ledger.tsv").splitlines()
    assert lines[0] == LEDGER_HEADER.strip()
    assert re.fullmatch(rf"7\tabc\tlive-ui-verified\te\.md\t\t{TIMESTAMP}", lines[1])
    assert re.fullmatch(rf"8\tdef\ttype-check-only\t'=e\tme\t{TIMESTAMP}", lines[2])
    assert text(store, "ledger.tsv").endswith("\n")
    checked = json.loads(ok(store, "--json", "ledger", "check", "8", "def"))
    assert list(checked) == ["pr", "sha", "verdict", "evidence", "verifier", "ts"]
    assert checked["evidence"] == "=e"


def test_ledger_record_replaces_the_row_for_the_same_pr_and_sha_in_place(
    store: Path,
) -> None:
    for pr, sha, verdict in [
        ("1", "a", "type-check-only"),
        ("2", "b", "type-check-only"),
    ]:
        ok(store, "ledger", "record", pr, sha, verdict, "--evidence", "e")
    ok(store, "ledger", "record", "1", "a", "live-ui-verified", "--evidence", "live.md")
    rows = [line.split("\t") for line in text(store, "ledger.tsv").splitlines()[1:]]
    assert [(r[0], r[2], r[3]) for r in rows] == [
        ("1", "live-ui-verified", "live.md"),
        ("2", "type-check-only", "e"),
    ]
    assert ok(store, "ledger", "summary") == "live-ui-verified=1, type-check-only=1\n"
    assert json.loads(ok(store, "--json", "ledger", "summary")) == {
        "live-ui-verified": 1,
        "type-check-only": 1,
    }


@pytest.mark.parametrize("verdict", VERDICTS)
def test_every_verdict_is_accepted(store: Path, verdict: str) -> None:
    ok(store, "ledger", "record", "1", "a", verdict, "--evidence", "e")
    assert ok(store, "ledger", "check", "1", "a") == f"{verdict}\n"


def test_ledger_rejects_an_unknown_verdict(store: Path) -> None:
    done = orch(
        "ledger", "record", "1", "a", "looks-good", "--evidence", "e", store=store
    )
    assert done.code == 1
    assert done.out == ""
    assert done.err == (
        "error: verdict must be live-ui-verified, unit-test-verified, type-check-only, "
        "verifier-blocked, or verifier-failed\n"
    )


@pytest.mark.parametrize("pr", ["0", "x", "1.5", "-3"])
def test_ledger_pr_must_be_a_positive_integer(store: Path, pr: str) -> None:
    for args in (
        ["ledger", "record", pr, "a", "type-check-only", "--evidence", "e"],
        ["ledger", "check", pr, "a"],
    ):
        done = orch(*args, store=store)
        assert done.code == 1
        assert "must be a positive integer" in done.err


def test_ledger_validation(store: Path) -> None:
    done = orch(
        "ledger", "record", "1", " ", "type-check-only", "--evidence", "e", store=store
    )
    assert (done.code, done.err) == (1, "error: SHA must not be empty\n")
    done = orch(
        "ledger", "record", "1", "a", "type-check-only", "--evidence", "", store=store
    )
    assert (done.code, done.err) == (1, "error: evidence must not be empty\n")
    done = orch(
        "ledger", "record", "1", "a", "type-check-only", "--evidence", "e", "--verifier", "",
        store=store,
    )  # fmt: skip
    assert (done.code, done.err) == (1, "error: verifier must not be empty\n")
    done = orch("ledger", "record", "1", "a", "type-check-only", store=store)
    assert done.code == 1
    assert "required option '--evidence <path>' not specified" in done.err
    done = orch("ledger", "check", "1", "", store=store)
    assert (done.code, done.err) == (1, "error: SHA must not be empty\n")


# inbox


def test_inbox_push_peek_drain(store: Path) -> None:
    first = orch(
        "inbox",
        "push",
        "worker-1",
        "u1",
        "done",
        "--report",
        "reports/u1.md",
        store=store,
    )
    assert first.code == 0
    unit, status, filename = first.out.rstrip("\n").split("\t")
    assert (unit, status) == ("u1", "done")
    assert re.fullmatch(r"[\d-]{10}T[\d-]{8}-\d{3}Z-\d+-[0-9a-f-]{36}\.tsv", filename)
    ok(store, "inbox", "push", "worker-2", "u2", "failed")

    assert ok(store, "inbox", "count") == "2\n"
    assert json.loads(ok(store, "--json", "inbox", "count")) == {"count": 2}
    peeked = ok(store, "inbox", "drain", "--peek")
    assert ok(store, "inbox", "count") == "2\n"
    assert len(list((store / "inbox").iterdir())) == 2
    rows = [line.split("\t") for line in peeked.splitlines()]
    assert [(r[1], r[2], r[3], r[4]) for r in rows] == [
        ("worker-1", "u1", "done", "reports/u1.md"),
        ("worker-2", "u2", "failed", ""),
    ]
    assert all(re.fullmatch(TIMESTAMP, r[0]) for r in rows)

    drained = ok(store, "inbox", "drain")
    assert drained == peeked
    assert ok(store, "inbox", "count") == "0\n"
    assert list((store / "inbox").iterdir()) == []
    assert leftovers(store) == []
    assert ok(store, "inbox", "drain") == "(empty)\n"
    assert ok(store, "inbox", "drain", "--peek") == "(empty)\n"
    assert ok(store, "--json", "inbox", "drain") == "[]\n"


def test_inbox_push_json_is_the_pointer(store: Path) -> None:
    pointer = json.loads(
        ok(store, "--json", "inbox", "push", "a", "u", "s", "--report", "r")
    )
    assert list(pointer) == ["ts", "agent", "unit", "status", "report"]
    assert pointer["agent"] == "a"
    written = next((store / "inbox").iterdir())
    assert written.read_text() == f"{pointer['ts']}\ta\tu\ts\tr\n"


def test_inbox_drain_returns_every_row_even_past_four(store: Path) -> None:
    for number in range(6):
        ok(store, "inbox", "push", "a", f"u{number}", "s")
    lines = ok(store, "inbox", "drain").splitlines()
    assert len(lines) == 6
    assert "more" not in lines[-1]


def test_inbox_files_drain_in_filename_order(store: Path) -> None:
    for name, unit in [
        ("b.tsv", "second"),
        ("a.tsv", "first"),
        ("B.tsv", "third"),
        ("c.txt", "x"),
    ]:
        (store / "inbox" / name).write_text(
            f"2026-01-01T00:00:00.000Z\tag\t{unit}\ts\t\n"
        )
    units = [
        line.split("\t")[2]
        for line in ok(store, "inbox", "drain", "--peek").splitlines()
    ]
    assert units == ["first", "second", "third"]


def test_inbox_pointers_round_trip_formula_cells(store: Path) -> None:
    out = ok(
        store,
        "--json",
        "inbox",
        "push",
        "--report",
        "'quoted",
        "--",
        "@bot",
        "-hotfix",
        "=done",
    )
    pointer = json.loads(out)
    assert (
        pointer["agent"],
        pointer["unit"],
        pointer["status"],
        pointer["report"],
    ) == (
        "@bot",
        "-hotfix",
        "=done",
        "'quoted",
    )
    written = next((store / "inbox").iterdir()).read_text()
    assert written == f"{pointer['ts']}\t'@bot\t'-hotfix\t'=done\t''quoted\n"
    row = ok(store, "inbox", "drain", "--peek").rstrip("\n").split("\t")
    assert row[1:] == ["@bot", "-hotfix", "=done", "'quoted"]


def test_inbox_cells_lose_tabs_and_newlines(store: Path) -> None:
    ok(store, "inbox", "push", "a\tb", "u\nv", "s")
    row = ok(store, "inbox", "drain", "--peek").rstrip("\n").split("\t")
    assert row[1:3] == ["a b", "u v"]


def test_inbox_rejects_a_malformed_pointer(store: Path) -> None:
    (store / "inbox" / "bad.tsv").write_text("too\tshort\n")
    for args in (["inbox", "drain", "--peek"], ["inbox", "count"], ["inbox", "drain"]):
        done = orch(*args, store=store)
        assert (done.code, done.err) == (
            1,
            "error: inbox pointer bad.tsv is malformed\n",
        )
    assert (store / "inbox" / "bad.tsv").exists()
    (store / "inbox" / "bad.tsv").write_text("a\tb\tc\td\te\nsecond line\n")
    assert orch("inbox", "count", store=store).code == 1


def test_inbox_validation(store: Path) -> None:
    done = orch("inbox", "push", "", "u", "s", store=store)
    assert (done.code, done.err) == (1, "error: agent must not be empty\n")
    done = orch("inbox", "push", "a", " ", "s", store=store)
    assert (done.code, done.err) == (1, "error: unit must not be empty\n")
    done = orch("inbox", "push", "a", "u", "", store=store)
    assert (done.code, done.err) == (1, "error: status must not be empty\n")
    done = orch("inbox", "push", "a", "u", "s", "--report", "", store=store)
    assert (done.code, done.err) == (1, "error: report must not be empty\n")


# gates


def park(store: Path, gate_id: str = "release", **overrides: str) -> Run:
    fields = {
        "question": "Ship now?",
        "options": "ship,wait",
        "default": "wait",
        **overrides,
    }
    args = ["gate", "park", gate_id]
    for name, value in fields.items():
        args += [f"--{name}", value]
    return orch(*args, store=store)


def test_gate_park_then_resolve(store: Path) -> None:
    done = park(store)
    assert (done.code, done.out, done.err) == (0, "release\topen\n", "")
    assert text(store, "gates.md") == (
        "# Gates\n\n## release\n\n- Status: open\n- Question: Ship now?\n"
        "- Options: ship,wait\n- Default: wait\n"
    )
    assert ok(store, "gate", "list") == "release\tShip now?\tship,wait\twait\n"

    done = orch("gate", "resolve", "release", "--answer", "ship", store=store)
    assert (done.code, done.out) == (0, "release\tresolved\tship\n")
    assert text(store, "gates.md") == (
        "# Gates\n\n## release\n\n- Status: resolved\n- Question: Ship now?\n"
        "- Options: ship,wait\n- Default: wait\n- Answer: ship\n"
    )
    assert ok(store, "gate", "list") == "(no open gates)\n"
    assert ok(store, "--json", "gate", "list") == "[]\n"


def test_gate_json_shapes(store: Path) -> None:
    parked = json.loads(ok(store, "--json", "gate", "park", "g", "--question", "q",
                           "--options", "a,b", "--default", "a"))  # fmt: skip
    assert parked == {
        "kind": "open", "id": "g", "question": "q", "options": "a,b", "defaultAnswer": "a",
    }  # fmt: skip
    assert list(parked) == ["kind", "id", "question", "options", "defaultAnswer"]
    resolved = json.loads(ok(store, "--json", "gate", "resolve", "g", "--answer", "b"))
    assert list(resolved) == [
        "kind",
        "id",
        "question",
        "options",
        "defaultAnswer",
        "answer",
    ]
    assert resolved["kind"] == "resolved"
    park(store, "h")
    listed = json.loads(ok(store, "--json", "gate", "list"))
    assert [gate["id"] for gate in listed] == ["h"]


def test_gate_default_answer_is_kept_when_resolved_differently(store: Path) -> None:
    park(store, default="wait")
    ok(store, "gate", "resolve", "release", "--answer", "ship")
    assert "- Default: wait\n- Answer: ship\n" in text(store, "gates.md")


def test_gate_park_again_replaces_the_gate_in_place(store: Path) -> None:
    park(store, "one")
    park(store, "two")
    ok(store, "gate", "resolve", "one", "--answer", "yes")
    park(store, "one", question="Again?")
    blocks = text(store, "gates.md").split("\n\n## ")
    assert [block.splitlines()[0].removeprefix("# Gates\n\n## ") for block in blocks][
        -2:
    ] == [
        "one",
        "two",
    ]
    assert "- Status: open\n- Question: Again?" in blocks[1]
    assert "Answer" not in blocks[1]


def test_gate_resolve_twice_overwrites_the_answer(store: Path) -> None:
    park(store)
    ok(store, "gate", "resolve", "release", "--answer", "ship")
    ok(store, "gate", "resolve", "release", "--answer", "wait")
    assert text(store, "gates.md").endswith("- Answer: wait\n")


def test_gate_resolve_of_an_unknown_gate_exits_2(store: Path) -> None:
    done = orch("gate", "resolve", "nope", "--answer", "x", store=store)
    assert (done.code, done.out, done.err) == (2, "", "error: gate nope not found\n")


def test_gate_values_become_single_trimmed_lines(store: Path) -> None:
    park(store, "g", question="  a\nb\r\nc  ")
    assert "- Question: a b  c\n" in text(store, "gates.md")
    assert ok(store, "gate", "list") == "g\ta b  c\tship,wait\twait\n"


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"question": " "}, "question must not be empty"),
        ({"options": ""}, "options must not be empty"),
        ({"default": "\n"}, "default must not be empty"),
    ],
)
def test_gate_validation(store: Path, overrides: dict[str, str], message: str) -> None:
    done = park(store, **overrides)
    assert (done.code, done.err) == (1, f"error: {message}\n")
    assert park(store, " ").err == "error: gate id must not be empty\n"
    done = orch("gate", "resolve", "x", "--answer", " ", store=store)
    assert (done.code, done.err) == (2, "error: gate x not found\n")


def test_gate_resolve_checks_the_answer_after_finding_the_gate(store: Path) -> None:
    park(store)
    done = orch("gate", "resolve", "release", "--answer", " ", store=store)
    assert (done.code, done.err) == (1, "error: answer must not be empty\n")


def test_gate_requires_its_options(store: Path) -> None:
    done = orch("gate", "park", "g", "--question", "q", store=store)
    assert done.code == 1
    assert "required option" in done.err
    assert orch("gate", "resolve", "g", store=store).code == 1


def test_gates_md_validation(store: Path) -> None:
    cases = {
        "nonsense\n": "gates.md has an invalid heading",
        "# Gates\n\n## g\n\n- Status: open\n- Question: q\n- Options: o\n": "gates.md has a malformed gate g",
        "# Gates\n\n## g\n\n- Status: maybe\n- Question: q\n- Options: o\n- Default: d\n": (
            "gates.md has invalid status maybe"
        ),
        "# Gates\n\n## g\n\n- Status: resolved\n- Question: q\n- Options: o\n- Default: d\n": (
            "gates.md has invalid status resolved"
        ),
        "# Gates\n\n## g\n\nstray line\n": "gates.md has a malformed gate g",
        (
            "# Gates\n\n## g\n\n- Status: open\n- Question: q\n- Options: o\n- Default: d\n\n"
            "## g\n\n- Status: open\n- Question: q\n- Options: o\n- Default: d\n"
        ): "gates.md has duplicate gate ids",
    }
    for content, message in cases.items():
        (store / "gates.md").write_text(content)
        done = orch("gate", "list", store=store)
        assert (done.code, done.err) == (1, f"error: {message}\n")
    (store / "gates.md").write_text("\n  \n")
    assert ok(store, "gate", "list") == "(no open gates)\n"


def test_gate_list_shows_four_then_a_pointer_to_json(store: Path) -> None:
    for number in range(6):
        park(store, f"g{number}")
    lines = ok(store, "gate", "list").splitlines()
    assert lines[4] == "... 2 more; use --json"
    assert len(lines) == 5


# standing orders


def test_standing_add_and_show(store: Path) -> None:
    assert ok(store, "standing", "show") == "(no standing orders)\n"
    assert ok(store, "standing", "add", "Never force push.") == "1. Never force push.\n"
    assert ok(store, "standing", "add", "  Ask first.\n") == "2. Ask first.\n"
    assert text(store, "preferences.md") == "1. Never force push.\n2. Ask first.\n"
    assert ok(store, "standing", "show") == "1. Never force push.\n2. Ask first.\n"
    assert json.loads(ok(store, "--json", "standing", "show")) == [
        {"number": 1, "line": "Never force push."},
        {"number": 2, "line": "Ask first."},
    ]
    assert json.loads(ok(store, "--json", "standing", "add", "Third")) == {
        "number": 3,
        "line": "Third",
    }


def test_standing_orders_are_not_deduplicated(store: Path) -> None:
    ok(store, "standing", "add", "same")
    ok(store, "standing", "add", "same")
    assert text(store, "preferences.md") == "1. same\n2. same\n"


def test_standing_show_keeps_four_rows_and_points_at_json(store: Path) -> None:
    for number in range(5):
        ok(store, "standing", "add", f"rule {number}")
    lines = ok(store, "standing", "show").splitlines()
    assert lines[3:] == ["4. rule 3", "... 1 more; use --json"]


def test_standing_add_rejects_blank_lines_and_bad_numbering(store: Path) -> None:
    done = orch("standing", "add", " \n", store=store)
    assert (done.code, done.err) == (1, "error: standing order must not be empty\n")
    (store / "preferences.md").write_text("1. a\n3. c\n")
    for args in (["standing", "show"], ["standing", "add", "x"]):
        done = orch(*args, store=store)
        assert (done.code, done.err) == (
            1,
            "error: preferences.md has malformed numbering\n",
        )
    (store / "preferences.md").write_text("\n\n  \n")
    assert ok(store, "standing", "show") == "(no standing orders)\n"


# status


def test_status_counts_and_changes(store: Path) -> None:
    ok(store, "unit", "add", "u1", "--track", "build")
    park(store)
    first = ok(store, "status")
    assert first == (
        "counts: units=1; states=pending=1; ledger=none\n"
        "changed: first render\n"
        "gates open: 1; ids=release\n"
    )
    assert ok(store, "status").splitlines()[1] == "changed: no derived changes"

    ok(store, "unit", "set", "u1", "--state", "done")
    assert (
        ok(store, "status").splitlines()[1]
        == "changed: units done 0->1; units pending 1->0"
    )
    ok(store, "ledger", "record", "1", "a", "type-check-only", "--evidence", "e")
    assert ok(store, "status").splitlines()[1] == "changed: ledger type-check-only 0->1"
    ok(store, "gate", "resolve", "release", "--answer", "ship")
    assert ok(store, "status").splitlines()[1] == "changed: open gates 1->0"
    last = ok(store, "status")
    assert last.splitlines()[2] == "gates open: 0"
    assert (
        last.splitlines()[0]
        == "counts: units=1; states=done=1; ledger=type-check-only=1"
    )


def test_status_reports_frontier_generation_changes(store: Path) -> None:
    ok(store, "status")
    frontier = {"generation": 2, "prs": [], "lowestUnmerged": None}
    (store / "frontier.json").write_text(json.dumps(frontier) + "\n")
    assert ok(store, "status").splitlines()[1] == "changed: frontier generation 0->2"


def test_status_lists_at_most_four_gate_ids(store: Path) -> None:
    for name in ["g6", "g1", "g5", "g2", "g4", "g3"]:
        park(store, name)
    assert (
        ok(store, "status").splitlines()[2] == "gates open: 6; ids=g1,g2,g3,g4,+2 more"
    )


def test_status_json(store: Path) -> None:
    ok(store, "unit", "add", "u1", "--track", "build")
    report = json.loads(ok(store, "--json", "status"))
    assert list(report) == [
        "units",
        "ledger",
        "frontier",
        "gates",
        "summary",
        "changed",
    ]
    assert report["frontier"] == {"generation": 0, "prs": [], "lowestUnmerged": None}
    assert report["summary"] == {
        "unitStates": {"pending": 1},
        "ledgerVerdicts": {},
        "frontierGeneration": 0,
        "openGateIds": [],
    }
    assert list(report["summary"]) == [
        "unitStates", "ledgerVerdicts", "frontierGeneration", "openGateIds",
    ]  # fmt: skip
    assert report["changed"] == "first render"


def test_status_md_layout(store: Path) -> None:
    ok(store, "unit", "add", "u|1", "--track", "back\\slash")
    park(store, "release")
    ok(store, "status")
    md = text(store, "status.md")
    assert re.fullmatch(
        r"# Orchestrate status\n\nGenerated: " + TIMESTAMP + r"\n\n## Units\n\n"
        r"States: pending=1\n\n"
        r"\| ID \| Track \| State \| Branch \| PR \| SHA \| Brief \|\n"
        r"\| --- \| --- \| --- \| --- \| --- \| --- \| --- \|\n"
        r"\| u\\\|1 \| back\\\\slash \| pending \|  \|  \|  \|  \|\n\n"
        r"## Verification ledger\n\nVerdicts: none\n\n\(none\)\n\n"
        r"## Frontier\n\nGeneration: 0\nLowest unmerged: none\n\n\(none\)\n\n"
        r"## Gates\n\n"
        r"\| ID \| Status \| Question \| Options \| Default \| Answer \|\n"
        r"\| --- \| --- \| --- \| --- \| --- \| --- \|\n"
        r"\| release \| open \| Ship now\? \| ship,wait \| wait \|  \|\n\n"
        r'<!-- orch-summary \{"unitStates":\{"pending":1\},"ledgerVerdicts":\{\},'
        r'"frontierGeneration":0,"openGateIds":\["release"\]\} -->\n',
        md,
    )


def test_status_md_keeps_frontier_cells_on_one_line(store: Path) -> None:
    frontier = {
        "generation": 1,
        "prs": [{"pr": 7, "branches": "a\nb|c", "sha": "cafe\tf00d", "state": "OPEN"}],
        "lowestUnmerged": 7,
    }
    (store / "frontier.json").write_text(json.dumps(frontier) + "\n")
    ok(store, "status")
    md = text(store, "status.md")
    assert "| a b\\|c | 7 | cafe f00d | OPEN |" in md
    assert "Generation: 1\nLowest unmerged: 7\n" in md


def test_status_renders_ledger_and_resolved_gates(store: Path) -> None:
    ok(store, "ledger", "record", "5", "abc", "live-ui-verified", "--evidence", "ev.md")
    park(store, "g")
    ok(store, "gate", "resolve", "g", "--answer", "ship")
    ok(store, "status")
    md = text(store, "status.md")
    assert re.search(
        rf"\| 5 \| abc \| live-ui-verified \| ev\.md \|  \| {TIMESTAMP} \|", md
    )
    assert "| g | resolved | Ship now? | ship,wait | wait | ship |" in md


def test_status_ignores_a_damaged_previous_summary(store: Path) -> None:
    ok(store, "status")
    (store / "status.md").write_text("<!-- orch-summary {not json} -->\n")
    assert ok(store, "status").splitlines()[1] == "changed: first render"
    (store / "status.md").write_text(
        '<!-- orch-summary {"unitStates":{"a":-1},"ledgerVerdicts":{},"frontierGeneration":0,'
        '"openGateIds":[]} -->\n'
    )
    assert ok(store, "status").splitlines()[1] == "changed: first render"


def test_status_does_not_touch_the_store_on_a_read_error(store: Path) -> None:
    (store / "units.tsv").write_text("wrong\n")
    done = orch("status", store=store)
    assert (done.code, done.err) == (1, "error: units.tsv has an invalid header\n")
    assert not (store / "status.md").exists()


# damaged files


def test_damaged_store_files_are_reported(store: Path) -> None:
    (store / "units.tsv").write_text("wrong\n")
    assert (
        orch("unit", "list", store=store).err
        == "error: units.tsv has an invalid header\n"
    )
    (store / "units.tsv").write_text(UNIT_HEADER + "short\trow\n")
    assert (
        orch("unit", "list", store=store).err
        == "error: units.tsv has a malformed row\n"
    )
    (store / "units.tsv").write_text("")
    assert (
        orch("unit", "counts", store=store).err
        == "error: units.tsv has an invalid header\n"
    )

    (store / "ledger.tsv").write_text(
        LEDGER_HEADER + "1\tsha\tinvalid\treport\tme\tnow\n"
    )
    done = orch("ledger", "summary", store=store)
    assert (done.code, done.err) == (
        1,
        "error: ledger.tsv has invalid verdict invalid\n",
    )

    (store / "units.tsv").write_text(UNIT_HEADER)
    (store / "ledger.tsv").write_text(LEDGER_HEADER)
    for body, message in [
        ('{"generation":"1"}\n', "frontier.json has an invalid shape"),
        ("[]\n", "frontier.json must contain an object"),
        ("nope\n", "frontier.json is not valid JSON"),
        (
            (
                '{"generation":1,"prs":[{"pr":0,"branches":"b","sha":"s","state":"OPEN"}],'
                '"lowestUnmerged":null}\n'
            ),
            "frontier.json has an invalid PR row",
        ),
        (
            '{"generation":1,"prs":[],"lowestUnmerged":"x"}\n',
            "frontier.json has an invalid shape",
        ),
    ]:
        (store / "frontier.json").write_text(body)
        done = orch("status", store=store)
        assert (done.code, done.err) == (1, f"error: {message}\n")


def test_reads_tolerate_carriage_returns(store: Path) -> None:
    (store / "units.tsv").write_text(
        UNIT_HEADER.replace("\n", "\r\n") + "u\tt\ts\t\t\t\t\r\n"
    )
    assert ok(store, "unit", "get", "u") == "u\tt\ts\t\t\t\t\n"


def test_missing_store_files_name_the_store(store: Path) -> None:
    (store / "ledger.tsv").unlink()
    done = orch("ledger", "summary", store=store)
    assert done.err == f"error: store is not initialized at {store}; run orch init\n"


# locks


def test_store_files_are_replaced_atomically_and_leave_nothing_behind(
    store: Path,
) -> None:
    ok(store, "unit", "add", "u", "--track", "t")
    ok(store, "ledger", "record", "1", "a", "type-check-only", "--evidence", "e")
    ok(store, "inbox", "push", "a", "u", "s")
    park(store)
    ok(store, "standing", "add", "x")
    ok(store, "status")
    ok(store, "inbox", "drain")
    assert leftovers(store) == []
    assert sorted(p.name for p in store.iterdir()) == [
        "frontier.json", "gates.md", "inbox", "ledger.tsv", "preferences.md", "status.md",
        "units.tsv",
    ]  # fmt: skip


def test_a_live_lock_blocks_writers_but_not_readers(store: Path) -> None:
    (store / ".orch.lock").write_text(f"{os.getpid()}\n")
    for args in (
        ["unit", "add", "u", "--track", "t"],
        ["status"],
        ["standing", "add", "x"],
        ["inbox", "drain"],
        ["init"],
    ):
        done = orch(*args, store=store)
        assert (done.code, done.out) == (1, "")
        assert done.err == f"error: store lock held by pid {os.getpid()}\n"
    assert ok(store, "unit", "list") == "(no units)\n"
    assert ok(store, "inbox", "drain", "--peek") == "(empty)\n"
    assert text(store, ".orch.lock") == f"{os.getpid()}\n"
    assert "u\t" not in text(store, "units.tsv")


def test_a_dead_holders_lock_is_replaced(store: Path) -> None:
    pid = dead_pid()
    (store / ".orch.lock").write_text(f"{pid}\n")
    done = orch("unit", "add", "u1", "--track", "build", store=store)
    assert done.code == 0
    assert done.err == f"replacing stale store lock (pid {pid} is dead)\n"
    assert done.out.startswith("u1\tbuild")
    assert leftovers(store) == []


def test_force_steals_a_live_lock(store: Path) -> None:
    (store / ".orch.lock").write_text(f"{os.getpid()}\n")
    done = orch("--force", "unit", "add", "u1", "--track", "build", store=store)
    assert done.code == 0
    assert done.err == f"stealing store lock held by pid {os.getpid()}\n"
    assert leftovers(store) == []
    assert "u1\t" in text(store, "units.tsv")


def test_force_without_a_lock_says_nothing(store: Path) -> None:
    done = orch("unit", "add", "u1", "--track", "t", "--force", store=store)
    assert (done.code, done.err) == (0, "")


def test_a_lock_that_can_never_be_read_is_held_by_unknown(store: Path) -> None:
    (store / ".orch.lock").symlink_to(store / "missing")
    done = orch("unit", "add", "u", "--track", "t", store=store)
    assert (done.code, done.err) == (1, "error: store lock held by pid unknown\n")


@pytest.mark.parametrize("holder", ["abc", "12abc", "0", "-5", "007", ""])
def test_a_holder_that_is_not_a_canonical_pid_is_never_dead(
    store: Path, holder: str
) -> None:
    (store / ".orch.lock").write_text(f"{holder}\n")
    done = orch("unit", "add", "u", "--track", "t", store=store)
    name = holder or "unknown"
    assert (done.code, done.err) == (1, f"error: store lock held by pid {name}\n")


def test_the_lock_is_released_after_a_failed_command(store: Path) -> None:
    done = orch("unit", "add", "", "--track", "t", store=store)
    assert done.code == 1
    assert leftovers(store) == []
    assert orch("unit", "set", "nope", "--state", "s", store=store).code == 2
    assert leftovers(store) == []


def test_a_claim_held_by_a_live_writer_blocks_a_stale_takeover(store: Path) -> None:
    (store / ".orch.lock").write_text(f"{dead_pid()}\n")
    claim = store / ".orch.lock.takeover"
    claim.mkdir()
    (claim / str(os.getpid())).write_text("")
    done = orch("unit", "add", "u", "--track", "t", store=store)
    assert done.code == 1
    assert "is being replaced by another writer; retry" in done.err
    assert (claim / str(os.getpid())).exists()


def test_a_dead_claimants_claim_is_swept(store: Path) -> None:
    (store / ".orch.lock").write_text(f"{dead_pid()}\n")
    claim = store / ".orch.lock.takeover"
    claim.mkdir()
    (claim / str(dead_pid())).write_text("")
    done = orch("unit", "add", "u", "--track", "t", store=store)
    assert done.code == 0, done.err
    assert leftovers(store) == []


def test_parallel_writers_never_corrupt_the_store(store: Path) -> None:
    def add(number: int) -> Run:
        return orch("unit", "add", f"u{number}", "--track", "t", store=store)

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(add, range(16)))
    assert all(r.code in (0, 1) for r in results)
    assert all("store lock held by pid" in r.err for r in results if r.code == 1)
    added = {f"u{n}" for n, r in enumerate(results) if r.code == 0}
    assert added
    rows = text(store, "units.tsv").splitlines()[1:]
    assert {row.split("\t")[0] for row in rows} == added
    assert len(rows) == len(added)
    assert leftovers(store) == []


# frontier is not ported


@pytest.mark.parametrize(
    "args", [["frontier", "show"], ["frontier", "set", "--repo", "/x"], ["frontier"]]
)
def test_frontier_commands_exit_2_with_a_one_line_message(
    store: Path, args: list[str]
) -> None:
    done = orch(*args, store=store)
    assert done.code == 2
    assert done.out == ""
    assert len(done.err.strip().splitlines()) == 1
    assert "not ported" in done.err


# argument parsing


def test_unknown_commands_and_options_fail_with_exit_1(store: Path) -> None:
    for args in (
        ["bogus"],
        ["--bogus"],
        ["unit", "bogus"],
        ["unit", "add", "a", "b", "--track", "t"],
    ):
        done = orch(*args, store=store)
        assert done.code == 1
        assert done.out == ""
        assert done.err.startswith("error: ")


def test_option_values_cannot_look_like_options(store: Path) -> None:
    done = orch("unit", "add", "u", "--track", "--json", store=store)
    assert done.code == 1
    assert done.out == ""


def test_option_values_may_start_with_a_dash_unless_they_are_a_known_option(
    store: Path,
) -> None:
    done = orch("unit", "add", "u", "--track", "-x", "--brief", "-", store=store)
    assert (done.code, done.out) == (0, "u\t-x\tpending\t\t\t\t-\n")
    assert text(store, "units.tsv").endswith("u\t'-x\tpending\t\t\t\t'-\n")


def test_dash_h_prints_help_without_touching_the_store(tmp_path: Path) -> None:
    for args in (["-h"], ["unit", "-h"], ["unit", "add", "-h"]):
        done = orch(*args, store=tmp_path / "none")
        assert (done.code, done.err) == (0, "")
        assert done.out
    assert not (tmp_path / "none").exists()


def test_option_abbreviations_are_not_accepted(store: Path) -> None:
    done = orch("unit", "add", "u", "--tra", "t", store=store)
    assert done.code == 1
    assert "'--track <track>'" in done.err
