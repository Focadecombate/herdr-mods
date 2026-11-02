// Jump: a quick switcher over every worktree and agent. Opened with `mod.open:jump`
// (Alt+G) as a dialog. Items come from shared "projects.index" (written by the projects
// sidebar), topped up from spaces() and agents() for anything the index doesn't list
// yet; spaces on a checkout the index lists join its item. Open PRs carry a CI mark. Type to filter (every word must appear; prefix and word-start matches rank
// first), ↑/↓ to move, Enter or a click to go, Esc to close. With nothing typed:
// blocked agents first, then spaces by how recently they changed, then the rest.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { agents, spaces, panes, shared, run, props, closeOverlay, theme, settings } from "herdr";

const ICON = (name) => `mods/workspace-chrome/${name}.svg`;
const INDEX = "projects.index";
const ROW = 34;
// The worst status wins a worktree's dot.
const RANK = { blocked: 4, working: 3, done: 2, idle: 1 };
const worst = (list) => list.reduce((w, a) => ((RANK[a.status] ?? 0) > (RANK[w] ?? 0) ? a.status : w), null);

// Where a space is now: its first terminal's live folder, else where it was made.
function place(s) {
  const tabs = new Set((s.tabs ?? []).map((t) => t.id));
  return panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder || null;
}

// When anything in a space last changed state; 0 if nothing has.
const recency = (s) => Math.max(0, ...(s?.tabs ?? []).map((t) => t.changed_at ?? 0));

// How well every query word matches `hay`: null when one is missing, else a score
// (lower is better): 0 at the start, 1 at a word start, 2 anywhere else.
function score(hay, words) {
  let total = 0;
  for (const w of words) {
    let at = hay.indexOf(w);
    if (at < 0) return null;
    let best = 2;
    while (at >= 0 && best > 0) {
      if (at === 0) best = 0;
      else if (!/[a-z0-9]/.test(hay[at - 1])) best = Math.min(best, 1);
      at = hay.indexOf(w, at + 1);
    }
    total += best;
  }
  return total;
}

// Every worktree and agent: [{ kind: "worktree" | "agent", ... }], agents after their worktree.
function collect() {
  const live = new Map(agents().map((a) => [a.address, a]));
  const all = spaces();
  const byId = new Map(all.map((s) => [s.id, s]));
  const seenSpaces = new Set();
  const seenAgents = new Set();
  const worktrees = [];

  const agentItem = (wt, a) => {
    const now = live.get(a.terminal);
    seenAgents.add(a.terminal);
    return {
      kind: "agent", key: `a|${a.terminal}`, wt, terminal: a.terminal,
      space: now?.space ?? wt.space,
      name: a.name || now?.program?.name || "agent",
      title: now?.title ?? a.title ?? "",
      status: now?.status ?? a.status ?? null,
    };
  };
  const liveAgent = (a) => ({ terminal: a.address, name: a.program?.name, title: a.title, status: a.status });

  const index = shared(INDEX);
  for (const e of Array.isArray(index) ? index : []) {
    if (!e?.path) continue;
    // Every space showing this checkout belongs to this one item (two spaces on the
    // same checkout are one worktree); it switches to the active one, else the first.
    const ids = [...new Set([...(e.spaces ?? []), e.space].filter((id) => id && byId.has(id)))];
    const space = ids.find((id) => byId.get(id).active) ?? ids[0] ?? null;
    const wt = {
      kind: "worktree", key: `w|${e.machine ?? ""}|${e.path}`, project: e.project ?? e.path.split("/").at(-1),
      branch: e.branch ?? "", machine: e.machine ?? null, path: e.path, space, spaces: ids, pr: e.pr ?? null,
      main: Boolean(e.main), agents: [],
    };
    for (const id of ids) seenSpaces.add(id);
    wt.agents = (e.agents ?? []).filter((a) => a?.terminal).map((a) => agentItem(wt, a));
    worktrees.push(wt);
  }
  // Spaces the index doesn't know (it lags, or isn't there yet): joined to the indexed
  // worktree at the same folder on the same machine, else one worktree each.
  const byPlace = new Map(worktrees.map((w) => [`${w.machine ?? ""}|${w.path}`, w]));
  for (const s of all) {
    if (seenSpaces.has(s.id)) continue;
    seenSpaces.add(s.id);
    const path = place(s);
    const same = byPlace.get(`${s.machine ?? ""}|${path}`);
    if (same) { same.spaces.push(s.id); same.space ??= s.id; continue; }
    worktrees.push({
      kind: "worktree", key: `s|${s.id}`, project: s.name, branch: s.branch ?? "", machine: s.machine ?? null,
      path, space: s.id, spaces: [s.id], pr: null, main: false, agents: [],
    });
  }
  // Live agents not listed yet go under their space's worktree.
  const bySpace = new Map(worktrees.flatMap((w) => w.spaces.map((id) => [id, w])));
  for (const a of live.values()) {
    if (seenAgents.has(a.address)) continue;
    const wt = bySpace.get(a.space);
    if (wt) wt.agents.push(agentItem(wt, liveAgent(a)));
  }
  for (const wt of worktrees) {
    wt.status = worst(wt.agents);
    wt.active = wt.spaces.some((id) => byId.get(id)?.active);
    wt.recency = Math.max(0, ...wt.spaces.map((id) => recency(byId.get(id))));
    wt.hay = [wt.project, wt.branch, wt.machine ?? "", wt.pr ? `#${wt.pr.number} ${wt.pr.title ?? ""}` : ""].join(" ").toLowerCase();
    for (const a of wt.agents) {
      a.recency = recency(byId.get(a.space));
      a.hay = [wt.project, wt.branch, a.name, a.title].join(" ").toLowerCase();
    }
  }
  return worktrees;
}

