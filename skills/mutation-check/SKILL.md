---
name: mutation-check
description: >-
  Proves the tests pin each acceptance criterion: plants one bug per criterion with a runner that applies, tests, classifies and restores each plant, then triages what survived. Use after the tests for a change are green, for 'mutation check', 'plant bugs', 'do the tests catch it', 're-plant the survivors', or after a behavior change reopens the check. Not for mutation-testing tools (Stryker, mutmut) or for writing the tests themselves.
---

# Mutation check

Run it after every test is green. Each criterion gets at least one planted bug that
breaks it. A plant counts only when a test **fails on an assertion**: a compile error,
import error or crash in the runner proves nothing.

`scripts/mutate.py` does the apply, run, classify and restore steps. Do not hand-roll a
loop: past loops judged by exit code alone, and counted Angular build errors as caught.
The runner also moves each file's mtime forward, so Python never runs a stale `.pyc`
after a same-size plant.

## 1. Write the plants

Put the plants file in the scratchpad, never in the repo:

```json
{
  "runner": "django",
  "test": "<scoped test command, run from --root>",
  "check": "<optional compile or typecheck command>",
  "timeout": 900,
  "plants": [
    {"id": "C3 no-month empty state dropped", "criterion": "3",
     "file": "path/from/root.py", "old": "<exact text, once in the file>", "new": "<the bug>",
     "test": "<optional: narrower command for this plant>"}
  ]
}
```

| `runner` | Counts as caught | Not caught |
|---|---|---|
| `django` (unittest) | `FAIL: test_x (…)`, `ERROR: test_x (…)` | `ERROR: test_x (unittest.loader._FailedTest…)`, an import or syntax error |
| `pytest` | `FAILED path::test` | `ERROR path` (collection error) |
| `karma` | `Executed N of M (K FAILED)` | `[ERROR] TS6133`, `NG8113` (build errors) |
| `vitest` | `Tests  N failed` | unverified: check it on one build-error plant first |

The django, pytest and karma rows are checked against real output. For another runner,
set `"caught": "<regex for one failed test>"`. Check it on one real failing run and one
build-error plant before trusting it.

Good plants:

- Break what the criterion promises: drop a filter, swap a branch, return the old value,
  skip a guard. Do not just delete a line.
- Keep the plant compiling. In strict TypeScript, keep any variable the plant stops using
  referenced (`void masks;`). Otherwise the result is `invalid`, not caught.
- For "only when X" criteria, plant both directions: never and always.
- Scope `test` to the spec files that pin the change, so each run takes seconds.
- When tests use a shared resource, wrap the command: `agent-lock run <resource> --owner <you> --wait 900 -- <cmd>`.

## 2. Run

```bash
python3 "${CLAUDE_SKILL_DIR}/scripts/mutate.py" plants.json --root <dir> --json results.json
```

- A red baseline stops the run before anything is planted (exit 2).
- Nothing else may edit the tree while it runs. That includes your own edits and a test
  container that has these files mounted: wait for any other run to finish first.
- If a run is killed, the next start restores the file it left planted. The original is
  kept in `~/.local/state/mutation-check/`.
- Exit 0: every plant was caught and the tree is unchanged. Exit 1: some plant was not
  caught. Exit 3: it stopped instead of overwriting an edit, or the tree changed. Read the
  message and `git status` before doing anything else.

## 3. Triage everything that was not caught

| Result | Meaning | Do |
|---|---|---|
| `invalid` | Build or collection failed | Rewrite the plant so it compiles, rerun it with `--only <id>` |
| `bad-anchor` | `old` is found 0 or 2+ times | Make `old` longer, rerun |
| `timeout` | The plant hangs the tests | Treat it as not caught. Plant it differently |
| `survived` | No test failed | Check it by hand first, then pick one of the three below |

When a plant survives:

1. **Equivalent plant:** the code still meets the criterion, for example a branch that
   nothing can reach, or a change the platform cancels out. Write a plant that really
   breaks it.
2. **Test gap:** add a test that fails on this plant. Leave existing assertions untouched.
   Rerun with `--only <id>` until it is caught.
3. **Real bug:** the plant shows the code is already wrong, or the criterion was never
   implemented. Report it to the user as a finding. Do not paper over it with a test.

`--only` is for iterating. The gate is one full run, with no `--only`, that exits 0.

## 4. Report

Report in chat only. Never put plants, results or criterion numbers in commits, code
comments or the PR. Show a table with one row per plant (id, criterion, result) and one
line: `N of N caught; K tests added for survivors; M plants rewritten after invalid`.

A behavior change after this step (a review fix, a later edit) reopens it. Rerun every
plant on the files that changed.

## Delegating

To delegate, start a subagent (sonnet at medium effort is enough) that follows this skill. Give it:

- the worktree
- the numbered criteria with their test names
- the test command
- whether it may add tests for survivors

Run it in the foreground or wait for it. Do not edit that tree while it runs.
