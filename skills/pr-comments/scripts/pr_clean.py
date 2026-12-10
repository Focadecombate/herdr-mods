#!/usr/bin/env -S python3 -I
"""One-line verdict on whether a PR is clean on its current head. Read-only.

Usage: pr_clean.py <owner/repo> <N>
Env:   PR_CLEAN_BOTS           comma list of review bots that must have covered the head
                               (default qodo-code-review; the [bot] suffix is optional)
       PR_CLEAN_IGNORE_CHECKS  regex of check names to ignore (default none)
       PR_CLEAN_ABSENT_MIN     minutes after the head commit before a silent bot is
                               "absent" (default 15)
Output and exit code:
  threads:<n>        2  unresolved review threads
  checks:<names>     3  failed checks
  bot-pending:<bot>  4  bot has not covered the head, head commit under 15 min old
  bot-absent:<bot>   5  same, head commit 15 min old or more
  checks-pending     6  checks still running
  clean              0
A failed gh call prints gh's message on stderr and exits 1, never a verdict code.
A bot "covered the head" when one of its reviews has commit_id == head, or one of its
comments or reviews names the full head SHA (Qodo edits its one summary comment in place
and ends it with an HTML comment holding the SHA it reviewed).
"""

import json
import os
import re
import subprocess
import sys
from datetime import UTC, datetime

USAGE = "usage: pr_clean.py <owner/repo> <N>"
FAILED = {"FAILURE", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE", "ACTION_REQUIRED"}
PENDING_STATES = {"PENDING", "EXPECTED"}

THREADS_QUERY = """
  query($owner: String!, $name: String!, $num: Int!, $endCursor: String) {
    repository(owner: $owner, name: $name) { pullRequest(number: $num) {
      reviewThreads(first: 100, after: $endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes { isResolved }
      } } } }"""
THREADS_JQ = (
    "[.data.repository.pullRequest.reviewThreads.nodes[]"
    " | select(.isResolved | not)] | length"
)


class GhError(Exception):
    pass


def check_name(entry: dict) -> str:
    # jq's "//" treats null and false as absent, but keeps an empty string.
    name = entry.get("name")
    if name is None or name is False:
        name = entry.get("context")
    return name if isinstance(name, str) else ""


def not_ignored(checks: list[dict], ignore: str) -> list[dict]:
    if not ignore:
        return checks
    return [c for c in checks if not re.search(ignore, check_name(c))]


def is_failed(entry: dict) -> bool:
    return (entry.get("conclusion") or "") in FAILED or (
        entry.get("state") or ""
    ) in FAILED


def is_pending(entry: dict) -> bool:
    status = entry.get("status") or "COMPLETED"
    return status != "COMPLETED" or (entry.get("state") or "") in PENDING_STATES


def covers_item(item: dict, login: str, head: str) -> bool:
    if (item.get("user") or {}).get("login") != login:
        return False
    return item.get("commit_id") == head or head in (item.get("body") or "")


def covers_head(login: str, head: str, *sources: list[dict]) -> bool:
    return any(covers_item(item, login, head) for source in sources for item in source)


def bot_verdict(
    bots: str,
    head: str,
    reviews: list[dict],
    comments: list[dict],
    age_min: int,
    absent_min: int,
) -> tuple[str, int] | None:
    for entry in bots.split(","):
        if not entry:
            continue
        bot = entry.removesuffix("[bot]")
        if covers_head(bot + "[bot]", head, reviews, comments):
            continue
        if age_min >= absent_min:
            return f"bot-absent:{bot}", 5
        return f"bot-pending:{bot}", 4
    return None


def age_minutes(pr: dict, now: datetime) -> int:
    committed = datetime.fromisoformat(pr["commits"][-1]["committedDate"])
    # Truncate toward zero like shell arithmetic.
    return int((int(now.timestamp()) - int(committed.timestamp())) / 60)


def evaluate(
    threads: int,
    pr: dict,
    reviews: list[dict],
    comments: list[dict],
    now: datetime,
    bots: str,
    ignore: str,
    absent_min: int,
) -> tuple[str, int]:
    if threads > 0:
        return f"threads:{threads}", 2
    checks = not_ignored(pr.get("statusCheckRollup") or [], ignore)
    failed = sorted({check_name(c) for c in checks if is_failed(c)})
    if failed:
        return "checks:" + ",".join(failed), 3
    found = bot_verdict(
        bots, pr["headRefOid"], reviews, comments, age_minutes(pr, now), absent_min
    )
    if found:
        return found
    if any(is_pending(c) for c in checks):
        return "checks-pending", 6
    return "clean", 0


def gh(*args: str) -> str:
    proc = subprocess.run(["gh", *args], capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise GhError(proc.stderr.strip() or "gh failed")
    return proc.stdout


def fetch_unresolved_threads(repo: str, num: str) -> int:
    owner, _, name = repo.partition("/")
    out = gh(
        "api", "graphql", "--paginate",
        "-F", f"owner={owner}", "-F", f"name={name}", "-F", f"num={num}",
        "-f", f"query={THREADS_QUERY}", "--jq", THREADS_JQ,
    )  # fmt: skip
    return sum(int(line) for line in out.split())


def fetch_pr(repo: str, num: str) -> dict:
    out = gh(
        "pr", "view", num, "-R", repo, "--json", "headRefOid,statusCheckRollup,commits"
    )
    return json.loads(out)


def flatten_pages(pages: list[list[dict]]) -> list[dict]:
    return [item for page in pages for item in page]


def fetch_paginated(path: str) -> list[dict]:
    return flatten_pages(json.loads(gh("api", "--paginate", "--slurp", path)))


def utcnow() -> datetime:
    return datetime.now(UTC)


def main(argv: list[str]) -> int:
    if len(argv) < 2 or not argv[0] or not argv[1]:
        print(USAGE, file=sys.stderr)
        return 2
    repo, num = argv[0], argv[1]
    bots = os.environ.get("PR_CLEAN_BOTS") or "qodo-code-review"
    ignore = os.environ.get("PR_CLEAN_IGNORE_CHECKS", "")
    absent_min = int(os.environ.get("PR_CLEAN_ABSENT_MIN") or 15)
    try:
        threads = fetch_unresolved_threads(repo, num)
        if threads > 0:
            line, code = f"threads:{threads}", 2
        else:
            pr = fetch_pr(repo, num)
            reviews = fetch_paginated(f"repos/{repo}/pulls/{num}/reviews")
            comments = fetch_paginated(f"repos/{repo}/issues/{num}/comments")
            line, code = evaluate(
                0, pr, reviews, comments, utcnow(), bots, ignore, absent_min
            )
    except GhError as err:
        print(err, file=sys.stderr)
        return 1
    print(line)
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
