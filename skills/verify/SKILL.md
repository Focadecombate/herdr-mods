---
name: verify
description: >-
  Prove the current change works before committing: run the checks that exercise the
  changed code and read their real output. Use before every commit, after finishing a
  change, or when asked to verify, check, or prove that something works.
---

# Verify

Load `pstack:principle-prove-it-works` and follow it. Then:

1. Scope the change: `git status --short` and `git diff --stat HEAD`.
2. Run the narrowest real checks that exercise the changed code, using the repo's own commands (its CLAUDE.md, Makefile, package.json, pyproject.toml). First read the CI workflow: run the touched tests under every matrix value and env it sets (for example one run per product), on CI's database engine when tests skip on the local one, and report the skip count as a result.
   - Python: pytest on the tests for the touched modules, then `ruff check` and `ruff format --check` on the touched files, then mypy (or pyright) on them when the repo configures it (`[tool.mypy]`, `mypy.ini`, `setup.cfg`, CI).
   - JS/TS: the repo's test script scoped to the touched files, plus its lint and typecheck. First check that `node_modules` exists; a fresh worktree has none, and `npx` then downloads unpinned tools whose results mean nothing. If it is missing (not a symlink), install from the lockfile the repo has (`pnpm install --frozen-lockfile` at the workspace root for `pnpm-lock.yaml`, `npm ci` for `package-lock.json`) before any check or test-runner hand-off; a vitest "Failed to resolve import" from a workspace package means a stale install; never run it where `node_modules` is a symlink to another checkout. If it is a symlink, compare installed tool versions (formatter, linter) with the branch's package.json pins (`node -p "require('<tool>/package.json').version"`); on a mismatch run the pinned version with `npx -y <tool>@<pin>`.
   - Anything else: the repo's documented test command.
   - Pass file lists with `git diff --name-only --relative | xargs <tool>` (zsh does not split `$VAR`), and run under `set -o pipefail` or read the output, since `| tail` hides the tool's exit code.
3. Read the output. A pass counts only if the tests actually ran against the changed code: compare the runner's executed total before and after the change (Karma: "Executed N of M"; one run takes several `--include` flags). Ignore results stated in this skill's arguments: rerun each check or cite its log file. A failure proves something only when its content is the disagreement you expected: quote the diff, not the assertion. Match a known failure by its assertion message, not its name.
4. If no test covers the change, say so. Then add one, or exercise the real path (run the command, hit the endpoint) and capture the result. A CSS or visual-only change needs a computed-style or screenshot check against the design token. A green Karma or tsc run does not count.
5. Report the commands you ran and the key result lines. Call a failure pre-existing only after you show it failing on the base branch, matched by assertion message, not test name. A test that fails locally on base but passes in base's CI is an environment mismatch, not pre-existing: match CI's database and env instead of keeping a known-failures list. Do not commit on red or on an unverified change.
