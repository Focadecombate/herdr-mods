// The projects sidebar's popup: folders. Opened by the projects mod with props
//   { kind: "project", project: { id, main, name, on } }  right-click on a project
//   { kind: "folder", folder: id }                         right-click on a folder
//   { kind: "new" }                                        the header's new-folder button
// It edits shared("projects.folders"), whose shape is described in projects/folders.js.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, closeOverlay, theme, shared, setShared, home, run } from "herdr";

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
    if (props()?.kind === "new") this.ask(cx, "New folder: a name, or a path like ~/projects/acme to collect its projects", "", (text) => this.create(text));
  }

  close() { closeOverlay(props().overlay); }

  ask(cx, label, value, done) {
    this.input = InputState.new({ value, placeholder: "" });
    this.input.on("submit", () => { const v = this.input.value().trim(); if (v) done(v); this.close(); });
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
    if (project) s.of[project.id] = f.id;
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
    if (p.kind === "project" && p.project) {
      const proj = p.project;
      const current = s.of[proj.id];
      const parent = proj.on ? null : proj.main.split("/").slice(0, -1).join("/");
      return [
        ...s.folders.map((f) => this.item(`to-${f.id}`, f.name, () => {
          const n = read(); n.of[proj.id] = f.id; write(n); this.close();
        }, { icon: "folder", check: current === f.id })),
        this.item("new-named", "New folder with this project…", (cx) => this.ask(cx, "Folder name", "", (name) => this.create(name, proj)), { icon: "folder-plus" }),
        parent && parent !== home()
          ? this.item("new-path", `New folder for ${tilde(parent)}/`, () => { this.create(parent); this.close(); }, { icon: "folder-plus" })
          : null,
        proj.id in s.of || s.folders.some((f) => f.path && !proj.on && (proj.main + "/").startsWith(f.path + "/"))
          ? this.item("out", "Take out of its folder", () => { const n = read(); n.of[proj.id] = null; write(n); this.close(); }, { icon: "minus" })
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
    const n = read(); delete n.of[proj.id]; write(n);
    this.close();
  }

  renderConfirm(root, t) {
    const proj = this.confirming;
    const n = proj.spaces?.length ?? 0, a = proj.agents ?? 0;
    const button = (id, label, bg, fg, action) => div().id(id).h(28).px(12).flex().items_center().rounded(6).cursor_pointer()
      .bg(bg).text_color(fg).hover((s) => s.bg(t.hover)).on_click(action).child(label);
    return root.p(12).gap(8)
      .child(div().font_semibold().text_color(t.foreground).child(`Remove ${proj.name}?`))
      .child(div().text_size(11.5).text_color(t.muted).child(
        `Closes its ${n} open space${n === 1 ? "" : "s"}${a ? `; ${a} agent${a === 1 ? "" : "s"} in them stop` : ""}. ` +
        "Files, branches and worktrees stay."))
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
    return root.children(this.items());
  }
}
