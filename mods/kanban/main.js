// Kanban: the issues assigned to me in Jira and Linear, in four columns (To do, In progress,
// In review, Done), as a dialog on Alt+I (`mod.open:kanban`). Which tracker a project uses
// comes from <appHome>/kanban.json (shape in types.d.ts); issues.js parses and joins,
// trackers.js talks to acli, curl and the app. A card starts a worktree for the issue, opens
// it in the browser, moves it to another column (written back to the tracker), and lists
// the worktrees whose branch names it, with their PR and CI from shared "projects.index".
// Opens on the last fetch (localStorage "cache", kept across restarts), then fetches on open
// and every 60 s while open; a login that fails keeps its cached cards, and the header's
// update time is the oldest shown login's fetch. Chips in the header pick the sources shown
// (localStorage "hidden"). r refreshes, Esc closes.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { appHome, exec, home, notify, props, closeOverlay, readTextFile, run, shared, theme } from "herdr";
import { COLUMNS, configProblem, folderFor, keepCached, labelOf, linkWork, projectFor, sourcesOf, withFolders } from "./issues.js";
import { fetchIssues, moveIssue, startWork } from "./trackers.js";

const ICON = (name) => `mods/workspace-chrome/${name}.svg`;
const POLL = 60000;

const EXAMPLE = `{
  "jira": { "site": "acme.atlassian.net", "statuses": { "review": "In review" } },
  "linear": { "team": { "headerFile": "~/.config/herdr-app/linear-team.header" } },
  "folders": { "work": { "tracker": "jira" }, "team": { "tracker": "linear", "account": "team" } },
  "projects": { "~/projects/acme/api": { "tracker": "jira", "project": "API" } }
}`;

const configPath = () => `${appHome()}/kanban.json`;
const CACHE = "cache";
const HIDDEN = "hidden";

// Two Linear workspaces can both have an ENG-12: a card is its login and key.
const idOf = (card) => `${card.account}:${card.key}`;

function readStored(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}

