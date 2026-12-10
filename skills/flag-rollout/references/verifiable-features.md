# Verifiable flagged features

What code behind a flag needs so a rollout can prove it works, step by step, from logs and
events alone. Apply when you build or review a feature that ships behind a flag.

1. **One key, one helper.** Read the flag through the project's flag helper with a named
   constant. No string literals scattered across files.

2. **Exposure log.** When the gated path runs, emit one structured event per request or
   job (not per row): `<feature>.<action>` with `flag=<key>`, the target id (`company_id`
   or `user_id`) and `outcome`. This is how a rollout knows the new targets reached the code.

3. **Failure log.** Errors on the gated path log with the same fields
   (`logger.exception(..., flag=<key>, company_id=...)`), so one query isolates them.

4. **Environment is visible.** Logs must say which environment produced them. If the
   project's logs cannot separate dev from prod, flag it in the PR and the rollout notes.

5. **Off is safe and instant.** Turning the flag off restores the old behavior with no
   migration, backfill or manual fix. Data written while on stays readable, or hidden,
   while off. Nothing one-way runs only behind the flag.

6. **Both states tested.** Tests cover the flag on and off for each gated path.

7. **Data prerequisite named.** If the feature shows nothing until data exists, name the
   command, sync or job that creates it.

8. **Frontend.** Send a product event when the flagged UI renders or acts, with the flag
   key, and report caught errors with the same key.

9. **Rollout notes in ai-memory.** With the PR, write `rollout/<flag-key>.md` in the
   project's ai-memory:

   ```markdown
   # Rollout notes: <flag-key>
   - Ticket / PRs:
   - Gated paths: file:line per path (backend, frontend)
   - Exposure events and query:
   - Failure query:
   - Pass signal:
   - Stop signals:
   - Data prerequisite:
   - Off behavior:
   ```
