# PostHog flags through the MCP exec tool

The connector exposes one `exec` tool. Commands, not tool names:

- `search <words>` finds tools; `info <tool>` prints the schema; `call --json <tool> <json>` runs it.
  `exec feature-flag-get-all` or `exec feature-flag list` fails.
- The active project is per conversation: `call switch-project {"project_id": <id>}`, then pass
  the returned `conversation_id` on every later call, as a top-level `exec` argument (inside the
  call JSON it does nothing). A switch without it does not apply. A failed switch leaves the
  session in Production: stop all writes until a switch succeeds (reconnect the MCP, then fall
  back to Chrome). Before any write, confirm the active project id from the last response.

Reads:

- `call --json feature-flag-get-definition-by-key {"key": "<key>"}`: id, version, filters.
- `call --json feature-flag-get-all {"search": "<text>"}`: find flags by key or name.
- `call --json execute-sql {"query": "..."}`: HogQL, for persons, cohorts and events.

Writes (only the flag in the brief):

- `update-feature-flag {"id": <id>, "active": true, "filters": {"groups": [...]}}` **replaces**
  every condition. Send all existing groups, changed or not, with their `condition_id`.
- Targets: a group `{"properties": [{"key": "<prop>", "type": "person", "value": ["<id>", ...],
  "operator": "exact"}], "rollout_percentage": 100}`. Values are strings.
- Percentage: a group `{"properties": [], "rollout_percentage": <n>}`.
- `feature-flag-roll-out-to-everyone {"id": <id>, "version": <v>}` needs the current version;
  a mismatch means someone else edited the flag: stop and report.
- Never `delete-feature-flag`, `feature-flag-archive` or `create-feature-flag` in a rollout.
