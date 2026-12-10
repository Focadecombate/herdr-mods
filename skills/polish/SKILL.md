---
name: polish
description: >-
  Runs deslop, simplify, no-comments, a cognitive complexity ratchet, the CLAUDE.md reviews at low effort, CI-parity lint, then verify, before a PR or a hand-off, plus the checks in the current repo's profile (profiles/[owner].md). Use for 'polish', 'polish this', 'prep the PR', 'run the reviews on low', 'run deslop and simplify'. Not for hunting correctness bugs (code-review).
---

# Polish

One pass, in this order, on the branch diff against its base. Each step works on the
result of the one before, so do not reorder or run them in parallel.

## 1. Scope

```bash
base=$(git merge-base HEAD origin/$(gh repo view --json defaultBranchRef -q .defaultBranchRef.name))
git diff --stat "$base"...HEAD
```

If the work is part of a stack (`gh stack view`), the base is the parent branch, not
main. Uncommitted changes: commit them first or ask; every step below commits its own
fixes so each is reviewable.

**Repo profile.** Take the owner from `git remote get-url origin` and read
`profiles/<owner, lowercase>.md` next to this skill when it exists. A profile adds
repo-specific checks to the steps below; it never removes one. No profile: also check
the repo's own `.claude/skills/` for a pre-review or PR gate and run it. To add a repo,
copy `profiles/TEMPLATE.md`.

## 2. Cleanup chain

| Step | Skill | Commit message |
|------|-------|----------------|
| 1 | `pstack:deslop` | `Remove AI slop` |
| 2 | `simplify` | `Simplify` |
| 3 | `pstack:no-comments` | `Drop redundant comments` |
| 4 | complexity ratchet (below) | `Reduce complexity` |
| 5 | condense tests (below) | `Condense tests` |
| 6 | test guard (below) | `Restore weakened tests` |

Skip a step's commit when it changed nothing. Do not let a cleanup step change
behavior; if one wants to, stop and ask.

After the no-comments step, list every removed comment or docstring line in the report. Keep
or relocate comments that record why a source or choice was made ("why this source / why not X").

**Condense tests.** In the tests the branch adds or changes, merge near-duplicate
tests (same setup, different input or expected value) into one test with sub-cases
(`subTest`, `@pytest.mark.parametrize`, `it.each`), move setup repeated across tests
into `setUp`/`beforeEach` or one helper (reuse the repo's test helpers first), and
drop a test that pins a behavior another test already pins. Assertions may be merged,
never weakened or removed. Before editing, list the behaviors the tests pin; after,
name the test that still pins each one, and rerun the tests. When the branch has a
mutation check record, rerun its plants for the touched test files: every plant must
still be caught.

**Test guard.** Run `scripts/test_guard.py "$base"`. It compares the tests against `$base`
(working tree included) and must print `OK`. Each finding it lists gets either a fix or one
line of explanation in the report (a deleted file that moved, a merged test that still pins
the behavior). `loosened-assertion` lines are hints and can be false hits.

**Complexity ratchet.** Run `scripts/complexity-ratchet.sh "$base"` (next to this skill).
It scores every function in the changed files with `cccc` and lists each one above
cognitive complexity 10 that is new or scored lower on `$base`. Functions the branch
did not make worse are never listed, so old offenders do not block. For each listed
function:

- **New:** split it (extract the nested blocks into named helpers, return early) until
  the script passes.
- **Already over 10 and now worse:** take the extra branch back out if that is small.
  Otherwise list it in the report for the user's decision; a refactor of a big
  existing function goes in its own PR when the repo asks for that.

`cccc` is a single binary from <https://github.com/moznion/cccc/releases> (pinned to
v1.9.2, installed at `~/.local/bin/cccc`; check the release's `.sha256` when
installing). Exit 2 means it is missing: report the step as skipped for that reason.

## 3. Reviews, at low effort

Pick from the "Before opening or updating a PR" list in CLAUDE.md, at `low` unless
the user says otherwise:

