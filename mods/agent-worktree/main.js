// One step from a task to an agent working on it: a git worktree on a new branch,
// a space on it, and the chosen agent started there with the task as its first
// message. Checkouts follow the shipped worktree mod: ~/.herdr/worktrees/<repo>/<branch>.
// Open with `mod.open:agent-worktree`.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { exec, spaces, focused, knownAgents, run, props, closeOverlay, theme, home } from "herdr";

const slug = (s) => s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
const branchFor = (task) => {
  const words = task.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5).join(" ");
  return words ? `agent/${slug(words).slice(0, 48).replace(/-+$/, "")}` : "";
};

async function git(cwd, args, on) {
  const r = await exec("git", args, { cwd, on });
  return { ok: r.code === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? r.stdout ?? "").trim() };
}

// The repo the folder is in: its main checkout and name, or null outside git.
async function repoOf(folder, on) {
  const top = await git(folder, ["rev-parse", "--show-toplevel"], on);
  const common = await git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"], on);
  if (!top.ok || !common.ok) return null;
  const main = common.out.endsWith("/.git") ? common.out.slice(0, -5) : common.out;
  return { top: top.out, main, name: main.split("/").pop() };
}

// Herdr's own `installed` flag can say false for agents that are on PATH, so ask the
// user's login shell (-l, not -i: an interactive rc can need a terminal) which programs it finds; trust Herdr's flag as well.
async function installed(agents, on) {
  const names = [...new Set(agents.map((a) => a.run?.[0]).filter((n) => /^[\w.+-]+$/.test(n ?? "")))];
  let found = new Set();
  try {
    const shell = (await exec("sh", ["-c", 'printf %s "${SHELL:-sh}"'], { on })).stdout.trim() || "sh";
    const probe = 'for p in "$@"; do command -v "$p" >/dev/null 2>&1 && echo "$p"; done; true';
    const r = await exec(shell, ["-lc", probe, "sh", ...names], { on });
    found = new Set((r.stdout ?? "").split("\n").map((l) => l.trim()).filter((n) => names.includes(n)));
  } catch {}
  return agents.filter((a) => a.installed || found.has(a.run?.[0]));
}

export default class AgentWorktree extends View {
  init(_props, cx) {
    // A project's + passes its { folder, machine }; else the focused terminal's repo.
    const space = spaces().find((s) => s.active);
    const p = props() ?? {};
    this.on = p.folder ? (p.machine ?? null) : (space?.machine ?? null);
    this.folder = (p.folder || focused()?.cwd || space?.folder) ?? null;
    this.repo = undefined; // undefined: looking, null: not in git
    this.agents = [];
    this.agent = 0;
    this.busy = false;
    this.error = "";
    this.branchEdited = false;

    this.task = TextareaState.new({ placeholder: "Describe the task. It is the agent's first message.", rows: 6 });
    this.task.on("change", (_e, cx) => {
      if (!this.branchEdited) this.branch.set_value(branchFor(this.task.value()));
      this.error = "";
      cx.notify();
    });
    this.branch = InputState.new({ placeholder: "branch (from the task if left alone)" });
    this.branch.on("change", (_e, cx) => {
      this.branchEdited = this.branch.value() !== branchFor(this.task.value());
      this.error = "";
      cx.notify();
    });
    this.branch.on("submit", (_e, cx) => this.go(cx));
    this.task.focus();

    cx.spawn(async (cx) => {
      try {
        if (this.on) {
          const h = await exec("sh", ["-c", 'printf %s "$HOME"'], { on: this.on });
          this.home = h.stdout.trim();
        } else this.home = home();
        this.folder ||= this.home;
        const [repo, agents] = await Promise.all([repoOf(this.folder, this.on), knownAgents({ on: this.on })]);
        this.repo = repo;
        this.agents = await installed(agents, this.on);
      } catch (error) {
        this.repo = null;
        this.error = String(error);
      }
      cx.notify();
    });
  }

