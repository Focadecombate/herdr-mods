// The sidebar's pieces. Each takes the view `v` where it needs its state (folded, shown)
// or its actions (fold, addToFolder), and the theme `t`.

import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, run, openOverlay, shared, knownAgents, notify, home } from "herdr";
import { readFolders, folderOf } from "./folders.js";
import { ICONS } from "./data.js";
import { done, firstReview, reviewable, LAST_AGENT } from "./model.js";
import { ICON, key } from "./util.js";

// The projects-menu popup at the pointer, sized to its rows.
export function menu(props, rows) {
  openOverlay({ mod: "projects-menu", kind: "popup", width: 280, height: props.kind === "new" ? 120 : 12 + rows * 29, props });
}

function statusIcon(status, t, fallback) {
  if (status === "working") return svg(ICON("spinner")).size(12).flex_none().text_color(t.working).spin(900);
  if (status === "blocked") return div().size(8).mx(2).flex_none().rounded(4).bg(t.blocked);
  if (status === "done") return svg(ICON("check")).size(12).flex_none().text_color(t.done);
  return fallback;
}

function tile(p, t) {
  const icon = !p.other && p.same ? (shared(ICONS) ?? {})[p.same] : null;
  if (icon) return div().size(18).flex_none().rounded(5).overflow_hidden().child(image(icon).size(18));
  const colors = [t.ansi4, t.ansi5, t.ansi6, t.ansi2, t.ansi3, t.ansi1];
  const hue = colors[[...p.name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % colors.length];
  return div().size(18).flex_none().rounded(5).bg(p.other ? t.raised : hue).flex().items_center().justify_center()
    .text_size(10.5).font_semibold().text_color(p.other ? t.muted : t.background).child(p.name.slice(0, 1).toUpperCase());
}

function prChip(pr, t) {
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

function jobIcon(state, t) {
  if (state === "pass") return svg(ICON("check")).size(9).flex_none().text_color(t.ansi2);
  if (state === "fail") return svg(ICON("x")).size(9).flex_none().text_color(t.ansi1);
  if (state === "pending") return svg(ICON("spinner")).size(9).flex_none().text_color(t.ansi3).spin(1200);
  return svg(ICON("minus")).size(9).flex_none().text_color(t.dim);
}

// One CI job: its icon and name; a click opens its run in the browser here.
function jobChip(j, id, t) {
  return h_flex().id(id).flex_none().max_w(120).h(15).px(3).gap(3).items_center().rounded(4).cursor_pointer()
    .hover((s) => s.bg(t.hover))
    .on_click((_e, cx) => { cx.stop_propagation(); if (j.url) exec("xdg-open", [j.url]); })
    .child(jobIcon(j.state, t))
    .child(div().min_w(0).truncate().text_color(j.state === "fail" ? t.ansi1 : t.dim).child(j.name));
}

// An open PR's CI jobs under it: each by name when there are a few; past four, counts per
// state (a click opens the PR's checks) and the failing ones by name.
function jobsLine(r, id, t) {
  const jobs = r.pr.jobs;
  const line = h_flex().flex_wrap().pl(17).gap(2).items_center().text_size(10.5);
  if (jobs.length <= 4) return line.children(jobs.map((j, k) => jobChip(j, `${id}-${k}`, t)));
  const counts = ["pass", "fail", "pending", "skipped"].map((s) => [s, jobs.filter((j) => j.state === s).length]).filter(([, n]) => n);
  return line
    .child(h_flex().id(`${id}-all`).flex_none().h(15).px(3).gap(6).items_center().rounded(4).cursor_pointer().text_color(t.dim)
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); exec("xdg-open", [`${r.pr.url}/checks`]); })
      .children(counts.map(([s, n]) => h_flex().gap(2).items_center().child(div().child(String(n))).child(jobIcon(s, t)))))
    .children(jobs.filter((j) => j.state === "fail").map((j, k) => jobChip(j, `${id}-f${k}`, t)));
}

// The command that picks an agent's last conversation back up in its folder.
const CONTINUE = { claude: ["claude", "--continue"], opencode: ["opencode", "--continue"], codex: ["codex", "resume", "--last"] };
async function continueArgv(name, on) {
  if (CONTINUE[name]) return CONTINUE[name];
  const known = await knownAgents({ on }).catch(() => []);
  return known.find((k) => k.key === name)?.run ?? null;
}

