#!/usr/bin/env python3
"""What needs the user, recomputed from the sources so nothing depends on the lead remembering.

CLI (wired into `orch` as ask/answer/todo/needs):
  needs.py ask <id> "<question>" [<opt>=<label> ...]   open a question (store: asks.tsv)
  needs.py answer <id> "<the user's exact words>"      close it; also appends a decisions.tsv row
  needs.py todo add "<what>" [--from <who>]            a request someone made; prints its id
  needs.py todo done <id> "<how it was resolved>"
  needs.py open-todos                                  prints open todos; exit 1 when any is open
  needs.py refresh [--all]                             rewrite <store>/needs.json (all programs with --all)
                 [--days N]                          judge the base branch's failed runs of the last N days (3)
  needs.py show                                        print <store>/needs.json for a person
  needs.py repos add <owner/name> ...                  the repos whose PRs this program watches
The store is $ORCH_STORE (or the program dir passed as --store).
"""

import argparse
import json
import os
import re
import subprocess
import sys
from collections.abc import Callable
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime, timedelta
from functools import cache
from pathlib import Path
from typing import Literal

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "polish" / "scripts"))
from polish_gate import stamp_dir

Kind = Literal[
    "changes-requested",
    "commented-no-approval",
    "nobody-asked",
    "threads-open",
    "ci-red",
    "not-polished",
    "ready-to-merge",
    "card-drift",
    "base-red",
    "ask-open",
    "todo-open",
    "source-stale",
]

# jira-lifecycle: draft PR -> In Progress, ready -> In review, merged -> QA. Done is never drift.
CARD_ORDER = ("To Do", "In Progress", "In review", "QA", "Done")
LOCAL_KINDS = {"ask-open", "todo-open", "source-stale"}
BASE_RED_DAYS = 3
BLAME_DAYS = 30
ROOT = Path.home() / ".herdr" / "orchestrate"
ASKS = ["id", "ts", "question", "options", "answered_ts", "answer"]
TODOS = ["id", "ts", "from", "what", "done_ts", "how"]
DECISIONS = ["ts", "phase", "decision", "why", "evidence", "result"]
BRIEF_FIELDS = (
    "GOAL",
    "SCOPE",
    "CONTEXT",
    "ACCEPTANCE",
    "VERIFY",
    "TIMEBOX",
    "FORBIDDEN",
    "REPORT",
    "STANDING",
    "OVERLAP",
)
BRIEF_FIELD = re.compile(rf"^({'|'.join(BRIEF_FIELDS)})\b")
ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
KARMA_FAILED = re.compile(r"\([^()]*\) (?P<name>\S.*) FAILED$")
DJANGO_FAILED = re.compile(r"\b(?:FAIL|ERROR): (?P<name>\w+) \((?P<dotted>[\w.]+)\)")
PYTEST_FAILED = re.compile(r"\b(?:FAILED|ERROR) (?P<path>[\w./-]+\.py)::(?P<name>\S+)")
DESCRIBE = re.compile(r"""^[fx]?describe\(\s*(['"`])(.+?)\1""", re.MULTILINE)
TEST_FILE = re.compile(
    r"\.spec\.[jt]sx?$|(^|/)test_[^/]*\.py$|_test\.py$|(^|/)tests\.py$"
)


@dataclass(frozen=True)
class Review:
    login: str
    state: str  # APPROVED | CHANGES_REQUESTED | COMMENTED (latest review per login)


@dataclass(frozen=True)
class PullRequest:
    repo: str
    number: int
    title: str
    state: str  # OPEN | MERGED | CLOSED
    draft: bool
    head_sha: str
    ci: str  # SUCCESS | FAILURE | PENDING | NONE
    unresolved_threads: int
    reviews: tuple[Review, ...]
    requested: tuple[str, ...]
    ticket: str | None
    branch: str = ""
    base: str = ""
    merged_at: str | None = None


@dataclass(frozen=True)
class Run:
    """One workflow run on a base branch. `conclusion` is GitHub's, and empty while it runs."""

    workflow: str
    url: str
    conclusion: str
    created_at: str
    id: int = 0
    attempt: int = 1