// The rows shown: [{ item, nested }] (nested: an agent drawn under its worktree).
function arrange(worktrees, query) {
  const byRecency = (a, b) => b.recency - a.recency;
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const ordered = [...worktrees].sort((a, b) =>
    (b.active - a.active) || (Boolean(b.space) - Boolean(a.space)) || byRecency(a, b)
    || `${a.project} ${a.branch}`.localeCompare(`${b.project} ${b.branch}`));
  if (!words.length) {
    const blocked = ordered.flatMap((w) => w.agents.filter((a) => a.status === "blocked")).sort(byRecency);
    return [
      ...blocked.map((item) => ({ item, nested: false })),
      ...ordered.flatMap((w) => [
        { item: w, nested: false },
        ...w.agents.filter((a) => a.status !== "blocked").map((item) => ({ item, nested: true })),
      ]),
    ];
  }
  const flat = ordered.flatMap((w) => [w, ...w.agents]);
  return flat
    .map((item, i) => ({ item, i, s: score(item.hay, words) }))
    .filter((x) => x.s !== null)
    .sort((a, b) => a.s - b.s || (a.item.kind === "agent") - (b.item.kind === "agent") || a.i - b.i)
    .map(({ item }) => ({ item, nested: false }));
}

export default class Jump extends View {
  init(_props, cx) {
    this.at = 0;
    this.rows = [];
    this.top = 0;     // the first row shown
    this.fits = 10;   // how many rows the list has room for
    this.input = InputState.new({ placeholder: "Jump to a worktree or agent…" });
    this.input.on("change", (_e, cx) => { this.at = 0; this.top = 0; cx.notify(); });
    this.input.on("submit", () => this.go(this.rows[this.at]?.item));
    this.input.focus();
    // The dialog can take the keyboard after init; focus the input again once it's up.
    cx.timer.after(300, () => this.input.focus());
  }

  close() {
    closeOverlay(props().overlay);
  }

  go(item) {
    if (!item) return;
    this.close();
    if (item.kind === "agent") {
      if (item.space) run("space.select", { id: item.space });
      run("agent.focus", { terminal: item.terminal });
    } else if (item.space) {
      run("space.select", { id: item.space });
    } else if (item.path) {
      run("space.new", { folder: item.path, machine: item.machine ?? "" });
    }
  }

  move(by) {
    const n = this.rows.length;
    if (!n) return;
    this.at = (this.at + by + n) % n;
  }

  // Keeps the selected row in the window of rows shown.
  follow() {
    const n = this.rows.length;
    if (this.at < this.top) this.top = this.at;
    if (this.at >= this.top + this.fits) this.top = this.at - this.fits + 1;
    this.top = Math.max(0, Math.min(this.top, n - this.fits));
  }

  // A PR's CI as a small mark: ✓, ✗ or … in its color; nothing without checks.
  ciMark(t, ci) {
    const mark = { pass: ["✓", t.ansi2], fail: ["✗", t.ansi1], pending: ["…", t.ansi3] }[ci];
    return mark ? div().flex_none().text_size(11).text_color(mark[1]).child(mark[0]) : null;
  }

