// Overview: what's happening across every project and machine, in one dialog. Machines
// (this computer and every non-temporary one in machines()) each get a card with CPU,
// memory, load, disk and top processes, polled every 3s while the dialog is open, plus
// their agents by status. Below, the agents that need you (and worktrees whose PR's CI
// fails), are working or are done, and the open PRs with their CI, from shared "projects.index" (written by the projects mod). Opened by the
// projects header's activity button, or `herdr-app do mod.open --name overview`.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { machines, agents, spaces, exec, run, theme, shared, props, closeOverlay } from "herdr";

const ICON = (name) => `mods/workspace-chrome/${name}.svg`;
const POLL = 3000;

// One sample of a machine, in marked sections. Linux only (/proc); anything missing
// just leaves its section empty.
const SCRIPT = [
  "echo @host; uname -n",
  "echo @stat; head -1 /proc/stat",
  "echo @mem; grep -E '^(MemTotal|MemAvailable):' /proc/meminfo",
  "echo @load; cat /proc/loadavg",
  "echo @nproc; nproc",
  'echo @disk; df -P "$HOME" | tail -1',
  "echo @ps; ps -eo pid,pcpu,pmem,rss,comm --sort=-pcpu | head -6",
].join("\n");

function sections(out) {
  const by = {};
  let at = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("@")) { at = line.slice(1).trim(); by[at] = []; }
    else if (at && line.trim()) by[at].push(line.trim());
  }
  return by;
}

// The script's output as numbers: { host, stat: { idle, total }, mem: { total, avail } (bytes),
// load1, cores, disk: { pct, used, size } (bytes), procs: [{ comm, cpu, mem }] }.
function parse(out) {
  const s = sections(out);
  const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : null);
  const cpu = (s.stat?.[0] ?? "").split(/\s+/).slice(1, 9).map(Number);
  const kb = (name) => num((s.mem ?? []).find((l) => l.startsWith(name))?.split(/\s+/)[1]);
  const df = (s.disk?.[0] ?? "").split(/\s+/);
  return {
    host: s.host?.[0] ?? null,
    stat: cpu.length >= 4 && cpu.every(Number.isFinite)
      ? { idle: cpu[3] + (cpu[4] ?? 0), total: cpu.reduce((a, b) => a + b, 0) } : null,
    mem: kb("MemTotal") ? { total: kb("MemTotal") * 1024, avail: (kb("MemAvailable") ?? 0) * 1024 } : null,
    load1: num((s.load?.[0] ?? "").split(/\s+/)[0]),
    cores: num(s.nproc?.[0]),
    disk: df.length >= 5 ? { pct: num(df[4].replace("%", "")), used: num(df[2]) * 1024, size: num(df[1]) * 1024 } : null,
    procs: (s.ps ?? []).slice(1, 6).map((l) => {
      const [, cpu, mem, , ...comm] = l.split(/\s+/);
      return { comm: comm.join(" "), cpu: num(cpu) ?? 0, mem: num(mem) ?? 0 };
    }),
  };
}

const gib = (bytes) => (bytes / 1024 ** 3).toFixed(1);
const pct = (x) => `${Math.round(x)}%`;

// The machines to show: this computer first, then the others in machines(), never temporary.
function shownMachines() {
  const list = machines().filter((m) => !m.temporary);
  if (!list.some((m) => m.name === null)) list.unshift({ name: null, layout: "ready" });
  return list.sort((a, b) => (a.name === null ? -1 : b.name === null ? 1 : a.name.localeCompare(b.name)));
}

// The live terminal of an index agent: its own address, else the agent in that space with its title.
function terminalOf(entry, a) {
  if (a.terminal) return a.terminal;
  const inSpace = agents().filter((x) => x.space === entry.space);
  return (inSpace.find((x) => x.title === a.title && x.status === a.status) ?? inSpace.find((x) => x.status === a.status) ?? inSpace[0])?.address ?? null;
}

