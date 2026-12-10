# Target: polish/scripts/test_polish_gate.py
# Run: uv run --no-project --with pytest pytest polish/scripts -q
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

GATE = Path(__file__).with_name("polish_gate.py")


def git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(repo), *args], check=True, capture_output=True, text=True
    ).stdout.strip()


def commit(repo: Path, name: str) -> str:
    (repo / name).write_text(name)
    git(repo, "add", ".")
    git(repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", name)
    return git(repo, "rev-parse", "HEAD")


@pytest.fixture(autouse=True)
def state_dir(tmp_path: Path, monkeypatch) -> Path:
    d = tmp_path / "state"
    monkeypatch.setenv("POLISH_STATE_DIR", str(d))
    return d


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    r = tmp_path / "repo"
    r.mkdir()
    git(r, "init", "-q")
    commit(r, "a.txt")
    return r


@pytest.fixture
def fake_gh(tmp_path: Path) -> Path:
    """A gh on PATH that answers `gh pr view N --json headRefOid` with $FAKE_PR_HEAD."""
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    gh = bin_dir / "gh"
    gh.write_text('#!/bin/sh\necho "{\\"headRefOid\\": \\"$FAKE_PR_HEAD\\"}"\n')
    gh.chmod(0o755)
    return bin_dir


STEP_NAMES = [
    "deslop",
    "simplify",
    "no-comments",
    "complexity",
    "condense-tests",
    "test-guard",
    "code-review",
    "verify",
]
VALID_STEPS = "; ".join(f"{name}: ran abc123" for name in STEP_NAMES)


def stamp_raw(cwd: Path, steps: str, *extra: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(GATE), "stamp", "--steps", steps, *extra],
        cwd=cwd,
        capture_output=True,
        text=True,
        check=False,
    )


def stamp(cwd: Path) -> subprocess.CompletedProcess:
    result = stamp_raw(cwd, VALID_STEPS)
    assert result.returncode == 0, result.stderr
    return result


def steps_without(name: str, replacement: str | None = None) -> str:
    parts = [f"{n}: ran abc123" for n in STEP_NAMES if n != name]
    if replacement is not None:
        parts.append(f"{name}: {replacement}")
    return "; ".join(parts)


