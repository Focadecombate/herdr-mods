# Learn: reflect on a finished program

pstack's `reflect` (`$PSTACK/reflect/SKILL.md`), run by the lead at close, with three adaptations
for this setup. Read that skill first; this file only says where it differs. Its rules stand:
reviewers never write files, edits wait for the user's explicit approval, and one-offs are not
learnings.

Run it after the close report and BEFORE cleanup (`hc rm` loses worker session ids). Skip it for
a trivial program, or one where every skill was followed and nothing went wrong.

## 1. Collect (replaces "Locate the active transcript")

```sh
$S/learn-collect.sh     # prints lead.json, workers/*, digest.md under $STORE/learn/
```

A program spans several sessions (the lead and its workers) on both OpenCode and Claude Code,
so the single-transcript finder is not enough. `learn-collect.sh` takes the lead's session (an
OpenCode lead from `OPENCODE_SESSION_ID`, exported sanitized; a Claude lead from hc's records for
its terminal, newest transcript), each worker's session (OpenCode exported with `--sanitize`,
Claude transcripts copied from `~/.claude/projects/`), and writes `digest.md` from the store.

Claude transcripts are copied as they are, unsanitized. Reviewers read them locally only; do not
attach them to a PR, card or report.

## 2. Reviewers and synthesizer

Three reviewers in parallel, then one synthesizer, each with the pstack prompt file passed
verbatim. A Claude lead uses the `Agent` tool as reflect describes; an OpenCode lead uses its
subagent tool (`general`):

| Lens | Prompt |
| --- | --- |
| Judgment | `$PSTACK/reflect/references/judgment-reviewer.md` |
| Tooling | `$PSTACK/reflect/references/tooling-reviewer.md` |
| Divergent | `$PSTACK/reflect/references/divergent-reviewer.md` |
| Synthesizer | `$PSTACK/reflect/references/synthesizer.md` (reviewer outputs inlined where marked) |

Substitutions, and nothing else added:

- `<ABSOLUTE_PATH>`: the lead transcript (`$STORE/learn/lead.json`).
- `<DIGEST IF FILE PATH UNAVAILABLE>`: the contents of `$STORE/learn/digest.md`. It lists the
  worker transcripts by path; the program spans several sessions, and this is how the
  reviewers reach them.

Prefer a different model family from the lead for at least one reviewer when one is
available, per pstack's cross-model rule.

Routing targets: skills live in `$SKILLS_REPO` (symlinked into
`~/.config/opencode/skills/` and `~/.claude/skills/`); hc worker templates are in
`herdr-orchestrate/hc-templates/`. A finding routed to a skill outside that repo (pstack, an
upstream tool) goes to Backlog, not edited here.

## 3. Structural check

As reflect step 4: anything a script, check or lint in this skill's `scripts/` could enforce
moves to Backlog as a script change, not prose.

## 4. Approval (replaces "present and wait")

Edits never touch the live checkout: `$SKILLS_REPO` is what agents load,
and it stays on `main`.

1. `WT=$($S/wt-new.sh $SKILLS_REPO reflect/$PROGRAM)` and apply every
   Accepted edit there, following reflect's routing rules (trivial edits directly; substantive
   ones and new skills through a skill-authoring skill such as skill-creator). Commit one finding per commit,
   message = the finding's one-line summary.

2. Push and open a PR. The body is the synthesizer's full Accepted / Rejected / Backlog output.

3. Ask the user: `orch ask reflect "Merge the reflect PR for $PROGRAM? <PR URL>" merge=Merge
   review="I'll review on GitHub" close=Close`, or `gate-ask.sh` when they are away.

4. On `merge`: merge the PR, then `git -C $SKILLS_REPO pull` so the live
   checkout picks it up. On `review`: leave it; the user trims commits on GitHub. On `close`:
   close the PR, keep the branch. Then `$S/wt-done.sh "$WT"`.

## 5. Backlog

Each Backlog item becomes a line in `$STORE/backlog.md`, without waiting for approval:
`<one-line finding>; routing: <target>; evidence: <turn or quote>`.

## 6. Summarize

Reflect's summary list (edits proposed with the PR link, backlog items, dropped findings with
reasons), in the final reply and in the ai-memory lessons page.
