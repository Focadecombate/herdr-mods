# Worker brief template

Adapted from pstack's orchestrate playbook. The brief is the product: a worker cannot ask you a
question, so a vague brief fails quietly. A field you cannot fill is a unit you have not scoped.
`spawn.sh` refuses a brief without GOAL, SCOPE, ACCEPTANCE, VERIFY and REPORT.

Write it to `$STORE/briefs/<unit>.md`. Size it to the unit: a one-command unit collapses to a
short paragraph per field.

```text
GOAL         One sentence: the outcome, executable by a stranger with no chat access.
SCOPE        Worktree: <absolute path>, branch <branch>. May write: <paths>. Must not write: <paths>.
CONTEXT      Pointers to files, docs, PRs, issues (FOC-nnn). Upstream reports pasted in full
             when this unit depends on them; workers cannot see siblings.
ACCEPTANCE   Checkable criteria, one per line.
VERIFY       Exact commands (the narrowest make/pytest/go test target), plus known gotchas.
             Type check, tests, lint and format each as its own short command: no chaining, no
             hidden parts, or the worker stalls on a permission prompt.
             Worktrees have no .env/.local: never copy or read them; run the repo's setup if needed.
             A unit that changes the API contract also runs the consumer's typecheck and reports the
             breaks, even where it may not edit.
TIMEBOX      Rough cap. On expiry, report partial findings and stop.
FORBIDDEN    No push, PR, merge, force-push, rebase of branches you do not own, `git worktree`,
             starting agents, or edits outside SCOPE. Plus unit-specific bans.
SUBAGENTS    Subagents the unit needs beyond the review and test skills the preamble allows, each
             with its model and job ("opus judge subagents, one per batch file, at most 4 at once").
             The user approves this list before the worker starts; the worker uses exactly these.
             Write "none" when the preamble's list covers the unit.
REPORT       Write to <$STORE/reports/<unit>.md>. First line: `STATUS: PASS|ISSUES|BLOCKED`.
             Then: branch, head SHA, what you actually ran and its output summary, deviations,
             open questions, suggested follow-ups. ISSUES lists every issue you can prove.
             Every number comes from a command run on files on disk, named next to it; never a
             sum of subagent hand-backs.
             Then one `hc send <lead> "<STATUS> <unit>: <one line>; report: <path>"`.
STANDING     <the orders in $STORE/preferences.md that apply to this unit's scope>
```

ACCEPTANCE (paid units): estimate cost from measured recent calls, reasoning tokens included, and
save each result as it lands so a cap stop keeps partial value.

Reviewer and judge briefs: SCOPE is read-only; REPORT's first line is `VERDICT: approve|changes`
for reviewers, or a rubric score table and recommended base for judges.

Babysit / PR watch brief: a unit that ends on PR state, not on a report. Use the fields above
with these changes:

```text
GOAL         Watch PR <owner/repo>#<N> until it is merged or closed, or approved with zero
             unresolved threads and pr_clean.py prints `clean`.
VERIFY       Start with `/loop /pr-comments <N>` verbatim. Also run `gh pr checks <N> --watch` and
             use the ci-debug skill for red CI.
UNATTENDED   What the watch may do alone (default: draft-only, judgment replies stay drafts;
             e.g. also push mechanical bot or CI fixes). Never post or resolve beyond this line.
STOP         Only on PR state: merged or closed, or approved + zero unresolved threads +
             `pr-comments/scripts/pr_clean.py <owner/repo> <N>` printing `clean` on the current
             head. "0 comments" before the bot reviewed the head is `bot pending`, not done.
REPORT       `hc send <lead> "STATUS ..."` on every tick, not once at the end: the line carries
             pr_clean.py output, head SHA, unresolved thread count and CI state. The report file
             is written at the stop.
```
