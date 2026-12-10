#!/usr/bin/env python3
"""Polish record and the PreToolUse gate that requires it before a PR is ready for review.

polish_gate.py stamp --steps "<name: text; name: text; ...>" [--force "<reason>"]
    Writes $POLISH_STATE_DIR/<HEAD sha> (default ~/.local/state/polish), one line per step.
    Every required step (REQUIRED below) must be present. A step that starts with "skipped",
    "not run" or "n/a" needs a reason of at least 15 characters after it. Otherwise it exits 1
    and lists each problem. --force stamps anyway and records the reason on its own line.
    Records are keyed by commit, not by checkout, so a lead in another directory finds them.
polish_gate.py hook
    PreToolUse hook (Bash). Reads the hook payload on stdin. Prints a deny JSON or nothing.
"""

import argparse
import json
import os
import re
import shlex
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path

REDIRECT = re.compile(r"(?<=\s)\d*[<>]{1,2}(&\d+|\s*[^\s&|;]+)")
FALLBACK = re.compile(r"((?:\w+=\S*\s+)*)gh\s+pr\s+(create|ready)\b([^\n;|&]*)")
KEYWORDS = {"do", "then", "else", "time", "!", "{", "exec", "command"}
SEPARATORS = {"&&", "||", ";", "|", "&", "(", ")"}
TIMEOUT = 10
REQUIRED = (
    "deslop",
    "simplify",
    "no-comments",
    "complexity",
    "condense-tests",
    "test-guard",
    "code-review",
    "verify",
)
SKIPPED = re.compile(
    r"(skipped|not run|n/a)\b[\s:,;.-]*(.*)", re.IGNORECASE | re.DOTALL
)
MIN_REASON = 15


def run(cwd: str, *args: str) -> str:
    return subprocess.run(
        args, cwd=cwd, capture_output=True, text=True, timeout=TIMEOUT, check=True
    ).stdout.strip()


def stamp_dir() -> Path:
    """Where records live, one file per polished commit SHA."""
    return Path(
        os.environ.get("POLISH_STATE_DIR") or Path.home() / ".local/state/polish"
    )


def parse_steps(steps: str) -> list[tuple[str, str]]:
    """Split "name: text; name: text" into (name, text) pairs."""
    pairs = []
    for raw in steps.split(";"):
        name, _, text = raw.partition(":")
        if raw.strip():
            pairs.append((name.strip(), text.strip()))
    return pairs


def required_name(name: str) -> str | None:
    """The required step a written name stands for, by normalized prefix, or None."""
    normal = re.sub(r"[\s_]+", "-", name.lower().lstrip("/"))
    return next((r for r in REQUIRED if normal.startswith(r)), None)


def text_problem(text: str) -> str | None:
    if not text:
        return "has no text (write ran <sha> or skipped: <reason>)"
    skip = SKIPPED.fullmatch(text)
    if skip and len(skip[2].strip()) < MIN_REASON:
        return f"skipped without a reason of at least {MIN_REASON} characters"
    return None


def step_problems(pairs: list[tuple[str, str]]) -> list[str]:
    """One message per required step that is missing or has no usable text."""
    found: dict[str, str] = {}
    for name, text in pairs:
        key = required_name(name)
        if key:
            found.setdefault(key, text)
    problems = []
    for step in REQUIRED:
        problem = "missing" if step not in found else text_problem(found[step])
        if problem:
            problems.append(f"{step}: {problem}")
    return problems


def write_stamp(
    cwd: str, pairs: list[tuple[str, str]], force: str | None = None
) -> Path:
    """Write the record for the current HEAD and return its path."""
    sha = run(cwd, "git", "rev-parse", "HEAD")
    directory = stamp_dir()
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / sha
    when = datetime.now(UTC).isoformat(timespec="seconds")
    lines = [f"polished {sha} {when} in {os.path.abspath(cwd)}"]
    if force:
        lines.append(f"forced: {force}")
    lines += [f"{name}: {text}" for name, text in pairs]
    path.write_text("\n".join(lines) + "\n")
    return path


