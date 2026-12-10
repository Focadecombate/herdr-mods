# Run: uv run --no-project --with pytest pytest mutation-check/scripts -q
import base64
import hashlib
import json
import subprocess
import sys
import time
from pathlib import Path

import pytest

MUTATE = Path(__file__).with_name("mutate.py")

CODE = "def double(x):\n    return x * 2\n\n\ndef unused():\n    return 'dead'\n"

# A tiny stand-in for a test runner: prints a unittest-style failure line.
CHECK = (
    "import sys; sys.path.insert(0, '.')\n"
    "import calc\n"
    "if calc.double(3) != 6:\n"
    "    print('FAIL: test_double_triples_nothing'); sys.exit(1)\n"
    "print('OK')\n"
)


def git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(repo), *args], check=True, capture_output=True, text=True
    ).stdout


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    r = tmp_path / "repo"
    r.mkdir()
    git(r, "init", "-q")
    (r / "calc.py").write_text(CODE)
    (r / "check.py").write_text(CHECK)
    git(r, "add", ".")
    git(r, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init")
    return r


def run(
    repo: Path, plants: list[dict], *extra: str, **config
) -> tuple[subprocess.CompletedProcess, dict]:
    cfg = {
        "test": f"{sys.executable} check.py",
        "caught": r"^FAIL: test_",
        "plants": plants,
        **config,
    }
    pf = repo.parent / "plants.json"
    pf.write_text(json.dumps(cfg))
    out = repo.parent / "results.json"
    state = repo.parent / "state"
    p = subprocess.run(
        [
            sys.executable,
            str(MUTATE),
            str(pf),
            "--root",
            str(repo),
            "--json",
            str(out),
            "--state-dir",
            str(state),
            *extra,
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    results = json.loads(out.read_text()) if out.exists() else {}
    return p, results


def by_id(results: dict) -> dict[str, str]:
    return {r["id"]: r["result"] for r in results.get("plants", [])}


def plant(pid: str, old: str, new: str, **kw) -> dict:
    return {
        "id": pid,
        "criterion": "1",
        "file": "calc.py",
        "old": old,
        "new": new,
        **kw,
    }


def test_a_plant_that_fails_a_test_is_caught_and_reverted(repo):
    p, res = run(repo, [plant("p1", "return x * 2", "return x * 3")])
    assert by_id(res) == {"p1": "caught"}, p.stdout + p.stderr
    assert p.returncode == 0
    assert (repo / "calc.py").read_text() == CODE


def test_a_plant_no_test_notices_survives(repo):
    p, res = run(repo, [plant("dead", "return 'dead'", "return 'alive'")])
    assert by_id(res) == {"dead": "survived"}
    assert p.returncode == 1


def test_a_plant_that_breaks_the_build_is_invalid_not_caught(repo):
    p, res = run(repo, [plant("syntax", "return x * 2", "return x *")])
    assert by_id(res) == {"syntax": "invalid"}
    assert p.returncode == 1
    assert (repo / "calc.py").read_text() == CODE


def test_a_failing_check_command_makes_the_plant_invalid(repo):
    _, res = run(
        repo,
        [plant("p1", "return x * 2", "return x * 3")],
        check=f"{sys.executable} -c \"import sys; sys.exit('3' in open('calc.py').read())\"",
    )
    assert by_id(res) == {"p1": "invalid"}


@pytest.mark.parametrize("old", ["return x * 4", "return"])
def test_an_anchor_that_is_missing_or_repeated_is_not_run(repo, old):
    p, res = run(repo, [plant("bad", old, "pass")])
    assert by_id(res) == {"bad": "bad-anchor"}
    assert p.returncode == 1
    assert (repo / "calc.py").read_text() == CODE


def test_a_red_baseline_stops_before_any_plant(repo):
    (repo / "calc.py").write_text(CODE.replace("x * 2", "x * 5"))
    p, res = run(repo, [plant("p1", "return x * 5", "return x * 3")])
    assert p.returncode == 2
    assert by_id(res) == {}
    assert "baseline" in (p.stdout + p.stderr).lower()


def test_uncommitted_and_untracked_work_is_left_exactly_as_it_was(repo):
    edited = CODE + "\n# work in progress\n"
    (repo / "calc.py").write_text(edited)
    (repo / "notes.txt").write_text("untracked")
    p, res = run(repo, [plant("p1", "return x * 2", "return x * 3")])
    assert by_id(res) == {"p1": "caught"}
    assert p.returncode == 0
    assert (repo / "calc.py").read_text() == edited
    assert (repo / "notes.txt").read_text() == "untracked"


def test_a_plant_that_hangs_times_out_and_is_reverted(repo):
    (repo.parent / "hang.py").write_text(
        "import time\nif 'x * 3' in open('calc.py').read():\n    time.sleep(30)\n"
    )
    _, res = run(
        repo,
        [
            plant(
                "hang",
                "return x * 2",
                "return x * 3",
                test=f"{sys.executable} {repo.parent / 'hang.py'}",
            )
        ],
        timeout=2,
    )
    assert by_id(res) == {"hang": "timeout"}
    assert (repo / "calc.py").read_text() == CODE


def test_only_runs_the_named_plants(repo):
    plants = [
        plant("p1", "return x * 2", "return x * 3"),
        plant("dead", "return 'dead'", "return 'alive'"),
    ]
    p, res = run(repo, plants, "--only", "p1")
    assert by_id(res) == {"p1": "caught"}
    assert p.returncode == 0


def test_a_plant_left_behind_by_a_killed_run_is_restored_on_the_next_start(repo):
    planted = CODE.replace("x * 2", "x * 3")
    (repo / "calc.py").write_text(planted)
    state = repo.parent / "state"
    state.mkdir()
    journal = {
        "root": str(repo),
        "file": "calc.py",
        "original_b64": base64.b64encode(CODE.encode()).decode(),
        "planted_sha256": hashlib.sha256(planted.encode()).hexdigest(),
    }
    key = hashlib.sha256(str(repo.resolve()).encode()).hexdigest()[:16]
    (state / f"{key}.json").write_text(json.dumps(journal))
    p, res = run(repo, [plant("p1", "return x * 2", "return x * 3")])
    assert "restored" in (p.stdout + p.stderr).lower()
    assert by_id(res) == {"p1": "caught"}
    assert (repo / "calc.py").read_text() == CODE


def test_a_journal_whose_file_was_edited_since_is_not_overwritten(repo):
    state = repo.parent / "state"
    state.mkdir()
    journal = {
        "root": str(repo),
        "file": "calc.py",
        "original_b64": "b2xk",
        "planted_sha256": "0" * 64,
    }
    key = hashlib.sha256(str(repo.resolve()).encode()).hexdigest()[:16]
    (state / f"{key}.json").write_text(json.dumps(journal))
    p, _ = run(repo, [plant("p1", "return x * 2", "return x * 3")])
    assert p.returncode == 3
    assert (repo / "calc.py").read_text() == CODE


def test_a_file_edited_during_the_run_is_not_overwritten(repo):
    other = "# someone else's edit\n"
    (repo.parent / "clobber.py").write_text(
        f"if 'x * 3' in open('calc.py').read():\n    open('calc.py', 'w').write({other!r})\n"
    )
    clobber = f"{sys.executable} {repo.parent / 'clobber.py'}"
    p, _ = run(repo, [plant("p1", "return x * 2", "return x * 3", test=clobber)])
    assert p.returncode == 3
    assert (repo / "calc.py").read_text() == other


def test_a_journal_whose_file_was_already_restored_is_cleared(repo):
    state = repo.parent / "state"
    state.mkdir()
    journal = {
        "root": str(repo),
        "file": "calc.py",
        "original_b64": base64.b64encode(CODE.encode()).decode(),
        "planted_sha256": "0" * 64,
    }
    key = hashlib.sha256(str(repo.resolve()).encode()).hexdigest()[:16]
    (state / f"{key}.json").write_text(json.dumps(journal))
    p, res = run(repo, [plant("p1", "return x * 2", "return x * 3")])
    assert p.returncode == 0, p.stderr
    assert by_id(res) == {"p1": "caught"}


@pytest.mark.parametrize("only", [["--only", "typo"], []])
def test_an_empty_selection_is_a_setup_error_not_a_pass(repo, only):
    plants = [plant("p1", "return x * 2", "return x * 3")] if only else []
    p, _ = run(repo, plants, *only)
    assert p.returncode == 2


def test_an_import_error_under_unittest_is_invalid_not_caught(repo):
    (repo / "test_calc.py").write_text(
        "import unittest\nimport calc\n\n\nclass T(unittest.TestCase):\n"
        "    def test_double(self):\n        self.assertEqual(calc.double(3), 6)\n"
    )
    test = f"{sys.executable} -m unittest test_calc"
    plants = [
        plant("import", "def double(x):", "raise ImportError('x')\ndef double(x):"),
        plant("wrong", "return x * 2", "return x * 3"),
    ]
    _, res = run(repo, plants, test=test, runner="django", caught=None)
    assert by_id(res) == {"import": "invalid", "wrong": "caught"}


def test_crlf_files_are_restored_byte_for_byte(repo):
    crlf = CODE.replace("\n", "\r\n").encode()
    (repo / "calc.py").write_bytes(crlf)
    p, res = run(repo, [plant("p1", "return x * 2", "return x * 3")])
    assert by_id(res) == {"p1": "caught"}, p.stderr
    assert (repo / "calc.py").read_bytes() == crlf


def test_a_sigterm_mid_plant_restores_the_file(repo):
    (repo.parent / "hang.py").write_text(
        "import time\nif 'x * 3' in open('calc.py').read():\n    time.sleep(30)\n"
    )
    cfg = {
        "test": f"{sys.executable} {repo.parent / 'hang.py'}",
        "caught": "^FAIL: test_",
        "plants": [plant("p1", "return x * 2", "return x * 3")],
    }
    pf = repo.parent / "plants.json"
    pf.write_text(json.dumps(cfg))
    proc = subprocess.Popen(
        [
            sys.executable,
            str(MUTATE),
            str(pf),
            "--root",
            str(repo),
            "--state-dir",
            str(repo.parent / "state"),
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    deadline = time.time() + 10
    while "x * 3" not in (repo / "calc.py").read_text() and time.time() < deadline:
        time.sleep(0.05)
    proc.terminate()
    proc.wait(timeout=10)
    assert proc.returncode == 3
    assert (repo / "calc.py").read_text() == CODE
