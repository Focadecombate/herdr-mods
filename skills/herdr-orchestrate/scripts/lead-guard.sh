#!/usr/bin/env bash
# Claude Code PreToolUse hook (matcher: Bash) for herdr-orchestrate.
# Blocks, with the fix in the message:
#   - in any hc terminal: 'hc run ... claude' with a bare claude, which skips the template;
#   - in a lead (a terminal that ran 'orch use', or that has hc children): sleep of 10 s or
#     more, since hc wait also wakes on child news and user messages.
# Exit 2 blocks the call and shows stderr to the model; anything else lets it run.
set -uo pipefail

[ -n "${HC_TERMINAL_ID:-}" ] || exit 0
cmd=$(jq -r '.tool_input.command // empty' 2>/dev/null) || exit 0
[ -n "$cmd" ] || exit 0

if grep -Eq '(^|[;&|[:space:]])hc run([[:space:]][^;&|]*)?[[:space:]]claude([[:space:]]|$|["'"'"'])' <<<"$cmd"; then
  echo "Lead guard: never 'hc run' a bare claude. Spawn with spawn.sh and a template (claude-worker, claude-reviewer, claude-ops), which give the worker its rules." >&2
  exit 2
fi

grep -Eq '(^|[^[:alnum:]_-])sleep +([1-9][0-9]+|[1-9][0-9]*[mh])([^[:alnum:]]|$)' <<<"$cmd" || exit 0
is_lead() {
  [ -s "$HOME/.herdr/orchestrate/.current-$HC_TERMINAL_ID" ] && return 0
  hc ls --json 2>/dev/null | jq -e --arg p "$HC_TERMINAL_ID" 'any(.terminals[]; .parent == $p)' >/dev/null
}
if is_lead; then
  echo "Lead guard: don't sleep. Run 'hc wait --children any --json --timeout 100' instead; it returns on child news or a user message. For CI, use 'gh pr checks --watch'." >&2
  exit 2
fi
exit 0
