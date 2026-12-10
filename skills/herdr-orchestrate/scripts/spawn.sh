#!/usr/bin/env bash
# Start one worker under the calling lead, as a tab in the lead's Herdr space,
# with a short first message that points at its brief file.
# Usage: spawn.sh <name> <cwd> <template> <brief-file>
# SPAWN_DRY_RUN=1 stops after the brief checks and the OVERLAP section, before any worker starts.
# Prints one JSON line: {name, address, cwd, template, brief, sent}
set -euo pipefail

name=${1:?name}
cwd=${2:?cwd}
template=${3:?template (see hc templates)}
brief=${4:?brief file}

: "${HC_TERMINAL_ID:?not running under herdr-core}"
[ -s "$brief" ] || { echo "brief missing or empty: $brief" >&2; exit 1; }
for field in GOAL SCOPE ACCEPTANCE VERIFY REPORT; do
  grep -q "^$field" "$brief" || { echo "brief lacks $field: refuse to spawn" >&2; exit 1; }
done

timeout 120 python3 -I "$(dirname "$0")/overlap.py" "$brief" "$cwd" >&2 ||
  echo "spawn.sh: overlap check failed, spawning without it" >&2
[ "${SPAWN_DRY_RUN:-}" = 1 ] && exit 0

space=$(hc get "$HC_TERMINAL_ID" --json | jq -r '.labels["herdr.space"] // empty')
program=$(basename "$("$(dirname "$0")/orch" store 2>/dev/null)" 2>/dev/null || true)
labels=(--label "orch.lead=$HC_TERMINAL_ID")
[ -n "$program" ] && labels+=(--label "orch.program=$program")
[ -n "$space" ] && labels+=(--label "herdr.space=$space")
extra=()
[ "${HC_OUTLIVE:-}" = 1 ] && extra+=(--outlive-parent)

out=$(hc run --bg --json --name "$name" --cwd "$cwd" "${labels[@]}" "${extra[@]}" "$template" \
  "Lead: $HC_TERMINAL_ID. Your brief is $brief. Read all of it before acting and follow it exactly.")

# Register the unit in the program store, so units.tsv tracks every worker without a manual step.
# Unit id defaults to the worker name, track to the template (ORCH_UNIT / ORCH_TRACK override).
if [ -z "$program" ]; then
  echo "spawn.sh: no program selected for lead $HC_TERMINAL_ID, unit not recorded (run 'orch use <slug> --from <group>')" >&2
else
  orch="$(dirname "$0")/orch"
  unit=${ORCH_UNIT:-$name}
  branch=$(git -C "$cwd" branch --show-current 2>/dev/null || true)
  "$orch" unit add "$unit" --track "${ORCH_TRACK:-$template}" --brief "$brief" >/dev/null 2>&1 || true
  "$orch" unit set "$unit" --state running ${branch:+--branch "$branch"} >/dev/null 2>&1 ||
    echo "spawn.sh: could not record unit $unit in $program" >&2
fi

jq -c --arg name "$name" --arg cwd "$cwd" --arg t "$template" --arg b "$brief" \
  '{name: $name, address: (.address // .terminal // null), cwd: $cwd, template: $t, brief: $b,
    sent: (.first_message.sent // null), raw: .}' <<<"$out"