function ago(ms) {
  const m = Math.floor((Date.now() - ms) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

export default class Kanban extends View {
  init(_props, cx) {
    this.config = undefined;
    this.configError = "";
    const cache = readStored(CACHE, null);
    this.issues = cache?.issues ?? [];
    this.fetched = cache?.fetched ?? {};
    this.hidden = new Set(readStored(HIDDEN, []));
    this.errors = [];
    this.loading = false;
    this.menu = null;
    this.moving = new Set();
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.timer.every(POLL, (cx) => this.refresh(cx));
    this.refresh(cx);
  }

  close() {
    closeOverlay(props().overlay);
  }

  toggleSource(account, cx) {
    if (this.hidden.has(account)) this.hidden.delete(account);
    else this.hidden.add(account);
    localStorage.setItem(HIDDEN, JSON.stringify([...this.hidden]));
    cx.notify();
  }

  async readConfig() {
    const text = await readTextFile(configPath());
    if (text === null) { this.config = null; this.configError = ""; return null; }
    try {
      const cfg = JSON.parse(text);
      const problem = configProblem(cfg);
      if (problem) throw new Error(problem);
      this.configError = "";
      this.config = withFolders(cfg, shared("projects.folders") ?? { folders: [], of: {} }, shared("projects.known") ?? {});
    } catch (e) {
      this.configError = `kanban.json: ${e.message}`;
      this.config = null;
    }
    return this.config;
  }

  // A refresh asked for mid-fetch (a move landing during the poll) runs after it.
  refresh(cx) {
    if (this.loading) { this.again = true; return; }
    this.loading = true;
    this.reading = this.readConfig();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const cfg = await this.reading;
        cx.notify();
        if (cfg) {
          const r = await fetchIssues(cfg);
          this.issues = keepCached(r, this.issues);
          this.errors = r.errors;
          const now = Date.now();
          for (const { account } of sourcesOf(cfg)) if (!r.failed.includes(account)) this.fetched[account] = now;
          localStorage.setItem(CACHE, JSON.stringify({ fetched: this.fetched, issues: this.issues }));
        }
      } catch (e) {
        this.errors = [`Kanban: ${e?.message ?? e}`];
      } finally {
        this.loading = false;
        cx.notify();
        if (this.again) { this.again = false; this.refresh(cx); }
      }
    });
  }

  move(card, column, cx) {
    this.menu = null;
    this.moving.add(idOf(card));
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const cfg = await this.reading;
        if (cfg) {
          const status = await moveIssue(card, column, cfg);
          this.issues = this.issues.map((i) => (idOf(i) === idOf(card) ? { ...i, column, status } : i));
        }
      } catch (e) {
        notify({ title: `Couldn't move ${card.key} to ${COLUMNS[column]}`, body: e?.message ?? String(e), level: "error" });
      }
      this.moving.delete(idOf(card));
      this.refresh(cx);
    });
  }

  isMoving(card) {
    return this.moving.has(idOf(card));
  }

  // Cached cards show before kanban.json is read: Start work and Move wait for it.
  start(card, cx) {
    cx.spawn(async () => {
      const cfg = await this.reading;
      if (!cfg) return;
      this.close();
      startWork(card, cfg);
    });
  }

  jump(link) {
    const row = (shared("projects.index") ?? []).find((r) => r.path === link.path && (r.machine ?? null) === (link.machine ?? null));
    if (row?.space) run("space.select", { id: row.space });
    else run("space.new", { folder: link.path, machine: link.machine ?? "" });
    this.close();
  }

  button(id, label, t, onClick, { solid = false, color = null } = {}) {
    return h_flex().id(id).flex_none().h(24).px(9).rounded(6).items_center().cursor_pointer().text_size(11.5)
      .when(solid, (el) => el.bg(color ?? t.accent).text_color(t.background))
      .when(!solid, (el) => el.bg(t.raised).border(1).border_color(color ?? t.border).text_color(color ?? t.foreground))
      .hover((el) => el.opacity(0.85))
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(label);
  }

  ciMark(pr, t) {
    if (pr.ci === "pass") return svg(ICON("check")).size(11).flex_none().text_color(t.ansi2);
    if (pr.ci === "fail") return svg(ICON("x")).size(11).flex_none().text_color(t.ansi1);
    if (pr.ci === "pending") return svg(ICON("spinner")).size(11).flex_none().text_color(t.ansi3).spin(1200);
    return null;
  }

  linkRow(card, link, i, t) {
    const pr = link.pr;
    const ci = pr && this.ciMark(pr, t);
    return h_flex().id(`l-${idOf(card)}-${i}`).h(22).px(6).gap(6).items_center().rounded(5).cursor_pointer().text_size(11.5)
      .hover((el) => el.bg(t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); this.jump(link); })
      .child(svg(ICON("git-branch")).size(11).flex_none().text_color(t.dim))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(link.branch))
      .when(Boolean(link.machine), (el) => el.child(div().flex_none().text_color(t.dim).child(link.machine)))
      .when(Boolean(pr), (el) => el
        .child(svg("mods/projects/pr.svg").size(11).flex_none().text_color(pr.state === "DRAFT" ? t.dim : t.ansi2))
        .child(div().flex_none().text_color(t.foreground).child(`#${pr.number}`))
        .when(Boolean(ci), (el) => el.child(ci)));
  }

  moveMenu(card, t, color) {
    const others = Object.keys(COLUMNS).filter((c) => c !== card.column);
    return h_flex().gap(5).flex_wrap()
      .child(div().text_size(11).text_color(t.dim).child("Move to"))
      .children(others.map((c) => this.button(`mv-${idOf(card)}-${c}`, COLUMNS[c], t, (cx) => this.move(card, c, cx), { color })));
  }

  card(card, t, where) {
    const project = projectFor(card, this.config, where.home);
    const folder = project && folderFor(project, where.folders);
    const color = (folder?.color && t[folder.color]) || null;
    const name = project?.split("/").pop();
    const open = () => exec("xdg-open", [card.url]);
    const moving = this.isMoving(card);
    return v_flex().id(`c-${idOf(card)}`).p(10).gap(6).rounded(8).bg(t.background).border(1).border_color(t.border)
      .when(Boolean(color), (el) => el.border_l(3).border_color(color))
      .when(moving, (el) => el.opacity(0.5))
      .child(h_flex().gap(6).items_center().text_size(11.5)
        .child(div().id(`k-${idOf(card)}`).flex_none().font_semibold().text_color(color || t.accent).cursor_pointer()
          .on_click(open)
          .child(card.key))
        .child(div().flex_none().text_color(t.dim).child(labelOf(card.account)))
        .child(div().flex_1())
        .child(div().flex_none().min_w(0).truncate().text_color(color || t.muted).child(card.status)))
      .child(div().text_size(13).text_color(t.foreground).child(card.title))
      .when(Boolean(project), (el) => el.child(h_flex().gap(5).items_center().text_size(11).text_color(color || t.dim)
        .child(svg(ICON("folder")).size(11).flex_none())
        .child(div().min_w(0).truncate().child(folder ? `${folder.name} › ${name}` : name))))
      .when(card.links.length > 0, (el) => el.child(v_flex().gap(1).children(card.links.map((l, i) => this.linkRow(card, l, i, t)))))
      .child(h_flex().gap(5).pt(2)
        .child(this.button(`s-${idOf(card)}`, "Start work", t, (cx) => this.start(card, cx), { solid: true, color }))
        .child(this.button(`o-${idOf(card)}`, "Open", t, open, { color }))
        .child(this.button(`m-${idOf(card)}`, moving ? "Moving…" : "Move", t, (cx) => {
          this.menu = this.menu === idOf(card) ? null : idOf(card);
          cx.notify();
        }, { color })))
      .when(this.menu === idOf(card) && !moving, (el) => el.child(this.moveMenu(card, t, color)));
  }

  column(id, cards, t, where) {
    return v_flex().flex_1().min_w(0).min_h(0).gap(8).p(10).rounded(10).bg(t.raised)
      .child(h_flex().gap(8).items_center().px(2)
        .child(div().text_size(12).font_semibold().text_color(t.foreground).child(COLUMNS[id]))
        .child(div().text_size(11).text_color(t.dim).child(String(cards.length))))
      .child(v_flex().id(`col-${id}`).flex_1().min_h(0).overflow_y_scroll().gap(8)
        .when(cards.length === 0, (el) => el.child(div().px(2).text_size(12).text_color(t.dim).child("Nothing here.")))
        .children(cards.map((c) => this.card(c, t, where))));
  }

  sourceChips(t) {
    return h_flex().flex_none().gap(6).items_center()
      .children(sourcesOf(this.config).map(({ account, label }) => {
        const on = !this.hidden.has(account);
        const n = this.issues.filter((i) => i.account === account).length;
        return h_flex().id(`src-${account}`).flex_none().h(24).px(9).gap(6).rounded(12).items_center().cursor_pointer().text_size(11.5)
          .border(1).border_color(on ? t.accent : t.border).bg(on ? t.raised : t.popover).text_color(on ? t.foreground : t.dim)
          .hover((el) => el.opacity(0.85))
          .on_click((_e, cx) => this.toggleSource(account, cx))
          .child(svg(ICON(on ? "check" : "minus")).size(11).flex_none().text_color(on ? t.accent : t.dim))
          .child(label)
          .child(div().text_color(t.dim).child(String(n)));
      }));
  }

  setup(t) {
    return v_flex().p(24).gap(10).text_size(12.5).text_color(t.muted)
      .when(Boolean(this.configError), (el) => el.child(div().text_color(t.ansi1).child(this.configError)))
      .child(div().child(`No board yet: write ${configPath()} saying which tracker each project or folder uses.`))
      .child(div().p(12).rounded(8).bg(t.raised).border(1).border_color(t.border).font_family("monospace").text_size(12)
        .text_color(t.foreground).child(EXAMPLE))
      .child(div().child("Jira signs in with `acli jira auth login --web`. Each Linear login is a file holding one line, `Authorization: lin_api_...`, chmod 600."));
  }

  render() {
    const t = theme();
    const shown = this.issues.filter((i) => !this.hidden.has(i.account));
    const cards = linkWork(shown, shared("projects.index") ?? []);
    const count = cards.length === this.issues.length ? `${cards.length} issues` : `${cards.length} of ${this.issues.length} issues`;
    const where = { home: home(), folders: shared("projects.folders") };
    // The oldest shown source's fetch: a login that keeps failing shows its age.
    const times = sourcesOf(this.config).filter((s) => !this.hidden.has(s.account)).map((s) => this.fetched[s.account]);
    const updated = times.length && times.every(Boolean) ? Math.min(...times) : null;
    const status = [
      updated ? `${count} · updated ${ago(updated)}` : "",
      this.loading ? "refreshing…" : "",
    ].filter(Boolean).join(" · ");
    const body = this.config === null
      ? this.setup(t)
      : h_flex().flex_1().min_h(0).gap(12).px(20).py(14).items_start()
        .children(Object.keys(COLUMNS).map((id) => this.column(id, cards.filter((c) => c.column === id), t, where)));
    return v_flex().id("kanban")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") { this.close(); cx.stop_propagation(); }
        else if (e.key === "r" && !e.modifiers.control) { this.refresh(cx); cx.stop_propagation(); }
      })
      .size_full().min_h(0).bg(t.popover).text_color(t.foreground).text_size(13)
      .child(h_flex().px(24).pt(20).pb(12).gap(12).items_center().border_b(1).border_color(t.border)
        .child(svg(ICON("layers")).size(18).flex_none().text_color(t.accent))
        .child(div().flex_none().font_semibold().text_size(17).child("Kanban"))
        .child(this.sourceChips(t))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.muted).child(status))
        .child(div().flex_none().text_size(11).text_color(t.dim).child("r refresh · Esc"))
        .child(div().id("close").flex_none().p(4).rounded(6).cursor_pointer().text_color(t.dim)
          .hover((s) => s.bg(t.raised).text_color(t.foreground))
          .on_click(() => this.close())
          .child(svg(ICON("x")).size(16))))
      .when(this.errors.length > 0, (el) => el.child(v_flex().px(24).py(8).gap(2).border_b(1).border_color(t.border)
        .children(this.errors.map((e) => div().text_size(12).text_color(t.ansi1).child(e)))))
      .child(body);
  }
}