@dataclass(frozen=True)
class Failure:
    """One failing test from a job log. `path` is empty when the log names no file."""

    name: str
    path: str


@dataclass(frozen=True)
class Ci:
    """Where base-red reads from. `changes` maps each file a PR changed to its text (tests only)."""

    merged: Callable[[list[str], datetime], list[PullRequest]]
    runs: Callable[[str, str, datetime], list[Run]]
    failures: Callable[[str, Run], list[Failure]]
    changes: Callable[[PullRequest], dict[str, str]]


@dataclass(frozen=True)
class Need:
    key: str
    kind: Kind
    text: str
    first_seen: str


def iso(t: datetime) -> str:
    return t.astimezone(UTC).isoformat(timespec="seconds")


def ref_of(pr: PullRequest) -> str:
    return f"{pr.repo.split('/')[-1]}#{pr.number}"


def need(pr: PullRequest, kind: Kind, text: str, who: str = "") -> Need:
    key = f"{pr.repo}#{pr.number}:{kind}" + (f":{who}" if who else "")
    return Need(key, kind, f"{ref_of(pr)}: {text}", "")


# Review bots (Qodo and friends) comment on every PR; their threads still count as open threads.
BOT = re.compile(r"bot\b|\[bot\]|qodo|coderabbit|copilot", re.IGNORECASE)


def pr_needs(pr: PullRequest, polished: Callable[[str], bool]) -> list[Need]:
    """Needs from one PR's own state. first_seen is left empty; refresh() fills it."""
    if pr.state != "OPEN":
        return []
    found = []
    if pr.ci == "FAILURE":
        found.append(need(pr, "ci-red", "CI is red"))
    if pr.draft:
        return found
    states = {r.login: r.state for r in pr.reviews}
    for login, state in states.items():
        if state == "CHANGES_REQUESTED":
            found.append(
                need(pr, "changes-requested", f"{login} requested changes", login)
            )
        elif state == "COMMENTED" and not BOT.search(login):
            found.append(
                need(
                    pr,
                    "commented-no-approval",
                    f"{login} commented without approving",
                    login,
                )
            )
    if not pr.requested and not pr.reviews:
        found.append(need(pr, "nobody-asked", "ready, but nobody was asked to review"))
    if pr.unresolved_threads:
        found.append(
            need(
                pr, "threads-open", f"{pr.unresolved_threads} unresolved review threads"
            )
        )
    if not polished(pr.head_sha):
        found.append(
            need(pr, "not-polished", "ready without a /polish record for its head")
        )
    approved = (
        "APPROVED" in states.values() and "CHANGES_REQUESTED" not in states.values()
    )
    if approved and pr.ci == "SUCCESS" and not pr.unresolved_threads:
        found.append(
            need(pr, "ready-to-merge", "approved and green, waiting on you to merge")
        )
    return found


def card_drift(pr: PullRequest, card_status: str | None) -> Need | None:
    """A need when the card sits earlier in CARD_ORDER than the PR's state implies."""
    if not pr.ticket or not card_status:
        return None
    target, said = {
        ("MERGED", False): ("QA", "merged"),
        ("MERGED", True): ("QA", "merged"),
        ("OPEN", True): ("In Progress", "a draft"),
        ("OPEN", False): ("In review", "ready"),
    }.get((pr.state, pr.draft), (None, ""))
    order = [s.lower() for s in CARD_ORDER]
    if target is None or card_status.lower() not in order:
        return None
    if order.index(card_status.lower()) >= order.index(target.lower()):
        return None
    return need(
        pr,
        "card-drift",
        f"{pr.ticket} is in {card_status} but the PR is {said}: move it to {target}",
    )


def module_path(dotted: str, test: str) -> str:
    """tests.unit.test_x.TestX.test_y -> tests/unit/test_x.py; empty when the id names no module."""
    module = [p for p in dotted.split(".") if p and not p[0].isupper() and p != test]
    return "/".join(module) + ".py" if module else ""


