// The projects sidebar's popup: folders. Opened by the projects mod with props
//   { kind: "project", project: { id, main, name, on } }  right-click on a project
//   { kind: "folder", folder: id }                         right-click on a folder
//   { kind: "cleanup", list }                              the header's Clean up all: every project's merged or closed worktrees
//   { kind: "new" }                                        the header's new-folder button
//   { kind: "worktree", worktree: { path, branch, main, on, spaces, agents, isMain? } }  right-click on a worktree
//     (isMain: the main checkout, which can only be renamed here, never removed)
// It edits shared("projects.folders"), whose shape is described in projects/folders.js, and a
// project's icon (shared "projects.icons.v2") and its setup.sh / teardown.sh, which live outside
// the repo in ~/.config/herdr-app/repos/<id>/. Removing a worktree runs its teardown.sh first.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import {
  props, closeOverlay, openOverlay, theme, shared, setShared, home, run, exec, notify, appHome, readTextFile, writeTextFile,
} from "herdr";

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
const COLORS = ["ansi1", "ansi3", "ansi2", "ansi6", "ansi4", "ansi5"];
const ICONS = "projects.icons.v2"; // the sidebar's: { [same]: path under ~/.config/herdr-app, "" = none }

// A repo's identity as the sidebar has it (`same`): origin as owner/repo, lowercase, else its
// folder name. Its own scripts live in ~/.config/herdr-app/repos/<same with "/" as "_">/.
const repoId = (same) => same.replace(/\//g, "_");
const repoDir = (same) => `${appHome()}/repos/${repoId(same)}`;
// One worktree, as projects' key(): the same path can exist on two machines.
const wid = (w) => `${w.on ?? ""}|${w.path}`;
async function sameOf(main, on) {
  const r = await exec("git", ["remote", "get-url", "origin"], { cwd: main, on }).catch(() => null);
  const url = r?.code === 0 ? (r.stdout ?? "").trim() : "";
  return url.replace(/\.git$/, "").split(/[/:]/).slice(-2).join("/").toLowerCase() || main.split("/").pop().toLowerCase();
}
// Only comments and blank lines: nothing to run.
const runnable = (text) => (text ?? "").split("\n").some((l) => l.trim() && !l.trim().startsWith("#"));

const TEMPLATE = (same, which) => `# ${which} for ${same}: yours, kept outside the repo (~/.config/herdr-app/repos/${repoId(same)}/).
${which === "setup.sh"
    ? `# Runs in each new worktree right after \`git worktree add\`, before the agent starts, in the new
# space's terminal, so you see its output. If it fails, the agent still starts. The Create
# worktree dialog can skip it.`
    : `# Runs in a worktree before Remove worktree or Clean up deletes it (at most 30 s). If it
# fails, its output is shown and you can remove the worktree anyway.`}
# It runs with sh on the worktree's machine (which can be another one), in the worktree:
#
#   $HERDR_MAIN      the main checkout
#   $HERDR_WORKTREE  the worktree (the current folder)
#   $HERDR_BRANCH    its branch
#   $HERDR_PARENT    its parent worktree, or empty
#
# While this file has only comments, nothing runs. Examples:
#
${which === "setup.sh"
    ? `# for f in "$HERDR_MAIN"/.env*; do [ -e "$f" ] && cp "$f" .; done
# pnpm install
# uv sync
# docker compose up -d`
    : `# docker compose down --volumes
# rm -rf node_modules`}
`;

// Runs a worktree's teardown.sh there, if it has one: { ok, output }.
async function teardown(wt, same) {
  const text = await readTextFile(`${repoDir(same)}/teardown.sh`).catch(() => null);
  if (!runnable(text)) return { ok: true, output: "" };
  const vars = {
    HERDR_MAIN: wt.main, HERDR_WORKTREE: wt.path, HERDR_BRANCH: wt.branch ?? "",
    HERDR_PARENT: (shared("projects.parents") ?? {})[wt.path] ?? "",
  };
  try {
    const r = await exec("env", [...Object.entries(vars).map(([k, v]) => `${k}=${v}`), "sh", "-c", text, "teardown.sh"], { cwd: wt.path, on: wt.on });
    const output = [r.stdout, r.stderr].map((x) => (x ?? "").trim()).filter(Boolean).join("\n");
    return { ok: r.code === 0, output: r.code === 0 ? output : `teardown.sh exited with ${r.code}${output ? `:\n${output.split("\n").slice(-40).join("\n")}` : ""}` };
  } catch (error) {
    return { ok: false, output: `teardown.sh couldn't run: ${error?.message ?? error}` };
  }
}
export default class ProjectsMenu extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.asking = null; // { label } while a name is typed
    this.confirming = null; // the project a Remove waits to be confirmed for
    this.removing = null; // the worktree a Remove waits to be confirmed for
    this.cleaning = null; // the worktrees a Clean up waits to be confirmed for
    // A worktree's Clean up chip goes straight to its confirm; right-click shows the menu.
    const w = props()?.kind === "worktree" ? props().worktree : null;
    if (w && !w.isMain && (w.cleanup || w.confirm)) this.confirmWorktree(w, cx);
    if (props()?.kind === "cleanup") this.confirmCleanup(props().list, cx);
    if (props()?.kind === "new") this.ask(cx, "New folder: a name, or a path like ~/projects/acme to collect its projects", "", (text) => this.create(text));
  }

  close() { closeOverlay(props().overlay); }

  // Asks for a line of text. `done` may be async and return an error to show instead of closing.
  ask(cx, label, value, done, allowEmpty = false) {
    this.input = InputState.new({ value, placeholder: "" });
    this.input.on("submit", (_e, cx) => {
      const v = this.input.value().trim();
      if (!v && !allowEmpty) { this.close(); return; }
      cx.spawn(async (cx) => {
        const error = await done(v);
        if (!error) { this.close(); return; }
        this.asking.error = error;
        cx.notify();
      });
    });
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
        this.colorRow(f),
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
      // The main checkout is the project itself: never removed from here.
      if (wt.isMain) return [this.item("rename-wt", "Rename…", (cx) => rename("projects.labels", wt.path, wt.label, wt.branch, cx), { icon: "square-pen" })];
      return [
        this.item("rename-wt", "Rename…", (cx) => rename("projects.labels", wt.path, wt.label, wt.branch, cx), { icon: "square-pen" }),
        // The confirm needs more room than this two-item menu: reopen at its size.
        this.item("remove-wt", "Remove worktree…", () => {
          this.close();
          openOverlay({ mod: "projects-menu", kind: "popup", width: 280, height: 200, props: { kind: "worktree", worktree: { ...wt, confirm: true } } });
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
        proj.same ? this.item("scripts", "Setup & teardown…", (cx) => this.editScripts(proj, cx), { icon: "terminal" }) : null,
        proj.same ? this.item("icon", "Set icon…", (cx) => this.ask(cx, "Icon: the path of an svg, png or jpg file", "", (path) => this.setIcon(proj.same, path)), { icon: "square" }) : null,
        proj.same && proj.same in (shared(ICONS) ?? {}) ? this.item("icon-reset", "Reset icon", (cx) => this.resetIcon(proj.same, cx), { icon: "minus" }) : null,
        this.item("remove", "Remove project…", (cx) => { this.confirming = proj; cx.notify(); }, { icon: "x", danger: true }),
      ].filter(Boolean);
    }
    return [];
  }

  setColor(folderId, color) {
    const n = read();
    n.folders = n.folders.map((x) => {
      if (x.id !== folderId) return x;
      const { color: _old, ...rest } = x;
      return color ? { ...rest, color } : rest;
    });
    write(n);
    this.close();
  }

  colorRow(f) {
    const t = theme();
    const swatch = (color) => div().id(`color-${color ?? "none"}`).size(18).flex_none().rounded(9).cursor_pointer()
      .border(2).border_color((f.color ?? null) === color ? t.foreground : t.popover)
      .when(Boolean(color), (el) => el.bg(t[color]))
      .when(!color, (el) => el.bg(t.raised).child(svg(ICON("minus")).size(10).m(2).text_color(t.dim)))
      .hover((el) => el.opacity(0.8))
      .on_click(() => this.setColor(f.id, color));
    return h_flex().id("colors").h(28).px(8).gap(6).items_center().flex_none()
      .child(div().w(13).flex_none())
      .child(div().flex_none().mr(2).text_color(t.muted).child("Color"))
      .child(swatch(null))
      .children(COLORS.map(swatch));
  }

  // Setup & teardown…: makes the repo's folder and both scripts from a template when missing,
  // then opens them in the user's editor ($EDITOR from the login shell, else nano) in a new
  // space on this computer.
  editScripts(proj, cx) {
    const dir = repoDir(proj.same);
    cx.spawn(async () => {
      try {
        await exec("mkdir", ["-p", dir]);
        for (const which of ["setup.sh", "teardown.sh"]) {
          if ((await readTextFile(`${dir}/${which}`)) === null) await writeTextFile(`${dir}/${which}`, TEMPLATE(proj.same, which), null);
        }
        const shell = (await exec("sh", ["-c", 'printf %s "${SHELL:-sh}"'])).stdout.trim() || "sh";
        const editor = (await exec(shell, ["-lc", 'printf %s "${VISUAL:-$EDITOR}"']).catch(() => null))?.stdout?.trim() || "nano";
        run("space.new", { name: `${proj.label ?? proj.name} scripts`, folder: dir, machine: "", argv: [...editor.split(/\s+/), "setup.sh", "teardown.sh"] });
      } catch (error) {
        notify({ title: "Couldn't open setup & teardown", body: String(error?.message ?? error), level: "error" });
      }
      this.close();
    });
  }

  // Set icon…: copies an image to the sidebar's icon folder and points the project at it.
  // Returns an error to show, or nothing.
  async setIcon(same, path) {
    const from = untilde(path.replace(/^(['"])(.*)\1$/, "$2"));
    const ext = (from.match(/\.(svg|png|jpe?g)$/i)?.[1] ?? "").toLowerCase().replace("jpeg", "jpg");
    if (!ext) return "Pick an svg, png or jpg file.";
    const dir = `${appHome()}/mods/projects/.icons`;
    const name = `${repoId(same)}-custom.${ext}`;
    await exec("mkdir", ["-p", dir]);
    const cp = await exec("cp", [from, `${dir}/${name}`]);
    if (cp.code !== 0) return (cp.stderr || `Couldn't copy ${path}.`).trim();
    setShared(ICONS, { ...(shared(ICONS) ?? {}), [same]: `mods/projects/.icons/${name}` });
    return null;
  }

  // Reset icon: forgets the project's icon (and a custom one's file) so the sidebar looks again.
  resetIcon(same, cx) {
    const icons = { ...(shared(ICONS) ?? {}) };
    delete icons[same];
    setShared(ICONS, icons);
    const dir = `${appHome()}/mods/projects/.icons`;
    cx.spawn(async () => {
      await exec("rm", ["-f", ...["svg", "png", "jpg"].map((e) => `${dir}/${repoId(same)}-custom.${e}`)]).catch(() => {});
      this.close();
    });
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
  // teardown.sh runs first, unless `anyway` (after it failed): a failure stops here and shows
  // its output, before anything is closed or deleted.
  removeWorktree(wt, deleteBranch, cx, anyway = false) {
    this.removing.busy = true;
    this.removing.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      if (!anyway) {
        this.removing.status = "Running teardown.sh…";
        cx.notify();
        const td = await teardown(wt, wt.same ?? await sameOf(wt.main, wt.on));
        this.removing.status = null;
        if (!td.ok) {
          // The output needs room: reopen this confirm taller, showing it.
          openOverlay({ mod: "projects-menu", kind: "popup", width: 340, height: 330,
            props: { kind: "worktree", worktree: { ...wt, confirm: true, teardown: td.output, deleteBranch } } });
          this.close();
          return;
        }
      }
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
        if (r.code !== 0 || (r.stdout ?? "").trim()) dirty.push(wid(w));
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
      const removed = [], kept = [], failed = [];
      for (const w of c.list) {
        if (c.dirty.includes(wid(w))) { kept.push(w.branch); continue; }
        if (!c.anyway?.includes(wid(w))) {
          c.status = `teardown.sh in ${w.branch}…`;
          cx.notify();
          const td = await teardown(w, w.same ?? props()?.project?.same ?? await sameOf(w.main, w.on));
          if (!td.ok) { failed.push({ ...w, output: td.output }); continue; }
        }
        for (const id of w.spaces ?? []) await run("space.close", { id, confirmed: true });
        const git = (args) => exec("git", args, { cwd: w.main, on: w.on });
        if ((await git(["worktree", "remove", w.path])).code !== 0) { kept.push(w.branch); continue; }
        if (w.branch && w.branch !== "detached") await git(["branch", "-D", w.branch]);
        removed.push(w.branch);
      }
      setShared("projects.changed", Date.now());
      if (removed.length || !failed.length) notify({ title: `Cleaned up ${removed.length} worktree${removed.length === 1 ? "" : "s"}`, body: kept.length ? `Kept ${kept.join(", ")}: uncommitted changes` : undefined, level: "success" });
      if (!failed.length) { this.close(); return; }
      // Stay open on the ones whose teardown.sh failed: their output, and Remove anyway.
      this.cleaning = { list: failed, dirty: [], failed: true, anyway: failed.map(wid) };
      cx.notify();
    });
  }

  renderCleanup(root, t) {
    const c = this.cleaning;
    const button = (id, label, bg, fg, action) => div().id(id).h(28).px(10).flex().items_center().rounded(6).cursor_pointer()
      .bg(bg).text_color(fg).hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action).child(label);
    return root.p(12).gap(8)
      .child(div().font_semibold().text_color(t.foreground).child(c.failed
        ? `teardown.sh failed in ${c.list.length} worktree${c.list.length === 1 ? "" : "s"}`
        : `Clean up ${c.list.length} worktree${c.list.length === 1 ? "" : "s"}?`))
      .child(div().text_size(11.5).text_color(t.muted).child(c.failed
        ? "They were kept. Remove anyway deletes them and their branches without it."
        : "Their PRs are merged or closed. Runs teardown.sh, then removes each worktree and its branch, and closes its spaces."))
      .when(Boolean(c.failed), (el) => el.child(this.output(t, "c-out", c.list.map((w) => `── ${w.branch}\n${w.output}`).join("\n"))))
      .child(v_flex().gap(1).max_h(150).overflow_y_scroll().text_size(11.5).children(c.list.map((w, i) => {
        const dirty = c.dirty?.includes(wid(w));
        return h_flex().id(`c-${i}`).gap(6).items_center()
          .child(div().flex_none().text_color(w.state === "MERGED" ? t.ansi5 : t.ansi1).child(`#${w.pr}`))
          .child(div().flex_1().min_w(0).truncate().text_color(dirty ? t.dim : t.foreground).child(w.branch))
          .when(Boolean(w.on), (el) => el.child(div().flex_none().text_color(t.dim).child(w.on)))
          .when(Boolean(dirty), (el) => el.child(div().flex_none().text_color(t.ansi3).child("has changes · kept")));
      })))
      .child(h_flex().gap(6).justify_end()
        .child(button("cancel", "Cancel", t.raised, t.foreground, () => this.close()))
        .when(!c.busy && c.dirty !== null, (el) => el.child(button("go", c.failed ? "Remove anyway" : "Clean up", t.blocked, t.background, (_e, cx) => this.cleanup(cx))))
        .when(Boolean(c.busy) || c.dirty === null, (el) => el.child(div().h(28).px(10).flex().items_center().text_color(t.muted)
          .child(c.busy ? c.status ?? "Cleaning up…" : "Checking…"))));
  }

  // A script's output: monospace, scrolls.
  output(t, id, text) {
    return div().id(id).flex_shrink().min_h(40).max_h(160).overflow_y_scroll().p(6).rounded(5).bg(t.background)
      .font_family("monospace").text_size(11).text_color(t.muted).child(text || "(no output)");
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
      .when(wt.teardown != null, (el) => el
        .child(div().text_size(11.5).text_color(t.blocked).child("teardown.sh failed; nothing was removed."))
        .child(this.output(t, "td-out", wt.teardown)))
      .child(h_flex().gap(6).justify_end()
        .child(button("cancel", "Cancel", t.raised, t.foreground, () => this.close()))
        .when(!wt.busy && wt.teardown != null, (el) => el
          .child(button("rm-anyway", "Remove anyway", t.blocked, t.background, (_e, cx) => this.removeWorktree(wt, Boolean(wt.deleteBranch), cx, true))))
        // Cleaning up a finished PR deletes the branch by default; a plain remove keeps it.
        .when(!wt.busy && wt.teardown == null && !wt.cleanup, (el) => el
          .child(button("rm-branch", "Remove + branch", t.raised, t.blocked, (_e, cx) => this.removeWorktree(wt, true, cx)))
          .child(button("rm", "Remove", t.blocked, t.background, (_e, cx) => this.removeWorktree(wt, false, cx))))
        .when(!wt.busy && wt.teardown == null && Boolean(wt.cleanup), (el) => el
          .child(button("rm", "Keep branch", t.raised, t.foreground, (_e, cx) => this.removeWorktree(wt, false, cx)))
          .child(button("rm-branch", "Clean up", t.blocked, t.background, (_e, cx) => this.removeWorktree(wt, true, cx))))
        .when(Boolean(wt.busy), (el) => el.child(div().h(28).px(10).flex().items_center().text_color(t.muted).child(wt.status ?? "Removing…"))));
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
        .when(Boolean(this.asking.error), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(this.asking.error)))
        .child(div().text_size(11).text_color(t.dim).child("↵ save · esc cancel"));
    }
    if (this.confirming) return this.renderConfirm(root, t);
    if (this.removing) return this.renderRemoveWorktree(root, t);
    if (this.cleaning) return this.renderCleanup(root, t);
    // The sidebar sizes this popup to its rows; scroll if there are more.
    return root.overflow_y_scroll().children(this.items());
  }
}