// Starts the worktree's last agent again: in a new space when it has none, else in a new
// tab of its space.
function resume(r, name, cx) {
  cx.spawn(async () => {
    const argv = await continueArgv(name, r.on ?? null);
    if (!argv) { notify({ title: `Can't resume ${name}`, body: "No run command is known for it.", level: "warning" }); return; }
    if (r.space) run("tab.new", { space: r.space.id, folder: r.path, argv });
    else run("space.new", { folder: r.path, machine: r.on ?? "", argv });
  });
}

// Starts a claude running /code-review on the worktree: in a new tab of its space, else a new space.
function review(r) {
  const task = { argv: ["claude"], task: "/code-review" };
  if (r.space) run("tab.new", { space: r.space.id, folder: r.path, ...task });
  else run("space.new", { folder: r.path, machine: r.on ?? "", ...task });
}

function agentRow(a, t) {
  const p = a.program ?? {};
  const icon = p.icon
    ? (p.tint ? svg(p.icon).size(12).flex_none().text_color(t.muted) : image(p.icon).w(12).h(12).flex_none())
    : svg(ICON("terminal")).size(12).flex_none().text_color(t.dim);
  const note = { blocked: ["needs you", t.blocked], done: ["done", t.done] }[a.status];
  // Quiet agents fade (after herdr-radar): idle 30m dims the name, 2h dims the row.
  const quiet = a.status === "idle" && a.tabChangedAt ? (Date.now() - a.tabChangedAt) / 60000 : 0;
  const nameColor = quiet > 120 ? t.dim : quiet > 30 ? t.muted : t.foreground;
  return h_flex().id(`a-${a.address}`).h(24).pl(36).pr(8).gap(7).items_center().rounded(6).cursor_pointer()
    .when(a.focused, (el) => el.bg(t.selected)).hover((el) => el.bg(t.hover))
    .on_click(() => run("agent.focus", { terminal: a.address }))
    .child(statusIcon(a.status, t, icon))
    .child(div().flex_none().text_color(nameColor).child(p.name ?? a.app ?? "agent"))
    .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(quiet > 120 ? t.border : t.dim).child(a.title || a.tab_name))
    .when(quiet > 30, (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(quiet > 1440 ? `${Math.floor(quiet / 1440)}d` : quiet > 60 ? `${Math.floor(quiet / 60)}h` : `${Math.floor(quiet)}m`)))
    .when(Boolean(note), (el) => el.child(div().flex_none().text_size(10.5).text_color(note[1]).child(note[0])));
}

// What projects-menu needs to remove a worktree.
function wt(r) {
  return { path: r.path, branch: r.branch, label: r.label, main: r.repo, on: r.on ?? null, spaces: r.spaceIds ?? [], agents: r.agents.length, isMain: Boolean(r.main) };
}

// A project's merged or closed worktrees, as projects-menu's Clean up lists them.
export const cleanable = (projects) => projects.flatMap((p) => p.rows.filter(done).map((r) => ({ ...wt(r), same: p.same, pr: r.pr.number, state: r.pr.state })));

// Worktrees nest under the worktree they were made from (shared "projects.parents",
// written by the agent-worktree dialog). A missing parent puts the child at the top.
function nested(p, t) {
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
      .child(worktreeRow(p, r, p.rows.indexOf(r), t))
      .when(children.length > 0, (el) => el.child(v_flex().ml(14).pl(4).border_l(1).border_color(t.border).children(children)));
  };
  return p.rows.filter((r) => !parentOf(r)).map(branch).filter(Boolean);
}

