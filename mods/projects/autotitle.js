// Auto title: names each tab after its work, the way herdr-auto-title does for the TUI.
//   ~/projects/Esteira                  -> Esteira
//   a worktree on foc-149-weekly-digest -> Esteira › FOC-149
//   an agent working on it              -> Esteira › FOC-149 › Weekly CI digests
//   nvim editing api.py                 -> nvim › api.py
//   a shell at home                     -> Shell
// A tab you rename yourself is left alone; rename it to nothing to hand it back.
// tab.rename marks every tab as named, so the names this sets are remembered
// (localStorage) to tell them from yours.

import { spaces, panes, exec, home, run } from "herdr";

const MAX = 42;
const DEFAULT_BRANCHES = new Set(["main", "master", "trunk", "develop", "HEAD"]);
const OWN = "autotitle.own";

// A branch cut to what identifies it: the ticket if it has one, else its last part.
export function shortBranch(branch) {
  if (!branch || DEFAULT_BRANCHES.has(branch)) return null;
  const ticket = branch.match(/([A-Za-z]{2,}-\d+)/);
  if (ticket) return ticket[1].toUpperCase();
  const last = branch.split("/").pop();
  return last.length > 18 ? `${last.slice(0, 17)}…` : last;
}

// A program's terminal title without spinners, status glyphs, a tmux host prefix or an app tag.
export function cleanTitle(title, host) {
  let t = (title ?? "").trim();
  if (host && t.startsWith(`${host} | `)) t = t.slice(host.length + 3);
  t = t.replace(/^[^\p{L}\p{N}]+/u, "").replace(/^(OC|CC|claude|opencode|codex)\s*[|:·-]\s*/i, "").trim();
  return t;
}

const clip = (s) => (s.length > MAX ? `${s.slice(0, MAX - 1)}…` : s);

export class AutoTitle {
  constructor() {
    this.own = JSON.parse(localStorage.getItem(OWN) ?? "{}");
    this.repos = {}; // cwd -> repo name | null
    this.home = home();
    this.host = null;
  }

  async repoName(cwd, on) {
    if (cwd in this.repos) return this.repos[cwd];
    // A checkout made by Herdr's worktree mods: ~/.herdr/worktrees/<repo>/<branch>.
    const wt = cwd.match(/\/\.herdr\/worktrees\/([^/]+)\//);
    let name = wt ? wt[1] : null;
    if (!name) {
      const r = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }).catch(() => null);
      const common = r?.code === 0 ? r.stdout.trim() : null;
      name = common ? (common.endsWith("/.git") ? common.slice(0, -5) : common).split("/").pop() : null;
    }
    this.repos[cwd] = name;
    return name;
  }

  // The title a tab should have, from the pane that says most about it.
  async titleFor(tab, space, tabPanes) {
    const terms = tabPanes.filter((p) => p.terminal);
    const p = terms.find((p) => p.focused) ?? terms.find((p) => p.status === "working" || p.status === "blocked") ?? terms[0];
    if (!p) return null;
    const cwd = p.cwd ?? space.folder ?? "";
    const prog = p.program ?? {};
    if (prog.shell && !p.status && (cwd === this.home || !cwd)) return "Shell";
    const repo = cwd && cwd !== this.home ? (await this.repoName(cwd, space.machine)) ?? cwd.split("/").pop() : null;
    const branch = shortBranch(p.branch);
    // Multiplexers and attach clients say nothing themselves: name the tab after what runs in them.
    const wrapper = /^(tmux|hc|zellij|screen|herdr-core)$/i.test(prog.name ?? prog.key ?? "");
    if (prog.agent || p.status || wrapper) {
      const topic = cleanTitle(p.title, this.host);
      return clip([repo, branch, topic && topic !== prog.name ? topic : null].filter(Boolean).join(" › "));
    }
    if (prog.shell) return clip([repo, branch].filter(Boolean).join(" › "));
    return clip([prog.name, cleanTitle(p.title, this.host)].filter(Boolean).join(" › "));
  }

  async run() {
    if (this.host === null) this.host = (await exec("hostname", []).catch(() => null))?.stdout?.trim() ?? "";
    const all = panes();
    const seen = new Set();
    for (const s of spaces()) {
      for (const tab of s.tabs ?? []) {
        seen.add(tab.id);
        const mine = this.own[tab.id];
        // Named by someone else (or renamed since we last named it): theirs.
        if (tab.named && mine !== tab.name) { delete this.own[tab.id]; continue; }
        const want = await this.titleFor(tab, s, all.filter((p) => p.tab === tab.id));
        if (!want || want === tab.name) continue;
        this.own[tab.id] = want;
        run("tab.rename", { id: tab.id, name: want });
      }
    }
    for (const id of Object.keys(this.own)) if (!seen.has(id)) delete this.own[id];
    localStorage.setItem(OWN, JSON.stringify(this.own));
  }
}