def read_failure(line: str) -> Failure | None:
    if hit := PYTEST_FAILED.search(line):
        return Failure(hit["name"], hit["path"])
    if hit := DJANGO_FAILED.search(line):
        return Failure(hit["name"], module_path(hit["dotted"], hit["name"]))
    if hit := KARMA_FAILED.search(line):
        return Failure(hit["name"], "")
    return None


def failing_tests(log: str) -> list[Failure]:
    """The tests a job log reports as failed: Karma specs, Django or unittest tests, pytest ids."""
    lines = ANSI.sub("", log).splitlines()
    return list(dict.fromkeys(f for line in lines if (f := read_failure(line))))


def holds(failure: Failure, path: str, text: str) -> bool:
    """Whether the failing test lives in this file.

    A Karma spec name has no path: it starts with the name of a top-level describe() of its file.
    """
    if failure.path:
        return path == failure.path or path.endswith("/" + failure.path)
    suites = [name for _, name in DESCRIBE.findall(text)]
    return any(failure.name.startswith(suite + " ") for suite in suites)


def at(stamp: str) -> datetime:
    return datetime.fromisoformat(stamp)


def held_by(failures: list[Failure], changes: dict[str, str]) -> dict[Failure, str]:
    return {
        failure: path
        for failure in failures
        for path, text in changes.items()
        if holds(failure, path, text)
    }


def run_key(repo: str, run: Run) -> str:
    return f"{repo}:base-red:{run.id}"


def base_red(
    run: Run, failures: list[Failure], changed: dict[PullRequest, dict[str, str]]
) -> Need | None:
    """A need naming every PR that changed a file the run's failing tests are in."""
    ours: dict[Failure, str] = {}
    blamed = []
    for pr, changes in changed.items():
        if hits := held_by(failures, changes):
            ours |= hits
            blamed.append(pr)
    if not blamed:
        return None
    files = ", ".join(sorted({Path(path).name for path in ours.values()}))
    numbers = ", ".join(f"#{n}" for n in sorted(pr.number for pr in blamed))
    repo, base = blamed[0].repo, blamed[0].base
    return Need(
        run_key(repo, run),
        "base-red",
        f"{repo.split('/')[-1]} {base} failed on tests we changed: {run.workflow} "
        f"{run.url} ({len(ours)} failing in {files}; changed by {numbers})",
        "",
    )


def suspect(run: Run) -> bool:
    """A finished run that failed, or that someone had to run again."""
    return run.conclusion in ("failure", "timed_out") or (
        run.attempt > 1 and run.conclusion != ""
    )


@dataclass
class BaseRed:
    """`verdicts` is <store>/base-red.json: a need or None per run attempt, so a log is read once."""

    ci: Ci
    verdicts: dict[str, dict | None]
    before: dict[str, dict]
    stale: list[str]

    def held(self, repos: list[str]) -> list[dict]:
        prefixes = tuple(f"{repo}:base-red:" for repo in repos)
        return [n for key, n in self.before.items() if key.startswith(prefixes)]

    def judge(self, repo: str, run: Run, prs: list[PullRequest]) -> dict | None:
        key = f"{run_key(repo, run)}:{run.attempt}"
        if key not in self.verdicts:
            failures = self.ci.failures(repo, run)
            changed = {pr: self.ci.changes(pr) for pr in prs} if failures else {}
            hit = base_red(run, failures, changed)
            self.verdicts[key] = asdict(hit) if hit else None
        return self.verdicts[key]

    def run_need(self, repo: str, run: Run, prs: list[PullRequest]) -> dict | None:
        kept = self.before.get(run_key(repo, run))
        if run.attempt > 1 and run.conclusion == "":
            return kept
        if not suspect(run):
            return None
        try:
            return self.judge(repo, run, prs)
        except Exception as error:  # noqa: BLE001 - a failed source keeps its last state
            self.stale.append(f"CI run {run.url}: {error}")
            return kept

    def on(self, landed: list[PullRequest], since: datetime) -> list[dict]:
        repo, base = landed[0].repo, landed[0].base
        try:
            runs = self.ci.runs(repo, base, since)
        except Exception as error:  # noqa: BLE001 - a failed source keeps its last state
            self.stale.append(f"CI on {repo} {base}: {error}")
            return self.held([repo])
        found = []
        for run in runs:
            started = at(run.created_at)
            earlier = [pr for pr in landed if at(pr.merged_at) <= started]
            found.append(self.run_need(repo, run, earlier))
        return [n for n in found if n]


