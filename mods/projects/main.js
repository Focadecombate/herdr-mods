// Projects -> worktrees -> agents, as Orca groups them. A project is a git repo (its
// main checkout); under it every checkout `git worktree list` knows, with its PR and CI
// (from `gh`), its uncommitted +ins −del, and under it the agents of the spaces showing it.
// Spaces outside git go under "Other". Click a worktree to show it (a space is made for
// one without), a PR to open it in the browser, an agent to focus it, a project to fold
// it; + starts an agent in a new worktree of that project (the agent-worktree dialog).
// Optional folders group projects (folders.js); right-click a project or folder, or the
// header's folder button, for the projects-menu popup that edits them.
//
// data.js scans git and gh, model.js joins that with spaces and agents (and publishes
// "projects.index"), view.js draws it. This file wires timers and commands.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { Alerts } from "./alerts.js";
import { spaces, agents, terminals, panes, run, theme, openOverlay, layout, nextCommand, pickFolder, shared, setShared, notify } from "herdr";
import { AutoTitle } from "./autotitle.js";
import { readFolders, FOLDERS } from "./folders.js";
import { scan, scanPRs, importProjects, findIcons, repoOf, leadNeeds } from "./data.js";
import { buildModel, publish, orchestrators } from "./model.js";
import { menu, rail, grouped, cleanable, orchestratorSection } from "./view.js";
import { ICON, inside, key, place } from "./util.js";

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

export default class Projects extends View {
  init(_props, cx) {
    this.repos = {}; // key(on, place) -> { main, name } | null
    this.trees = {}; // key(on, main) -> tree (data.js scan)
    this.prs = {};   // key(on, main) -> branch -> PR
    this.folded = JSON.parse(localStorage.getItem("folded") ?? "{}");
    // Lead agents seen so far, so a lead stays listed after its workers are removed.
    this.leads = new Set(JSON.parse(localStorage.getItem("leads") ?? "[]"));
    this.orch = []; // the Orchestrators section, computed in refresh() rather than on each render
    this.pinned = new Set(); // the leads' spaces, kept out of Other
    this.shown = new Set(); // tree keys of the projects drawn expanded, from the last render
    this.iconing = new Set();
    cx.timer.every(10000, (cx) => this.refresh(cx));
    cx.timer.every(60000, (cx) => this.refreshPRs(cx));
    this.needs = {}; // lead address -> its program's needs.json
    cx.timer.every(30000, (cx) => this.refreshNeeds(cx));
    cx.timer.after(3000, (later) => this.refreshNeeds(later ?? cx));
    // Tab names follow their work (autotitle.js); here because this mod is always in the layout.
    this.titles = new AutoTitle();
    this.alerts = new Alerts();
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
      const ps = panes();
      const sig = spaces().map((s) => `${s.id}@${place(s, ps)}`).join(",") + "#" + (shared("projects.changed") ?? "");
      const projects = this.model();
      publish(this, projects);
      this.alerts.tick(agents(), projects);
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
        const { repos, trees, open } = await scan(this);
        const fresh = Object.keys(trees).some((k) => !(k in this.prs));
        this.repos = repos;
        this.trees = trees;
        this.open = open;
        this.scanOrchestrators();
        if (withPRs || fresh) this.refreshPRs(cx);
        cx.spawn(async (cx) => { if (await findIcons(this.trees, this.iconing)) cx.notify(); });
      } finally { this.busy = false; }
      cx.notify();
    });
  }

  refreshNeeds(cx) {
    cx.spawn(async (cx) => {
      if (!this.orch) this.scanOrchestrators();
      this.needs = await leadNeeds([...this.leads]).catch(() => ({}));
      // The Needs panel tab (mods/needs) draws these; oldest need first across leads.
      const list = (this.orch ?? []).filter((o) => this.needs[o.address])
        .map((o) => ({ address: o.address, name: o.name, ...this.needs[o.address] }))
        .sort((a, b) => (a.needs[0]?.first_seen ?? "~").localeCompare(b.needs[0]?.first_seen ?? "~"));
      if (JSON.stringify(list) !== JSON.stringify(shared("orch.needs") ?? [])) setShared("orch.needs", list);
      cx.notify();
    });
  }

  refreshPRs(cx) {
    cx.spawn(async (cx) => {
      this.prs = await scanPRs(this);
      cx.notify();
    });
  }

  scanOrchestrators() {
    const { list, seen } = orchestrators(terminals(), agents(), spaces(), this.leads);
    if ([...seen].join() !== [...this.leads].join()) { this.leads = seen; localStorage.setItem("leads", JSON.stringify([...seen])); }
    this.orch = list;
    this.pinned = new Set(list.map((o) => o.space).filter(Boolean));
  }

  model() {
    return buildModel(this.trees, this.prs, this.pinned);
  }

  fold(id, cx) {
    this.folded[id] = !this.folded[id];
    localStorage.setItem("folded", JSON.stringify(this.folded));
    cx.notify();
    // Expanding shows what may be stale: refresh once it's drawn (and so in this.shown).
    if (!this.folded[id]) cx.timer.after(150, (cx) => this.refresh(cx, true));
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
      if (!spaces().some((sp) => !sp.machine && place(sp) && inside(place(sp), repo.main))) run("space.new", { folder: repo.main, machine: "" });
      this.refresh(cx);
    });
  }

  render() {
    const t = theme();
    const projects = this.model();
    const cleanup = cleanable(projects);
    this.shown = new Set();
    if (narrow()) return rail(projects, t);
    return v_flex().id("projects").size_full().bg(t.chrome).text_size(12.5).px(6).pb(6).gap(8).overflow_y_scroll()
      .child(h_flex().h(30).px(8).gap(2).items_center().text_size(11.5).text_color(t.dim).child(div().flex_1().child("Projects"))
        .child(div().id("new-folder").p(3).rounded(5).cursor_pointer().hover((s) => s.bg(t.raised).text_color(t.foreground))
          .on_click(() => menu({ kind: "new" }, 0))
          .child(svg(ICON("folder-plus")).size(13)))
        .when(Boolean(find(layout(), "panel-body")?.children?.some((c) => c.id === "automations")), (el) => el.child(
          div().id("automations").p(3).rounded(5).cursor_pointer().hover((s) => s.bg(t.raised).text_color(t.foreground))
            .on_click(() => toggleAutomations())
            .child(svg(ICON("clock")).size(13))))
        .when(cleanup.length > 0, (el) => el.child(div().id("cleanup-all").p(3).rounded(5).cursor_pointer().hover((s) => s.bg(t.raised).text_color(t.foreground))
          .on_click(() => openOverlay({ mod: "projects-menu", kind: "popup", width: 340, height: 330, props: { kind: "cleanup", list: cleanup } }))
          .child(svg(ICON("archive")).size(13))))
        // The overview dialog: every machine's load and every agent and PR at once.
        .child(div().id("overview").p(3).rounded(5).cursor_pointer().hover((s) => s.bg(t.raised).text_color(t.foreground))
          .on_click(() => openOverlay({ mod: "overview", kind: "dialog", width: 0.8, height: 0.8 }))
          .child(svg("mods/overview/activity.svg").size(13))))
      .when(this.orch.length > 0, (el) => el.child(orchestratorSection(this, this.orch, t, this.needs)))
      .children(grouped(this, projects, t))
      .when(projects.length === 0, (el) => el.child(div().p(8).text_color(t.dim).child("No spaces yet. Alt+N starts an agent in a new worktree.")));
  }
}
