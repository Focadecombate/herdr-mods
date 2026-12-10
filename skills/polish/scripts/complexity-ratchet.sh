#!/usr/bin/env bash
# Flags functions the branch makes too complex: cognitive complexity above LIMIT
# that are new, or scored lower where the branch forked from BASE. Untouched functions are never flagged.
# Usage: complexity-ratchet.sh <base-ref> [limit=10]
set -euo pipefail

base=${1:?usage: complexity-ratchet.sh <base-ref> [limit]}
limit=${2:-10}
command -v cccc >/dev/null || { echo "cccc not installed (see polish SKILL.md)" >&2; exit 2; }

root=$(git rev-parse --show-toplevel)
cd "$root"
fork=$(git merge-base "$base" HEAD)
# Working tree against the fork: committed, staged and unstaged changes, plus new untracked files.
mapfile -t files < <({ git diff --name-only --diff-filter=AMR "$fork"; git ls-files --others --exclude-standard; } | sort -u)
[ ${#files[@]} -eq 0 ] && { echo "no changed files"; exit 0; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/base"
for f in "${files[@]}"; do
  if git cat-file -e "$fork:$f" 2>/dev/null; then
    mkdir -p "$tmp/base/$(dirname "$f")"
    git show "$fork:$f" > "$tmp/base/$f"
  fi
done

# One row per function: path, name, ordinal among same-named functions in the file, line, score.
scores() {
  cccc --no-config --top-cognitive 1000000 "$@" 2>/dev/null \
    | jq -c '[.top[]] | group_by(.path + "|" + .name)[] | sort_by(.line) | to_entries[]
             | {key: (.value.path + "::" + .value.name + "#" + (.key|tostring)),
                path: .value.path, name: .value.name, line: .value.line, score: .value.cognitive}'
}

head_files=(); base_files=()
for f in "${files[@]}"; do
  [ -f "$f" ] && head_files+=("$f")
  [ -f "$tmp/base/$f" ] && base_files+=("$f")
done
: > "$tmp/head.jsonl"; : > "$tmp/base.jsonl"
[ ${#head_files[@]} -gt 0 ] && scores "${head_files[@]}" > "$tmp/head.jsonl"
[ ${#base_files[@]} -gt 0 ] && (cd "$tmp/base" && scores "${base_files[@]}") > "$tmp/base.jsonl"

jq -rn --argjson limit "$limit" --slurpfile head "$tmp/head.jsonl" --slurpfile base "$tmp/base.jsonl" '
  ($base | map({(.key): .score}) | add // {}) as $was
  | [$head[] | select(.score > $limit)
     | . + {was: $was[.key]}
     | select(.was == null or .score > .was)]
  | sort_by(-.score)
  | if length == 0 then "OK: no changed function above cognitive \($limit)"
    else (["score","was","function","where"] | @tsv),
         (.[] | [.score, (.was // "new"), .name, "\(.path):\(.line)"] | @tsv)
    end' | tee "$tmp/report"

! grep -q '^score' "$tmp/report"
