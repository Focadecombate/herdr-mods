// The projects sidebar's popup: folders. Opened by the projects mod with props
//   { kind: "project", project: { id, main, name, on } }  right-click on a project
//   { kind: "folder", folder: id }                         right-click on a folder
//   { kind: "new" }                                        the header's new-folder button
//   { kind: "worktree", worktree: { path, branch, main, on, spaces, agents } }  right-click on a worktree
// It edits shared("projects.folders"), whose shape is described in projects/folders.js.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, closeOverlay, openOverlay, theme, shared, setShared, home, run, exec, notify } from "herdr";

const FOLDERS = "projects.folders";
const ICON = (name) => `mods/workspace-chrome/${name}.svg`;
const read = () => {
  const s = shared(FOLDERS);
  return { folders: [...(s?.folders ?? [])], of: { ...(s?.of ?? {}) } };
};
const write = (s) => setShared(FOLDERS, s);
const newId = () => `f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const tilde = (p) => (p.startsWith(home()) ? `~${p.slice(home().length)}` : p);
const untilde = (p) => (p.startsWith("~") ? home() + p.slice(1) : p).replace(/\/+$/, "");

export default class ProjectsMenu extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.asking = null; // { label } while a name is typed
    this.confirming = null; // the project a Remove waits to be confirmed for
    this.removing = null; // the worktree a Remove waits to be confirmed for
    this.cleaning = null; // the worktrees a Clean up waits to be confirmed for
    // A worktree's Clean up chip goes straight to its confirm; right-click shows the menu.
    if (props()?.kind === "worktree" && (props().worktree?.cleanup || props().worktree?.confirm)) this.confirmWorktree(props().worktree, cx);
    if (props()?.kind === "new") this.ask(cx, "New folder: a name, or a path like ~/projects/acme to collect its projects", "", (text) => this.create(text));
  }

  close() { closeOverlay(props().overlay); }

  ask(cx, label, value, done, allowEmpty = false) {
    this.input = InputState.new({ value, placeholder: "" });
    this.input.on("submit", () => { const v = this.input.value().trim(); if (v || allowEmpty) done(v); this.close(); });
    this.asking = { label };
    this.input.focus();
    cx.timer.after(300, () => this.input.focus());
    cx.notify();
  }

  // A name makes an empty folder; a path makes a folder that collects the projects under it.
  // With a project (from its menu), that project goes in too.
  create(text, project) {
    const s = read();
    const isPath = /^[~/]/.test(text);
    const path = isPath ? untilde(text) : null;
    const f = { id: newId(), name: isPath ? path.split("/").pop() : text, path };
    s.folders.push(f);
    if (project) for (const id of project.ids ?? [project.id]) s.of[id] = f.id;
    write(s);
  }

  item(id, label, action, opts = {}) {
    const t = theme();
    return h_flex().id(id).h(28).px(8).gap(8).items_center().rounded(6).cursor_pointer().flex_none()
      .text_color(opts.danger ? t.blocked : t.foreground)
      .hover((s) => s.bg(t.selected))
      .on_click((_e, cx) => action(cx))
      .child(opts.icon ? svg(ICON(opts.icon)).size(13).flex_none().text_color(opts.danger ? t.blocked : t.muted) : div().w(13))
      .child(div().flex_1().min_w(0).truncate().child(label))
      .when(Boolean(opts.check), (el) => el.child(svg(ICON("check")).size(13).flex_none().text_color(t.accent)));
  }

  items() {
    const p = props() ?? {};
    const s = read();
    if (p.kind === "folder") {
      const f = s.folders.find((x) => x.id === p.folder);
      if (!f) return [];
      return [
        this.item("rename", "Rename…", (cx) => this.ask(cx, "Folder name", f.name, (name) => {
          const n = read(); n.folders = n.folders.map((x) => (x.id === f.id ? { ...x, name } : x)); write(n);
        }), { icon: "square-pen" }),
        f.path
          ? this.item("unpath", `Stop collecting ${tilde(f.path)}`, () => {
            const n = read(); n.folders = n.folders.map((x) => (x.id === f.id ? { ...x, path: null } : x)); write(n); this.close();
          }, { icon: "pin-off" })
          : null,
        this.item("delete", "Delete folder (projects stay)", () => {
          const n = read();
          n.folders = n.folders.filter((x) => x.id !== f.id);
          for (const [k, v] of Object.entries(n.of)) if (v === f.id) delete n.of[k];
          write(n); this.close();
        }, { icon: "x", danger: true }),
      ].filter(Boolean);
    }
    // Names shown in the sidebar only: projects by repo, worktrees by folder. The box starts
    // with the name shown now; empty, or the default name, goes back to the default.
    const rename = (key, id, current, fallback, cx) => this.ask(cx, "Name shown in the sidebar (empty: the default)", current ?? fallback ?? "", (name) => {
      const all = { ...(shared(key) ?? {}) };
      if (name.trim() && name.trim() !== fallback) all[id] = name.trim(); else delete all[id];
      setShared(key, all);
    }, true);
    if (p.kind === "worktree" && p.worktree) {
      const wt = p.worktree;
      return [
        this.item("rename-wt", "Rename…", (cx) => rename("projects.labels", wt.path, wt.label, wt.branch, cx), { icon: "square-pen" }),
        // The confirm needs more room than this two-item menu: reopen at its size.
        this.item("remove-wt", "Remove worktree…", () => {
          this.close();
          openOverlay({ mod: "projects-menu", kind: "popup", width: 280, height: 186, props: { kind: "worktree", worktree: { ...wt, confirm: true } } });
        }, { icon: "x", danger: true }),
      ];
    }
    if (p.kind === "project" && p.project) {
      const proj = p.project;
      // A project joined across machines has an id per machine; folder changes apply to all.
      const ids = proj.ids ?? [proj.id];
      const setAll = (n, v) => { for (const id of ids) { if (v === undefined) delete n.of[id]; else n.of[id] = v; } };
      const current = ids.map((id) => s.of[id]).find((v) => v !== undefined);
      const parent = proj.on ? null : proj.main.split("/").slice(0, -1).join("/");
      return [
        proj.same ? this.item("rename-p", "Rename…", (cx) => rename("projects.names", proj.same, proj.label, proj.repoName ?? proj.name, cx), { icon: "square-pen" }) : null,
        ...s.folders.map((f) => this.item(`to-${f.id}`, f.name, () => {
          const n = read(); setAll(n, f.id); write(n); this.close();
        }, { icon: "folder", check: current === f.id })),
        this.item("new-named", "New folder with this project…", (cx) => this.ask(cx, "Folder name", "", (name) => this.create(name, proj)), { icon: "folder-plus" }),
        parent && parent !== home()
          ? this.item("new-path", `New folder for ${tilde(parent)}/`, () => { this.create(parent); this.close(); }, { icon: "folder-plus" })
          : null,
        ids.some((id) => id in s.of) || s.folders.some((f) => f.path && !proj.on && (proj.main + "/").startsWith(f.path + "/"))
          ? this.item("out", "Take out of its folder", () => { const n = read(); setAll(n, null); write(n); this.close(); }, { icon: "minus" })
          : null,
        proj.cleanup?.length
          ? this.item("cleanup", `Clean up ${proj.cleanup.length} merged or closed worktree${proj.cleanup.length === 1 ? "" : "s"}…`,
            (cx) => this.confirmCleanup(proj.cleanup, cx), { icon: "archive" })
          : null,
        this.item("remove", "Remove project…", (cx) => { this.confirming = proj; cx.notify(); }, { icon: "x", danger: true }),
      ].filter(Boolean);
    }
    return [];
  }

  // Remove: close the project's spaces (their agents stop) and forget its folder.
  // Files, branches and worktrees stay; reopening a space brings the project back.
  remove(proj) {
    for (const id of proj.spaces ?? []) run("space.close", { id, confirmed: true });
    const ids = proj.ids ?? [proj.id];
    const n = read(); for (const id of ids) delete n.of[id]; write(n);
    const known = { ...(shared("projects.known") ?? {}) };
    for (const id of ids) delete known[id];
    setShared("projects.known", known);
    setShared("projects.changed", Date.now());
    this.close();
  }

  // Removing a worktree: look up what would be lost first, then ask.
  confirmWorktree(wt, cx) {
    this.removing = { ...wt, changes: null };
    cx.spawn(async (cx) => {
      const r = await exec("git", ["--no-optional-locks", "status", "--porcelain"], { cwd: wt.path, on: wt.on });
      this.removing.changes = r.code === 0 ? (r.stdout ?? "").split("\n").filter(Boolean).length : 0;
      cx.notify();
    });
    cx.notify();
  }

  // Close the worktree's spaces, delete its folder (git worktree remove), and with
  // deleteBranch also its branch. Then tell the projects tree to refresh now.
  removeWorktree(wt, deleteBranch, cx) {
    this.removing.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      for (const id of wt.spaces ?? []) await run("space.close", { id, confirmed: true });
      const git = (args) => exec("git", args, { cwd: wt.main, on: wt.on });
      const rm = await git(["worktree", "remove", "--force", wt.path]);
      if (rm.code !== 0) {
        this.removing.busy = false;
        this.removing.error = (rm.stderr || rm.stdout || "git worktree remove failed").trim();
        cx.notify();
        return;
      }
      if (deleteBranch && wt.branch && wt.branch !== "detached") {
        const br = await git(["branch", "-D", wt.branch]);
        if (br.code !== 0) notify({ title: `Kept branch ${wt.branch}: ${(br.stderr || "").trim()}` });
      }
      const notes = { ...(shared("projects.notes") ?? {}) };
      if (wt.path in notes) { delete notes[wt.path]; setShared("projects.notes", notes); }
      setShared("projects.changed", Date.now());
      this.close();
    });
  }

  // Cleaning up many: each worktree with uncommitted changes is skipped, not lost.
  confirmCleanup(list, cx) {
    this.cleaning = { list, dirty: null };
    cx.spawn(async (cx) => {
      const dirty = [];
      for (const w of list) {
        const r = await exec("git", ["--no-optional-locks", "status", "--porcelain"], { cwd: w.path, on: w.on });
        if (r.code !== 0 || (r.stdout ?? "").trim()) dirty.push(w.path);
      }
      this.cleaning.dirty = dirty;
      cx.notify();
    });
    cx.notify();
  }

  cleanup(cx) {
    const c = this.cleaning;
    c.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      const removed = [], kept = [];
      for (const w of c.list) {
        if (c.dirty.includes(w.path)) { kept.push(w.branch); continue; }
        for (const id of w.spaces ?? []) await run("space.close", { id, confirmed: true });
        const git = (args) => exec("git", args, { cwd: w.main, on: w.on });
        if ((await git(["worktree", "remove", w.path])).code !== 0) { kept.push(w.branch); continue; }
        if (w.branch && w.branch !== "detached") await git(["branch", "-D", w.branch]);
        removed.push(w.branch);
      }
      setShared("projects.changed", Date.now());
      notify({ title: `Cleaned up ${removed.length} worktree${removed.length === 1 ? "" : "s"}`, body: kept.length ? `Kept ${kept.join(", ")}: uncommitted changes` : undefined, level: "success" });
      this.close();
    });
  }

  renderCleanup(root, t) {
    const c = this.cleaning;
    const button = (id, label, bg, fg, action) => div().id(id).h(28).px(10).flex().items_center().rounded(6).cursor_pointer()
      .bg(bg).text_color(fg).hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action).child(label);
    return root.p(12).gap(8)
      .child(div().font_semibold().text_color(t.foreground).child(`Clean up ${c.list.length} worktree${c.list.length === 1 ? "" : "s"}?`))
      .child(div().text_size(11.5).text_color(t.muted).child("Their PRs are merged or closed. Removes each worktree and its branch, and closes its spaces."))
      .child(v_flex().gap(1).max_h(150).overflow_y_scroll().text_size(11.5).children(c.list.map((w, i) => {
        const dirty = c.dirty?.includes(w.path);
        return h_flex().id(`c-${i}`).gap(6).items_center()
          .child(div().flex_none().text_color(w.state === "MERGED" ? t.ansi5 : t.ansi1).child(`#${w.pr}`))
          .child(div().flex_1().min_w(0).truncate().text_color(dirty ? t.dim : t.foreground).child(w.branch))
          .when(Boolean(w.on), (el) => el.child(div().flex_none().text_color(t.dim).child(w.on)))
          .when(Boolean(dirty), (el) => el.child(div().flex_none().text_color(t.ansi3).child("has changes · kept")));
      })))
      .child(h_flex().gap(6).justify_end()
        .child(button("cancel", "Cancel", t.raised, t.foreground, () => this.close()))
        .when(!c.busy && c.dirty !== null, (el) => el.child(button("go", "Clean up", t.blocked, t.background, (_e, cx) => this.cleanup(cx))))
        .when(Boolean(c.busy) || c.dirty === null, (el) => el.child(div().h(28).px(10).flex().items_center().text_color(t.muted)
          .child(c.busy ? "Cleaning up…" : "Checking…"))));
  }

  renderRemoveWorktree(root, t) {
    const wt = this.removing;
    const n = wt.spaces?.length ?? 0;
    const button = (id, label, bg, fg, action) => div().id(id).h(28).px(10).flex().items_center().rounded(6).cursor_pointer()
      .bg(bg).text_color(fg).hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action).child(label);
    const lines = [
      `Deletes ${tilde(wt.path)}.`,
      n ? `Closes its ${n} open space${n === 1 ? "" : "s"}${wt.agents ? `; ${wt.agents} agent${wt.agents === 1 ? "" : "s"} stop` : ""}.` : null,
      wt.changes == null ? "Checking for changes…"
        : wt.changes ? `${wt.changes} uncommitted file${wt.changes === 1 ? "" : "s"} will be lost.` : "No uncommitted changes.",
    ].filter(Boolean);
    return root.p(12).gap(8)
      .child(div().font_semibold().text_color(t.foreground).child(wt.cleanup
        ? `PR #${wt.cleanup.number} is ${wt.cleanup.state.toLowerCase()}. Clean up ${wt.branch}?`
        : `Remove ${wt.branch ?? "worktree"}?`))
      .child(v_flex().gap(2).text_size(11.5).text_color(t.muted).children(lines.map((l) => div().child(l))))
      .when(Boolean(wt.error), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(wt.error)))
      .child(h_flex().gap(6).justify_end()
        .child(button("cancel", "Cancel", t.raised, t.foreground, () => this.close()))
        // Cleaning up a finished PR deletes the branch by default; a plain remove keeps it.
        .when(!wt.busy && !wt.cleanup, (el) => el
          .child(button("rm-branch", "Remove + branch", t.raised, t.blocked, (_e, cx) => this.removeWorktree(wt, true, cx)))
          .child(button("rm", "Remove", t.blocked, t.background, (_e, cx) => this.removeWorktree(wt, false, cx))))
        .when(!wt.busy && Boolean(wt.cleanup), (el) => el
          .child(button("rm", "Keep branch", t.raised, t.foreground, (_e, cx) => this.removeWorktree(wt, false, cx)))
          .child(button("rm-branch", "Clean up", t.blocked, t.background, (_e, cx) => this.removeWorktree(wt, true, cx))))
        .when(Boolean(wt.busy), (el) => el.child(div().h(28).px(10).flex().items_center().text_color(t.muted).child("Removing…"))));
  }

  renderConfirm(root, t) {
    const proj = this.confirming;
    const n = proj.spaces?.length ?? 0, a = proj.agents ?? 0;
    const button = (id, label, bg, fg, action) => div().id(id).h(28).px(12).flex().items_center().rounded(6).cursor_pointer()
      .bg(bg).text_color(fg).hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action).child(label);
    return root.p(12).gap(8)
      .child(div().font_semibold().text_color(t.foreground).child(`Remove ${proj.name}?`))
      .child(div().text_size(11.5).text_color(t.muted).child(
        (n ? `Closes its ${n} open space${n === 1 ? "" : "s"}${a ? `; ${a} agent${a === 1 ? "" : "s"} in them stop` : ""}. ` : "") +
        "It leaves the sidebar; files, branches and worktrees stay."))
      .child(h_flex().gap(6).justify_end()
        .child(button("cancel", "Cancel", t.raised, t.foreground, () => this.close()))
        .child(button("confirm", "Remove", t.blocked, t.background, () => this.remove(proj))));
  }

  render() {
    const t = theme();
    const root = v_flex().id("projects-menu").track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { this.close(); cx.stop_propagation(); } })
      .size_full().p(5).gap(1).bg(t.popover).text_size(12.8);
    if (this.asking) {
      return root.p(10).gap(8)
        .child(div().text_size(11.5).text_color(t.muted).child(this.asking.label))
        .child(Input.new(this.input).h(30).px(8).items_center().rounded(6).border(1).border_color(t.accent).bg(t.background).text_color(t.foreground))
        .child(div().text_size(11).text_color(t.dim).child("↵ save · esc cancel"));
    }
    if (this.confirming) return this.renderConfirm(root, t);
    if (this.removing) return this.renderRemoveWorktree(root, t);
    if (this.cleaning) return this.renderCleanup(root, t);
    return root.children(this.items());
  }
}
