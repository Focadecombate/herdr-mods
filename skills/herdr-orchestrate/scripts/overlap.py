#!/usr/bin/env python3
"""Who else is changing the files a brief names: open PRs and sibling herdr worktrees.

  overlap.py <brief-file> <worktree>   rewrite the brief's OVERLAP section and print it
Target files are the tracked files that match a path, or whose name spells a CamelCase name,
in the brief's GOAL, CONTEXT or SCOPE.
spawn.sh runs this before every spawn and spawns whether or not it succeeds.
"""

import json
import re
import subprocess
import sys
from fnmatch import fnmatch
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from needs import brief_sections

EDGES = "'\"`()<>,;:"
SHOWN_FILES = 3
SHOWN_OTHERS = 15
PR_LIMIT = 100


def git(cwd: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(cwd), "-c", "core.quotepath=off", *args],
        capture_output=True,
        text=True,
        timeout=30,
        check=True,
    ).stdout.strip()


def unwrapped(word: str) -> str:
    """The word without quotes, brackets, markdown bold, a closing period or a :line suffix."""
    path = word.lstrip(EDGES).rstrip(EDGES + ".")
    if path.startswith("**") and path.endswith("**"):
        path = path.strip("*")
    return re.sub(r"(:\d+(-\d+)?|#L\d+(-L?\d+)?)$", "", path)


def repo_relative(word: str, checkout_roots: list[str]) -> str | None:
    path = unwrapped(word)
    if "://" in path or not ("/" in path or re.search(r"\.\w{1,5}$", path)):
        return None
    for root in sorted(checkout_roots, key=len, reverse=True):
        if path == root or path.startswith(root + "/"):
            path = path[len(root) + 1 :]
            break
    path = path.removeprefix("./").rstrip("/")
    return None if not path or path.startswith(("/", "~")) else path


def named_text(brief: str) -> str:
    sections = brief_sections(brief)
    return " ".join(sections.get(field, "") for field in ("GOAL", "CONTEXT", "SCOPE"))


def named_paths(brief: str, checkout_roots: list[str]) -> list[str]:
    words = named_text(brief).split()
    return list(
        dict.fromkeys(p for word in words if (p := repo_relative(word, checkout_roots)))
    )


def named_symbols(brief: str) -> list[str]:
    found = re.findall(r"\b(?:[A-Z][a-z0-9]+){2,}\b", named_text(brief))
    return list(dict.fromkeys(found))


def is_named(file: str, path: str, folders: set[str], named_folders: list[str]) -> bool:
    if "/" in path or path in folders:
        return file == path or file.startswith(path + "/") or fnmatch(file, path)
    if not fnmatch(Path(file).name, path):
        return False
    return not named_folders or any(file.startswith(f + "/") for f in named_folders)


def spells(file: str, symbols: list[str]) -> bool:
    name = re.sub(r"[^a-z0-9]", "", Path(file).name.lower())
    return any(symbol.lower() in name for symbol in symbols)


def target_files(paths: list[str], tracked: list[str], symbols: list[str]) -> set[str]:
    """Tracked files a named path is, holds, or globs, or whose name spells a named symbol.

    A bare file name matches by name, inside the directories the brief names when it names any.
    JobCostReportComponent matches job-cost-report.component.spec.ts.
    """
    folders = {str(parent) for file in tracked for parent in Path(file).parents}
    named_folders = [p for p in paths if p in folders]

    def is_target(file: str) -> bool:
        named = (is_named(file, path, folders, named_folders) for path in paths)
        return spells(file, symbols) or any(named)

    return set(filter(is_target, tracked))


def overlap_section(targets: set[str], others: list[tuple[str, list[str]]]) -> str:
    if not targets:
        return "OVERLAP: none found (the brief names no tracked files)\n"
    lines = []
    for label, files in others:
        shared = sorted(targets.intersection(files))
        if shared:
            more = len(shared) - SHOWN_FILES
            lines.append(
                f"- {label}: {', '.join(shared[:SHOWN_FILES])}"
                + (f" and {more} more" if more > 0 else "")
            )
    if not lines:
        return "OVERLAP: none found\n"
    hidden = len(lines) - SHOWN_OTHERS
    return (
        f"OVERLAP: {len(lines)} found, touching this brief's {len(targets)} target files\n"
        + "".join(line + "\n" for line in lines[:SHOWN_OTHERS])
        + (f"- and {hidden} more\n" if hidden > 0 else "")
    )


def with_overlap(brief: str, section: str) -> str:
    kept = []
    dropping = False
    for line in brief.splitlines():
        dropping = line.startswith("OVERLAP:") or (dropping and line.startswith("- "))
        if not dropping:
            kept.append(line)
    return "\n".join(kept).rstrip("\n") + "\n\n" + section


def open_prs(cwd: Path, own_branch: str) -> tuple[list[tuple[str, list[str]]], bool]:
    """The label has no title: a brief holds no text a stranger wrote."""
    raw = subprocess.run(
        ["gh", "pr", "list", "--state", "open", "--limit", str(PR_LIMIT)]
        + ["--json", "number,headRefName,files"],
        cwd=cwd,
        capture_output=True,
        text=True,
        timeout=45,
        check=True,
    ).stdout
    listed = json.loads(raw)
    others = [
        (f"PR #{pr['number']} ({pr['headRefName']})", [f["path"] for f in pr["files"]])
        for pr in listed
        if pr["headRefName"] != own_branch
    ]
    return others, len(listed) >= PR_LIMIT


def changed_since_base(worktree: Path) -> tuple[str, list[str]]:
    """The worktree's branch and the files it changed since it left the default branch."""
    try:
        base = git(worktree, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")
    except subprocess.CalledProcessError:
        base = "origin/main"
    changed = git(
        worktree, "diff", "--name-only", git(worktree, "merge-base", base, "HEAD")
    )
    return git(worktree, "branch", "--show-current"), changed.splitlines()


def sibling_worktrees(
    cwd: Path, main: Path
) -> tuple[list[tuple[str, list[str]]], list[str]]:
    """Each other herdr worktree of the repo with the files it changed since its base.

    Also the names of the worktrees that could not be read.
    """
    found, unread = [], []
    for sibling in sorted((Path.home() / ".herdr" / "worktrees" / main.name).glob("*")):
        if sibling.resolve() == cwd.resolve() or not (sibling / ".git").exists():
            continue
        try:
            branch, changed = changed_since_base(sibling)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            unread.append(sibling.name)
            continue
        found.append((f"worktree {branch or 'detached'} ({sibling})", changed))
    return found, unread


def main() -> None:
    brief_file, cwd = Path(sys.argv[1]), Path(sys.argv[2]).resolve()
    main_checkout = Path(
        git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")
    ).parent
    brief = brief_file.read_text()
    paths = named_paths(brief, [str(cwd), str(main_checkout)])
    targets = target_files(
        paths, git(cwd, "ls-files").splitlines(), named_symbols(brief)
    )
    others = []
    unread = ""
    if targets:
        others, skipped = sibling_worktrees(cwd, main_checkout)
        if skipped:
            unread = f"- worktrees not checked: {', '.join(skipped)}\n"
        try:
            prs, cut = open_prs(cwd, git(cwd, "branch", "--show-current"))
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
            unread += (
                f"- open PRs were not checked: gh failed ({type(error).__name__})\n"
            )
        else:
            others = prs + others
            if cut:
                unread += f"- only the newest {PR_LIMIT} open PRs were checked\n"
    section = overlap_section(targets, others) + unread
    brief_file.write_text(with_overlap(brief, section))
    print(section, end="")


if __name__ == "__main__":
    main()
