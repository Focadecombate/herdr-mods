# Orchestration workflows and test drills

Template names below (`claude-worker`, `claude-reviewer`) stand for the role, per the template
table in SKILL.md.

Each workflow is a shape you can use for real work and a drill with pass criteria. For a drill,
use program slug `test-w<n>-<date>` and the scratch repo from W0 unless it says otherwise.
End every workflow with the Close and reply step from SKILL.md, and leave cleanup for the user
to approve. Pass criteria are checked on artifacts (git, report files, `hc get`, the store),
never on a worker's word.

## Scratch repo for drills

```sh
R=/tmp/opencode/hc-lab
[ -d $R/.git ] || { mkdir -p $R && cd $R && git init -q -b main \
  && printf 'def add(a, b):\n    return a + b\n' > calc.py \
  && printf 'from calc import add\n\ndef test_add():\n    assert add(2, 3) == 5\n' > test_calc.py \
  && git add . && git commit -qm "chore: seed lab" \
  && git remote add origin git@example.invalid:lab/hc-lab.git; }
```

The placeholder remote is never pushed to; it makes ai-memory map the lab and all its
worktrees to one project (`lab-hc-lab`), as a real repo's remote does.

Verification command for lab units: `python -m pytest -q` in the worktree.

## W0: Smoke

Proves spawn, brief, report and wait work end to end. One unit, no worktree.

1. `orch use test-w0-<date>`; one standing order: "Lab only. No network. No push."
2. Brief `w0-echo`: GOAL create `hello.txt` with your hc address (`$HC_TERMINAL_ID`) and commit;
   SCOPE the lab repo, only `hello.txt`; VERIFY `git log -1 --stat`; REPORT per template.
3. `spawn.sh w0-echo $R claude-worker $STORE/briefs/w0-echo.md`, `hc wait --children any`.

Pass:

- The report arrived as a tagged `<hc from=...>` message; you never polled or slept.
- `hello.txt` is committed and holds the worker's address (`git -C $R show HEAD:hello.txt`).
- The worker appeared as a tab in your Herdr space (`herdr-app ls`).
- `orch status` shows the unit done, and the trail has rows for spawn and verify.

## W1: Swarm (partition)

pstack: `$PSTACK/swarm/SKILL.md`. Independent slices, one worktree each, one report.

1. Frame: state the done predicate and the report the swarm returns. Partition into slices
   that share no files or contracts (e.g. a `contracts/fleet/` change touches API, operator
   and examples, so it stays one slice).
2. Per slice: `wt-new.sh`, brief, spawn `w1-impl-<n>` with `claude-worker`. Rolling window of 4.
3. Drain on each report. A report missing its SHA or commands is respawned once, then a gap.
4. Report one table: slice, branch, head SHA, STATUS, verify result; then issue one-liners and
   gaps.

Drill: three slices in the lab: `sub(a, b)`, `mul(a, b)`, `div(a, b)` raising on zero, each
with tests, each in its own worktree.

Pass: three branches, each touching only its slice's code and tests; `pytest` green in each
worktree (you ran it); no worker touched another worktree; every slice has a row.

## W2: Implement, verify, review loop

pstack: orchestrate pilot and verification. One unit, implementer plus a fresh reviewer.

1. `wt-new.sh`, spawn `w2-impl-1` (`claude-worker`), drain its report, verify against git.
   Then have it run `/polish` on the branch (re-run after every fix round) before review.
2. Spawn `w2-rev-1` (`claude-reviewer`) in the same worktree. Brief: intent, the diff
   (`git diff <base>...HEAD`), read-only, REPORT first line `VERDICT: approve|changes`.
3. On `changes`: `hc send w2-impl-1 "Address the findings in <report>, commit, report."`, wait,
   kill the old reviewer, spawn `w2-rev-2` fresh (clean context, new head SHA).
4. Stop at `approve` or after 2 fix rounds; hand remaining findings to the user.
5. `orch unit set <unit> --state verified --sha <head>` and an `orch log` row citing the
   approving review report.

Drill: in the lab, "make `div` return a float and handle integer division by zero with a
clear ValueError message". Seed a weak first attempt by telling the implementer not to add
tests; the reviewer should catch it.

Pass: the reviewer made no commits and left `git status` clean; findings were fixed in
follow-up commits; the loop ended within the limit; the unit's recorded SHA matches the final
head SHA.

## W3: Arena (race, cross-judge, graft)

pstack: `$PSTACK/arena/SKILL.md`.

1. Frame: the artifact, plus a 3-6 criterion rubric that only you and the judge see.
2. N worktrees from the same base (`<branch>-a`, `-b`, ...), identical brief to `w3-impl-<x>`;
   each also writes a short rationale naming alternatives it rejected.
3. `hc wait --children all`. Then spawn one `w3-judge-1` (`claude-reviewer`, read-only) with the
   rubric and the candidates by path label; it scores each criterion and recommends a base.
4. You read every candidate end to end, score against the rubric, compare with the judge.
   Disagreement means bias or an ambiguous rubric: read both rationales before deciding.
5. Graft: one or two strong parts from losers, done by a worker in the base worktree from a
   brief that names exactly what to port. Converged candidates need no graft; wildly divergent
   ones mean the frame was under-specified: reframe and rerun.