  dot(t, status) {
    return div().w(10).flex_none().text_size(10).text_color(status ? t[status] ?? t.dim : t.dim)
      .child(status ? "●" : "");
  }

  row(t, { item, nested }, i) {
    const on = i === this.at;
    const base = h_flex().id(`jump-${i}`).h(ROW).flex_none().mx(6).px(10).gap(8).items_center().rounded(7).cursor_pointer()
      .when(on, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
      .on_click(() => this.go(item));
    if (item.kind === "worktree") {
      const pr = item.pr;
      return base
        .child(this.dot(t, item.status))
        .child(svg(ICON(item.machine ? "server" : "git-branch")).size(13).flex_none().text_color(t.muted))
        .child(h_flex().flex_1().min_w(0).gap(6).items_center()
          .child(div().flex_none().max_w(220).truncate().text_color(t.foreground).font_semibold().child(item.project))
          .when(Boolean(item.branch), (el) => el
            .child(div().flex_none().text_color(t.dim).child("›"))
            .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(item.branch))))
        .when(Boolean(pr), (el) => el.child(div().flex_none().text_size(11.5)
          .text_color(pr.state === "MERGED" ? t.ansi5 : pr.state === "CLOSED" ? t.dim : t.ansi2).child(`#${pr.number}`)))
        .when(Boolean(pr && (pr.state === "OPEN" || pr.state === "DRAFT") && this.ciMark(t, pr.ci)), (el) => el.child(this.ciMark(t, pr.ci)))
        .when(Boolean(item.machine), (el) => el.child(div().flex_none().max_w(140).truncate().text_size(11.5).text_color(t.dim).child(item.machine)))
        .when(!item.space, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("open")));
    }
    const wt = item.wt;
    return base
      .when(nested, (el) => el.pl(28))
      .child(this.dot(t, item.status))
      .when(!nested, (el) => el.child(div().flex_none().max_w(260).truncate().text_color(t.dim)
        .child(`${wt.project}${wt.branch ? ` › ${wt.branch}` : ""} ›`)))
      .child(div().flex_none().text_color(t.foreground).child(item.name))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(item.title))
      .when(item.status === "blocked", (el) => el.child(div().flex_none().text_size(11).text_color(t.blocked).child("needs you")));
  }

  render() {
    const t = theme();
    this.rows = arrange(collect(), this.input.value());
    this.at = Math.max(0, Math.min(this.at, this.rows.length - 1));
    this.follow();
    const rows = this.rows;
    return v_flex()
      .id("jump")
      .on_key_down((e, cx) => {
        if (e.key === "escape") this.close();
        else if (e.key === "down" || (e.key === "n" && e.modifiers.control)) this.move(1);
        else if (e.key === "up" || (e.key === "p" && e.modifiers.control)) this.move(-1);
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .size_full().pt(14).pb(8).gap(10).bg(t.popover).text_color(t.foreground).text_size(13)
      .child(h_flex().mx(14).h(38).flex_none().px(12).gap(10).items_center().rounded(9).border(1)
        .border_color(t.accent).bg(t.background)
        .child(svg(ICON("search")).size(15).flex_none().text_color(t.dim))
        .child(Input.new(this.input).flex_1().text_size(13.5).text_color(t.foreground))
        .child(div().flex_none().text_size(11).text_color(t.dim).child("Esc")))
      .child(rows.length
        ? v_flex().id("jump-list").flex_1().min_h(0).overflow_hidden()
          .on_size_change((size, cx) => {
            const fits = Math.max(1, Math.floor(size.height / (settings().zoom ?? 1) / ROW));
            if (fits !== this.fits) { this.fits = fits; cx.notify(); }
          })
          .on_scroll_wheel((e, cx) => {
            const step = e.delta.y < 0 ? 1 : e.delta.y > 0 ? -1 : 0;
            this.top = Math.max(0, Math.min(this.top + step, rows.length - this.fits));
            this.at = Math.max(this.top, Math.min(this.at, this.top + this.fits - 1));
            cx.notify();
          })
          .children(rows.slice(this.top, this.top + this.fits).map((r, k) => this.row(t, r, this.top + k)))
        : div().flex_1().px(20).pt(8).text_color(t.dim)
          .child(this.input.value().trim() ? "Nothing matches." : "No worktrees or agents yet."));
  }
}
