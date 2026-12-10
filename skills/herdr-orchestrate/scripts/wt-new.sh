#!/usr/bin/env bash
# Create a git worktree for a worker and print its absolute path.
# Usage: wt-new.sh <repo-path> <branch> [base-ref]
# Layout matches the Herdr app's worktree dialog: ~/.herdr/worktrees/<repo>/<branch-slug>
set -euo pipefail

usage="Usage: wt-new.sh <repo-path> <branch> [base-ref]"
repo=${1:?$usage}
branch=${2:?$usage}
base=${3:-}

main=$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir)
main=$(dirname "$main")
name=$(basename "$main")
slug=$(printf '%s' "$branch" | sed -E 's#[^A-Za-z0-9._-]+#-#g; s#^-+|-+$##g')
dest="$HOME/.herdr/worktrees/$name/$slug"

if [ -e "$dest" ]; then
  echo "exists: $dest" >&2
  exit 1
fi

if [ -z "$base" ]; then
  git -C "$main" fetch --quiet origin 2>/dev/null || true
  base=$(git -C "$main" symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null || echo HEAD)
fi

mkdir -p "$(dirname "$dest")"
if git -C "$main" show-ref --verify --quiet "refs/heads/$branch"; then
  git -C "$main" worktree add --quiet "$dest" "$branch"
else
  git -C "$main" worktree add --quiet -b "$branch" "$dest" "$base"
fi
echo "$dest"
