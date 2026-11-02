# herdr-mods

Mods for the Herdr desktop app (herdr-app on herdr-core) that give it an Orca-style
workflow: agents in git worktrees, grouped by project, with their PRs and CI.

| Mod | What it does |
| --- | --- |
| `agent-worktree` | **Alt+N**: a task, a branch (from the task unless you type one) and an agent. Creates the worktree under `~/.herdr/worktrees/<repo>/<branch>`, opens a space on it and starts the agent with the task as its first message. |
| `projects` | Sidebar tree: (folders →) projects → worktrees → agents. Status per worktree and agent, uncommitted `+ins −del`, PR number, state and CI from `gh` (click to open). Quiet agents fade. Collapses to a rail with the sidebar. Also names tabs after their work (`autotitle.js`): `Esteira › FOC-149 › Weekly CI digests`. |
| `projects-menu` | The popup for the Projects tree's folders: right-click a project to move it into a folder (or make one) or remove it (closes its spaces; files stay), right-click a folder to rename or delete it, or the folder button in the header for a new one. A folder named with a path (`~/projects/acme`) collects every project under it. |
| `orca-tabs` | Herdr's tab bar (`mod.clone tabs`) with an **Automations** button beside Files and Changes when the layout has the herdr-automations panel. |

`layouts/orca.json` is Herdr's main layout with `projects` in place of Spaces and
Agents, and a slot for the [herdr-automations](https://github.com/DnzzL/herdr-automations)
panel beside Files and Changes (**Alt+A** or the clock in the Projects header; install that
mod from its repo). `keys.json` binds Alt+N to the dialog, and Shift+Enter in terminals to
Esc+Enter, which Claude Code reads as a line break (through tmux too).

## Install

```sh
./install.sh
herdr-app do layout.switch --name orca
```

Edit here, then run `./install.sh` again: the app reloads the mods. Herdr's live
reload doesn't follow symlinks, so the script copies.

## Needs

- `git`, and `gh` signed in for PR and CI badges.
- Agents on PATH in a login shell (`zsh -lc`): the dialog finds agents there,
  because Herdr's own `installed` check reports none on this setup.
- Shells that don't attach tmux inside Herdr: in `.zshrc`, skip tmux autostart
  when `HC_TERMINAL_ID` is set. Otherwise agents land in a tmux session and Herdr
  can't see their status.