def by_base(prs: list[PullRequest]) -> list[list[PullRequest]]:
    groups: dict[tuple[str, str], list[PullRequest]] = {}
    for pr in prs:
        if pr.merged_at and pr.base:
            groups.setdefault((pr.repo, pr.base), []).append(pr)
    return list(groups.values())


def base_red_needs(
    store: Path,
    repos: list[str],
    ci: Ci | None,
    now: datetime,
    days: int,
    before: dict[str, dict],
    stale: list[str],
) -> list[Need]:
    """Base branch runs of the last `days` days, blamed on our merges of the last BLAME_DAYS."""
    if ci is None or not repos:
        return []
    path = store / "base-red.json"
    try:
        verdicts = json.loads(path.read_text())
    except (OSError, ValueError):
        verdicts = {}
    state = BaseRed(replace(ci, changes=cache(ci.changes)), verdicts, before, stale)
    try:
        merged = ci.merged(repos, now - timedelta(days=BLAME_DAYS))
    except Exception as error:  # noqa: BLE001 - a failed source keeps its last state
        stale.append(f"GitHub merged PRs: {error}")
        return [Need(**n) for n in state.held(repos)]
    found: list[dict] = []
    for landed in by_base(merged):
        found += state.on(landed, now - timedelta(days=days))
    path.write_text(json.dumps(verdicts, indent=1) + "\n")
    return [Need(**n) for n in found]


# Plain TSV, no quoting: orch log (log.sh) appends to the same files with printf.
def read_tsv(path: Path) -> list[dict[str, str]]:
    if not path.exists():
        return []
    header, *lines = path.read_text().splitlines() or [""]
    fields = header.split("\t")
    return [
        dict(zip(fields, line.split("\t") + [""] * len(fields), strict=False))
        for line in lines
        if line
    ]


def tsv_line(fields: list[str], row: dict[str, str]) -> str:
    return "\t".join(flat(row.get(k, "")) for k in fields) + "\n"


def write_tsv(path: Path, fields: list[str], rows: list[dict[str, str]]) -> None:
    path.write_text(
        "\t".join(fields) + "\n" + "".join(tsv_line(fields, r) for r in rows)
    )


def append_tsv(path: Path, fields: list[str], row: dict[str, str]) -> None:
    with path.open("a") as handle:
        if handle.tell() == 0:
            handle.write("\t".join(fields) + "\n")
        handle.write(tsv_line(fields, row))


def flat(text: str) -> str:
    return " ".join(text.split())


def now_iso() -> str:
    return iso(datetime.now(UTC))


def ask(store: Path, ask_id: str, question: str, options: dict[str, str]) -> None:
    rows = [
        r for r in read_tsv(store / "asks.tsv") if r["id"] != ask_id or r["answered_ts"]
    ]
    rows.append(
        {
            "id": ask_id,
            "ts": now_iso(),
            "question": flat(question),
            "options": json.dumps(options),
        }
    )
    write_tsv(store / "asks.tsv", ASKS, rows)


def answer(store: Path, ask_id: str, words: str) -> None:
    rows = read_tsv(store / "asks.tsv")
    hit = [r for r in rows if r["id"] == ask_id and not r["answered_ts"]]
    if not hit:
        raise SystemExit(f"no open ask {ask_id}")
    hit[-1].update(answered_ts=now_iso(), answer=flat(words))
    write_tsv(store / "asks.tsv", ASKS, rows)
    append_tsv(
        store / "decisions.tsv",
        DECISIONS,
        {
            "ts": now_iso(),
            "phase": "decision",
            "decision": hit[-1]["question"],
            "why": flat(words),
            "evidence": "user",
            "result": ask_id,
        },
    )