def stamp_command(steps: str, force: str | None) -> int:
    pairs = parse_steps(steps)
    problems = step_problems(pairs)
    if problems and not force:
        print("polish stamp refused:", file=sys.stderr)
        print("\n".join(f"- {p}" for p in problems), file=sys.stderr)
        return 1
    print(write_stamp(".", pairs, force))
    return 0


def segments(command: str) -> list[list[str]]:
    command = REDIRECT.sub(" ", command).replace("\n", " ; ")
    try:
        lexer = shlex.shlex(command, posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        tokens = list(lexer)
    except ValueError:  # unbalanced quotes: scan the raw text instead
        return [
            [*shlex.split(env), "gh", "pr", action, *rest.split()]
            for env, action, rest in FALLBACK.findall(command)
        ]
    parts: list[list[str]] = [[]]
    for token in tokens:
        if token in SEPARATORS:
            parts.append([])
        else:
            parts[-1].append(token)
    return [p for p in parts if p]


def pr_head(cwd: str, ref: str, repo: str | None) -> str:
    args = ["gh", "pr", "view", ref, "--json", "headRefOid"]
    if repo:
        args += ["-R", repo]
    return json.loads(run(cwd, *args))["headRefOid"]


def gated_sha(command: str, cwd: str) -> str | None:
    """The commit a guarded command would put up for review, or None when the command is not gated.

    Gated: `gh pr create` without --draft, and `gh pr ready [<number>]`.
    With a PR number, the PR's head comes from `gh pr view <n> --json headRefOid`;
    otherwise the HEAD of cwd, after any `cd <dir>` earlier in the command.
    A command prefixed with POLISH_SKIP=<reason> is not gated.
    """
    for tokens in segments(command):
        if tokens[0] == "cd" and len(tokens) == 2:
            cwd = os.path.join(cwd, os.path.expanduser(tokens[1]))
            continue
        while tokens and tokens[0] in KEYWORDS:
            tokens = tokens[1:]
        env = []
        while tokens and "=" in tokens[0] and not tokens[0].startswith("-"):
            env.append(tokens.pop(0).split("=", 1)[0])
        if tokens[:2] != ["gh", "pr"] or len(tokens) < 3 or "POLISH_SKIP" in env:
            continue
        action, rest = tokens[2], tokens[3:]
        if action == "create" and not {"--draft", "-d"} & set(rest):
            return run(cwd, "git", "rev-parse", "HEAD")
        if action == "ready" and "--undo" not in rest:
            repo, ref, i = None, None, 0
            while i < len(rest):
                if rest[i] in ("-R", "--repo") and i + 1 < len(rest):
                    repo, i = rest[i + 1], i + 2
                    continue
                if not rest[i].startswith("-") and ref is None:
                    ref = rest[i]
                i += 1
            return (
                pr_head(cwd, ref, repo) if ref else run(cwd, "git", "rev-parse", "HEAD")
            )
    return None


def decide(payload: dict) -> dict | None:
    """Deny output for the hook, or None to allow. Any error resolving git or gh allows."""
    if payload.get("tool_name") != "Bash":
        return None
    command = (payload.get("tool_input") or {}).get("command", "")
    cwd = payload.get("cwd") or "."
    if "gh" not in command or "pr" not in command:
        return None
    try:
        sha = gated_sha(command, cwd)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        return None
    if sha is None or (stamp_dir() / sha).is_file():
        return None
    return {
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": (
                f"Commit {sha[:10]} has no /polish record. Run /polish on this branch "
                "(it records the commit it finished on; a later commit needs a new run), "
                "then retry. To skip on purpose, prefix the command with "
                "POLISH_SKIP='<reason>' only when the user said to skip it."
            ),
        }
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Polish record and PR-ready gate")
    sub = parser.add_subparsers(dest="cmd", required=True)
    stamp = sub.add_parser("stamp")
    stamp.add_argument("--steps", required=True)
    stamp.add_argument("--force", metavar="REASON")
    sub.add_parser("hook")
    args = parser.parse_args()
    if args.cmd == "stamp":
        if args.force is not None and not args.force.strip():
            parser.error("--force needs a reason")
        sys.exit(stamp_command(args.steps, args.force and args.force.strip()))
    result = decide(json.load(sys.stdin))
    if result:
        print(json.dumps(result))


if __name__ == "__main__":
    main()
