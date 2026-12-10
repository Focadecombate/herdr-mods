#!/usr/bin/env bash
# Live program view, derived from hc, git and gh, so nobody keeps a hand-edited list.
# Workers: one line per child of the lead (state, branch, head, commits not on origin).
# PRs: every open PR of yours in the workers' repos (plus STATUS_REPOS, owner/name, space
# separated), with CI, review, unresolved threads, polished (a /polish record for the head),
# unpushed local commits, and the worker
# whose HEAD contains the branch (a stack's lower PRs belong to the worker on its top branch).
# Usage: status.sh [lead-terminal]   (default $HC_TERMINAL_ID)
set -euo pipefail

lead=${1:-${HC_TERMINAL_ID:?not under herdr-core}}
workers=$(mktemp)
trap 'rm -f "$workers"' EXIT

repo_of() { git -C "$1" remote get-url origin 2>/dev/null | sed -E 's#^.*github\.com[:/]##; s#\.git$##'; }

# Commits on <ref> that are on neither its origin branch nor the default branch.
# yes when /polish recorded a run on this exact commit (polish/scripts/polish_gate.py stamp)
polished() { [ -f "${POLISH_STATE_DIR:-$HOME/.local/state/polish}/$1" ] && echo yes || echo no; }
unpushed() { # <dir> <ref> <branch>
  local main=""
  git -C "$1" rev-parse -q --verify refs/remotes/origin/HEAD >/dev/null && main=origin/HEAD
  git -C "$1" rev-list --count "$2" --not "origin/$3" $main 2>/dev/null || echo "never-pushed"
}

echo "== workers of $lead"
hc ls --json | jq -r --arg p "$lead" \
  '.terminals[] | select(.parent == $p) | [.address, (.name // "-"), (.status // .state), .cwd] | @tsv' |
while IFS=$'\t' read -r addr name state cwd; do
  branch=$(git -C "$cwd" branch --show-current 2>/dev/null || echo "?")
  sha=$(git -C "$cwd" rev-parse --short=9 HEAD 2>/dev/null || echo "?")
  full=$(git -C "$cwd" rev-parse HEAD 2>/dev/null || echo "?")
  echo "$addr $name [$state] $branch @$sha unpushed=$(unpushed "$cwd" HEAD "$branch") polished=$(polished "$full")"
  printf '%s\t%s\t%s\n' "$addr $name" "$cwd" "$(repo_of "$cwd")" >>"$workers"
done

repos=$( { cut -f3 "$workers"; tr ' ' '\n' <<<"${STATUS_REPOS:-}"; } | grep -v '^$' | sort -u || true)
for repo in $repos; do
  name=${repo##*/}
  echo "== $repo, your open PRs"
  gh api graphql -F q="repo:$repo is:pr is:open author:@me" -f query='
    query($q: String!) { search(query: $q, type: ISSUE, first: 50) { nodes { ... on PullRequest {
      number title isDraft reviewDecision headRefName headRefOid
      reviewThreads(first: 100) { nodes { isResolved } }
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
    } } } }' --jq '.data.search.nodes[] | [.number, .title, (if .isDraft then "draft" else "ready" end),
      (.commits.nodes[0].commit.statusCheckRollup.state // "none"), (.reviewDecision // "none"),
      ([.reviewThreads.nodes[] | select(.isResolved | not)] | length), .headRefName, .headRefOid] | @tsv' |
  while IFS=$'\t' read -r num title draft ci review threads head oid; do
    who="" local_note=""
    while IFS=$'\t' read -r wname wcwd wrepo; do
      [ "$wrepo" = "$repo" ] || continue
      git -C "$wcwd" rev-parse -q --verify "refs/heads/$head" >/dev/null || continue
      git -C "$wcwd" merge-base --is-ancestor "$head" HEAD 2>/dev/null || continue
      who=$wname
      local_sha=$(git -C "$wcwd" rev-parse --short=9 "$head")
      [ "${oid:0:9}" = "$local_sha" ] || local_note=" pr-head=${oid:0:9} local=$local_sha"
      local_note+=" unpushed=$(unpushed "$wcwd" "$head" "$head")"
      break
    done <"$workers"
    echo "$name#$num \"$title\" $draft ci=$ci review=$review threads=$threads polished=$(polished "$oid")$local_note worker=${who:-none}"
  done
  ready=$(gh pr list -R "$repo" --author @me --state open --json isDraft --jq '[.[] | select(.isDraft | not)] | length')
  echo "$repo: $ready of your open PRs are ready for review"
done