def todo_add(store: Path, what: str, source: str | None = None) -> str:
    rows = read_tsv(store / "todos.tsv")
    todo_id = f"t{len(rows) + 1}"
    rows.append(
        {"id": todo_id, "ts": now_iso(), "from": source or "", "what": flat(what)}
    )
    write_tsv(store / "todos.tsv", TODOS, rows)
    return todo_id


def todo_done(store: Path, todo_id: str, how: str) -> None:
    rows = read_tsv(store / "todos.tsv")
    hit = [r for r in rows if r["id"] == todo_id and not r["done_ts"]]
    if not hit:
        raise SystemExit(f"no open todo {todo_id}")
    hit[0].update(done_ts=now_iso(), how=flat(how))
    write_tsv(store / "todos.tsv", TODOS, rows)


def open_todos(store: Path) -> list[dict[str, str]]:
    return [r for r in read_tsv(store / "todos.tsv") if not r["done_ts"]]


def brief_sections(text: str) -> dict[str, str]:
    """A brief's text by field; a field runs until the next line that starts with a field name."""
    sections: dict[str, str] = {}
    field = ""
    for line in text.splitlines():
        if start := BRIEF_FIELD.match(line):
            field = start.group(1)
        if field:
            sections[field] = sections.get(field, "") + line + "\n"
    return sections


def local_needs(store: Path) -> list[Need]:
    found = [
        Need(f"ask:{r['id']}", "ask-open", f"question for you: {r['question']}", "")
        for r in read_tsv(store / "asks.tsv")
        if not r["answered_ts"]
    ]
    for r in open_todos(store):
        who = f" (asked by {r['from']})" if r["from"] else ""
        found.append(
            Need(
                f"todo:{r['id']}", "todo-open", f"todo {r['id']}: {r['what']}{who}", ""
            )
        )
    return found


def refresh(
    store: Path,
    fetch_prs: Callable[[list[str]], list[PullRequest]],
    fetch_card: Callable[[str], str | None],
    polished: Callable[[str], bool],
    now: datetime,
    ci: Ci | None = None,
    base_days: int = BASE_RED_DAYS,
) -> dict:
    """Rewrite <store>/needs.json; see the module docstring for what a need is."""
    path = store / "needs.json"
    previous = json.loads(path.read_text()) if path.exists() else {"needs": []}
    before = {n["key"]: n for n in previous["needs"]}
    found = local_needs(store)
    stale = []
    repos = (
        [r.strip() for r in (store / "repos").read_text().splitlines() if r.strip()]
        if (store / "repos").exists()
        else []
    )
    try:
        prs = fetch_prs(repos) if repos else []
    except Exception as error:  # noqa: BLE001 - a failed source keeps its last state
        stale.append(f"GitHub: {error}")
        found += [Need(**n) for n in previous["needs"] if n["kind"] not in LOCAL_KINDS]
        prs = []
    # A ticket's card follows its least advanced PR: draft, then ready, then merged.
    stage = {
        ("OPEN", True): 0,
        ("OPEN", False): 1,
        ("MERGED", True): 2,
        ("MERGED", False): 2,
    }
    laggard: dict[str, PullRequest] = {}
    for pr in prs:
        found += pr_needs(pr, polished)
        rank = stage.get((pr.state, pr.draft))
        if pr.ticket and rank is not None:
            held = laggard.get(pr.ticket)
            if held is None or rank < stage[(held.state, held.draft)]:
                laggard[pr.ticket] = pr
    for pr in laggard.values():
        try:
            drift = card_drift(pr, fetch_card(pr.ticket or ""))
        except Exception as error:  # noqa: BLE001 - same, per ticket
            stale.append(f"Jira {pr.ticket}: {error}")
            drift = (
                Need(**before[k])
                if (k := f"{pr.repo}#{pr.number}:card-drift") in before
                else None
            )
        if drift:
            found.append(drift)
    found += base_red_needs(store, repos, ci, now, base_days, before, stale)
    found += [
        Need(
            f"stale:{i}",
            "source-stale",
            f"could not check {s}; showing the last known state",
            "",
        )
        for i, s in enumerate(stale)
    ]
    unique = {n.key: n for n in found}
    dated = [
        replace(n, first_seen=before.get(k, {}).get("first_seen") or iso(now))
        for k, n in unique.items()
    ]
    dated.sort(key=lambda n: (n.first_seen, n.key))
    out = {
        "program": store.name,
        "updated": iso(now),
        "stale": bool(stale),
        "needs": [asdict(n) for n in dated],
        "decisions": read_tsv(store / "decisions.tsv")[-3:],
    }
    path.write_text(json.dumps(out, indent=1) + "\n")
    return out


