// Projects -> worktrees -> agents, as Orca groups them. A project is a git repo (its
// main checkout); under it every checkout `git worktree list` knows, with its PR and CI
// (from `gh`), its uncommitted +ins −del, and under it the agents of the spaces showing it.
// Spaces outside git go under "Other". Click a worktree to show it (a space is made for
// one without), a PR to open it in the browser, an agent to focus it, a project to fold
// it; + starts an agent in a new worktree of that project (the agent-worktree dialog).
// Optional folders group projects (folders.js); right-click a project or folder, or the
// header's folder button, for the projects-menu popup that edits them.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, panes, agents, exec, run, theme, openOverlay, layout, nextCommand, pickFolder, shared, setShared, notify, home } from "herdr";
import { AutoTitle } from "./autotitle.js";
import { readFolders, folderOf, FOLDERS } from "./folders.js";

const RANK = { blocked: 0, done: 1, working: 2, idle: 3 };
const ICON = (name) => `mods/workspace-chrome/${name}.svg`;
const inside = (p, dir) => p === dir || p.startsWith(dir + "/");
// A project or place id: "<machine>|<path>". Not NUL: shared state cuts strings at NUL.
const key = (on, path) => `${on ?? ""}|${path}`;
function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}
// The sidebar's rail goes by its width, as in the shipped mods (the toggle shrinks it to 44px).
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;
// The herdr-automations panel (a block in the panel stack, beside Files and Changes):
// shown, or hidden when it already is, as the tab bar does for those two.
function toggleAutomations() {
  const panel = find(layout(), "panel"), body = find(layout(), "panel-body");
  if (!body?.children?.some((c) => c.id === "automations")) return;
  if (panel && !panel.hidden && body.active === "automations") run("layout.hide", { id: "panel" });
  else { run("layout.select", { stack: "panel-body", child: "automations" }); run("layout.show", { id: "panel" }); }
}
// The projects-menu popup at the pointer, sized to its rows.
function menu(props, rows) {
  openOverlay({ mod: "projects-menu", kind: "popup", width: 280, height: props.kind === "new" ? 120 : 12 + rows * 29, props });
}
const worst = (statuses) => statuses.reduce((w, s) => ((RANK[s] ?? 4) < (RANK[w] ?? 4) ? s : w), null);

// Where a space is now: its first terminal's live folder, else where it was made.
function place(s) {
  const tabs = new Set((s.tabs ?? []).map((t) => t.id));
  return panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder || null;
}

async function git(cwd, args, on) {
  const r = await exec("git", ["--no-optional-locks", ...args], { cwd, on });
  return r.code === 0 ? (r.stdout ?? "").trim() : null;
}

// The repo a folder is in: { main, name }, or null outside git.
async function repoOf(folder, on) {
  const common = await git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"], on);
  if (!common) return null;
  const main = common.endsWith("/.git") ? common.slice(0, -5) : common;
  return { main, name: main.split("/").pop() };
}