function worktreeRow(p, r, i, t) {
  const lead = statusIcon(r.status, t, svg(ICON("git-branch")).size(12).flex_none().text_color(r.space ? t.muted : t.dim));
  // A note from the agent-worktree dialog stands in when there's no PR.
  const note = (shared("projects.notes") ?? {})[r.path];
  const sub = r.pr ? r.pr.title : note ? note : r.main ? "main checkout" : r.space ? null : "no space · click to open";
  // The agent last seen here, offered again once it's gone (shared "projects.lastAgent").
  const last = !p.other && !r.agents.length ? (shared(LAST_AGENT) ?? {})[key(r.on, r.path)] : null;
  const jobs = Boolean((r.pr?.state === "OPEN" || r.pr?.state === "DRAFT") && r.pr.jobs?.length);
  const canReview = reviewable(p, r);
  const drift = [r.ahead ? `↑${r.ahead}` : "", r.behind ? `↓${r.behind}` : ""].filter(Boolean).join(" ");
  return v_flex()
    .child(v_flex().id(`w-${p.id}-${i}`).py(4).pr(8).gap(2).rounded(7).cursor_pointer()
      // The active one gets a 2px accent bar; the others pad the same 2px so text lines up.
      .when(r.active, (el) => el.pl(12).border_l(2).border_color(t.accent).bg(t.selected))
      .when(!r.active, (el) => el.pl(14))
      .hover((el) => el.bg(t.hover))
      .on_click(() => r.space ? run("space.select", { id: r.space.id }) : run("space.new", { folder: r.path, machine: r.on ?? "" }))
      // Main checkouts get Rename only (projects-menu hides Remove for `isMain`).
      .when(!p.other, (el) => el.on_mouse_down("right", () => menu({ kind: "worktree", worktree: wt(r) }, r.main ? 2 : 3)))
      .child(h_flex().h(20).gap(7).items_center()
        .child(lead)
        .child(div().flex_shrink(1).min_w(0).truncate().text_color(r.space ? t.foreground : t.muted).child(r.label ?? r.branch ?? "detached"))
        .when(Boolean(r.label), (el) => el.child(div().flex_shrink(1).min_w(0).max_w(90).truncate().text_size(10.5).text_color(t.dim).child(r.branch ?? "")))
        // Commits ahead of and behind its upstream (or behind the default branch).
        .when(Boolean(drift), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(drift)))
        .child(div().flex_1())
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
      .when(Boolean(r.pr || sub || last || canReview || (!r.main && r.pushed && r.github)), (el) => el.child(h_flex().h(17).pl(19).gap(6).items_center().text_size(11)
        .when(Boolean(r.pr), (el) => el.child(prChip(r.pr, t)))
        .when(Boolean(last), (el) => el.child(h_flex().id(`resume-${p.id}-${i}`).flex_none().h(17).px(5).gap(3).items_center().rounded(4)
          .cursor_pointer().bg(t.raised).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { cx.stop_propagation(); resume(r, last, cx); })
          .child(svg(ICON("terminal")).size(10))
          .child(`Resume ${last}`)))
        .when(Boolean(!r.main && !r.pr && r.pushed && r.github), (el) => el.child(h_flex().id(`mkpr-${p.id}-${i}`).flex_none().h(17).px(5).gap(3)
          .items_center().rounded(4).cursor_pointer().bg(t.raised).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          // GitHub's compare page, opened here: works for a branch on any machine.
          .on_click((_e, cx) => { cx.stop_propagation(); exec("xdg-open", [`https://github.com/${r.github}/compare/${encodeURIComponent(r.branch)}?expand=1`]); })
          .child(svg("mods/projects/pr.svg").size(10))
          .child("Create PR")))
        .when(canReview, (el) => el.child(h_flex().id(`review-${p.id}-${i}`).flex_none().h(17).px(5).gap(3).items_center().rounded(4)
          .cursor_pointer().bg(t.raised).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { cx.stop_propagation(); if (firstReview(r.path)) review(r); })
          .child(svg(ICON("search")).size(10))
          .child("Review")))
        .when(done(r), (el) => el.child(h_flex().id(`clean-${p.id}-${i}`).flex_none().h(17).px(5).gap(3).items_center().rounded(4)
          .cursor_pointer().bg(t.raised).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { cx.stop_propagation(); menu({ kind: "worktree", worktree: { ...wt(r), cleanup: r.pr } }, 6); })
          .child(svg(ICON("archive")).size(10))
          .child("Clean up")))
        .when(Boolean(sub), (el) => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(sub)))))
      .when(jobs, (el) => el.child(jobsLine(r, `jobs-${p.id}-${i}`, t))))
    .children(r.agents.map((a) => agentRow(a, t)));
}

// How many items projects-menu lists for a project; keep in step with its project menu.
// At least 9 rows, so its confirms and prompts fit.
function projectMenuRows(p) {
  const state = readFolders();
  const parent = p.on ? null : p.main.split("/").slice(0, -1).join("/");
  const items = [
    p.same, // Rename…
    ...state.folders,
    true, // New folder with this project…
    parent && parent !== home(), // New folder for <parent>/
    folderOf(state, p), // Take out of its folder
    p.rows.some(done), // Clean up …
    p.same, // Setup & teardown…
    p.same, // Set icon…
    p.same && p.same in (shared(ICONS) ?? {}), // Reset icon
    true, // Remove project…
  ];
  return Math.max(items.filter(Boolean).length, 9);
}

