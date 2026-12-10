---
name: ci-debug
description: >
  Diagnoses failing CI on a PR or branch: fetches the failed run logs with
  gh, pinpoints the failing step and root cause, and proposes a
  fix. Use when the user says 'CI failed', 'why is CI red', 'the pipeline is
  failing', 'checks are failing', 'the build broke', 'test failed on [PR]', 'check on [check] failing', 'ci failed', 'ci is failing', 'some ci is failing', 'look into [actions job URL]', a pasted job URL, 'fix the [X] CI job', 'Ruff/mypy job failing', when a run goes red after
  your own push (use `gh pr checks --watch`, not a sleep loop), on a failed release run or a
  release failure alert, a run that failed and was rerun, or when a PR is blocked on CI. Do NOT use for purely local test or lint failures (test
  and lint skills) unless they mirror what CI reports.
argument-hint: '[PR number or branch], optional, defaults to the current branch'
---

# CI Debug

Find out why CI is red and what fixes it. Report the diagnosis first; only apply the fix when the user asks (or already asked to fix it).

## Steps

1. **Identify the target.** Argument PR number/branch, else the current branch's PR. Use `gh pr checks` and `gh run list`. If the user reports a failure without naming a PR and a stack is checked out, run `gh pr checks <n>` on every PR in the stack before diagnosing. Compare against `gh run list --branch main` for the same workflow to tell a regression from a flake already on main. Before calling anything flaky, run `git log origin/main --since=<failure window> -- .github/workflows`. A workflow changed that day (new environment, new trigger) changes what failures look like.
   To wait for a run to finish, use `gh pr checks --watch`, not a sleep loop.
2. **Get the evidence.** `gh run view <id> --log-failed` for the failing runs. Read only the failing jobs, not the whole log. For a pasted job URL, `gh api repos/<o>/<r>/actions/jobs/<id>` lists its steps and which one failed. `gh run view --log-failed` and job log endpoints return nothing until the whole run finishes. While it is in progress, reproduce the failing step locally from its `run:` line in `.github/workflows/*.yml`. On a rerun, `--log-failed` shows only the latest attempt: list the jobs of each attempt (`gh api repos/<o>/<r>/actions/runs/<id>/attempts/<n>/jobs`) and fetch an earlier job's log with `gh api repos/<o>/<r>/actions/jobs/<id>/logs | sed 's/\x1b\[[0-9;]*m//g'` (strips the ANSI codes).
3. **Classify the failure:**
   - **Test failure**: extract the failing test names and assertion output. Reproduce locally when cheap (`uv run pytest <test> -x` or the project equivalent) before blaming the code.
   - **Lint / format / type check**: usually mechanical; the fix is running the tool locally.
   - **Build / dependency**: lockfile drift, version conflicts, missing env.
   - **Infra / flake**: timeouts, runner errors, network. If the failure doesn't correlate with the diff, say so and suggest a re-run instead of a code change. Before calling a test flaky, show a table of the attempts on the same SHA (attempt, job, result) and check the failing assertion against known product gaps in open worker reports: a pass on rerun shows the failure is intermittent, not that its cause is timing.
4. **Correlate with the diff.** Check whether the failing area is touched by this branch (`git diff main...HEAD --stat`). Check main and a sibling PR for the same failure first. When a spec passes in CI and fails locally (or the reverse) and touches dates, rerun it with `TZ=UTC`, a negative-offset zone and a positive-offset zone before debugging further. A failure outside the diff points at a flake, a broken base branch, or a real interaction worth calling out explicitly.
5. **Report:** failing check → failing step → root cause, with the key log excerpt (a few lines, not a dump), then the proposed fix. If asked to fix: apply, run the relevant check locally, push only when the user says to.

## Constraints

- Never re-trigger CI, close, or merge anything without being asked.
- If several checks fail, diagnose the root one first. Cascades usually share a cause.