// Its checkouts, the main one first: [{ path, branch }].
async function checkouts(main, on) {
  const out = await git(main, ["worktree", "list", "--porcelain"], on);
  if (!out) return [{ path: main, branch: null }];
  return out.split(/\n\n+/).map((block) => {
    const lines = block.split("\n");
    const path = lines.find((l) => l.startsWith("worktree "))?.slice(9);
    if (!path || lines.some((l) => l === "bare" || l.startsWith("prunable"))) return null;
    const branch = lines.find((l) => l.startsWith("branch "))?.slice(7).replace(/^refs\/heads\//, "") ?? "detached";
    return { path, branch };
  }).filter(Boolean);
}

async function diffstat(path, on) {
  const s = (await git(path, ["diff", "--shortstat", "HEAD"], on)) ?? "";
  const n = (re) => Number(s.match(re)?.[1] ?? 0);
  return { ins: n(/(\d+) insertion/), del: n(/(\d+) deletion/) };
}

// One check rollup as pass | fail | pending | null (no checks).
function ci(rollup) {
  if (!rollup?.length) return null;
  const FAIL = ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"];
  const WAIT = ["QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED", "EXPECTED"];
  if (rollup.some((c) => FAIL.includes(c.conclusion) || FAIL.includes(c.state))) return "fail";
  if (rollup.some((c) => WAIT.includes(c.status) || WAIT.includes(c.state) || (c.status && c.status !== "COMPLETED" && !c.conclusion))) return "pending";
  return "pass";
}

// The repo's PRs by head branch (an open one wins, then the newest): branch -> PR.
async function pullRequests(main, on) {
  const r = await exec("gh", ["pr", "list", "--state", "all", "--limit", "100", "--json", "number,state,isDraft,headRefName,title,url,statusCheckRollup"], { cwd: main, on });
  if (r.code !== 0) return {};
  const byBranch = {};
  for (const pr of JSON.parse(r.stdout || "[]")) {
    const had = byBranch[pr.headRefName];
    if (had && (had.state === "OPEN" || had.number > pr.number)) continue;
    byBranch[pr.headRefName] = { number: pr.number, state: pr.isDraft ? "DRAFT" : pr.state, title: pr.title, url: pr.url, ci: ci(pr.statusCheckRollup) };
  }
  return byBranch;
}

const KNOWN = "projects.known";
const ICONS = "projects.icons.v2"; // bump to look again after changing how icons are picked
// A worktree whose PR is merged or closed: its work is done, so it can be cleaned up.
const done = (r) => Boolean(!r.main && r.pr && (r.pr.state === "MERGED" || r.pr.state === "CLOSED"));

// Adds projects and folders from a file, for moving projects in from another tool:
//   { projects: [{ on, main, folder? }], folders: [{ name, path? }] }
// `folder` is a folder name; folders are matched by name and made when missing.
async function importProjects() {
  const file = `${home()}/.config/herdr-app/projects-import.json`;
  const r = await exec("cat", [file]);
  if (r.code !== 0) { notify({ title: `Nothing to import: ${file} not found` }); return; }
  const data = JSON.parse(r.stdout);
  const state = readFolders();
  const folders = [...state.folders];
  const of = { ...state.of };
  const byName = (name) => folders.find((f) => f.name.toLowerCase() === name.toLowerCase());
  for (const f of data.folders ?? []) {
    if (!byName(f.name)) folders.push({ id: `f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name: f.name, path: f.path ?? null });
  }
  const known = { ...(shared(KNOWN) ?? {}) };
  for (const p of data.projects ?? []) {
    const on = p.on || null;
    const k = key(on, p.main);
    known[k] = { on, main: p.main, name: p.main.split("/").pop() };
    if (p.folder) {
      let f = byName(p.folder);
      if (!f) { f = { id: `f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name: p.folder, path: null }; folders.push(f); }
      of[k] = f.id;
    }
  }
  setShared(FOLDERS, { folders, of });
  setShared(KNOWN, known);
  await exec("rm", ["-f", file]);
  setShared("projects.changed", Date.now());
  notify({ title: `Imported ${(data.projects ?? []).length} projects` });
}

export default class Projects extends View {
  init(_props, cx) {
    this.repos = {}; // key(on, place) -> { main, name } | null
    this.trees = {}; // key(on, main) -> { on, main, name, checkouts: [{ path, branch, ins, del }] }
    this.prs = {};   // key(on, main) -> branch -> PR
    this.folded = JSON.parse(localStorage.getItem("folded") ?? "{}");
    this.shown = new Set(); // tree keys of the projects drawn expanded, from the last render
    cx.timer.every(10000, (cx) => this.refresh(cx));
    cx.timer.every(60000, (cx) => this.refreshPRs(cx));
    // Tab names follow their work (autotitle.js); here because this mod is always in the layout.
    this.titles = new AutoTitle();
    // keys.json: "alt-a": "projects.automations".
    // "projects.import": merge ~/.config/herdr-app/projects-import.json, then delete it.
    cx.spawn(async () => {
      for (;;) {
        const c = await nextCommand();
        if (c === "automations") toggleAutomations();
        if (c === "import") await importProjects().catch((e) => notify({ title: `Import failed: ${e?.message ?? e}` }));
      }
    });
    cx.timer.every(3000, (cx) => {
      if (this.titling) return;
      this.titling = true;
      cx.spawn(async () => { try { await this.titles.run(); } catch {} finally { this.titling = false; } });
    });
    // Refresh as soon as a space opens, closes or moves, or another mod says the tree changed
    // (shared "projects.changed"), not just on the 10s tick. Waits while a refresh runs.
    cx.timer.every(700, (cx) => {
      const sig = spaces().map((s) => `${s.id}@${place(s)}`).join(",") + "#" + (shared("projects.changed") ?? "");
      this.publish();
      if (this.sig === undefined) this.sig = sig;
      else if (sig !== this.sig && !this.busy) { this.sig = sig; this.refresh(cx); }
    });
    this.refresh(cx, true);
  }

