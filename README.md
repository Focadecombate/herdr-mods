# herdr-mods

Mods for the [Herdr](https://herdr.dev) desktop app (herdr-app on herdr-core) that give it an
Orca-style workflow: agents in git worktrees, grouped by project, with their PRs and CI.

<!-- Screenshot placeholder: save it as docs/screenshot.png and uncomment the line below.
![Herdr with the projects sidebar](docs/screenshot.png)
-->

## Quick start

You need Herdr (herdr-app), `git`, `gh` (signed in), `rsync` and `python3`. Optional:
`nvim` for Alt+E, `acli` and `curl` for the Jira and Linear kanban, `notify-send` (Linux,
`libnotify`) for blocked-agent alerts, `node` to run the tests.

```sh
git clone https://github.com/Focadecombate/herdr-mods && cd herdr-mods
./install.sh
herdr-app do layout.switch --name orca
```

Then press **Alt+N** to create a worktree with an agent in it. More under [Install](#install).

## Mods

| Mod | What it does |
| --- | --- |
| `agent-worktree` | **Alt+N**, or a project's **+**: Orca-style Create worktree dialog. Pick the project (any repo with an open space, or a folder), the machine, and where the branch comes from: Smart reads a name, `#1234` (PR or issue via `gh`), an existing or `origin/` branch, or a GitHub URL; GitHub, Branch and Name tabs force one reading. New branches start from the base-ref chip (default `origin/HEAD`). Optional agent and first prompt; Advanced sets the branch name and a note the projects tree shows. Creates the worktree under `~/.herdr/worktrees/<repo>/<branch>` and opens a space on it with the agent. Ctrl+Enter creates; "Create more" keeps the dialog open. |
| `projects` | Sidebar tree: (folders →) projects → worktrees → agents. Status per worktree and agent, uncommitted `+ins −del`, PR number, state and CI from `gh` (click to open). Quiet agents fade. Collapses to a rail with the sidebar. A desktop notification when an agent turns blocked while Herdr is in the background (`alerts.js`; needs `notify-send`). Also names tabs after their work (`autotitle.js`): `Esteira › FOC-149 › Weekly CI digests`. |
| | **Orchestrators**, pinned on top: every agent that started workers with `hc run` (a herdr-orchestrate lead), with its workers and their status under it. Click a lead to focus it, a worker to focus or peek at it; **Flow** opens agent-flow on the lead. A lead stays listed while it lives, after its workers are gone. To adopt an agent it didn't start, label it: `hc label <t> lead=<lead>`. |
| | Per worktree: CI per job under its PR (click a job for its log), `↑ahead ↓behind`, **Resume <agent>** on closed worktrees (`claude --continue`, `opencode --continue`), **Create PR** for pushed branches, **Clean up** for merged ones. Repo icons from the repo or its GitHub org. |
| `projects-menu` | The popup for the Projects tree's folders: right-click a project to move it into a folder (or make one) or remove it (closes its spaces; files stay), right-click a folder to rename or delete it, or the folder button in the header for a new one. The header archive button (shown when a PR is merged or closed) cleans up every such worktree across projects and machines. A folder named with a path (`~/projects/acme`) collects every project under it. |
| `jump` | **Alt+G**: search every worktree and agent on every machine; agents waiting on you first. Enter switches to it, or opens a space. |
| `nvim` | **Alt+E**: Neovim beside the focused pane, in its folder. One per tab: press again to hide it (it keeps running), again to bring it back. |
| `kanban` | **Alt+I**: the issues assigned to you in Jira and Linear, in To do, In progress, In review and Done. A card starts a worktree for the issue (the Create worktree dialog, prefilled), opens it in the browser, moves to another column (written back to the tracker), and lists the worktrees whose branch names its key, with PR and CI. Setup below. |
| `prompts` | **Alt+Shift+P**: a palette of saved prompts. Enter sends the picked one to the agent that was focused (never to a blocked one). Prompts live in `prompts.json`, below. |
| `overview` | **Alt+O**, or the pulse button in the Projects header: each machine's CPU, memory, load, disk and top processes, agents that need you, are working or are done, and open PRs. |
| `orca-tabs` | Herdr's tab bar (`mod.clone tabs`) with an **Automations** button beside Files and Changes when the layout has the herdr-automations panel. |
| `agent-flow` | **Ctrl+Shift+G**: [herdr-agent-flow](https://github.com/MarcozVD/herdr-agent-flow) (MIT), a live diagram of the focused space's lead, its workers and their subagents, with model, context and the messages between them; Diagram, Map and Timeline views. Changed here: the scanner reads every Claude config dir (`~/.claude`, `~/.claude-<account>`), so workers on another account show their model and subagents. |
| `reviewer` | [herdr-reviewer](https://github.com/vytasgavelis/herdr-reviewer) (MIT), the Changes panel in `layouts/orca.json`: a pull-request style review of the diff, comments sent to the agent. Changed here: "vs main" diffs against `origin/main`, and a **Fetch** button runs `git fetch origin`. |
| `activity` | The `activity` mod of [herdr-editor-layout](https://github.com/yama-lei/herdr-editor-layout) (Apache-2.0), the Explorer `layouts/orca.json` shows in place of the Files panel: right-click to rename, delete to Trash, reveal. Changed here: the periodic refresh lists each open folder's own files, not its parent's (the project root showed up inside `src`). |

`layouts/orca.json` is Herdr's main layout with `projects` in place of Spaces and
Agents, and a slot for the [herdr-automations](https://github.com/DnzzL/herdr-automations)
panel beside Files and Changes (**Alt+A** or the clock in the Projects header; install that
mod from its repo). `keys.json` binds Alt+N to the dialog, Alt+I to the kanban board, Alt+E to Neovim, Alt+Shift+P to the prompts palette, Ctrl+Shift+G to Agent Flow, and Shift+Enter in terminals to
Esc+Enter, which Claude Code reads as a line break (through tmux too).

## Prompts

`~/.config/herdr-app/prompts.json` is an array of `{ name, text }`. Without it the palette offers
`/code-review`, `/verify`, `/pr-comments` and `/simplify`.

```json
[
  { "name": "review", "text": "/code-review" },
  { "name": "tests", "text": "Run the tests and fix what fails." }
]
```

## Per-repo setup and teardown

Right-click a project → **Setup & teardown…** makes `~/.config/herdr-app/repos/<owner_repo>/setup.sh`
and `teardown.sh` (outside the repo, never committed). Setup runs in each new worktree's terminal
before its agent; teardown runs before a worktree is removed. Both get `HERDR_MAIN`,
`HERDR_WORKTREE`, `HERDR_BRANCH` and `HERDR_PARENT`.

## Kanban setup

`~/.config/herdr-app/kanban.json` says which tracker each project uses, by Herdr folder
(every project in it, later ones too) or by main checkout. One Jira site, through
[`acli`](https://developer.atlassian.com/cloud/acli/) (`acli jira auth login --web`), and
any number of Linear logins, one per workspace:

```json
{
  "jira": { "site": "acme.atlassian.net", "statuses": { "review": "In review" } },
  "linear": { "team": { "headerFile": "~/.config/herdr-app/linear-team.header" } },
  "folders": { "work": { "tracker": "jira" }, "team": { "tracker": "linear", "account": "team" } },
  "projects": { "~/projects/acme/api": { "tracker": "jira", "project": "API" } }
}
```

A Linear login is a file with one line, `Authorization: lin_api_...` (a personal API key from
Linear's settings), `chmod 600`; curl reads it, so the key never shows in `ps`. `statuses`
names the Jira status each column moves to when your workflow's names differ from To Do,
In Progress, In Review and Done.

`prompt` sets Start work's first prompt for the agent. `{key}`, `{title}`, `{url}` and `{status}`
come from the issue; the default is `"{key}: {title}\n{url}"`. For example,
`"prompt": "/plan {key}: {title}\n{url}"`.

## Tests

`node mods/agent-worktree/test/harness.mjs` and `node mods/projects-menu/test/harness.mjs` run the
create and remove paths against scratch repos with real git (gh and Herdr stubbed).
`node mods/nvim/test/harness.mjs` runs the Alt+E toggle's three states and the double press.
`node mods/kanban/test/harness.mjs` runs the kanban parsing, moves and Start work against fake
`acli` and `curl`. `scripts/test.sh` runs them all.

`pre-commit install` sets up the commit checks: JSON, secrets (gitleaks), the tests, and
words you never want committed, read from `.git/info/blocked-words` (one regex per line).

## Install

```sh
./install.sh
herdr-app do layout.switch --name orca
```

Edit here, then run `./install.sh` again: the app reloads the mods. Herdr's live
reload doesn't follow symlinks, so the script copies.

`./sync-orca.sh` copies the repos registered in Orca into the Projects tree, with Orca's
project groups as folders. Rerun it after adding repos in Orca: it adds what is new and
never removes a project or folder.

## Needs

- `git`, and `gh` signed in for PR and CI badges.
- Agents on PATH in a login shell (`zsh -lc`): the dialog finds agents there,
  because Herdr's own `installed` check reports none on this setup.
- Shells that don't attach tmux inside Herdr: in `.zshrc`, skip tmux autostart
  when `HC_TERMINAL_ID` is set. Otherwise agents land in a tmux session and Herdr
  can't see their status.

## Agent skills

Claude Code skills that go with the mods. Link the ones you want into `~/.claude/skills`:

| Skill | What it does |
| --- | --- |
| `herdr-orchestrate` | A lead agent creates worktrees, starts `claude-worker` and `claude-reviewer` agents with `hc run`, drains their reports and checks them against git, with a program store under `~/.herdr/orchestrate/<program>`. Its `needs.py` feeds the Orchestrators list and the `needs` panel. |
| `polish` | Runs deslop, simplify, no-comments, a complexity ratchet, the reviews and lint before a PR, and stamps the commit. Repo-specific checks go in `profiles/<owner>.md` (copy `TEMPLATE.md`). |
| `pr-comments` | Works through a PR's review comments: fixes, drafted replies, resolve. `scripts/pr_clean.py` says whether a PR is clean to merge. |
| `verify` | Proves a change works before a commit: runs the narrowest real tests, lint and type checks for the changed code and reads their output. `polish` ends with it. |
| `ci-debug` | Diagnoses failing CI on a PR or branch with `gh`: finds the failing step and its root cause, and proposes a fix. |
| `mutation-check` | Proves the tests pin each acceptance criterion: plants one bug per criterion, runs the tests, keeps a plant only when a test fails on an assertion, and restores every file. `polish` reruns it after a behavior fix. |
| `flag-rollout` | Rolls a feature flag out step by step while watching the logs, with a saved rollback per step. Provider, log tool and targeting go in `profiles/<project>.md` (copy `TEMPLATE.md`); PostHog notes are in `references/posthog.md`. |

```sh
for s in herdr-orchestrate polish pr-comments verify ci-debug mutation-check flag-rollout; do ln -s "$PWD/skills/$s" ~/.claude/skills/$s; done
ln -s "$PWD/skills/herdr-orchestrate/hc-templates" ~/.config/herdr-core/templates
```

The lead guard keeps a lead from starting a bare `claude` with `hc run` (which skips the
template) and from long `sleep`s. Add it to the `hooks` in `~/.claude/settings.json`:

```json
"PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command",
  "command": "~/.claude/skills/herdr-orchestrate/scripts/lead-guard.sh"}]}]
```

Requirements:

- herdr-core (`hc`), `gh`, `jq` and Python 3.11+.
- [pstack](https://github.com/michael-denyer/pstack-claude): the orchestrate, swarm, arena and
  interrogate playbooks `herdr-orchestrate` follows, and the deslop, simplify and no-comments
  steps of `polish`. `herdr-orchestrate` reads it from
  `~/.claude/plugins/marketplaces/pstack-claude`, where this install puts it:

  ```text
  /plugin marketplace add michael-denyer/pstack-claude
  /plugin install pstack@pstack-claude
  ```

- Claude Code's built-in [`/code-review`, `/security-review` and `/loop`](https://code.claude.com/docs/en/slash-commands),
  which `polish` and `pr-comments` call.
- The `/adversarial-review` plugin, for the `polish` step and the W5 drill that use it.
- [cccc](https://github.com/moznion/cccc) for the complexity ratchet in `polish`.
- [ai-memory](https://github.com/akitaonrails/ai-memory), optional: memory shared by the lead and
  its workers across sessions (its MCP server's `memory_query` is how `polish` reads a repo's
  gotchas), and decisions answered from its web inbox (`$AI_MEMORY_URL`). Without it, those
  steps are skipped.

These are copies of private skills, so a few steps name a skills repo of your own (`$SKILLS_REPO`).

## License

MIT, see `LICENSE`. The mods in `mods/agent-flow`, `mods/reviewer` and `mods/activity` come
from other projects and keep their own licenses: see the LICENSE file in each folder.