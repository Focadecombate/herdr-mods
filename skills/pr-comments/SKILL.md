---
name: pr-comments
description: >-
  Works through a PR's review comments, human and bot (Qodo): fixes, drafted replies, resolve; can watch on a loop. Use for 'any comments on the prs?', 'comments on the prs', 'delegate the comments', 'check the comments on [ticket]', 'check qodo comments', 'on [reviewer] discussion', 'one more from [reviewer]', 'what did [reviewer] say', 'draft the replies', 'babysit the PR comments', 'triage the review threads', 'qodo sweep', 'classify fix/dismiss/ask', 'babysit the PR', 'watch the PR(s)', 'keep it moving', 'watch overnight', 'babysit for bot comments', or a handoff brief that asks a worker to triage threads and draft replies. Not for opening a PR (pr) or a layered review of someone else's PR (pr-layers).
---

# PR comments

Pull review comments from the PR and resolve them. Use the `gh` steps below. `gh pr view --json comments` does not include inline review threads.

This skill still applies when the user asks to delegate the comments: load it first, then put these rules in the brief.

If the user says "the prs" (plural), run this for each of their open PRs in the repo (`list_my_prs`) and report per PR.

1. Get current GitHub account by running `gh auth status`; note every login it lists (the user has more than one account), not only the active one, for step 5.

2. If auth is needed, authenticate using `gh auth login`.

3. Get repo owner/name and PR info:

   ```text
   gh repo view --json owner,name
   gh pr view --json number,url,title
   ```

   If $ARGUMENTS contains a PR number, use that instead of detecting from current branch.