# Real sources, used only by the CLI.

QUERY = """query($q: String!, $endCursor: String) { search(query: $q, type: ISSUE, first: 50, after: $endCursor) {
  pageInfo { hasNextPage endCursor } nodes { ... on PullRequest {
  number title isDraft state headRefName headRefOid baseRefName mergedAt
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
  reviewThreads(first: 100) { nodes { isResolved } }
  latestReviews(first: 20) { nodes { author { login } state } }
  reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } ... on Team { slug } } } }
} } } }"""
TICKET = re.compile(r"[A-Z][A-Z0-9]+-\d+")
CI = {
    "SUCCESS": "SUCCESS",
    "FAILURE": "FAILURE",
    "ERROR": "FAILURE",
    "PENDING": "PENDING",
    "EXPECTED": "PENDING",
}


def ticket_of(branch: str, title: str) -> str | None:
    """The title's ticket key, else one that starts the branch name (not bump-django-5)."""
    found = TICKET.search(title) or TICKET.match(branch.upper())
    return found.group(0) if found else None


def search_prs(q: str) -> list[dict]:
    raw = subprocess.run(
        ["gh", "api", "graphql", "--paginate", "--slurp"]
        + ["-F", f"q={q}", "-f", f"query={QUERY}"],
        capture_output=True,
        text=True,
        timeout=120,
        check=True,
    ).stdout
    return [n for page in json.loads(raw) for n in page["data"]["search"]["nodes"]]


def gh_prs(repos: list[str], merged_days: int = 7) -> list[PullRequest]:
    since = (datetime.now(UTC) - timedelta(days=merged_days)).date().isoformat()
    prs = []
    for repo in repos:
        for q in (
            f"repo:{repo} is:pr author:@me is:open",
            f"repo:{repo} is:pr author:@me is:merged merged:>={since}",
        ):
            for n in search_prs(q):
                if not n:
                    continue
                rollup = ((n["commits"]["nodes"] or [{}])[0].get("commit") or {}).get(
                    "statusCheckRollup"
                ) or {}
                reviewers = [
                    r["requestedReviewer"] or {} for r in n["reviewRequests"]["nodes"]
                ]
                prs.append(
                    PullRequest(
                        repo=repo,
                        number=n["number"],
                        title=n["title"],
                        state=n["state"],
                        draft=n["isDraft"],
                        head_sha=n["headRefOid"],
                        ci=CI.get(rollup.get("state") or "", "NONE"),
                        unresolved_threads=sum(
                            1
                            for t in n["reviewThreads"]["nodes"]
                            if not t["isResolved"]
                        ),
                        reviews=tuple(
                            Review((r["author"] or {}).get("login", "?"), r["state"])
                            for r in n["latestReviews"]["nodes"]
                            if r["state"]
                            in ("APPROVED", "CHANGES_REQUESTED", "COMMENTED")
                        ),
                        requested=tuple(
                            r.get("login") or r.get("slug") or "?" for r in reviewers
                        ),
                        ticket=ticket_of(n["headRefName"], n["title"]),
                        branch=n["headRefName"],
                        base=n["baseRefName"],
                        merged_at=n["mergedAt"],
                    )
                )
    return prs


def gh_merged(repos: list[str], since: datetime) -> list[PullRequest]:
    days = (datetime.now(UTC) - since).days + 1
    merged = [pr for pr in gh_prs(repos, days) if pr.state == "MERGED"]
    return [pr for pr in merged if pr.merged_at and at(pr.merged_at) >= since]