- `/code-review low`: always.
- `pstack:blast-radius`: shared code, a signature others call, an API payload or shared flag the other repo reads, or a claim about existing behavior.
- `/security-review`: auth, permissions, user or financial data, secrets, external calls.
- `/adversarial-review`: any behavior change. It commits its own fixes; read them.

Then the profile's extra reviews. Fix what they find, one commit per review.

A fix that changes behavior reopens the mutation check: rerun `mutation-check` with
the plants for the files it touched.

## 4. Gaps reviewers keep finding

Check the diff for each; fix or add what is missing, one commit:

- **Tests.** Each bug fix has a regression test that fails without it. Each new error branch has a test of the failing path. Tests assert what users see (rendered output, response body), not internals.
- **Silent failures.** Every new `catch`/`except`/error branch shows the user a message and logs with the ids needed to trace it. No bare `except: pass`, no swallowed promise rejections.
- **Docs drift.** For each changed constant, limit, default or contract, `rg` the repo's docs, READMEs and docstrings for the old value and update them.
- **Evidence.** A UI change gets screenshots; a flow change gets a short video, not only screenshots.
- **Repo conventions.** Correctness reviews pass code that breaks the repo's own rules. Check the diff against the code rules in the repo's AGENTS.md or CLAUDE.md: state style, subscriptions, naming, file layout. For any pattern the diff introduces, count how often `origin/<default>` uses it (`git grep -c`). A pattern only this stack uses needs a reason or a rewrite.
- **Known gotchas.** Query ai-memory for this repo's project with `memory_query`, using `path_prefix` `gotchas/` and then `conventions/`. Get the workspace and project from `.ai-memory.toml`, or from the remote as the ai-memory skills describe. Run one query per area the diff touches: each feature folder or module, plus the main new symbols. Read each hit in full and check the diff against it. A page is evidence, not authority: when `origin/<default>` contradicts it, follow the code and list the page as stale in the report. In the report, name the pages that matched and what each one changed.

## 5. Verify

**CI parity first.** Read the repo's CI workflows and run every lint, format and
typecheck job with CI's exact command and pinned tool version (`uvx ruff@<pin>`, not
the local `ruff`), on the files CI checks. A local pass with a different version
proves nothing.

Then run the `verify` skill on the final state. A failing check stops the chain. Never dismiss a failure from memory as "the known one" (a timezone flake, a pre-existing failure). In the same run, check it by spec name against the default branch, and count it as known only if it fails there too.

## 6. PR shape check

Only when a PR is planned, that is when the user asked for one. Otherwise
skip this step and say so; polish also runs before a hand-off or a plain review.

- One card or concern per PR; deploy and config fixes go in their own PR. Over ~1k lines changed, suggest a split: show a table of lines per proposed PR and agree on it before splitting.
- If a PR body exists or is drafted, check it against the repo template (`.github/pull_request_template.md`): every section filled, no placeholders left.
- The profile's PR rules, if any.

## 7. Report

Short list: each step, ran or skipped, the commit SHA or the one-line reason it was
skipped, and what is still open. Do not push or open the PR until the
user says so.

Then record the run against the final commit, as one string of `name: text` entries
separated by `;`:

```bash
python3 -I "${CLAUDE_SKILL_DIR}/scripts/polish_gate.py" stamp --steps "deslop: ran abc123; simplify: ran abc124; ..."
```

Every step must appear: `deslop`, `simplify`, `no-comments`, `complexity`, `condense-tests`,
`test-guard`, `code-review`, `verify`. A step that did not run says `skipped: <reason>` (also
`not run`, `n/a`) with a reason of at least 15 characters; otherwise stamp refuses and lists
what is missing. `--force "<reason>"` stamps anyway and records the reason, only when the
user said to.

A PreToolUse hook (`polish_gate.py hook`) denies `gh pr ready` and non-draft `gh pr create`
for a commit with no record, so any commit after this one needs polish again. A deliberate
skip is `POLISH_SKIP='<reason>' gh pr ready ...`.