  go(cx) {
    if (this.busy || !this.repo) return;
    cx.spawn(async (cx) => {
      this.busy = true;
      this.error = "";
      cx.notify();
      try { this.error = await this.create(); }
      catch (error) { this.error = String(error); }
      this.busy = false;
      if (!this.error) closeOverlay(props().overlay);
      cx.notify();
    });
  }

  async create() {
    const task = this.task.value().trim();
    const branch = this.branch.value().trim() || branchFor(task);
    const agent = this.agents[this.agent];
    if (!task) return "Describe the task.";
    if (!branch) return "Type a branch name.";
    if (!agent) return "No installed agent found.";
    if (!(await git(this.repo.main, ["check-ref-format", "--branch", branch], this.on)).ok) return `"${branch}" is not a valid branch name.`;
    if ((await git(this.repo.main, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], this.on)).ok) return `Branch ${branch} already exists. Pick another name.`;
    const path = `${this.home}/.herdr/worktrees/${this.repo.name}/${slug(branch)}`;
    const add = await git(this.repo.top, ["worktree", "add", "-b", branch, path, "HEAD"], this.on);
    if (!add.ok) return add.err || "git worktree add failed.";
    // Unnamed, so the spaces sidebar nests it under its repo like the shipped worktree mod's.
    run("space.new", { folder: path, machine: this.on, argv: agent.run, task });
    return "";
  }

  key(e, cx) {
    if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); return; }
    if (e.key === "enter" && (e.modifiers.control || e.modifiers.platform)) { this.go(cx); cx.stop_propagation(); }
  }

  render(cx) {
    const t = theme();
    const r = this.repo;
    const field = (el) => el.px(10).rounded(6).border(1).border_color(t.input).bg(t.background).text_color(t.foreground);
    const label = (s) => div().text_size(10.5).text_color(t.dim).child(s);
    const chip = (a, i) => {
      const on = i === this.agent;
      return h_flex().id(`agent-${i}`).h(26).px(10).items_center().rounded(13).cursor_pointer()
        .border(1).border_color(on ? t.accent : t.border)
        .bg(on ? t.selected : t.popover)
        .text_color(on ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.agent = i; cx.notify(); })
        .child(a.name);
    };
    const where = r ? `${r.name}${this.on ? ` on ${this.on}` : ""} · from ${r.top.replace(this.home ?? "\0", "~")}` : "";
    return v_flex()
      .id("agent-worktree")
      .on_key_down((e, cx) => this.key(e, cx))
      .size_full().p(18).gap(10).bg(t.popover).text_size(13)
      .child(h_flex().gap(8).items_center()
        .child(div().font_semibold().text_size(15).text_color(t.foreground).child("New agent worktree"))
        .child(div().flex_1().truncate().text_size(11.5).text_color(t.dim).child(where)))
      .when(r === undefined, (el) => el.child(div().text_color(t.muted).child("…")))
      .when(r === null, (el) => el.child(div().text_color(t.blocked).child(this.error || `${this.folder ?? "This folder"} is not in a git repository.`)))
      .when(Boolean(r), (el) => el
        .child(label("TASK"))
        .child(field(Textarea.new(this.task).w_full().py(8)))
        .child(label("BRANCH"))
        .child(field(Input.new(this.branch).h(32).items_center()))
        .child(label("AGENT"))
        .child(this.agents.length
          ? h_flex().gap(6).flex_wrap().children(this.agents.map(chip))
          : div().text_color(t.dim).child("No installed agents found.")))
      .when(Boolean(r && this.error), (el) => el.child(div().text_color(t.blocked).child(this.error)))
      .child(div().flex_1())
      .child(h_flex().justify_end().text_size(11).text_color(t.dim)
        .child(this.busy ? "creating worktree…" : r ? "ctrl+↵ start · esc cancel" : "esc close"));
  }
}
