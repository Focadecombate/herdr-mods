#!/usr/bin/env bash
# Flags imports the branch adds between Django apps: an app importing an app it did not
# import where the branch forked from BASE. Edges that already exist are never flagged.
# Usage: app-edges-ratchet.sh <base-ref> [source-root=django-app]
# Exit: 0 no new edge, 1 new edges listed, 2 uvx missing.
set -euo pipefail
export LC_ALL=C

base=${1:?usage: app-edges-ratchet.sh <base-ref> [source-root]}
src=${2:-django-app}
tach=(uvx --quiet tach@0.35.3)
command -v uvx >/dev/null || { echo "uvx not installed" >&2; exit 2; }

cd "$(git rev-parse --show-toplevel)"
fork=$(git merge-base "$base" HEAD)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/base" "$tmp/head"
git archive "$fork" "$src" | tar -x -C "$tmp/base"
git archive HEAD "$src" | tar -x -C "$tmp/head"

apps() { (cd "$1/$src" && for d in */; do d=${d%/}; [ -f "$d/__init__.py" ] && [ "$d" != tests ] && echo "$d"; done); }

{
  printf 'source_roots = ["%s"]\nexclude = ["**/tests", "**/migrations", "%s/tests"]\n' "$src" "$src"
  apps "$tmp/base" | while read -r app; do printf '\n[[modules]]\npath = "%s"\ndepends_on = []\n' "$app"; done
} > "$tmp/base/tach.toml"
(cd "$tmp/base" && "${tach[@]}" sync >/dev/null 2>&1)
cp "$tmp/base/tach.toml" "$tmp/head/tach.toml"

comm -13 <(apps "$tmp/base" | sort) <(apps "$tmp/head" | sort) | sed 's/^/new app, not checked: /'

(cd "$tmp/head" && "${tach[@]}" check 2>&1 || true) \
  | sed -nE "s/^\[FAIL\] ([^ ]+): Cannot use '([^']+)'\. Module '([^']+)' cannot depend on '([^']+)'.*/\3 -> \4\t\1\t\2/p" \
  | sort > "$tmp/report"

if [ ! -s "$tmp/report" ]; then
  echo "OK: no new import between apps"
  exit 0
fi
printf 'edge\twhere\timport\n'
cat "$tmp/report"
exit 1