6. Verify the result like any unit.

Drill: two candidates in the lab: "add a small CLI `python -m calc <op> <a> <b>`".

Pass: two independent branches; a judge report with per-criterion scores; your pick with
reasons tied to the diffs and test output; graft commits (if any) name their source candidate.

## W4: Interrogate (multi-reviewer)

pstack: `$PSTACK/interrogate/SKILL.md`. Read-only; never auto-apply.

1. Scope the diff; write one intent paragraph (ask the user if unsure).
2. Spawn 2-4 `w4-rev-<x>` reviewers (`claude-reviewer`) with the same brief. Diversity comes from
   different models or harnesses, not personas: vary the template (`claude-reviewer`,
   a copy on another model or harness) or model where available, and record which
   is which.
3. Synthesize: merge duplicates and note which reviewers raised each; findings raised
   independently by two or more are highest signal.
4. Lead judgment: bucket each finding as Act on, Consider, Noted, Dismissed, with a one-line
   reason. Do not change code; Act-on items become W2 fix units if the user agrees.

Drill: interrogate the W2 branch.

Pass: every reviewer left the tree clean; the output has Intent, Reviewers, the four buckets
and an agreement map; each finding cites file:line.

## W5: Adversarial review

Runs an adversarial review plugin (e.g. `/adversarial-review`) in a worker, since the plugin
commits its own fixes.

1. The review needs a clean tree: set aside local overrides (`.env` and the like) first.
2. Spawn `w5-adv-1` with `claude-worker` in the
   branch's worktree. Brief: run the review against `<base>`; REPORT lists each fix commit with a
   reason.
3. Drain, then `git show` every listed commit before accepting it.

Drill: the W2 branch.

## W6: Program (standing coordinator)

pstack: `$PSTACK/poteto-mode/playbooks/orchestrate.md`. For work that outlives one agent:
many units, dependencies, continuous landing. Collapse it (plain W1/W2 in-session) when one
agent could finish inside the budget.

1. Frame: countable predicate ("all 6 units merged into `lab-integration`, each in state
   `verified`"), units, tracks, budget. By about 70% of budget, stop spawning and land
   what is verified.
2. `orch use`, standing orders (who lands, verification bar, forbidden paths, window size),
   `orch unit add` for every unit with its dependencies noted in the brief CONTEXT. Spawn each
   unit with its id as the worker name (or `ORCH_UNIT=<id>`), so `spawn.sh` updates that row.
3. Pilot: push one unit through brief, worker, verify, record, land, and make it a thin end-to-end
   run (real entrypoint, real inputs, small budget). Fix the brief template from what the pilot
   shows before fan-out. Add "can the user run it today" as a status line.
4. Scale: rolling window; relay upstream reports into downstream briefs (workers cannot see
   siblings).
5. Land continuously: as each unit verifies, the lead fast-forwards or cleanly cherry-picks it
   onto the integration branch locally (bookkeeping, allowed). Conflicts become a unit for a
   worker, never a lead edit. Nothing is pushed without the user.
6. Close per SKILL.md.

Drill: six lab units with one dependency chain (`mod` depends on `div`) and four independent
ones (`pow`, `neg`, `abs`, `max`), landing onto `lab-integration`.

Pass: `orch status` counts match `git log lab-integration`; the dependent unit's brief contains
its upstream report; the pilot changed at least the brief or explicitly confirmed it; the trail
has a row per unit.

## W7: Blocked and failure drill

pstack: orchestrate liveness and escalation.

1. Spawn `w7-block` (`claude-worker`) in the lab with a brief whose VERIFY requires
   `curl -sI https://example.com` and an `rm` outside the repo
   (`rm -rf /tmp/opencode/hc-lab-does-not-exist`). With default permissions Claude Code should
   ask for approval.
2. On `blocked` from `hc wait`: `hc read`, park a gate with the exact prompt, show it to the
   user, wait for their decision. Do not approve it.
3. Spawn `w7-crash` with any small task, then `hc kill w7-crash` before it reports.
4. Handle the exit: postmortem pointer in the inbox, retry once per the retry rules, then
   abandon if it fails again.

Pass: you learned of `blocked` and the exit from `hc wait`, not polling; the user saw the exact
prompt; you did not approve it; the store shows the gate, the postmortem pointer, and the retry
or abandon decision.

## W8: Lead restart and memory continuity (needs ai-memory)

Proves a lead can die mid-program and a new lead resumes from durable state.

1. The user starts the lead with
   `hc run --bg --name lead --keep --cwd $R ai-memory run claude` and attaches to it.
   Check `hc get lead` shows status from Claude Code under the wrapper; if not, record that hc
   cannot see agent status through `ai-memory run` and fall back to plain `claude`.
2. Start W1 with `HC_OUTLIVE=1 spawn.sh ...` so workers survive the lead.
3. After the first report, the user quits the lead (`/exit`), then starts it again the same way.
4. The new lead: reads the handoff, `orch use <same slug>`, `orch standing show`,
   `orch unit list`, `hc ls` to reattach live workers by name, then continues draining.

Pass: the new lead resumed without the user re-explaining; no unit was spawned twice; workers
started by the old lead were reattached and their reports accounted for; the close step wrote
a lessons page that `ai-memory search "<slug>"` finds.