function project(v, p, t) {
  const folded = v.folded[p.id];
  if (!folded && !p.other) for (const m of p.members) v.shown.add(m.id);
  const needs = p.rows.reduce((n, r) => n + r.agents.filter((a) => a.status === "blocked").length, 0);
  return v_flex().gap(1)
    .child(h_flex().id(`p-${p.id}`).h(30).px(6).gap(8).items_center().rounded(7).cursor_pointer()
      .hover((el) => el.bg(t.hover))
      .on_click((_e, cx) => v.fold(p.id, cx))
      .when(!p.other, (el) => el.on_mouse_down("right", () => menu({ kind: "project", project: {
        id: p.id, ids: p.members.map((m) => m.id), main: p.main, name: p.name, on: p.on, same: p.same, label: p.label, repoName: p.repoName,
        cleanup: cleanable([p]),
        spaces: p.rows.flatMap((r) => r.spaceIds ?? []),
        agents: p.rows.reduce((n, r) => n + r.agents.length, 0),
      } }, projectMenuRows(p))))
      .child(svg(ICON(folded ? "chevron-right" : "chevron-down")).size(11).flex_none().text_color(t.dim))
      .child(tile(p, t))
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
    .when(!folded, (el) => el.children(nested(p, t)));
}

function folder(v, f, projects, t) {
  const id = `folder:${f.id}`;
  const folded = v.folded[id];
  const needs = projects.reduce((n, p) => n + p.rows.reduce((m, r) => m + r.agents.filter((a) => a.status === "blocked").length, 0), 0);
  return v_flex().gap(2)
    .child(h_flex().id(id).h(30).px(6).gap(8).items_center().rounded(7).cursor_pointer()
      .hover((el) => el.bg(t.hover))
      .on_click((_e, cx) => v.fold(id, cx))
      .on_mouse_down("right", () => menu({ kind: "folder", folder: f.id }, f.path ? 4 : 3))
      .child(svg(ICON(folded ? "chevron-right" : "chevron-down")).size(11).flex_none().text_color(t.dim))
      .child(svg(ICON("folder")).size(15).flex_none().text_color(t[f.color] ?? t.accent))
      .child(div().flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground).child(f.name))
      .when(needs > 0, (el) => el.child(div().flex_none().h(16).px(5).rounded(8).bg(t.blocked).text_size(10.5).font_semibold().text_color(t.background).child(String(needs))))
      .when(!needs, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(String(projects.length))))
      .child(div().id(`add-${f.id}`).flex_none().p(3).rounded(5).text_color(t.dim)
        .hover((s) => s.bg(t.raised).text_color(t.foreground))
        .on_click((_e, cx) => { cx.stop_propagation(); v.addToFolder(f, cx); })
        .child(svg(ICON("plus")).size(13))))
    .when(!folded, (el) => el.child(v_flex().ml(12).pl(4).border_l(1).border_color(t.border).gap(6)
      .children(projects.map((p) => project(v, p, t)))
      .when(projects.length === 0, (el) => el.child(div().px(8).py(4).text_size(11.5).text_color(t.dim)
        .child(f.path ? "No open projects here yet" : "Empty: + adds a project, or right-click one to move it here")))));
}

// The rail: each project's tile, then one square per worktree with a space, showing its status.
export function rail(projects, t) {
  return v_flex().id("projects").size_full().bg(t.chrome).pt(6).gap(6).items_center().overflow_y_scroll()
    .children(projects.map((p) => v_flex().gap(3).items_center()
      .child(div().relative().child(tile(p, t))
        .when(p.rows.some((r) => r.agents.some((a) => a.status === "blocked")), (el) => el.child(
          div().absolute().top(-3).right(-3).size(8).rounded(4).bg(t.blocked).border(1).border_color(t.chrome))))
      .children(p.rows.filter((r) => r.space).map((r, i) =>
        div().id(`rw-${p.id}-${i}`).size(28).flex().items_center().justify_center().rounded(7).cursor_pointer()
          .when(r.active, (el) => el.bg(t.selected).border(1).border_color(t.accent))
          .hover((el) => el.bg(t.hover))
          .on_click(() => run("space.select", { id: r.space.id }))
          .child(statusIcon(r.status, t, svg(ICON("git-branch")).size(13).text_color(r.active ? t.foreground : t.dim)))))));
}

// A worker under its lead: a click focuses it, or peeks at it when it has no pane.
function workerRow(c, t) {
  const note = { blocked: ["needs you", t.blocked], done: ["done", t.done] }[c.status];
  return h_flex().id(`o-${c.address}`).h(24).pl(36).pr(8).gap(7).items_center().rounded(6).cursor_pointer()
    .hover((el) => el.bg(t.hover))
    .on_click(() => c.tab ? run("agent.focus", { terminal: c.address }) : run("terminal.peek", { terminal: c.address }))
    .child(statusIcon(c.status, t, svg(ICON("terminal")).size(12).flex_none().text_color(t.dim)))
    .child(div().flex_none().text_color(t.foreground).child(c.name))
    .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(c.title === c.name ? "" : c.title))
    .when(Boolean(note), (el) => el.child(div().flex_none().text_size(10.5).text_color(note[1]).child(note[0])));
}