def hook(cwd: Path, command: str, env: dict | None = None) -> dict | None:
    payload = {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": str(cwd)}
    out = subprocess.run(
        [sys.executable, str(GATE), "hook"],
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        env={**os.environ, **(env or {})},
        check=False,
    ).stdout.strip()
    return json.loads(out) if out else None


def denied(result: dict | None) -> bool:
    return bool(result) and result["hookSpecificOutput"]["permissionDecision"] == "deny"


def test_ready_without_record_is_denied_and_says_how_to_fix(repo):
    result = hook(repo, "gh pr ready")
    assert result and denied(result)
    reason = result["hookSpecificOutput"]["permissionDecisionReason"]
    assert "/polish" in reason and "POLISH_SKIP" in reason


def test_create_after_polish_of_head_is_allowed(repo):
    stamp(repo)
    assert (
        hook(repo, "git push -u origin HEAD && gh pr create --title t --body b") is None
    )


def test_draft_create_is_never_gated(repo):
    assert hook(repo, "gh pr create --draft --title t --body b") is None
    assert denied(hook(repo, "gh pr create --title t --body b"))


def test_commit_after_polish_needs_a_new_polish(repo):
    stamp(repo)
    commit(repo, "b.txt")
    assert denied(hook(repo, "gh pr create --title t --body b"))


def test_polish_skip_with_reason_is_allowed(repo):
    assert hook(repo, "POLISH_SKIP='docs only' gh pr ready") is None
    assert denied(hook(repo, "gh pr ready"))


def test_unrelated_commands_and_non_git_dirs_are_allowed(repo, tmp_path):
    assert hook(repo, "git status") is None
    assert hook(tmp_path, "gh pr ready") is None
    assert denied(hook(repo, "gh pr ready"))


def test_record_written_in_a_worktree_counts_for_a_lead_elsewhere(
    repo, tmp_path, fake_gh, state_dir
):
    wt = tmp_path / "wt"
    git(repo, "worktree", "add", "-q", "-b", "feat", str(wt))
    commit(wt, "feat.txt")
    stamp(wt)
    head = git(wt, "rev-parse", "HEAD")
    assert "deslop: ran" in (state_dir / head).read_text()
    lead = tmp_path / "lead"  # the lead's directory is not a git checkout
    lead.mkdir()
    env = {"PATH": f"{fake_gh}:{os.environ['PATH']}", "FAKE_PR_HEAD": head}
    assert hook(lead, "gh pr ready 4625 -R Org/frontend", env) is None
    env["FAKE_PR_HEAD"] = "0" * 40
    assert denied(hook(lead, "gh pr ready 4625 -R Org/frontend", env))


def test_ready_by_number_checks_the_pr_head_not_cwd(repo, fake_gh):
    polished = git(repo, "rev-parse", "HEAD")
    stamp(repo)
    commit(repo, "lead-local.txt")  # the lead's checkout moved on; the PR head did not
    env = {"PATH": f"{fake_gh}:{os.environ['PATH']}", "FAKE_PR_HEAD": polished}
    assert hook(repo, "gh pr ready 6210", env) is None
    env["FAKE_PR_HEAD"] = "0" * 40
    assert denied(hook(repo, "gh pr ready 6210", env))


def test_chained_command_without_record_is_denied(repo):
    assert denied(
        hook(repo, "git push -u origin HEAD && gh pr create --title t --body b")
    )


def test_cd_earlier_in_the_command_sets_the_checkout(repo, tmp_path):
    lead = tmp_path / "lead"
    lead.mkdir()
    assert denied(hook(lead, f"cd {repo} && gh pr create --title t --body b"))
    stamp(repo)
    assert hook(lead, f"cd {repo} && gh pr create --title t --body b") is None


def test_other_gh_pr_commands_exit_cleanly(repo):
    payload = {
        "tool_name": "Bash",
        "tool_input": {"command": "gh pr view 12"},
        "cwd": str(repo),
    }
    done = subprocess.run(
        [sys.executable, str(GATE), "hook"],
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        check=False,
    )
    assert (done.returncode, done.stdout) == (0, "")


def test_redirection_is_not_read_as_a_pr_number(repo):
    assert denied(hook(repo, "gh pr ready 2>&1 | tail -1"))
    stamp(repo)
    assert hook(repo, "gh pr ready 2>&1 | tail -1") is None


def test_unparseable_quoting_still_gates(repo):
    assert denied(hook(repo, "gh pr ready; echo \"it's"))
    assert hook(repo, "gh pr create --draft --body \"it's") is None


def test_loop_body_is_gated(repo, fake_gh):
    env = {"PATH": f"{fake_gh}:{os.environ['PATH']}", "FAKE_PR_HEAD": "0" * 40}
    assert denied(hook(repo, "for n in 4261 4262; do gh pr ready 4261; done", env))


def record(repo: Path) -> list[str]:
    state = Path(os.environ["POLISH_STATE_DIR"])
    return (state / git(repo, "rev-parse", "HEAD")).read_text().splitlines()


def test_stamp_with_every_step_writes_one_line_per_step(repo: Path):
    stamp(repo)
    lines = record(repo)
    assert lines[0].startswith("polished ")
    assert lines[1:] == [f"{n}: ran abc123" for n in STEP_NAMES]


def test_stamp_lists_a_missing_step(repo: Path, state_dir: Path):
    result = stamp_raw(repo, steps_without("test-guard"))
    assert result.returncode == 1
    assert "test-guard: missing" in result.stderr
    assert not state_dir.exists()


def test_stamp_lists_every_problem_at_once(repo: Path):
    result = stamp_raw(
        repo, steps_without("verify").replace("deslop: ran abc123", "deslop: skipped")
    )
    assert result.returncode == 1
    assert "verify: missing" in result.stderr
    assert "deslop: skipped without a reason" in result.stderr


@pytest.mark.parametrize(
    "text", ["skipped", "not run", "n/a", "skipped: too short", "Skipped - docs only"]
)
def test_stamp_refuses_a_skip_without_a_real_reason(repo: Path, text: str):
    result = stamp_raw(repo, steps_without("simplify", text))
    assert result.returncode == 1
    assert "simplify: skipped without a reason" in result.stderr


@pytest.mark.parametrize(
    "text",
    [
        "skipped: docs only, no code changed",
        "not run: cccc is not installed here",
        "n/a, no python files in the diff",
    ],
)
def test_stamp_accepts_a_skip_with_a_reason(repo: Path, text: str):
    result = stamp_raw(repo, steps_without("complexity", text))
    assert result.returncode == 0, result.stderr
    assert f"complexity: {text}" in record(repo)


def test_stamp_refuses_a_step_with_no_text(repo: Path):
    assert stamp_raw(repo, steps_without("verify", "")).returncode == 1


@pytest.mark.parametrize(
    "names",
    [
        [
            "deslop",
            "simplify",
            "no comments",
            "complexity ratchet",
            "condense tests",
            "test_guard",
            "code-review low",
            "Verify",
        ],
        [
            "deslop",
            "simplify",
            "no-comments",
            "complexity",
            "condense-tests",
            "test-guard",
            "/code-review",
            "verify",
        ],
    ],
)
def test_stamp_accepts_aliases_of_the_step_names(repo: Path, names: list[str]):
    steps = "; ".join(f"{n}: ran abc123" for n in names)
    assert stamp_raw(repo, steps).returncode == 0


def test_stamp_force_records_the_reason_on_its_own_line(repo: Path):
    result = stamp_raw(repo, "deslop: ran abc123", "--force", "user said to ship now")
    assert result.returncode == 0, result.stderr
    lines = record(repo)
    assert "forced: user said to ship now" in lines
    assert "deslop: ran abc123" in lines


def test_stamp_force_with_an_empty_reason_is_refused(repo: Path):
    assert stamp_raw(repo, "deslop: ran abc123", "--force", " ").returncode != 0


def test_forced_stamp_still_opens_the_gate(repo: Path):
    stamp_raw(repo, "deslop: ran abc123", "--force", "user said to ship now")
    assert not denied(hook(repo, "gh pr create --title x"))


def test_hook_accepts_a_stamp_written_in_the_old_free_text_form(repo: Path):
    sha = git(repo, "rev-parse", "HEAD")
    Path(os.environ["POLISH_STATE_DIR"]).mkdir(parents=True)
    (Path(os.environ["POLISH_STATE_DIR"]) / sha).write_text(
        "polished x\ndeslop ran abc\n"
    )
    assert not denied(hook(repo, "gh pr create --title x"))
