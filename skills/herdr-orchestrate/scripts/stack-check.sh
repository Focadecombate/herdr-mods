#!/usr/bin/env bash
# Before a push, a stack merge or a restack: compare each branch with origin.
# Exit 0 when no branch has unpushed commits, 3 when one does (they are listed),
# so the lead stops and asks instead of merging or pushing a stale stack.
# Usage: stack-check.sh <worktree> [branch...]   (default: the worktree's current branch)
set -euo pipefail

wt=${1:?worktree}
shift
g() { git -C "$wt" "$@"; }
g fetch -q origin
if [ $# -gt 0 ]; then branches=("$@"); else branches=("$(g branch --show-current)"); fi

rc=0
for b in "${branches[@]}"; do
  if ! g rev-parse -q --verify "origin/$b" >/dev/null; then
    echo "$b local=$(g rev-parse --short "$b") origin=none (never pushed)"
    rc=3
    continue
  fi
  ahead=$(g rev-list --count "origin/$b..$b")
  behind=$(g rev-list --count "$b..origin/$b")
  echo "$b local=$(g rev-parse --short "$b") origin=$(g rev-parse --short "origin/$b") ahead=$ahead behind=$behind"
  if [ "$ahead" -gt 0 ]; then
    g log --oneline "origin/$b..$b" | sed 's/^/  unpushed /'
    rc=3
  fi
done
exit $rc
