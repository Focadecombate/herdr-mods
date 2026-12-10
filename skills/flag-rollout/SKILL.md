---
name: flag-rollout
description: >-
  Rolls a feature flag out step by step (named targets or a percentage) while watching the
  logs, with a saved rollback for every step. Runs as a herdr worker (claude-rollout
  template) or in a session. Also defines what flagged code needs so a rollout can verify
  it. Use for 'roll out [flag]', 'ramp the flag', 'enable it for these users', 'go to
  50%', 'which flags are ready to roll out', 'make this feature verifiable', or when a
  brief builds a feature behind a flag. Needs a project profile; see step 1.
---

# Flag rollout

Move one flag from its current targeting to the goal the user names, one step at a time:
change the flag, watch the logs, then advance, hold or roll back. Every change is
reversible because the definition before it is saved first.

Project facts (flag provider projects, log tool and fields, targeting property, deploy
check, where flag keys live in code) belong in a profile, never in this file. Code-side
rules for flagged features are in `references/verifiable-features.md`.

## 0. Inputs and autonomy

From the brief or the user, before any write:

- **Flag key** and **goal**: a list of target ids (companies, users) or a percentage.
  Steps: the user's list, or the plan you propose in step 3.
- **Autonomy**, chosen by the user for this run. Never pick it yourself:
  - `step` (default): every flag change waits for the user's yes, relayed by the lead.
  - `auto`: the user approves the whole plan once. Advance when a step's checks pass;
    roll back to the previous step on a stop signal, then report and wait.
- **Soak per step** (default 30 min) and the **stop signals** (step 3).

In both modes: change only this flag, only in the profile's production project unless
the brief says otherwise. Never create, delete, archive or rename a flag, never edit
another flag, never go past the goal.

## 1. Load the project profile

`profiles/<project>.md` next to this skill (`TEMPLATE.md` lists the fields). No profile:
work out the facts from the repo and the tools, state each one with its source, and
offer to save them as a profile at the end.

## 2. Preflight (read-only)

1. **Flag**: read the definition in the production project (PostHog:
   `references/posthog.md`; another provider: its API or MCP, per the profile).
   Record id, version, active, every condition and its rollout percentage.
2. **Code**: find where the key is read (backend and frontend). List the gated paths.
3. **Deployed**: prove the commit that reads the flag is live in production, with the
   profile's deploy check. Not deployed: stop. A flag on code that is not live verifies
   nothing.
4. **Rollout notes**: read the ai-memory page `rollout/<flag-key>.md` in the project. It
   names the log events, the log query, success and stop signals and the data the
   feature needs. Missing: derive them from the diff (`logger.` lines, events), report the
   gap, and write the page at the end.
5. **Signals exist**: run the query for the targets already on. If the flagged path never
   logs, say the rollout cannot be verified from logs and ask how to proceed.

## 3. Plan

One row per step: targets or percentage, soak, the query, the baseline window, pass
criteria, stop signals. Defaults when the notes give none:

- Pass: the feature's own events appear for the new targets (exposure), and errors on the
  gated paths stay at or under the baseline rate.
- Stop: a new error signature on a gated path; error rate on those paths over 2x
  baseline; a stop signal from the notes; anyone else changing the flag (version moved).

Percentage ladder when the user gives only a goal: internal or test targets, a few named
targets, 10%, 50%, 100%. Show the plan; in `auto`, the approval of this plan is the only
approval the run gets.

## 4. Step loop

For each step:

1. **Baseline**: run the query over the window before the change.
2. **Save**: write the current definition (id, version, filters) to the rollout log
   (`.agent-tasks/rollout-<flag-key>/log.tsv`, one row per change). That row is the
   rollback.
3. **Approve**: `step` mode, send the lead the step, the evidence so far and the exact
   change, then wait for the relayed yes. `auto` mode, go on.
4. **Apply**: confirm the active project id is production, then write the new filters with
   every existing condition kept. Read the definition back; it must match.
5. **Soak**: wait the soak time (`sleep` in chunks under the shell timeout), checking the
   query every 10 minutes. A stop signal ends the soak early.
6. **Decide**: pass, advance; stop signal, roll back (`auto`) or ask (`step`); no
   exposure events, hold and report: absence of signal is not a pass.
7. **Record**: log row (step, time, version before and after, query, counts, decision).

**Rollback**: write the saved filters from the log back, read back, confirm the gated
errors drop. Then report and wait, in both modes.

## 5. Close

At the goal, after its soak:

- Update `rollout/<flag-key>.md` in ai-memory: the history table, final state, anything
  the notes lacked.
- Drafts only (never sent): a short announcement, and a cleanup ticket to remove the flag
  and its dead branch from the code.
- Report: steps with counts and decisions, current definition and version, log path.

## As a herdr worker

The `claude-rollout` template runs this skill. The brief carries flag, goal, autonomy,
soak and step list. Report to the lead at each step in `step` mode, at each rollback, and
at the end; nothing else in between.