def gh(*args: str) -> str:
    return subprocess.run(
        ["gh", *args], capture_output=True, text=True, timeout=120, check=True
    ).stdout


def gh_runs(repo: str, base: str, since: datetime) -> list[Run]:
    """Push and schedule runs on the base branch; the other events are not about its commits."""
    fields = "{name, html_url, conclusion, created_at, id, run_attempt}"
    raw = "".join(
        gh(
            "api", "--paginate", "-X", "GET", f"repos/{repo}/actions/runs",
            "-f", f"branch={base}",
            "-f", f"event={event}",
            "-f", f"created=>={iso(since)}",
            "-F", "per_page=100",
            "--jq", f".workflow_runs[] | {fields}",
        )
        for event in ("push", "schedule")
    )  # fmt: skip
    return [
        Run(
            r["name"],
            r["html_url"],
            r["conclusion"] or "",
            r["created_at"],
            r["id"],
            r["run_attempt"],
        )
        for r in map(json.loads, raw.splitlines())
    ]


def gh_failures(repo: str, run: Run) -> list[Failure]:
    """Failing tests from the logs of the run's failed jobs, over every attempt."""
    jobs = gh(
        "api", "--paginate", "-X", "GET", f"repos/{repo}/actions/runs/{run.id}/jobs",
        "-f", "filter=all",
        "-F", "per_page=100",
        "--jq", '.jobs[] | select(.conclusion == "failure") | .id',
    )  # fmt: skip
    found: list[Failure] = []
    for job in jobs.split():
        try:
            log = gh(
                "api",
                "--allow-escape-sequences",
                f"repos/{repo}/actions/jobs/{job}/logs",
            )
        except subprocess.CalledProcessError as error:
            if (
                "HTTP 404" not in error.stderr
            ):  # a job that failed before it ran has no log
                raise
            continue
        found += failing_tests(log)
    return list(dict.fromkeys(found))


def gh_text(repo: str, path: str, ref: str) -> str:
    try:
        return gh(
            "api", "-H", "Accept: application/vnd.github.raw", "-X", "GET",
            f"repos/{repo}/contents/{path}", "-f", f"ref={ref}",
        )  # fmt: skip
    except subprocess.CalledProcessError as error:
        if "HTTP 404" not in error.stderr:
            raise
        return ""


def gh_changes(pr: PullRequest) -> dict[str, str]:
    """The files the PR changed, with the text (on its base branch) of the test files among them."""
    listed = gh(
        "api", "--paginate", f"repos/{pr.repo}/pulls/{pr.number}/files",
        "--jq", ".[].filename",
    )  # fmt: skip
    return {
        path: gh_text(pr.repo, path, pr.base) if TEST_FILE.search(path) else ""
        for path in listed.splitlines()
    }


def own_card_status(fields: dict, me: str) -> str | None:
    """The card's status, or None when someone else owns the card: moving it is theirs."""
    assignee = (fields.get("assignee") or {}).get("emailAddress") or ""
    if assignee.lower() != me.lower():
        return None
    return fields["status"]["name"]


def _acli(*args: str) -> str:
    return subprocess.run(
        ["acli", "jira", *args], capture_output=True, text=True, timeout=30, check=True
    ).stdout


_ME: list[str] = []


def jira_status(ticket: str) -> str | None:
    if not _ME:
        found = re.search(r"Email:\s*(\S+)", _acli("auth", "status"))
        _ME.append(found.group(1) if found else "")
    raw = _acli("workitem", "view", ticket, "--fields", "status,assignee", "--json")
    return own_card_status(json.loads(raw)["fields"], _ME[0])


def has_polish(sha: str) -> bool:
    return (stamp_dir() / sha).is_file()


def active_stores() -> list[Path]:
    """Programs a lead points at that changed in the last 3 days, plus any with an open ask or todo."""
    pointed = {
        Path(p.read_text().strip())
        for p in ROOT.glob(".current-*")
        if p.read_text().strip()
    }
    stores = [
        d for d in ROOT.iterdir() if d.is_dir() and not d.name.startswith(("_", "."))
    ]
    cutoff = datetime.now(UTC).timestamp() - 3 * 86400

    def recent(
        d: Path,
    ) -> bool:  # needs.json is ours: its own writes must not keep a store active
        return any(
            f.stat().st_mtime > cutoff for f in d.iterdir() if f.name != "needs.json"
        )

    return [d for d in stores if (d in pointed and recent(d)) or local_needs(d)]