  refresh(cx, withPRs = false) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        const repos = {};
        for (const s of spaces()) {
          const at = place(s);
          if (!at) continue;
          const k = key(s.machine, at);
          repos[k] = k in this.repos ? this.repos[k] : await repoOf(at, s.machine).catch(() => null);
        }
        // Projects stay after their last space closes: remember every one seen (shared
        // "projects.known", { [key(on, main)]: { on, main, name } }) until Remove project.
        const known = { ...(shared(KNOWN) ?? {}) };
        let added = false;
        for (const [k, r] of Object.entries(repos)) {
          if (!r) continue;
          const on = k.slice(0, k.indexOf("|")) || null;
          const kk = key(on, r.main);
          if (!known[kk]) { known[kk] = { on, main: r.main, name: r.name }; added = true; }
        }
        if (added) setShared(KNOWN, known);
        const sources = [
          ...Object.entries(repos).filter(([, r]) => r).map(([k, r]) => [k.slice(0, k.indexOf("|")) || null, r]),
          ...Object.values(known).map((r) => [r.on ?? null, r]),
        ];
        // Git runs only for what you can see: projects with an open space, expanded ones,
        // and ones not loaded yet. The rest keep their last answer until expanded.
        const open = new Set(sources.slice(0, Object.values(repos).filter(Boolean).length).map(([on, r]) => key(on, r.main)));
        const trees = {};
        for (const [on, r] of sources) {
          const tk = key(on, r.main);
          if (trees[tk]) continue;
          if (this.trees[tk] && !open.has(tk) && !this.shown.has(tk)) { trees[tk] = this.trees[tk]; continue; }
          const list = await checkouts(r.main, on);
          for (const c of list) Object.assign(c, await diffstat(c.path, on));
          // The repo's identity across machines: origin as owner/repo, else its folder name.
          const url = (await git(r.main, ["remote", "get-url", "origin"], on)) ?? "";
          const same = url.replace(/\.git$/, "").split(/[/:]/).slice(-2).join("/").toLowerCase() || r.name.toLowerCase();
          // Branches pushed somewhere: they can have a PR made.
          const ups = (await git(r.main, ["for-each-ref", "--format=%(refname:short) %(upstream:short)", "refs/heads"], on)) ?? "";
          const pushed = new Set(ups.split("\n").filter((l) => l.split(" ")[1]).map((l) => l.split(" ")[0]));
          for (const c of list) c.pushed = pushed.has(c.branch);
          trees[tk] = { on, main: r.main, name: r.name, same, github: /github\.com/.test(url) ? same : null, checkouts: list };
        }
        const fresh = Object.keys(trees).some((k) => !(k in this.prs));
        this.repos = repos;
        this.trees = trees;
        this.open = open;
        if (withPRs || fresh) this.refreshPRs(cx);
        this.findIcons(cx);
      } finally { this.busy = false; }
      cx.notify();
    });
  }

  // shared "projects.index": every worktree with its space, PR and agents, for the jump mod.
  publish() {
    const index = this.model().filter((p) => !p.other).flatMap((p) => p.rows.map((r) => ({
      project: p.name, machine: r.on ?? null, path: r.path, branch: r.branch, main: r.main,
      space: r.space?.id ?? null,
      pr: r.pr ? { number: r.pr.number, state: r.pr.state, title: r.pr.title } : null,
      agents: r.agents.map((a) => ({ terminal: a.address ?? a.terminal ?? a.id, name: a.name ?? a.app ?? "agent", status: a.status, title: a.title || a.tab_name || "" })),
    })));
    const json = JSON.stringify(index);
    if (json !== this.published) { this.published = json; setShared("projects.index", index); }
  }

  // A repo's icon, once per repo: a logo or favicon file in this computer's copy, else the
  // GitHub owner's avatar when the owner is an organization. Kept in mods/projects/.icons
  // (install.sh skips dot folders) and listed in shared "projects.icons" ("" = none found).
  findIcons(cx) {
    const icons = shared(ICONS) ?? {};
    const byRepo = {};
    for (const tr of Object.values(this.trees)) if (!byRepo[tr.same] || !tr.on) byRepo[tr.same] = tr;
    const todo = Object.values(byRepo).filter((tr) => !(tr.same in icons) && !this.iconing?.has(tr.same));
    if (!todo.length) return;
    this.iconing ??= new Set();
    for (const tr of todo) this.iconing.add(tr.same);
    cx.spawn(async (cx) => {
      const dir = `${home()}/.config/herdr-app/mods/projects/.icons`;
      await exec("mkdir", ["-p", dir]);
      const found = {};
      for (const tr of todo) {
        const slug = tr.same.replace(/[^a-z0-9._-]+/g, "_");
        // Square app icons first (apple-touch-icon is opaque, so it reads on a dark sidebar),
        // then the organization's avatar, and a logo only as a last resort: logos are
        // usually wide wordmarks that shrink to a smear at 18px.
        const files = tr.on ? [] : ((await git(tr.main, ["ls-files"], null)) ?? "").split("\n")
          .filter((f) => /\.(svg|png)$/i.test(f) && !/node_modules|test|fixture|vendor|email/i.test(f));
        const rank = [/(^|\/)apple-touch-icon[^/]*\.png$/i, /(^|\/)(favicon|icon|app-icon)[^/]*\.png$/i, /(^|\/)(favicon|icon|app-icon)\.svg$/i];
        const pickBy = (re) => files.filter((f) => re.test(f)).sort((a, b) => a.split("/").length - b.split("/").length || a.length - b.length)[0];
        const copy = async (f) => {
          const ext = f.split(".").pop().toLowerCase();
          return (await exec("cp", [`${tr.main}/${f}`, `${dir}/${slug}.${ext}`])).code === 0 ? `mods/projects/.icons/${slug}.${ext}` : "";
        };
        let rel = "";
        for (const re of rank) { const f = pickBy(re); if (f) { rel = await copy(f); break; } }
        if (!rel && tr.github) {
          const owner = tr.github.split("/")[0];
          const type = await exec("gh", ["api", `users/${owner}`, "--jq", ".type"]);
          if (type.code === 0 && type.stdout.trim() === "Organization") {
            const got = await exec("curl", ["-sfL", "-o", `${dir}/${slug}.png`, `https://github.com/${owner}.png?size=64`]);
            if (got.code === 0) rel = `mods/projects/.icons/${slug}.png`;
          }
        }
        if (!rel) { const f = pickBy(/(^|\/)logo\.(svg|png)$/i); if (f) rel = await copy(f); }
        found[tr.same] = rel;
      }
      setShared(ICONS, { ...(shared(ICONS) ?? {}), ...found });
      cx.notify();
    });
  }

  refreshPRs(cx) {
    cx.spawn(async (cx) => {
      // Like git: only projects open or expanded, and ones never asked.
      const prs = {};
      for (const [k, tr] of Object.entries(this.trees)) {
        const wanted = !(k in this.prs) || this.open?.has(k) || this.shown.has(k);
        prs[k] = wanted ? await pullRequests(tr.main, tr.on).catch(() => ({})) : this.prs[k];
      }
      this.prs = prs;
      cx.notify();
    });
  }

  // The live tree: projects, each checkout with its spaces' agents and its PR.
  model() {
    const all = spaces();
    const ags = agents();
    const used = new Set();
    const perTree = Object.entries(this.trees).map(([k, tr]) => {
      const rows = tr.checkouts.map((c, i) => {
        // The spaces showing this checkout: their place is in it and in no deeper checkout.
        const mine = all.filter((s) => (s.machine ?? null) === tr.on && (() => {
          const at = place(s);
          return at && inside(at, c.path) && !tr.checkouts.some((o) => o.path.length > c.path.length && inside(at, o.path));
        })());
        mine.forEach((s) => used.add(s.id));
        const ids = new Set(mine.map((s) => s.id));
        const rowAgents = ags.filter((a) => ids.has(a.space));
        return {
          ...c, main: i === 0, on: tr.on, repo: tr.main, tree: k, github: tr.github,
          spaceIds: [...ids],
          space: mine.find((s) => s.active) ?? mine[0] ?? null,
          active: mine.some((s) => s.active),
          agents: rowAgents,
          status: worst(rowAgents.map((a) => a.status)),
          pr: i === 0 ? null : (this.prs[k] ?? {})[c.branch] ?? null,
        };
      });
      // Main first, then the ones with a space, then the rest; each by attention.
      rows.sort((a, b) => b.main - a.main || Boolean(b.space) - Boolean(a.space) || (RANK[a.status] ?? 4) - (RANK[b.status] ?? 4));
      return { ...tr, id: k, rows };
    });
    // One project per repo: the same origin on several machines joins into one, this
    // computer's copy first. Each row keeps its machine (r.on).
    const joined = [];
    for (const p of perTree.sort((a, b) => Boolean(a.on) - Boolean(b.on) || (a.on ?? "").localeCompare(b.on ?? ""))) {
      const into = joined.find((j) => j.same === p.same);
      const member = { id: p.id, on: p.on, main: p.main };
      if (!into) { joined.push({ ...p, members: [member], machines: [p.on] }); continue; }
      into.members.push(member);
      into.machines.push(p.on);
      into.rows = [...into.rows, ...p.rows];
    }
    const names = shared("projects.names") ?? {};
    const labels = shared("projects.labels") ?? {};
    for (const p of joined) {
      p.label = names[p.same] ?? null;
      p.repoName = p.name;
      if (p.label) p.name = p.label;
      for (const r of p.rows) r.label = labels[r.path] ?? null;
    }
    const remoteOnly = (p) => p.machines.every(Boolean);
    for (const p of joined) {
      p.remote = p.machines.some(Boolean);
      p.joined = p.machines.length > 1;
      p.rows.sort((a, b) => b.main - a.main || Boolean(a.on) - Boolean(b.on) || Boolean(b.space) - Boolean(a.space) || (RANK[a.status] ?? 4) - (RANK[b.status] ?? 4));
      if (remoteOnly(p)) p.on = p.machines[0];
    }
    const projects = joined;
    const other = all.filter((s) => !used.has(s.id)).map((s) => {
      const rowAgents = ags.filter((a) => a.space === s.id);
      return { path: place(s) ?? "", branch: s.name, space: s, active: s.active, agents: rowAgents, status: worst(rowAgents.map((a) => a.status)), pr: null };
    });
    if (other.length) projects.push({ id: "other", on: null, main: "", name: "Other", rows: other, other: true });
    const rank = (p) => Math.min(...p.rows.map((r) => RANK[r.status] ?? 4), 4);
    return projects.sort((a, b) => (a.other - b.other) || rank(a) - rank(b) || a.name.localeCompare(b.name));
  }

  fold(id, cx) {
    this.folded[id] = !this.folded[id];
    localStorage.setItem("folded", JSON.stringify(this.folded));
    cx.notify();
    // Expanding shows what may be stale: refresh once it's drawn (and so in this.shown).
    if (!this.folded[id]) cx.timer.after(150, (cx) => this.refresh(cx, true));
  }

  // --- pieces ---------------------------------------------------------------

  statusIcon(status, t, fallback) {
    if (status === "working") return svg(ICON("spinner")).size(12).flex_none().text_color(t.working).spin(900);
    if (status === "blocked") return div().size(8).mx(2).flex_none().rounded(4).bg(t.blocked);
    if (status === "done") return svg(ICON("check")).size(12).flex_none().text_color(t.done);
    return fallback;
  }

  tile(p, t) {
    const icon = !p.other && p.same ? (shared(ICONS) ?? {})[p.same] : null;
    if (icon) return div().size(18).flex_none().rounded(5).overflow_hidden().child(image(icon).size(18));
    const colors = [t.ansi4, t.ansi5, t.ansi6, t.ansi2, t.ansi3, t.ansi1];
    const hue = colors[[...p.name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % colors.length];
    return div().size(18).flex_none().rounded(5).bg(p.other ? t.raised : hue).flex().items_center().justify_center()
      .text_size(10.5).font_semibold().text_color(p.other ? t.muted : t.background).child(p.name.slice(0, 1).toUpperCase());
  }

  prChip(pr, on, t) {
    const color = { OPEN: t.ansi2, DRAFT: t.dim, MERGED: t.ansi5, CLOSED: t.ansi1 }[pr.state] ?? t.dim;
    const check =
      pr.ci === "pass" ? svg(ICON("check")).size(10).text_color(t.ansi2)
      : pr.ci === "fail" ? svg(ICON("x")).size(10).text_color(t.ansi1)
      : pr.ci === "pending" ? svg(ICON("spinner")).size(10).text_color(t.ansi3).spin(1200)
      : null;
    return h_flex().id(`pr-${pr.number}`).flex_none().h(17).px(5).gap(3).items_center().rounded(4).cursor_pointer()
      .bg(t.raised).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); exec("xdg-open", [pr.url]); })
      .child(svg("mods/projects/pr.svg").size(10).text_color(color))
      .child(div().text_color(color).child(`#${pr.number}`))
      .when(Boolean(check), (el) => el.child(check));
  }

  agentRow(a, t) {
    const p = a.program ?? {};
    const icon = p.icon
      ? (p.tint ? svg(p.icon).size(12).flex_none().text_color(t.muted) : image(p.icon).w(12).h(12).flex_none())
      : svg(ICON("terminal")).size(12).flex_none().text_color(t.dim);
    const note = { blocked: ["needs you", t.blocked], done: ["done", t.done] }[a.status];
    // Quiet agents fade (after herdr-radar): idle 30m dims the name, 2h dims the row.
    const tab = spaces().flatMap((s) => s.tabs ?? []).find((x) => x.id === a.tab);
    const quiet = a.status === "idle" && tab?.changed_at ? (Date.now() - tab.changed_at) / 60000 : 0;
    const nameColor = quiet > 120 ? t.dim : quiet > 30 ? t.muted : t.foreground;
    return h_flex().id(`a-${a.address}`).h(24).pl(36).pr(8).gap(7).items_center().rounded(6).cursor_pointer()
      .when(a.focused, (el) => el.bg(t.selected)).hover((el) => el.bg(t.hover))
      .on_click(() => run("agent.focus", { terminal: a.address }))
      .child(this.statusIcon(a.status, t, icon))
      .child(div().flex_none().text_color(nameColor).child(p.name ?? a.app ?? "agent"))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(quiet > 120 ? t.border : t.dim).child(a.title || a.tab_name))
      .when(quiet > 30, (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(quiet > 1440 ? `${Math.floor(quiet / 1440)}d` : quiet > 60 ? `${Math.floor(quiet / 60)}h` : `${Math.floor(quiet)}m`)))
      .when(Boolean(note), (el) => el.child(div().flex_none().text_size(10.5).text_color(note[1]).child(note[0])));
  }

  // Worktrees nest under the worktree they were made from (shared "projects.parents",
  // written by the agent-worktree dialog). A missing parent puts the child at the top.
  nested(p, t) {
    const parents = shared("projects.parents") ?? {};
    const paths = new Set(p.rows.map((r) => r.path));
    const parentOf = (r) => (!r.main && paths.has(parents[r.path]) && parents[r.path] !== r.path ? parents[r.path] : null);
    const kids = (path) => p.rows.filter((r) => parentOf(r) === path);
    const seen = new Set();
    const branch = (r) => {
      if (seen.has(r.path)) return null; // a cycle in hand-edited state
      seen.add(r.path);
      const children = kids(r.path).map(branch).filter(Boolean);
      return v_flex()
        .child(this.worktreeRow(p, r, p.rows.indexOf(r), t))
        .when(children.length > 0, (el) => el.child(v_flex().ml(14).pl(4).border_l(1).border_color(t.border).children(children)));
    };
    return p.rows.filter((r) => !parentOf(r)).map(branch).filter(Boolean);
  }

  // What projects-menu needs to remove a worktree.
  wt(r) {
    return { path: r.path, branch: r.branch, label: r.label, main: r.repo, on: r.on ?? null, spaces: r.spaceIds ?? [], agents: r.agents.length };
  }

  worktreeRow(p, r, i, t) {
    const lead = this.statusIcon(r.status, t, svg(ICON("git-branch")).size(12).flex_none().text_color(r.space ? t.muted : t.dim));
    // A note from the agent-worktree dialog stands in when there's no PR.
    const note = (shared("projects.notes") ?? {})[r.path];
    const sub = r.pr ? r.pr.title : note ? note : r.main ? "main checkout" : r.space ? null : "no space · click to open";
    return v_flex()
      .child(v_flex().id(`w-${p.id}-${i}`).py(4).pr(8).gap(2).rounded(7).cursor_pointer()
        // The active one gets a 2px accent bar; the others pad the same 2px so text lines up.
        .when(r.active, (el) => el.pl(12).border_l(2).border_color(t.accent).bg(t.selected))
        .when(!r.active, (el) => el.pl(14))
        .hover((el) => el.bg(t.hover))
        .on_click(() => r.space ? run("space.select", { id: r.space.id }) : run("space.new", { folder: r.path, machine: r.on ?? null }))
        .when(!p.other && !r.main, (el) => el.on_mouse_down("right", () => menu({ kind: "worktree", worktree: {
          ...this.wt(r) } }, 3)))
        .child(h_flex().h(20).gap(7).items_center()
          .child(lead)
          .child(div().flex_1().min_w(0).truncate().text_color(r.space ? t.foreground : t.muted).child(r.label ?? r.branch ?? "detached"))
          .when(Boolean(r.label), (el) => el.child(div().flex_none().max_w(90).truncate().text_size(10.5).text_color(t.dim).child(r.branch ?? "")))
          // Rows on another machine say which.
          .when(Boolean(r.on), (el) => el.child(h_flex().flex_none().gap(3).items_center().text_size(10.5).text_color(t.dim)
            .child(svg(ICON("server")).size(10))
            .child(div().max_w(60).truncate().child(r.on))))
          .when(Boolean(r.ins || r.del), (el) => el.child(h_flex().flex_none().gap(4).text_size(11)
            .child(div().text_color(t.ansi2).child(`+${r.ins}`))
            .child(div().text_color(t.ansi1).child(`−${r.del}`))))
          // A child worktree: branches from this one and nests under it.
          .when(!p.other && !r.main, (el) => el.child(div().id(`child-${p.id}-${i}`).flex_none().p(2).rounded(5).text_color(t.dim)
            .hover((s) => s.bg(t.raised).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "agent-worktree", kind: "dialog", width: 560, height: 0.86, props: { folder: r.path, machine: r.on ?? null, parent: r.path } }); })
            .child(svg(ICON("plus")).size(12)))))
        .when(Boolean(r.pr || sub || (!r.main && r.pushed && r.github)), (el) => el.child(h_flex().h(17).pl(19).gap(6).items_center().text_size(11)
          .when(Boolean(r.pr), (el) => el.child(this.prChip(r.pr, r.on ?? null, t)))
          .when(Boolean(!r.main && !r.pr && r.pushed && r.github), (el) => el.child(h_flex().id(`mkpr-${p.id}-${i}`).flex_none().h(17).px(5).gap(3)
            .items_center().rounded(4).cursor_pointer().bg(t.raised).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
            // GitHub's compare page, opened here: works for a branch on any machine.
            .on_click((_e, cx) => { cx.stop_propagation(); exec("xdg-open", [`https://github.com/${r.github}/compare/${encodeURIComponent(r.branch)}?expand=1`]); })
            .child(svg("mods/projects/pr.svg").size(10))
            .child("Create PR")))
          .when(done(r), (el) => el.child(h_flex().id(`clean-${p.id}-${i}`).flex_none().h(17).px(5).gap(3).items_center().rounded(4)
            .cursor_pointer().bg(t.raised).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); menu({ kind: "worktree", worktree: { ...this.wt(r), cleanup: r.pr } }, 6); })
            .child(svg(ICON("archive")).size(10))
            .child("Clean up")))
          .when(Boolean(sub), (el) => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(sub))))))
      .children(r.agents.map((a) => this.agentRow(a, t)));
  }

  project(p, t) {
    const folded = this.folded[p.id];
    if (!folded && !p.other) for (const m of p.members) this.shown.add(m.id);
    const needs = p.rows.reduce((n, r) => n + r.agents.filter((a) => a.status === "blocked").length, 0);
    return v_flex().gap(1)
      .child(h_flex().id(`p-${p.id}`).h(30).px(6).gap(8).items_center().rounded(7).cursor_pointer()
        .hover((el) => el.bg(t.hover))
        .on_click((_e, cx) => this.fold(p.id, cx))
        .when(!p.other, (el) => el.on_mouse_down("right", () => menu({ kind: "project", project: {
          id: p.id, ids: p.members.map((m) => m.id), main: p.main, name: p.name, on: p.on, same: p.same, label: p.label, repoName: p.repoName,
          cleanup: p.rows.filter(done).map((r) => ({ ...this.wt(r), pr: r.pr.number, state: r.pr.state })),
          spaces: p.rows.flatMap((r) => r.spaceIds ?? []),
          agents: p.rows.reduce((n, r) => n + r.agents.length, 0),
        } }, p.rows.some(done) ? Math.max(readFolders().folders.length + 6, 9) : readFolders().folders.length + 5)))
        .child(svg(ICON(folded ? "chevron-right" : "chevron-down")).size(11).flex_none().text_color(t.dim))
        .child(this.tile(p, t))
        .child(div().flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground).child(p.name))
        // Where it lives: a server icon when it's on another machine, and a monitor beside it
        // when it's here too. Each worktree row names its machine.
        .when(Boolean(p.remote), (el) => el.child(h_flex().flex_none().gap(2).items_center().text_color(t.dim)
          .when(Boolean(p.joined && p.machines.includes(null)), (el) => el.child(svg(ICON("monitor")).size(11)))
          .child(svg(ICON("server")).size(11))))
        .when(needs > 0, (el) => el.child(div().flex_none().h(16).px(5).rounded(8).bg(t.blocked).text_size(10.5).font_semibold().text_color(t.background).child(String(needs))))
        .when(!needs, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(String(p.rows.length))))
        .when(!p.other, (el) => el.child(div().id(`new-${p.id}`).flex_none().p(3).rounded(5).text_color(t.dim)
          .hover((s) => s.bg(t.raised).text_color(t.foreground))
          .on_click((_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "agent-worktree", kind: "dialog", width: 560, height: 0.86, props: { folder: p.main, machine: p.on } }); })
          .child(svg(ICON("plus")).size(13)))))
      .when(!folded, (el) => el.children(this.nested(p, t)));
  }

  // A folder's +: pick a repo on this computer, open a space in it, and file it here.
  addToFolder(f, cx) {
    cx.spawn(async (cx) => {
      const dir = await pickFolder({ prompt: `Add a project to ${f.name}` });
      if (!dir) return;
      const repo = await repoOf(dir, null);
      if (!repo) { notify({ title: "Not a git repository", body: dir, level: "warning" }); return; }
      const s = readFolders();
      setShared(FOLDERS, { folders: s.folders, of: { ...s.of, [key(null, repo.main)]: f.id } });
      if (!spaces().some((sp) => !sp.machine && place(sp) && inside(place(sp), repo.main))) run("space.new", { folder: repo.main });
      this.refresh(cx);
    });
  }

  folder(f, projects, t) {
    const id = `folder:${f.id}`;
    const folded = this.folded[id];
    const needs = projects.reduce((n, p) => n + p.rows.reduce((m, r) => m + r.agents.filter((a) => a.status === "blocked").length, 0), 0);
    return v_flex().gap(2)
      .child(h_flex().id(id).h(30).px(6).gap(8).items_center().rounded(7).cursor_pointer()
        .hover((el) => el.bg(t.hover))
        .on_click((_e, cx) => this.fold(id, cx))
        .on_mouse_down("right", () => menu({ kind: "folder", folder: f.id }, f.path ? 3 : 2))
        .child(svg(ICON(folded ? "chevron-right" : "chevron-down")).size(11).flex_none().text_color(t.dim))
        .child(svg(ICON("folder")).size(15).flex_none().text_color(t.accent))
        .child(div().flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground).child(f.name))
        .when(needs > 0, (el) => el.child(div().flex_none().h(16).px(5).rounded(8).bg(t.blocked).text_size(10.5).font_semibold().text_color(t.background).child(String(needs))))
        .when(!needs, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(String(projects.length))))
        .child(div().id(`add-${f.id}`).flex_none().p(3).rounded(5).text_color(t.dim)
          .hover((s) => s.bg(t.raised).text_color(t.foreground))
          .on_click((_e, cx) => { cx.stop_propagation(); this.addToFolder(f, cx); })
          .child(svg(ICON("plus")).size(13))))
      .when(!folded, (el) => el.child(v_flex().ml(12).pl(4).border_l(1).border_color(t.border).gap(6)
        .children(projects.map((p) => this.project(p, t)))
        .when(projects.length === 0, (el) => el.child(div().px(8).py(4).text_size(11.5).text_color(t.dim)
          .child(f.path ? "No open projects here yet" : "Empty: + adds a project, or right-click one to move it here")))));
  }

  // The rail: each project's tile, then one square per worktree with a space, showing its status.
  rail(projects, t) {
    return v_flex().id("projects").size_full().bg(t.chrome).pt(6).gap(6).items_center().overflow_y_scroll()
      .children(projects.map((p) => v_flex().gap(3).items_center()
        .child(div().relative().child(this.tile(p, t))
          .when(p.rows.some((r) => r.agents.some((a) => a.status === "blocked")), (el) => el.child(
            div().absolute().top(-3).right(-3).size(8).rounded(4).bg(t.blocked).border(1).border_color(t.chrome))))
        .children(p.rows.filter((r) => r.space).map((r, i) =>
          div().id(`rw-${p.id}-${i}`).size(28).flex().items_center().justify_center().rounded(7).cursor_pointer()
            .when(r.active, (el) => el.bg(t.selected).border(1).border_color(t.accent))
            .hover((el) => el.bg(t.hover))
            .on_click(() => run("space.select", { id: r.space.id }))
            .child(this.statusIcon(r.status, t, svg(ICON("git-branch")).size(13).text_color(r.active ? t.foreground : t.dim)))))));
  }

  // Folders first (by name), each with its projects; then projects in no folder.
  grouped(projects, t) {
    const state = readFolders();
    const inFolder = new Map(projects.map((p) => [p, p.other ? null : folderOf(state, p)]));
    const folders = [...state.folders].sort((a, b) => a.name.localeCompare(b.name))
      .map((f) => this.folder(f, projects.filter((p) => inFolder.get(p)?.id === f.id), t));
    return [...folders, ...projects.filter((p) => !inFolder.get(p)).map((p) => this.project(p, t))];
  }

  render() {
    const t = theme();
    const projects = this.model();
    this.shown = new Set();
    if (narrow()) return this.rail(projects, t);
    return v_flex().id("projects").size_full().bg(t.chrome).text_size(12.5).px(6).pb(6).gap(8).overflow_y_scroll()
      .child(h_flex().h(30).px(8).gap(2).items_center().text_size(11.5).text_color(t.dim).child(div().flex_1().child("Projects"))
        .child(div().id("new-folder").p(3).rounded(5).cursor_pointer().hover((s) => s.bg(t.raised).text_color(t.foreground))
          .on_click(() => menu({ kind: "new" }, 0))
          .child(svg(ICON("folder-plus")).size(13)))
        .when(Boolean(find(layout(), "panel-body")?.children?.some((c) => c.id === "automations")), (el) => el.child(
          div().id("automations").p(3).rounded(5).cursor_pointer().hover((s) => s.bg(t.raised).text_color(t.foreground))
            .on_click(() => toggleAutomations())
            .child(svg(ICON("clock")).size(13))))
        // The overview dialog: every machine's load and every agent and PR at once.
        .child(div().id("overview").p(3).rounded(5).cursor_pointer().hover((s) => s.bg(t.raised).text_color(t.foreground))
          .on_click(() => openOverlay({ mod: "overview", kind: "dialog", width: 0.8, height: 0.8 }))
          .child(svg("mods/overview/activity.svg").size(13))))
      .children(this.grouped(projects, t))
      .when(projects.length === 0, (el) => el.child(div().p(8).text_color(t.dim).child("No spaces yet. Alt+N starts an agent in a new worktree.")));
  }
}