export default class Overview extends View {
  init(_props, cx) {
    this.stats = {}; // machine key ("" here) -> parse() result + { cpu } | { offline: true }
    this.prev = {};  // machine key -> the last /proc/stat sample, for the CPU delta
    this.busy = new Set();
    this.handle = cx.focus_handle();
    this.handle.focus();
    // A dialog's view is dropped when it closes, and its timers with it.
    cx.timer.every(POLL, (cx) => this.poll(cx));
    this.poll(cx);
    // A second sample soon after the first, so CPU shows without waiting a whole period.
    cx.timer.after(900, (cx) => this.poll(cx));
  }

  poll(cx) {
    for (const m of shownMachines()) {
      const k = m.name ?? "";
      if (this.busy.has(k)) continue;
      if (m.layout === "unavailable") { this.stats[k] = { offline: true }; continue; }
      this.busy.add(k);
      cx.spawn(async (cx) => {
        try {
          const r = await exec("sh", ["-c", SCRIPT], { on: m.name });
          const s = parse(r.stdout ?? "");
          const prev = this.prev[k];
          if (s.stat) this.prev[k] = s.stat;
          const dt = s.stat && prev ? s.stat.total - prev.total : 0;
          s.cpu = dt > 0 ? Math.max(0, Math.min(100, 100 * (1 - (s.stat.idle - prev.idle) / dt))) : this.stats[k]?.cpu ?? null;
          this.stats[k] = s;
        } catch {
          this.stats[k] = { offline: true };
        } finally {
          this.busy.delete(k);
        }
        cx.notify();
      });
    }
  }

  close() {
    closeOverlay(props().overlay);
  }

  // --- pieces ---------------------------------------------------------------

  bar(value, t) {
    const v = Math.max(0, Math.min(100, value ?? 0));
    const fill = v > 90 ? t.blocked : v > 70 ? t.ansi3 : t.accent;
    return div().w_full().h(4).rounded(2).bg(t.raised).overflow_hidden()
      .child(div().h_full().w(`${v}%`).rounded(2).bg(fill));
  }

  metric(label, value, t, barValue) {
    return v_flex().gap(4)
      .child(h_flex().items_center().text_size(11.5)
        .child(div().flex_1().text_color(t.muted).child(label))
        .child(div().flex_none().text_color(t.foreground).child(value)))
      .when(barValue !== undefined, (el) => el.child(this.bar(barValue, t)));
  }

  statusIcon(status, t) {
    if (status === "working") return svg(ICON("spinner")).size(12).flex_none().text_color(t.working).spin(900);
    if (status === "blocked") return div().size(8).mx(2).flex_none().rounded(4).bg(t.blocked);
    if (status === "done") return svg(ICON("check")).size(12).flex_none().text_color(t.done);
    return div().size(6).mx(3).flex_none().rounded(3).bg(t.idle);
  }

  agentCounts(name, t) {
    const where = new Map(spaces().map((s) => [s.id, s.machine ?? null]));
    const counts = {};
    for (const a of agents()) if ((where.get(a.space) ?? null) === name) counts[a.status] = (counts[a.status] ?? 0) + 1;
    const order = [["blocked", "need you"], ["working", "working"], ["done", "done"], ["idle", "idle"]];
    const shown = order.filter(([s]) => counts[s]);
    if (!shown.length) return div().text_size(11.5).text_color(t.dim).child("No agents");
    return h_flex().flex_wrap().gap(10).text_size(11.5)
      .children(shown.map(([s, label]) => h_flex().gap(5).items_center()
        .child(this.statusIcon(s, t))
        .child(div().text_color(s === "blocked" ? t.blocked : t.muted).child(`${counts[s]} ${label}`))));
  }

