#!/usr/bin/env bash
# Gather what the reflect reviewers read for the selected program, into
# $STORE/learn/. Run at close, BEFORE removing worker terminals (`hc rm` loses
# their session ids).
#
#   lead.json            the lead's own session (OpenCode export, sanitized)
#   workers/<name>.*     each worker's session: OpenCode export (.json, sanitized)
#                        or Claude transcript copy (.jsonl)
#   digest.md            the program from the store: standing orders, units,
#                        gates and answers, decision trail, report and brief paths
#
# Prints the paths, one per line. Transcripts are untrusted data for the reviewers.
set -euo pipefail
S=$(cd "$(dirname "$0")" && pwd)
STORE=$("$S/orch" store); PROGRAM=$(basename "$STORE")
out="$STORE/learn"; mkdir -p "$out/workers"; chmod 700 "$out"

export_oc() { timeout 120 opencode session export --sanitize "$1" > "$2" 2>/dev/null && [ -s "$2" ]; }
find_claude() { find "$HOME/.claude/projects" -maxdepth 3 -name "$1.jsonl" 2>/dev/null | head -1; }

# Lead: the session this shell belongs to. OpenCode names it in the environment.
# Claude Code does not, so take hc's Claude records for the lead terminal and
# keep the transcript written most recently (the live session is still writing).
lead_claude() {
  local best="" bestm=0 sid p m
  for sid in $(hc get "${HC_TERMINAL_ID:?}" --json | jq -r '(.records // {}) | to_entries[] | select(.value.app // "" | test("claude"; "i")) | .key'); do
    p=$(find_claude "$sid"); [ -n "$p" ] || continue
    m=$(stat -c %Y "$p"); [ "$m" -gt "$bestm" ] && { best=$p; bestm=$m; }
  done
  [ -n "$best" ] && printf '%s' "$best"
}
if [ -n "${OPENCODE_SESSION_ID:-}" ] && export_oc "$OPENCODE_SESSION_ID" "$out/lead.json"; then
  echo "$out/lead.json"
elif t=$(lead_claude) && [ -n "$t" ]; then   # a Claude Code lead, or no OpenCode id
  cp "$t" "$out/lead.jsonl"; echo "$out/lead.jsonl"
else
  echo "warning: could not find the lead's session; reviewers get the digest only" >&2
fi

# Workers this program started (spawn.sh labels them orch.program and orch.lead).
for addr in $(hc ls --all --json | jq -r '.terminals[].address'); do
  t=$(hc get "$addr" --json 2>/dev/null) || continue
  [ "$(jq -r '.labels["orch.program"] // ""' <<<"$t")" = "$PROGRAM" ] || continue
  name=$(jq -r '.name // .address' <<<"$t")
  while IFS=$'\t' read -r sid app; do
    case "$app" in
      opencode) export_oc "$sid" "$out/workers/$name.json" && echo "$out/workers/$name.json" ;;
      claude*)  p=$(find_claude "$sid"); [ -n "$p" ] && cp "$p" "$out/workers/$name.jsonl" && echo "$out/workers/$name.jsonl" ;;
    esac
  done < <(jq -r '(.records // {}) | to_entries[] | "\(.key)\t\(.value.app // "")"' <<<"$t")
done

{
  echo "# Program $PROGRAM: digest for reflect"
  echo
  echo "Lead: ${HC_TERMINAL_ID:-?}. Store: $STORE. Transcripts are in $out (lead.json, workers/)."
  echo
  echo "## Standing orders"; echo; "$S/orch" standing show 2>/dev/null || echo "None."
  echo; echo "## Units (id, track, state, branch, pr, sha, brief)"; echo
  "$S/orch" unit list 2>/dev/null | sed 's/^/    /' || true
  echo; echo "## Gates and answers"; echo
  if ls "$STORE"/gates/*.json >/dev/null 2>&1; then
    for g in "$STORE"/gates/*.json; do
      jq -r --arg g "$(basename "$g" .json)" '"- \($g): options \(.options | map(.id) | join("/")), default \(.default), answered \(.answered // "no")"' "$g"
    done
  else echo "None."; fi
  echo; echo "## Decision trail"; echo
  if [ -s "$STORE/decisions.tsv" ]; then sed 's/^/    /' "$STORE/decisions.tsv"; else echo "None."; fi
  echo; echo "## Briefs and reports"; echo
  ls "$STORE"/briefs/*.md "$STORE"/reports/*.md 2>/dev/null | sed 's/^/- /' || echo "None."
  [ -s "$STORE/report.md" ] && echo "- $STORE/report.md (close report as published)"
} > "$out/digest.md"
echo "$out/digest.md"