def refresh_live(store: Path, days: int) -> dict:
    return refresh(
        store,
        gh_prs,
        jira_status,
        has_polish,
        datetime.now(UTC),
        ci=Ci(gh_merged, gh_runs, gh_failures, gh_changes),
        base_days=days,
    )


def show(store: Path) -> None:
    path = store / "needs.json"
    if not path.exists():
        print("no needs.json yet: run 'orch needs refresh'")
        return
    data = json.loads(path.read_text())
    print(
        f"{data['program']}: {len(data['needs'])} need you (updated {data['updated']})"
    )
    for n in data["needs"]:
        print(f"  {n['first_seen'][:16]}  {n['text']}")
    for d in data["decisions"]:
        print(f"  decided: {d['decision']} -> {d['why']}")


def main() -> None:
    parser = argparse.ArgumentParser(
        description="What needs the user in an orchestration program"
    )
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument(
        "--store",
        type=Path,
        default=Path(os.environ["ORCH_STORE"])
        if os.environ.get("ORCH_STORE")
        else None,
    )
    sub = parser.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("ask", parents=[common])
    a.add_argument("id")
    a.add_argument("question")
    a.add_argument("options", nargs="*")
    b = sub.add_parser("answer", parents=[common])
    b.add_argument("id")
    b.add_argument("words")
    t = sub.add_parser("todo", parents=[common])
    t.add_argument("action", choices=["add", "done", "list"])
    t.add_argument("args", nargs="*")
    t.add_argument("--from", dest="source")
    sub.add_parser("open-todos", parents=[common])
    r = sub.add_parser("refresh", parents=[common])
    r.add_argument("--all", action="store_true")
    r.add_argument(
        "--days",
        type=int,
        default=BASE_RED_DAYS,
        help="judge the base branch's failed runs of this many days",
    )
    sub.add_parser("show", parents=[common])
    rp = sub.add_parser("repos", parents=[common])
    rp.add_argument("action", choices=["add", "list"])
    rp.add_argument("names", nargs="*")
    args = parser.parse_args()

    if args.cmd == "refresh" and args.all:
        for store in active_stores():
            data = refresh_live(store, args.days)
            print(
                f"{store.name}: {len(data['needs'])} needs{' (stale)' if data['stale'] else ''}"
            )
        return
    store = args.store
    if store is None:
        raise SystemExit("no program: set ORCH_STORE or pass --store")
    if args.cmd == "ask":
        ask(store, args.id, args.question, dict(o.split("=", 1) for o in args.options))
        print(f"asked {args.id}: {args.question}")
    elif args.cmd == "answer":
        answer(store, args.id, args.words)
    elif args.cmd == "todo" and args.action == "add":
        print(todo_add(store, " ".join(args.args), args.source))
    elif args.cmd == "todo" and args.action == "done":
        todo_done(store, args.args[0], " ".join(args.args[1:]))
    elif args.cmd in ("todo", "open-todos"):
        rows = open_todos(store)
        for row in rows:
            print(
                f"{row['id']}  {row['what']}"
                + (f"  (from {row['from']})" if row["from"] else "")
            )
        if args.cmd == "open-todos" and rows:
            sys.exit(1)
    elif args.cmd == "refresh":
        data = refresh_live(store, args.days)
        print(
            f"{store.name}: {len(data['needs'])} needs{' (stale)' if data['stale'] else ''}"
        )
    elif args.cmd == "show":
        show(store)
    elif args.cmd == "repos":
        path = store / "repos"
        known = path.read_text().split() if path.exists() else []
        known += [n for n in args.names if n not in known]
        if args.action == "add":
            path.write_text("".join(f"{n}\n" for n in known))
        print("\n".join(known))


if __name__ == "__main__":
    main()