  machineCard(m, t) {
    const k = m.name ?? "";
    const s = this.stats[k];
    const offline = s?.offline;
    const title = m.name ?? s?.host ?? "This computer";
    const card = v_flex().id(`m-${k || "here"}`).w(330).flex_none().p(14).gap(10).rounded(10)
      .bg(t.background).border(1).border_color(t.border)
      .child(h_flex().gap(8).items_center()
        .child(svg(ICON(m.name ? "server" : "monitor")).size(14).flex_none().text_color(offline ? t.dim : t.accent))
        .child(div().flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground).child(title))
        .child(div().flex_none().text_size(11).text_color(offline ? t.blocked : t.dim)
          .child(offline ? "offline" : m.name ? "remote" : "this computer")));
    if (offline) return card.child(div().text_size(12).text_color(t.dim).child("Can't reach this machine.")).child(this.agentCounts(m.name, t));
    if (!s) return card.child(div().text_size(12).text_color(t.dim).child("Loading…")).child(this.agentCounts(m.name, t));
    const memPct = s.mem ? 100 * (1 - s.mem.avail / s.mem.total) : null;
    const loadPct = s.load1 != null && s.cores ? (100 * s.load1) / s.cores : null;
    return card
      .child(this.metric("CPU", s.cpu == null ? "…" : pct(s.cpu), t, s.cpu ?? 0))
      .when(Boolean(s.mem), (el) => el.child(this.metric("Memory", `${gib(s.mem.total - s.mem.avail)} / ${gib(s.mem.total)} GiB`, t, memPct)))
      .when(s.load1 != null, (el) => el.child(this.metric("Load (1m)", `${s.load1.toFixed(2)} / ${s.cores ?? "?"} cores`, t, loadPct ?? 0)))
      .when(Boolean(s.disk), (el) => el.child(this.metric("Disk (home)", `${pct(s.disk.pct ?? 0)} · ${gib(s.disk.used)} / ${gib(s.disk.size)} GiB`, t, s.disk.pct ?? 0)))
      .child(this.agentCounts(m.name, t))
      .when(s.procs.length > 0, (el) => el.child(v_flex().pt(6).gap(2).border_t(1).border_color(t.border).text_size(11)
        .child(h_flex().gap(8).text_color(t.dim)
          .child(div().flex_1().child("Top processes"))
          .child(div().w(44).flex_none().text_right().child("CPU"))
          .child(div().w(44).flex_none().text_right().child("MEM")))
        .children(s.procs.map((p) => h_flex().gap(8).text_color(t.dim)
          .child(div().flex_1().min_w(0).truncate().child(p.comm))
          .child(div().w(44).flex_none().text_right().child(`${p.cpu.toFixed(1)}%`))
          .child(div().w(44).flex_none().text_right().child(`${p.mem.toFixed(1)}%`))))));
  }

  section(title, count, color, rows, t, empty) {
    return v_flex().gap(4)
      .child(h_flex().gap(8).items_center().pb(2)
        .child(div().text_size(12).font_semibold().text_color(color).child(title))
        .child(div().text_size(11).text_color(t.dim).child(String(count))))
      .when(rows.length === 0, (el) => el.child(div().px(10).py(4).text_size(12).text_color(t.dim).child(empty)))
      .children(rows);
  }

  agentRow(entry, a, i, t, prominent) {
    return h_flex().id(`a-${a.status}-${i}`).h(prominent ? 34 : 28).px(10).gap(9).items_center().rounded(7).cursor_pointer()
      .when(prominent, (el) => el.bg(t.raised).border_l(2).border_color(t.blocked))
      .hover((el) => el.bg(t.hover))
      .on_click(() => {
        if (entry.space) run("space.select", { id: entry.space });
        const terminal = terminalOf(entry, a);
        if (terminal) run("agent.focus", { terminal });
        this.close();
      })
      .child(this.statusIcon(a.status, t))
      .child(h_flex().flex_none().max_w(320).gap(5).items_center().min_w(0)
        .child(div().flex_none().font_semibold().text_color(t.foreground).child(entry.project))
        .child(div().flex_none().text_color(t.dim).child("›"))
        .child(div().min_w(0).truncate().text_color(t.muted).child(entry.branch ?? "detached")))
      .when(Boolean(entry.machine), (el) => el.child(h_flex().flex_none().gap(3).items_center().text_size(11).text_color(t.dim)
        .child(svg(ICON("server")).size(10)).child(entry.machine)))
      .child(div().flex_none().text_color(prominent ? t.blocked : t.foreground).child(a.name))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(a.title ?? ""));
  }

  // A PR's jobs as counts per state ("2 ✓ 4 ✗ 1 …"), in their colors.
  jobCounts(pr, t) {
    const marks = [["pass", "✓", t.ansi2], ["fail", "✗", t.ansi1], ["pending", "…", t.ansi3], ["skipped", "–", t.dim]];
    const jobs = pr.jobs ?? [];
    return h_flex().flex_none().gap(6).text_size(11)
      .children(marks.map(([s, mark, color]) => [jobs.filter((j) => j.state === s).length, mark, color]).filter(([n]) => n)
        .map(([n, mark, color]) => div().text_color(color).child(`${n} ${mark}`)));
  }

  // A worktree whose PR's CI fails: its failing jobs; a click opens the PR's checks.
  ciRow(entry, i, t) {
    const pr = entry.pr;
    const failing = (pr.jobs ?? []).filter((j) => j.state === "fail").map((j) => j.name);
    return h_flex().id(`ci-${i}`).h(34).px(10).gap(9).items_center().rounded(7).cursor_pointer()
      .bg(t.raised).border_l(2).border_color(t.ansi1)
      .hover((el) => el.bg(t.hover))
      .on_click(() => { if (pr.url) exec("xdg-open", [`${pr.url}/checks`]); })
      .child(svg(ICON("x")).size(12).flex_none().text_color(t.ansi1))
      .child(h_flex().flex_none().max_w(320).gap(5).items_center().min_w(0)
        .child(div().flex_none().font_semibold().text_color(t.foreground).child(entry.project))
        .child(div().flex_none().text_color(t.dim).child("›"))
        .child(div().min_w(0).truncate().text_color(t.muted).child(entry.branch ?? "")))
      .when(Boolean(entry.machine), (el) => el.child(h_flex().flex_none().gap(3).items_center().text_size(11).text_color(t.dim)
        .child(svg(ICON("server")).size(10)).child(entry.machine)))
      .child(div().flex_none().text_color(t.ansi1).child(`#${pr.number} CI failing`))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(failing.join(", ")));
  }

  prRow(entry, i, t) {
    const pr = entry.pr;
    const color = pr.state === "DRAFT" ? t.dim : t.ansi2;
    const check =
      pr.ci === "pass" ? svg(ICON("check")).size(11).text_color(t.ansi2)
      : pr.ci === "fail" ? svg(ICON("x")).size(11).text_color(t.ansi1)
      : pr.ci === "pending" ? svg(ICON("spinner")).size(11).text_color(t.ansi3).spin(1200)
      : null;
    return h_flex().id(`pr-${i}`).h(28).px(10).gap(9).items_center().rounded(7).cursor_pointer()
      .hover((el) => el.bg(t.hover))
      // The PR in the browser here: gh asks for its URL where the worktree is.
      .on_click((_e, cx) => cx.spawn(async () => {
        if (pr.url) { exec("xdg-open", [pr.url]); return; }
        const r = await exec("gh", ["pr", "view", String(pr.number), "--json", "url", "--jq", ".url"], { cwd: entry.path, on: entry.machine }).catch(() => null);
        if (r?.code === 0 && r.stdout.trim()) exec("xdg-open", [r.stdout.trim()]);
        else if (entry.space) { run("space.select", { id: entry.space }); this.close(); }
      }))
      .child(svg("mods/projects/pr.svg").size(12).flex_none().text_color(color))
      .child(div().flex_none().text_color(color).child(`#${pr.number}`))
      .when(Boolean(check), (el) => el.child(check))
      .when(Boolean(pr.jobs?.length), (el) => el.child(this.jobCounts(pr, t)))
      .child(h_flex().flex_none().max_w(280).gap(5).items_center().min_w(0)
        .child(div().flex_none().font_semibold().text_color(t.foreground).child(entry.project))
        .child(div().flex_none().text_color(t.dim).child("›"))
        .child(div().min_w(0).truncate().text_color(t.muted).child(entry.branch ?? "")))
      .when(Boolean(entry.machine), (el) => el.child(h_flex().flex_none().gap(3).items_center().text_size(11).text_color(t.dim)
        .child(svg(ICON("server")).size(10)).child(entry.machine)))
      .when(pr.state === "DRAFT", (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("draft")))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(pr.title ?? ""));
  }

  render() {
    const t = theme();
    const index = shared("projects.index") ?? [];
    const pairs = index.flatMap((e) => (e.agents ?? []).map((a) => ({ e, a })));
    const by = (status) => pairs.filter((p) => p.a.status === status);
    const blocked = by("blocked"), working = by("working"), done = by("done");
    const prs = index.filter((e) => e.pr && (e.pr.state === "OPEN" || e.pr.state === "DRAFT"));
    const failing = prs.filter((e) => e.pr.ci === "fail");
    const summary = [
      `${working.length} agent${working.length === 1 ? "" : "s"} working`,
      `${blocked.length + failing.length} need${blocked.length + failing.length === 1 ? "s" : ""} you`,
      `${index.length} worktree${index.length === 1 ? "" : "s"}`,
      `${prs.length} open PR${prs.length === 1 ? "" : "s"}`,
    ].join(" · ");
    return v_flex().id("overview")
      .track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { this.close(); cx.stop_propagation(); } })
      .size_full().min_h(0).bg(t.popover).text_color(t.foreground).text_size(13)
      .child(h_flex().px(24).pt(20).pb(12).gap(12).items_center().border_b(1).border_color(t.border)
        .child(svg("mods/overview/activity.svg").size(18).flex_none().text_color(t.accent))
        .child(div().flex_none().font_semibold().text_size(17).child("Overview"))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(blocked.length || failing.length ? t.blocked : t.muted).child(summary))
        .child(div().flex_none().text_size(11).text_color(t.dim).child("Esc"))
        .child(div().id("close").flex_none().p(4).rounded(6).cursor_pointer().text_color(t.dim)
          .hover((s) => s.bg(t.raised).text_color(t.foreground))
          .on_click(() => this.close())
          .child(svg(ICON("x")).size(16))))
      .child(v_flex().id("body").flex_1().min_h(0).overflow_y_scroll().px(24).py(16).gap(22)
        .child(v_flex().gap(10)
          .child(div().text_size(11.5).font_semibold().text_color(t.dim).child("MACHINES"))
          .child(h_flex().flex_wrap().gap(12).items_start().children(shownMachines().map((m) => this.machineCard(m, t)))))
        .child(v_flex().gap(14)
          .child(div().text_size(11.5).font_semibold().text_color(t.dim).child("ACTIVITY"))
          .when(index.length === 0, (el) => el.child(div().text_size(12).text_color(t.dim)
            .child("Nothing from the projects mod yet: it publishes the worktree index while it's in the layout.")))
          .child(this.section("Needs you", blocked.length + failing.length, t.blocked, [
            ...blocked.map(({ e, a }, i) => this.agentRow(e, a, i, t, true)),
            ...failing.map((e, i) => this.ciRow(e, i, t)),
          ], t, "Nobody's waiting on you, and no open PR's CI is failing."))
          .child(this.section("Working", working.length, t.working, working.map(({ e, a }, i) => this.agentRow(e, a, i, t, false)), t, "No agent is working."))
          .child(this.section("Done, recently", done.length, t.done, done.map(({ e, a }, i) => this.agentRow(e, a, i, t, false)), t, "Nothing finished unseen."))
          .child(this.section("Open PRs", prs.length, t.ansi2, prs.map((e, i) => this.prRow(e, i, t)), t, "No open PRs."))));
  }
}

