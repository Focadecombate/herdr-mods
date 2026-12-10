#!/usr/bin/env bash
# Remove a worker's worktree. Keeps the branch. Refuses when the worktree has
# uncommitted changes unless --force is given.
# Usage: wt-done.sh <worktree-path> [--force]
set -euo pipefail

wt=${1:?worktree path}
force=${2:-}

case "$wt" in
  "$HOME"/.herdr/worktrees/*) ;;
  *) echo "refusing: $wt is not under ~/.herdr/worktrees" >&2; exit 1 ;;
esac

if [ "$force" != "--force" ] && [ -n "$(git -C "$wt" status --porcelain)" ]; then
  echo "dirty: $wt (commit, or pass --force to discard)" >&2
  git -C "$wt" status --short >&2
  exit 1
fi

branch=$(git -C "$wt" branch --show-current)
main=$(dirname "$(git -C "$wt" rev-parse --path-format=absolute --git-common-dir)")
git -C "$main" worktree remove ${force:+--force} "$wt"
echo "removed $wt (branch $branch kept)"