// Pinned above the projects: every lead agent (one that started workers with `hc run`) and
// its workers. A click focuses the lead; Flow opens the agent-flow diagram on it.
export function orchestratorSection(v, list, t, waiting = {}) {
  const folded = v.folded.orchestrators;
  const needs = list.reduce((n, o) => n + [o.own, ...o.children.map((c) => c.status)].filter((s) => s === "blocked").length
    + (waiting[o.address]?.needs?.length ?? 0), 0);
  return v_flex().gap(1)
    .child(h_flex().id("orchestrators").h(30).px(6).gap(8).items_center().rounded(7).cursor_pointer()
      .hover((el) => el.bg(t.hover))
      .on_click((_e, cx) => v.fold("orchestrators", cx))
      .child(svg(ICON(folded ? "chevron-right" : "chevron-down")).size(11).flex_none().text_color(t.dim))
      .child(svg(ICON("layers")).size(15).flex_none().text_color(t.accent))
      .child(div().flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground).child("Orchestrators"))
      .when(needs > 0, (el) => el.child(div().flex_none().h(16).px(5).rounded(8).bg(t.blocked).text_size(10.5).font_semibold().text_color(t.background).child(String(needs))))
      .when(!needs, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(String(list.length)))))
    .when(!folded, (el) => el.children(list.map((o) => v_flex()
      .child(h_flex().id(`lead-${o.address}`).py(4).pl(14).pr(8).gap(7).items_center().rounded(7).cursor_pointer()
        .hover((el) => el.bg(t.hover))
        .on_click(() => run("agent.focus", { terminal: o.address }))
        .child(statusIcon(o.status, t, svg(ICON("git-branch")).size(12).flex_none().text_color(t.muted)))
        .child(v_flex().flex_1().min_w(0)
          .child(div().truncate().text_color(t.foreground).child(o.name))
          .when(Boolean(o.title && o.title !== o.name), (el) => el.child(div().truncate().text_size(11).text_color(t.dim).child(o.title))))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(String(o.children.length)))
        .child(h_flex().id(`flow-${o.address}`).flex_none().h(17).px(5).gap(3).items_center().rounded(4)
          .cursor_pointer().bg(t.raised).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { cx.stop_propagation(); run("agent.focus", { terminal: o.address }); run("mod.open", { name: "agent-flow" }); })
          .child(svg("mods/agent-flow/flow.svg").size(10))
          .child("Flow")))
      .children(needRows(o, waiting[o.address], t))
      .children(o.children.map((c) => workerRow(c, t))))));
}

// How long a need has been open: 5m, 3h, 2d.
function age(iso) {
  const m = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60000));
  return m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}

// Under a lead: what needs the user (oldest first, from its needs.json), then its last decisions.
// A click focuses the lead, where the user answers in chat.
function needRows(o, data, t) {
  if (!data) return [];
  const shown = data.needs.slice(0, 8).map((n, i) => h_flex().id(`need-${o.address}-${i}`).h(22).pl(36).pr(8).gap(6)
    .items_center().rounded(6).cursor_pointer().hover((el) => el.bg(t.hover))
    .on_click(() => run("agent.focus", { terminal: o.address }))
    .child(div().flex_none().text_size(10.5).text_color(t.dim).child(age(n.first_seen)))
    .child(div().flex_1().min_w(0).truncate().text_size(11.5)
      .text_color(n.kind === "source-stale" ? t.dim : t.foreground).child(n.text)));
  if (data.needs.length > 8) shown.push(div().pl(36).text_size(11).text_color(t.dim).child(`+${data.needs.length - 8} more: orch needs`));
  return shown.concat((data.decisions ?? []).map((d, i) => div().id(`dec-${o.address}-${i}`).pl(36).pr(8).truncate()
    .text_size(11).text_color(t.dim).child(`decided: ${d.decision} -> ${d.why}`)));
}

// Folders first (by name), each with its projects; then projects in no folder.
export function grouped(v, projects, t) {
  const state = readFolders();
  const inFolder = new Map(projects.map((p) => [p, p.other ? null : folderOf(state, p)]));
  const folders = [...state.folders].sort((a, b) => a.name.localeCompare(b.name))
    .map((f) => folder(v, f, projects.filter((p) => inFolder.get(p)?.id === f.id), t));
  return [...folders, ...projects.filter((p) => !inFolder.get(p)).map((p) => project(v, p, t))];
}
