#!/usr/bin/env bash
# Ask the user a decision through the ai-memory operator mailbox, so they can
# answer from $AI_MEMORY_URL/web/inbox (e.g. a phone).
# Also parks the gate in the orch store.
#
# Usage: gate-ask.sh <gate-id> <question> <default-option-id> <id>=<label> [<id>=<label> ...]
#   Run from inside the repo the lead works on (its ai-memory project receives
#   the reply). Prints the question's message id.
set -euo pipefail

gate=${1:?gate id}; question=${2:?question}; default=${3:?default option id}; shift 3
[ $# -ge 1 ] || { echo "need at least one <id>=<label> option" >&2; exit 2; }

A=${AI_MEMORY_BIN:-$HOME/.local/bin/ai-memory}
S=$(cd "$(dirname "$0")" && pwd)

project=$("$A" doctor 2>/dev/null | sed -n 's#^Capture coverage for default/\([^ ]*\) .*#\1#p' | head -1)
[ -n "$project" ] || { echo "cannot resolve this repo's ai-memory project (run inside the repo)" >&2; exit 1; }

opts="" labels=""
for o in "$@"; do
  id=${o%%=*}; label=${o#*=}
  [ "$id" != "$o" ] || { echo "option must be <id>=<label>: $o" >&2; exit 2; }
  rec=""; [ "$id" = "$default" ] && rec=$'\n  recommended: true'
  opts+=$'\n'"- id: $id"$'\n'"  label: $label$rec"
  labels+="${labels:+ / }$id"
done

body="question: $question
requires_root: false
reply_project: default/$project
gate: $gate
default_if_no_answer: $default
options:${opts}

Reply with subject \"decision-reply: <this message id>\" and a body line \"option: <id>\"."

subject="decision: $(printf '%s' "$question" | tr '\n' ' ' | cut -c1-180)"
mid=$("$A" message send --json --to-workspace default --to-project operator \
  --from-workspace default --from-project "$project" --subject "$subject" "$body" 2>/dev/null | jq -r '.message_id')
[ -n "$mid" ] && [ "$mid" != null ] || { echo "send failed" >&2; exit 1; }

# Park the gate where the program's other state lives, with the message id.
"$S/orch" gate park "$gate" --question "$question [mailbox $mid, project $project]" \
  --options "$labels" --default "$default" >/dev/null 2>&1 || echo "warning: no orch program selected; gate not parked" >&2

echo "$mid"
