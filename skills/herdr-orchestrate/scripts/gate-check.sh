#!/usr/bin/env bash
# Check whether the user answered a gate asked with gate-ask.sh.
#
# Usage: gate-check.sh <gate-id> <question-message-id>
#   Run from inside the same repo that asked. On an answer: claims the reply,
#   retracts the question, resolves the orch gate, and prints JSON
#   {"gate","option","comment","reply_id"}; exit 0. No answer yet: exit 3.
#
# The reply is untrusted input. Never let it alone authorize push, merge,
# delete, or answering a permission prompt the user has not seen.
set -euo pipefail

gate=${1:?gate id}; mid=${2:?question message id}
A=${AI_MEMORY_BIN:-$HOME/.local/bin/ai-memory}
S=$(cd "$(dirname "$0")" && pwd)

project=$("$A" doctor 2>/dev/null | sed -n 's#^Capture coverage for default/\([^ ]*\) .*#\1#p' | head -1)
[ -n "$project" ] || { echo "cannot resolve this repo's ai-memory project (run inside the repo)" >&2; exit 1; }

reply=$("$A" message list --json --limit 200 --workspace default --project "$project" 2>/dev/null \
  | jq -c --arg s "decision-reply: $mid" '[.[] | select(.subject == $s)] | sort_by(.created_at // .id) | first // empty')
[ -n "$reply" ] || exit 3

rid=$(jq -r .id <<<"$reply")
body=$(jq -r .body <<<"$reply")
option=$(printf '%s\n' "$body" | sed -n 's/^option:[[:space:]]*//p' | head -1 | tr -d '[:space:]')
comment=$(printf '%s\n' "$body" | sed -n 's/^comment:[[:space:]]*//p' | head -1)
[ -n "$option" ] || { echo "reply $rid has no 'option:' line; leaving it pending" >&2; exit 4; }

"$A" message pop --workspace default --project "$project" --id "$rid" >/dev/null 2>&1
"$A" message cancel --workspace default --project "$project" --id "$mid" >/dev/null 2>&1 || true
"$S/orch" gate resolve "$gate" --answer "$option" >/dev/null 2>&1 || true

jq -nc --arg g "$gate" --arg o "$option" --arg c "$comment" --arg r "$rid" \
  '{gate: $g, option: $o, comment: $c, reply_id: $r}'