4. Fetch review threads using GraphQL (paginated):

   ```text
   gh api graphql --paginate -f query='
     query($endCursor: String) {
       repository(owner: "{owner}", name: "{repo}") {
         pullRequest(number: {pr_number}) {
           reviews(last: 100) { nodes { databaseId state body submittedAt author { login } } }
           comments(last: 100) { nodes { databaseId body createdAt author { login } } }
           reviewThreads(first: 100, after: $endCursor) {
             pageInfo { hasNextPage endCursor }
             nodes {
               id
               isResolved
               isOutdated
               comments(first: 10) {
                 nodes {
                   id
                   body
                   path
                   line
                   startLine
                   diffHunk
                   createdAt
                   author { login }
                 }
               }
             }
           }
         }
       }
     }
   '
   ```

   The same query returns review bodies and top-level PR comments. A reviewer can put every ask in a review body with no inline thread (frontend #4649: two layout asks in a body-only review were missed by a threads-only sweep), so a sweep that reads only `reviewThreads` is incomplete.

5. Filter the results:
   - Only threads where `isResolved == false`
   - Plus every review body and top-level comment with text from someone other than the user, with no reply from the user created after it. These have no resolve button, so "no later reply" is the only open signal. Download any attached image (`curl -sL -H "Authorization: token $(gh auth token)" <user-attachments url>`) and view it before classifying.
   - The report lists open threads and open review bodies or comments as separate counts; a sweep that reports zero of either must have fetched both.
   - Skip threads authored by any of the user's logins (from step 1)
   - Flag `isOutdated == true` threads separately: these are on stale diffs and may no longer apply
   - Sort by `createdAt` ascending (oldest feedback first)
   - Group bot findings apart from human ones. Classify each bot finding as fix, dismiss (wrong or out of scope, with a one-line reason), or ask. A dismissal needs a reason the finding is wrong, not that it is low value; a correct, cheap finding gets fixed. A "matches the existing pattern" dismissal must name a file on `origin/<default>` outside this PR's stack, with a count of how often `main` uses the pattern (`git grep -c <pattern> origin/<default>`). Code written earlier in the same stack is not a precedent. Any delegated brief carries this rule. If dismissals clearly outnumber fixes in a batch, flag it before posting. The ratio flag is a tripwire, not proof that a dismissal is right. Before a delegated fix or dismissal goes into a draft for the user, open each cited file:line yourself, at the PR head rather than the local branch, which can be stale after a restack: `git fetch -q origin <headRefOid>` then `git show <sha>:<path>`.
   - Before a delegated brief quotes a repo rule (AGENTS.md, CLAUDE.md), read it from the default branch (`git show origin/<default>:AGENTS.md`), not from the current worktree, which can be weeks behind.

6. For each unresolved comment:
   - Show the file, line range (`startLine` to `line`), comment text, and `diffHunk` for context
   - Read the relevant code section if the diff hunk is insufficient
   - Propose a fix or explain why no change is needed
   - Before a reply repeats a reviewer's premise (a table, a field, a flow they name), confirm the named thing exists in the code. If it does not, correct the premise in the reply.
   - Before adding a new UX pattern for a comment (a retry button, a new control), search the app for a precedent and match it. With none, classify the comment as ask.
   - Before a reply says what the design shows, open the Figma frame (`get_design_context` or a screenshot) and cite the node. When the change touches several screens (a shared component), check each screen's frame, not one: find frames yourself in the Figma file, by screen name or by text on that screen when the frame names are generic. Then list any screen still unchecked. Ask the user for a link only when that search finds nothing.
   - Figma comments: the Figma MCP cannot read them. Use `GET https://api.figma.com/v1/files/<key>/comments` with header `X-Figma-Token` read from `~/.config/figma-token` (never print it), run inside `ctx_execute` because context-mode blocks curl in Bash, then resolve each `client_meta.node_id` with MCP `get_screenshot`. Prefer deriving ui-kit behavior from inputs the component already has over adding a flag for one caller.
   - Feedback also arrives by Slack DM, often from the designer. When the user names a reviewer or designer, or says they "sent a DM", read it yourself: `slack_search_users` gives the `U…` id, `slack_read_channel` with that id returns the DM, and `slack_read_file` returns attached screenshots. Treat each point as a comment in this list. Replies to people stay drafts.
   - Ask before pushing, posting a reply or resolving a thread; local edits and test runs can go ahead.
   - Mechanical fixes (rename, guard, formatting, typo) can go to a sonnet subagent in a batch; keep judgment calls in the main thread.
   - A fix request sent to a worker states the outcome the finding asks for, not the code change: moving a call is a design choice, and the moved call can raise and skip what now follows it. Name what the touched calls raise.
   - If the worker already has a push pending on that branch, the request says whether the fix goes out with it; "local only" otherwise ships the push without the fix.
   - Ask workers for one plain command per git operation (`git rebase --update-refs`, one `rebase --onto` per call). The harness flags chained shell one-liners as dangerous and auto-denies the prompt about a minute later. When a worker's terminal shows a pending permission prompt, tell the user at once.
   - Load `orca-cli` before reading or sending to a worker's terminal. Unsent text in its input box (the `draft` field) is the user's pending instruction: report it, and don't `send --enter` on top of it.

7. After making changes:
   - Stage and commit the fixes with a message like "Address PR feedback"
   - Push the changes
   - A fix that touches callers outside the PR's feature (shared ui-kit, theme or palette changes, app-wide defaults) goes to its own PR off main.
   - Each round, report the PR's current line count.
   - Before replying "fixed", grep every branch in the stack for the same pattern and fix each one.
   - If a fix touched shared code (a component, service or signature other modules use), rerun `pstack:blast-radius` and update the PR description so its claims about other callers still hold.
   - Before every push, reread the PR body line by line against the new diff, and edit each line the fix made false in the same step (`gh pr edit <N> --body-file`). A fix that changes behavior the body describes (a key, a rule, a field that was "null here") almost always makes one line false. A restack or rebase that pulls in a lower branch's fix counts too. A worker brief that asks for a push carries this rule. The Proof check catches the miss only after the push.

8. Check CI before the summary, without being asked: `gh pr checks <N>`. For a failed job, `gh run view <run-id> --log-failed > <file>` and grep it for the failing test names. Compare with the base branch's latest run of the same workflow (`gh run list --workflow "<name>" --branch main`) to tell a flake or pre-existing failure from a regression.

9. Draft the replies, then post. Show every reply as a draft first and post only after the user approves. Replies are one line each, at most two sentences, plain American English, no em-dashes, no drama: say what changed or why not. On branches that will be rebased or restacked, cite file:line or a command, never a commit SHA, because restacks rewrite them. Check each draft before showing it: one claim, one change, no account of how it was verified, no hedges. Then cut it once more; every number or claim in it names its source (commit, file:line, command). A draft written before the fix landed is a guess: before posting, check each claim against the pushed diff and its tests, and cut any claim they do not back. If the user already commented on that thread, edit that comment instead of adding a new one. Resolve each thread you fixed or dismissed. Reply with `gh api repos/<o>/<r>/pulls/<N>/comments/<databaseId>/replies -f body=...`; resolve by finding the thread `id` whose first comment has that `databaseId` (step 4 query) and running `gh api graphql -f query='mutation{resolveReviewThread(input:{threadId:"<id>"}){thread{isResolved}}}'`. Read the whole review summary too: a changes-requested review can land minutes after the inline comments. The approval question before any push lists every outward action (push, replies, resolve, re-request) and every work offer still open for that push; a "yes" covers that list and nothing else. Then re-request review from whoever requested changes (`gh pr edit <N> --add-reviewer <login>`). After posting, offer Watch mode (`/loop /pr-comments <N>`). When the user says a reviewer answered, fetch the thread yourself instead of asking for a paste.

10. Learn from the round. Once replies are posted, run `pstack:reflect` over the comments you handled. Each comment that points at a mistake you could make again (a pattern, not a one-off typo) becomes a proposed rule, lint or test; show the proposals and apply the ones the user accepts.

## Notes

Chromatic design-review comments are not on GitHub and the project token cannot read them (not through the API or GraphQL). Ask the user for screenshots right away.

## Watch mode

A babysit request ("babysit the PR", "watch the PRs", "keep it moving") means Watch mode: run this skill on a loop with the `loop` skill (self-paced, no interval), `/loop /pr-comments <N>`, plus `gh pr checks <N> --watch` with the `ci-debug` skill for CI. Use `pstack:babysit` only when the user allowed unattended posting.

For several PRs, use one GraphQL query per PR (threads, comments, reviews, `headRefOid`, `mergeStateStatus`) and a seen-ids file. Write ids to it only after triage, in a second run, so a crashed pass loses nothing.

First tick: triage every open thread (classify per step 5). Only triaged ids go into the seen file; list the rest as "open, untriaged". Seeding the file with everything already there hides those threads for the rest of the watch.

Each tick:

- Fetch threads, comments and reviews. Qodo re-reviews by editing its one summary comment in place, so track Qodo comments by id plus `updatedAt`. In an edited summary, any finding not marked Resolved, Dismissed or Outdated is open. Read only the block above "Review updated until commit <sha>"; when that line is missing, compare `updatedAt` with the push time to tell whether the new head was reviewed.
- Read the head SHA, `mergeStateStatus` and a `gh pr checks <N>` summary too. Report DIRTY or a failed check at once: a PR can stop being mergeable with no new comment.
- Run `scripts/pr_clean.py <owner/repo> <N>` (next to this file). A tick reports clean only when it prints `clean`, meaning every expected bot (`PR_CLEAN_BOTS`, default `qodo-code-review`) has reviewed the current head. Qodo posts 3 to 6 minutes after a push or ready, so an early "0 comments" is not clean: report `bot pending`. After about 15 minutes with no bot review, report `bot absent`, never clean.
- Pacing: the first ticks after a push or ready are 5 to 10 minutes apart. Wait 20 to 30 minutes only once the bots have covered the head and nothing changed. Any change resets the wait to 5 to 10 minutes.
- Rate-limit error: run `gh api rate_limit --jq '.resources|{core,graphql}'`, report which PRs were not fetched, leave their items unmarked, and retry on the next tick. Don't guess the cause without numbers; nested GraphQL queries cost points, not calls.
- New comments: apply only the mechanical fixes, commit locally, and draft replies. Do not push or post. Send the user a push notification with the count and the PR link, then wait for their go-ahead. The Unattended paragraph below can widen this.
- A fix waiting on long local tests before it can be pushed: tell the user the expected wait and offer to push now and let CI run the same checks.
- Stop when the PR merges or closes, or when it is approved AND has zero unresolved threads AND `pr_clean.py` printed `clean` on the current head, or after the user says stop. A human approval before the bot posted is not a stop.

Unattended: when the user signs off ("keep it moving", "overnight"), ask once what the watch may do alone, for example push mechanical bot or CI fixes while judgment replies stay drafts. Record the answer in the brief. The default is draft-only.

Merge conflicts on a PR you are already working: ask "merge or rebase?" before resolving anything, since a merge resolution does not carry over to a rebase. Resolve with `pstack:fix-merge-conflicts`. To switch from a started merge, save the in-flight fixes as a patch in the scratchpad, `git checkout -- .`, `git merge --abort`, and check `MERGE_HEAD` is gone before rebasing. When several commits touch the conflicted file, test each resolved commit (`git rebase --exec "<affected test>"`) or squash them; otherwise only the tip was ever run.
