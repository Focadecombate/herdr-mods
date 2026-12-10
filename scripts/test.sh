#!/usr/bin/env sh
# Runs every mod's test harness; stops at the first failure.
set -eu
cd "$(dirname "$0")/.."
# A git hook exports GIT_DIR, GIT_INDEX_FILE and friends; the harnesses run git in scratch repos.
unset $(git rev-parse --local-env-vars)
for t in mods/*/test/*.mjs; do
  case "$t" in *stub*) continue ;; esac
  node "$t" >/dev/null || { echo "failed: $t" >&2; exit 1; }
done
