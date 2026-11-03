// Create worktree, after Orca's dialog: a project, the machine it runs on, where the
// branch comes from (a name, a PR or issue, an existing branch) and the base ref a new
// one starts at, an agent and its first message. Makes a git worktree under
// ~/.herdr/worktrees/<repo>/<branch> (as the shipped worktree mod does), opens a space
// on it and starts the agent there. Opened with `mod.open:agent-worktree` (Alt+N) and
// by a project's + in the projects tree, with props { folder, machine }.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import {
  exec, spaces, panes, focused, knownAgents, machines, run, props, closeOverlay, theme, home,
  pickFolder, shared, setShared, readTextFile, appHome,
} from "herdr";

const ICON = (name) => `mods/workspace-chrome/${name}.svg`;
const OWN = (name) => `mods/agent-worktree/${name}.svg`;
// Notes on worktrees, by checkout path; the projects tree shows them. No NUL in keys.
const NOTES = "projects.notes";
// { [childWorktreePath]: parentWorktreePath }: the projects sidebar nests children under parents.
const PARENTS = "projects.parents";
// Projects the sidebar remembers without an open space: { [key(on, main)]: { on, main, name } }.
const KNOWN = "projects.known";

// A checkout's folder name: the branch with anything but [A-Za-z0-9._-] as "-".
const pathSlug = (s) => s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
// A branch name from free text: lowercase words joined by "-", slashes kept.
const branchSlug = (s) => s.toLowerCase().replace(/[^a-z0-9._/-]+/g, "-").replace(/-{2,}/g, "-")
  .replace(/\/{2,}/g, "/").replace(/^[-/.]+|[-/.]+$/g, "").slice(0, 60).replace(/[-/.]+$/, "");
const branchFor = (task) => {
  const words = task.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5).join(" ");
  return words ? `agent/${branchSlug(words).slice(0, 48).replace(/-+$/, "")}` : "";
};
const GH_URL = /^https?:\/\/(?:www\.)?github\.com\/[^/\s]+\/[^/\s]+\/(pull|issues)\/(\d+)/;
const key = (on, path) => `${on ?? ""}|${path}`;

// The user's own per-repo scripts live outside every repo, in ~/.config/herdr-app/repos/<id>/,
// <id> being the sidebar's repo identity (owner/repo, else the folder name) with "/" as "_".
// projects-menu's "Setup & teardown…" makes them. Only comments: nothing to run.
const repoDir = (same) => `${appHome()}/repos/${same.replace(/\//g, "_")}`;
const runnable = (text) => (text ?? "").split("\n").some((l) => l.trim() && !l.trim().startsWith("#"));
async function setupScript(same) {
  const text = same ? await readTextFile(`${repoDir(same)}/setup.sh`).catch(() => null) : null;
  return runnable(text) ? text : null;
}
// Runs setup.sh ($1) in the new space's terminal, so its output shows, then hands over to the
// agent (the rest of the arguments; Herdr appends the task as the last one). A failed setup
// still starts the agent; with no agent, Herdr's shell follows.
const SETUP = [
  `printf '\\033[2m── setup.sh ──\\033[0m\\n'`,
  `sh -c "$1" setup.sh; s=$?; shift`,
  `if [ "$s" -ne 0 ]; then printf '\\033[31msetup.sh failed (exit %s)\\033[0m\\n' "$s"; fi`,
  `if [ "$#" -gt 0 ]; then exec "$@"; fi`,
].join("\n");
const withSetup = (setup, vars, argv) => [
  "env", ...Object.entries(vars).map(([k, v]) => `${k}=${v}`), "sh", "-c", SETUP, "sh", setup, ...argv,
];

const TABS = [
  { id: "smart", label: "Smart", icon: OWN("sparkles"), placeholder: "Type a name, #1234, branch or GitHub URL" },
  { id: "github", label: "GitHub", icon: OWN("github"), placeholder: "#1234, or a GitHub pull request or issue URL" },
  { id: "branch", label: "Branch", icon: ICON("git-branch"), placeholder: "An existing branch: main, origin/feature…" },
  { id: "name", label: "Name", icon: OWN("a-large-small"), placeholder: "A name for the new branch" },
];

// `git worktree list --porcelain` as [{ path, branch }], without bare or prunable ones.
function parseWorktrees(out) {
  return out.split(/\n\n+/).map((block) => {
    const lines = block.split("\n");
    const path = lines.find((l) => l.startsWith("worktree "))?.slice(9);
    if (!path || lines.some((l) => l === "bare" || l.startsWith("prunable"))) return null;
    return { path, branch: lines.find((l) => l.startsWith("branch "))?.slice(7).replace(/^refs\/heads\//, "") ?? null };
  }).filter(Boolean);
}

async function git(cwd, args, on) {
  const r = await exec("git", args, { cwd, on });
  return { ok: r.code === 0, out: (r.stdout ?? "").trim(), err: (r.stderr || r.stdout || "").trim() };
}

// A copy of a project: a main checkout on a machine (null: this computer).
function copyOf(on, main) {
  const parts = main.split("/");
  return { on: on ?? null, main, name: parts.at(-1), parent: parts.at(-2) ?? "" };
}

// The repo a folder is in, as a copy, or null outside git.
async function repoOf(folder, on) {
  const common = await git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"], on);
  if (!common.ok) return null;
  return copyOf(on, common.out.endsWith("/.git") ? common.out.slice(0, -5) : common.out);
}

// A repo's identity across machines, as the projects sidebar joins them: origin as
// owner/repo (lowercase), else its folder name.
async function sameOf(copy) {
  const r = await git(copy.main, ["remote", "get-url", "origin"], copy.on).catch(() => null);
  const url = r?.ok ? r.out : "";
  return url.replace(/\.git$/, "").split(/[/:]/).slice(-2).join("/").toLowerCase() || copy.name.toLowerCase();
}

// Where a space is now: its first terminal's live folder, else where it was made.
function place(s) {
  const tabs = new Set((s.tabs ?? []).map((t) => t.id));
  return panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder || null;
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
    const p = props() ?? {};
    const space = spaces().find((s) => s.active);
    this.want = p.folder
      ? { folder: p.folder, on: p.machine ?? null }
      : { folder: focused()?.cwd || (space && place(space)) || null, on: space?.machine ?? null };
    // The parent worktree: the one given (a worktree's + in the sidebar), else the one the
    // focused terminal is in. A child branches from its parent's branch.
    this.wantParent = p.parent ?? (p.folder ? null : this.want.folder);
    this.worktrees = [];      // the project's other worktrees: [{ path, branch }]
    this.parent = null;       // one of them, or null
    this.copies = new Map();  // key(on, main) -> { on, main, name, parent, same }
    this.projects = [];       // copies joined by origin: [{ same, name, copies }], this computer's copy first
    this.project = undefined; // the chosen copy; undefined: looking, null: none
    this.homes = {};          // machine -> home folder
    this.hostname = "";
    this.refs = [];           // the project's local branches and origin/*
    this.base = null;         // the ref a new branch starts at
    this.agents = [];
    this.agent = null;
    this.tab = "smart";
    this.plan = { kind: "empty" };
    this.seq = 0;
    this.lookups = new Map(); // gh answers by project and query
    this.github = {};         // key(on, main) -> { items: [{ kind: pr|issue, number, title, ... }] } | { loading }
    this.open = null;         // the list shown: project | machine | ref | agent
    this.advanced = false;
    this.createMore = false;
    this.setup = null;        // the chosen project's setup.sh, when it has something to run
    this.skipSetup = false;
    this.busy = false;
    this.error = "";
    this.done = "";

    this.sources = Object.fromEntries(TABS.map((tab) => {
      const s = InputState.new({ placeholder: tab.placeholder });
      s.on("change", (_e, cx) => this.changed(cx));
      s.on("submit", (_e, cx) => this.go(cx));
      return [tab.id, s];
    }));
    this.prompt = TextareaState.new({ placeholder: "The agent's first message", rows: 4 });
    this.prompt.on("change", (_e, cx) => { if (!this.source().trim()) this.changed(cx); });
    this.branchName = InputState.new({ placeholder: "Leave empty to use the name above" });
    this.branchName.on("change", (_e, cx) => { this.error = ""; cx.notify(); });
    this.branchName.on("submit", (_e, cx) => this.go(cx));
    this.note = InputState.new({ placeholder: "Write a note" });
    this.note.on("submit", (_e, cx) => this.go(cx));
    this.refFilter = InputState.new({ placeholder: "Filter branches" });
    this.refFilter.on("change", (_e, cx) => cx.notify());
    this.refFilter.on("submit", (_e, cx) => {
      const first = this.filteredRefs()[0];
      if (first) this.pickBase(first, cx);
    });
    this.sources.smart.focus();
    // Prefilled by another mod (kanban's Start work): the name to read, the agent's first message.
    if (p.prompt) this.prompt.set_value(p.prompt);
    if (p.text) { this.sources.smart.set_value(p.text); this.changed(cx); }

    cx.spawn(async (cx) => {
      // Copies come from open spaces and the sidebar's known projects. This computer's
      // are shown first; other machines' join in when they answer.
      const live = new Set(machines().filter((m) => m.layout !== "unavailable").map((m) => m.name ?? null));
      const dirs = spaces().map((s) => ({ on: s.machine ?? null, at: place(s) })).filter((x) => x.at);
      const known = Object.values(shared(KNOWN) ?? {}).filter((k) => k?.main).map((k) => copyOf(k.on || null, k.main));
      const load = async (here) => {
        const found = await Promise.all(dirs.filter((x) => !x.on === here).map((x) => repoOf(x.at, x.on).catch(() => null)));
        await this.addCopies([...found, ...known.filter((c) => !c.on === here && (here || live.has(c.on)))]);
      };
      const [wanted, host] = await Promise.all([
        this.want.folder ? repoOf(this.want.folder, this.want.on).catch(() => null) : null,
        exec("uname", ["-n"]).then((r) => (r.stdout ?? "").trim()).catch(() => ""),
        load(true),
      ]);
      this.hostname = host;
      if (wanted) await this.addCopies([wanted]);
      if (!wanted && this.want.folder && p.folder) this.error = `${this.want.folder} is not in a git repository. Pick a project.`;
      const pick = () => (wanted && this.copies.get(key(wanted.on, wanted.main))) ?? this.projects[0]?.copies[0] ?? null;
      if (this.projects.length) this.select(pick(), cx);
      cx.notify();
      await load(false);
      if (!this.project) this.select(pick(), cx);
      cx.notify();
    });
  }

  // Adds copies (null ones and ones already known are skipped), asking each new one's
  // origin at once, and joins them into projects by it.
  async addCopies(list) {
    const fresh = new Map();
    for (const c of list) if (c && !this.copies.has(key(c.on, c.main))) fresh.set(key(c.on, c.main), c);
    await Promise.all([...fresh.values()].map(async (c) => { c.same = await sameOf(c); }));
    for (const [k, c] of fresh) if (!this.copies.has(k)) this.copies.set(k, c);
    const byOrigin = new Map();
    for (const c of this.copies.values()) {
      if (!byOrigin.has(c.same)) byOrigin.set(c.same, { same: c.same, copies: [] });
      byOrigin.get(c.same).copies.push(c);
    }
    for (const p of byOrigin.values()) {
      p.copies.sort((a, b) => Boolean(a.on) - Boolean(b.on) || (a.on ?? "").localeCompare(b.on ?? "") || a.main.localeCompare(b.main));
      p.name = p.copies[0].name;
    }
    this.projects = [...byOrigin.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  // The joined project the chosen copy belongs to.
  joined() {
    return this.projects.find((p) => p.copies.includes(this.project)) ?? null;
  }

  // A project from the list: its copy on the machine already chosen, else its first.
  chooseProject(p, cx) {
    this.error = "";
    this.select(p.copies.find((c) => c.on === (this.project?.on ?? null)) ?? p.copies[0], cx);
    cx.notify();
  }

  // Shows a copy of a project: its machine's home, its branches and default base, the agents there.
  select(project, cx) {
    const machineChanged = !this.project || !project || this.project.on !== project.on;
    this.project = project;
    this.refs = [];
    this.base = null;
    this.open = null;
    this.lookups.clear();
    this.setup = null;
    if (!project) return;
    const on = project.on;
    cx.spawn(async (cx) => {
      const setup = await setupScript(project.same);
      if (this.project === project) { this.setup = setup; cx.notify(); }
    });
    cx.spawn(async (cx) => {
      try {
        if (!(key(on, "") in this.homes)) {
          this.homes[key(on, "")] = on ? (await exec("sh", ["-c", 'printf %s "$HOME"'], { on })).stdout.trim() : home();
        }
        const g = (args) => git(project.main, args, on);
        const [refs, origin, head, wts] = await Promise.all([
          g(["for-each-ref", "--format=%(refname:short)", "--sort=-committerdate", "refs/heads", "refs/remotes/origin"]),
          g(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]),
          g(["rev-parse", "--abbrev-ref", "HEAD"]),
          g(["worktree", "list", "--porcelain"]),
        ]);
        if (this.project !== project) return;
        this.refs = refs.ok ? refs.out.split("\n").filter((r) => r && r !== "origin" && r !== "origin/HEAD") : [];
        this.base = origin.ok && origin.out ? origin.out : head.ok && head.out ? head.out : "HEAD";
        this.worktrees = wts.ok ? parseWorktrees(wts.out).filter((w) => w.path !== project.main) : [];
        const inside = (at, dir) => at === dir || at.startsWith(dir + "/");
        const want = this.wantParent;
        this.wantParent = null; // only for the first project shown
        this.parent = null;
        if (want) {
          const found = this.worktrees.filter((w) => inside(want, w.path)).sort((a, b) => b.path.length - a.path.length)[0];
          if (found) this.setParent(found);
        }
        if (machineChanged || !this.agents.length) {
          this.agents = await installed(await knownAgents({ on }), on);
          if (!this.agent || !this.agents.some((a) => a.name === this.agent.name)) this.agent = this.agents[0] ?? null;
        }
      } catch (error) {
        this.error = String(error?.message ?? error);
      }
      this.resolveSoon(cx, 0);
      if (this.tab === "github") this.loadGitHub(cx);
      cx.notify();
    });
  }

  // The project's open PRs and issues, for the GitHub tab's list. Once per project.
  loadGitHub(cx) {
    const r = this.project;
    if (!r) return;
    const k = key(r.on, r.main);
    if (this.github[k]) return;
    this.github[k] = { loading: true, items: [] };
    cx.spawn(async (cx) => {
      const list = async (what, fields) => {
        const res = await exec("gh", [what, "list", "--state", "open", "--limit", "50", "--json", fields], { cwd: r.main, on: r.on }).catch(() => null);
        return res?.code === 0 ? JSON.parse(res.stdout || "[]") : null;
      };
      const [prs, issues] = await Promise.all([
        list("pr", "number,title,headRefName,isCrossRepository,isDraft,author"),
        list("issue", "number,title,author"),
      ]);
      const items = [
        ...(prs ?? []).map((p) => ({ kind: "pr", number: p.number, title: p.title, head: p.headRefName, cross: p.isCrossRepository, draft: p.isDraft, author: p.author?.login })),
        ...(issues ?? []).map((i) => ({ kind: "issue", number: i.number, title: i.title, author: i.author?.login })),
      ];
      this.github[k] = { items, failed: prs === null && issues === null };
      cx.notify();
    });
  }

  githubItems() {
    const r = this.project;
    const g = r ? this.github[key(r.on, r.main)] : null;
    const q = this.source().trim().toLowerCase().replace(/^#/, "");
    const items = (g?.items ?? []).filter((x) => !q || String(x.number).startsWith(q) || x.title.toLowerCase().includes(q));
    return { g, items };
  }

  // A pick from the GitHub list: the input shows #N and the plan is known without asking gh.
  pickGitHub(x, cx) {
    const r = this.project;
    const plan = x.kind === "pr"
      ? { kind: "pr", number: x.number, head: x.head, title: x.title, cross: x.cross }
      : { kind: "issue", number: x.number, title: x.title, branch: `${x.number}-${branchSlug(x.title)}`.slice(0, 60).replace(/[-/.]+$/, "") };
    this.lookups.set(key(r.on, `${r.main}|${x.number}`), plan);
    this.picked = `#${x.number}`;
    this.sources[this.tab].set_value(this.picked);
    this.debounce?.cancel();
    ++this.seq;
    this.plan = plan;
    this.error = "";
    cx.notify();
  }

  // A child starts from its parent's branch; no parent, from the default branch again.
  setParent(w) {
    this.parent = w;
    if (w?.branch) { this.base = w.branch; this.advanced = true; }
    this.open = null;
  }

  source() { return this.sources[this.tab].value(); }

  changed(cx) {
    this.error = "";
    this.done = "";
    this.resolveSoon(cx, 400);
    cx.notify();
  }

  // Works out what the source input means; asks gh once typing pauses.
  resolveSoon(cx, ms) {
    const seq = ++this.seq;
    this.debounce?.cancel();
    const text = this.source().trim();
    if (!text) { this.plan = this.fallbackPlan(); return; }
    const quick = this.quickPlan(text);
    this.plan = quick ?? { kind: "pending", text: /^#?\d+$/.test(text) ? `Looking up #${text.replace("#", "")}…` : "Looking up…" };
    if (quick) return;
    this.debounce = cx.timer.after(ms, (cx) => cx.spawn(async (cx) => {
      const plan = await this.resolve(text).catch((e) => ({ kind: "error", text: String(e?.message ?? e) }));
      if (seq !== this.seq) return;
      this.plan = plan;
      cx.notify();
    }));
  }

  // With nothing typed: a branch from the prompt's first words, else nothing.
  fallbackPlan() {
    const b = branchFor(this.prompt.value());
    return b ? { kind: "new", branch: b, from: "prompt" } : { kind: "empty" };
  }

  // The answers that need no network: existing branches and plain names. Null: ask gh.
  quickPlan(text) {
    const tab = this.tab;
    const gh = GH_URL.test(text) || /^#\d+$/.test(text) || (tab === "github" && /^\d+$/.test(text));
    if (tab === "name") return this.newPlan(text);
    if (tab === "github") return gh ? null : { kind: "error", text: "Type #1234, or a GitHub pull request or issue URL." };
    if (gh) return null;
    const existing = this.existingPlan(text);
    if (existing) return existing;
    if (tab === "branch") return { kind: "error", text: this.refs.length ? `No branch named ${text}.` : "Looking for branches…" };
    return this.newPlan(text);
  }

  newPlan(text) {
    const branch = branchSlug(text);
    return branch ? { kind: "new", branch } : { kind: "error", text: "That name has no letters or digits." };
  }

  // A local branch, or origin/x: { branch, remote? } (remote when there's no local one yet).
  existingPlan(text) {
    const has = (r) => this.refs.includes(r);
    const local = text.startsWith("origin/") ? text.slice(7) : text;
    if (has(text) && !text.startsWith("origin/")) return { kind: "existing", branch: text };
    if (has(`origin/${local}`)) return has(local) ? { kind: "existing", branch: local } : { kind: "existing", branch: local, remote: `origin/${local}` };
    return null;
  }

  // A PR or an issue, from #123 or a github.com URL, asked of `gh` in the project.
  async resolve(text) {
    const r = this.project;
    if (!r) return { kind: "error", text: "Pick a project first." };
    const url = text.match(GH_URL);
    const arg = url ? text : text.replace("#", "");
    const id = key(r.on, `${r.main}|${arg}`);
    if (this.lookups.has(id)) return this.lookups.get(id);
    const gh = async (what, fields) => {
      const res = await exec("gh", [what, "view", arg, "--json", fields], { cwd: r.main, on: r.on });
      return res.code === 0 ? JSON.parse(res.stdout || "{}") : null;
    };
    let plan = null;
    if (!url || url[1] === "pull") {
      const pr = await gh("pr", "number,headRefName,title,isCrossRepository");
      if (pr) plan = { kind: "pr", number: pr.number, head: pr.headRefName, title: pr.title, cross: pr.isCrossRepository };
    }
    if (!plan && (!url || url[1] === "issues")) {
      const issue = await gh("issue", "number,title");
      if (issue) {
        const branch = `${issue.number}-${branchSlug(issue.title)}`.slice(0, 60).replace(/[-/.]+$/, "");
        plan = { kind: "issue", number: issue.number, title: issue.title, branch };
      }
    }
    plan ??= { kind: "error", text: `No pull request or issue ${url ? "at that URL" : `#${arg}`} (is gh logged in?).` };
    this.lookups.set(id, plan);
    return plan;
  }

  // The branch the worktree will be on: Advanced's Branch name, else the source's.
  branchOf(plan) {
    const override = this.branchName.value().trim();
    // A fork's head can be a name taken here (often main): then pr-<n>-<head>.
    if (plan.kind === "pr") return override || (plan.cross && this.refs.includes(plan.head) ? `pr-${plan.number}-${plan.head}` : plan.head);
    if (plan.kind === "new" || plan.kind === "issue" || plan.kind === "existing") return override || plan.branch;
    return override;
  }

  preview(plan) {
    const base = this.base ?? "HEAD";
    const branch = this.branchOf(plan);
    switch (plan.kind) {
      case "new": return `New branch ${branch} from ${base}${plan.from === "prompt" ? " (named from the prompt)" : ""}`;
      case "issue":
        // Its branch can exist already (made before, or pushed): then that's checked out.
        if (this.refs.includes(branch)) return `Issue #${plan.number} · existing branch ${branch}`;
        if (this.refs.includes(`origin/${branch}`)) return `Issue #${plan.number} · existing branch origin/${branch} · new local ${branch} tracking it`;
        return `Issue #${plan.number} · new branch ${branch} from ${base}`;
      case "pr": return `PR #${plan.number} · ${plan.head}${branch !== plan.head ? ` as ${branch}` : ""} · ${plan.title}`;
      case "existing":
        if (branch !== plan.branch) return `New branch ${branch} from ${plan.remote ?? plan.branch}`;
        return plan.remote ? `Existing branch ${plan.remote} · new local ${branch} tracking it` : `Existing branch ${branch}`;
      case "pending":
      case "error": return plan.text;
      default: return branch ? `New branch ${branch} from ${base}` : `A new branch starts from ${base}`;
    }
  }

  filteredRefs() {
    const q = this.refFilter.value().trim().toLowerCase();
    return this.refs.filter((r) => !q || r.toLowerCase().includes(q)).slice(0, 200);
  }

  pickBase(ref, cx) {
    this.base = ref;
    this.open = null;
    this.sources[this.tab].focus();
    cx.notify();
  }

  toggle(which, cx) {
    this.open = this.open === which ? null : which;
    if (this.open === "ref") { this.refFilter.set_value(""); this.refFilter.focus(); }
    cx.notify();
  }

  setTab(id, cx) {
    if (id === this.tab) return;
    const text = this.source();
    this.tab = id;
    this.sources[id].set_value(text);
    this.sources[id].focus();
    if (id === "github") this.loadGitHub(cx);
    this.changed(cx);
  }

  chooseFolder(cx) {
    this.open = null;
    cx.spawn(async (cx) => {
      const dir = await pickFolder({ prompt: "Choose a git repository" });
      if (!dir) return;
      const repo = await repoOf(dir, null).catch(() => null);
      if (!repo) { this.error = `${dir} is not in a git repository.`; cx.notify(); return; }
      await this.addCopies([repo]);
      this.error = "";
      this.select(this.copies.get(key(repo.on, repo.main)), cx);
      cx.notify();
    });
  }

  // Run on: one of the project's copies.
  chooseCopy(c, cx) {
    this.open = null;
    if (c !== this.project) this.select(c, cx);
    cx.notify();
  }

  go(cx) {
    if (this.busy) return;
    cx.spawn(async (cx) => {
      this.busy = true;
      this.error = "";
      this.done = "";
      this.open = null;
      cx.notify();
      let made = null;
      try { made = await this.create(); }
      catch (error) { this.error = String(error?.message ?? error); }
      this.busy = false;
      if (made && !this.createMore) { closeOverlay(props().overlay); return; }
      if (made) {
        for (const s of Object.values(this.sources)) s.set_value("");
        this.prompt.set_value("");
        this.branchName.set_value("");
        this.note.set_value("");
        this.done = `Created ${made}.`;
        this.plan = { kind: "empty" };
        this.sources[this.tab].focus();
      }
      cx.notify();
    });
  }

  // Makes the worktree and its space. Returns the branch; throws what went wrong.
  async create() {
    const r = this.project;
    if (!r) throw new Error("Pick a project.");
    const on = r.on;
    const g = (args) => git(r.main, args, on);
    const text = this.source().trim();
    let plan = text ? this.quickPlan(text) ?? await this.resolve(text) : this.fallbackPlan();
    if (plan.kind === "empty" && this.branchName.value().trim()) plan = { kind: "new", branch: "" };
    if (plan.kind === "empty") throw new Error("Type a name, #1234 or a branch.");
    if (plan.kind === "error" || plan.kind === "pending") throw new Error(plan.text);
    const branch = this.branchOf(plan);
    if (!branch) throw new Error("Type a branch name.");
    if (!(await g(["check-ref-format", "--branch", branch])).ok) throw new Error(`"${branch}" is not a valid branch name.`);
    const exists = (await g(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).ok;
    const homeDir = this.homes[key(on, "")];
    if (!homeDir) throw new Error("Still looking for the home folder; try again.");
    const path = `${homeDir}/.herdr/worktrees/${r.name}/${pathSlug(branch)}`;

    let add;
    if (plan.kind === "pr") {
      // A fork's PR has no branch on origin: fetch GitHub's pull/<n>/head instead.
      const ref = plan.cross ? `origin/pr/${plan.number}` : `origin/${plan.head}`;
      const spec = plan.cross ? `+pull/${plan.number}/head:refs/remotes/${ref}` : `+refs/heads/${plan.head}:refs/remotes/${ref}`;
      const fetched = await g(["fetch", "origin", spec]);
      if (!fetched.ok) throw new Error(fetched.err || `git fetch of PR #${plan.number} failed.`);
      add = exists ? ["worktree", "add", path, branch] : ["worktree", "add", plan.cross ? "--no-track" : "--track", "-b", branch, path, ref];
    } else if (plan.kind === "existing") {
      if (branch === plan.branch && !plan.remote) add = ["worktree", "add", path, branch];
      else if (branch === plan.branch) add = ["worktree", "add", "--track", "-b", branch, path, plan.remote];
      else {
        if (exists) throw new Error(`Branch ${branch} already exists. Pick another name.`);
        add = ["worktree", "add", "--no-track", "-b", branch, path, plan.remote ?? plan.branch];
      }
    } else if (plan.kind === "issue" && exists) {
      add = ["worktree", "add", path, branch];
    } else if (plan.kind === "issue" && (await g(["show-ref", "--verify", "--quiet", `refs/remotes/origin/${branch}`])).ok) {
      add = ["worktree", "add", "--track", "-b", branch, path, `origin/${branch}`];
    } else {
      if (exists) throw new Error(`Branch ${branch} already exists. Pick another name, or use the Branch tab.`);
      // --no-track: from origin/main, git would make the new branch track main.
      add = ["worktree", "add", "--no-track", "-b", branch, path, this.base ?? "HEAD"];
    }
    const res = await g(add);
    if (!res.ok) throw new Error(res.err || "git worktree add failed.");
    if (!this.refs.includes(branch)) this.refs.unshift(branch); // for Create more's next one

    const note = this.note.value().trim();
    if (note) setShared(NOTES, { ...(shared(NOTES) ?? {}), [path]: note });
    if (this.parent) setShared(PARENTS, { ...(shared(PARENTS) ?? {}), [path]: this.parent.path });
    setShared("projects.changed", Date.now());
    // Unnamed, so the spaces sidebar nests it under its repo like the shipped worktree mod's.
    const task = this.agent ? this.prompt.value().trim() : "";
    const setup = this.skipSetup ? null : await setupScript(r.same);
    const vars = { HERDR_MAIN: r.main, HERDR_WORKTREE: path, HERDR_BRANCH: branch, HERDR_PARENT: this.parent?.path ?? "" };
    const argv = setup ? withSetup(setup, vars, this.agent?.run ?? []) : this.agent?.run;
    run("space.new", { folder: path, machine: on ?? "", ...(argv ? { argv } : {}), ...(task ? { task } : {}) });
    return branch;
  }

  key(e, cx) {
    if (e.key === "escape") {
      cx.stop_propagation();
      if (this.open) { this.open = null; cx.notify(); return; }
      closeOverlay(props().overlay);
      return;
    }
    if (e.key === "enter" && (e.modifiers.control || e.modifiers.platform)) { cx.stop_propagation(); this.go(cx); }
  }

  // --- pieces ---------------------------------------------------------------

  agentIcon(a, t, size = 16) {
    if (a?.icon) return a.tint ? svg(a.icon).size(size).flex_none().text_color(t.foreground) : image(a.icon).w(size).h(size).flex_none();
    return svg(ICON("terminal")).size(size).flex_none().text_color(t.muted);
  }

  tile(r, t) {
    const colors = [t.ansi4, t.ansi5, t.ansi6, t.ansi2, t.ansi3, t.ansi1];
    const hue = colors[[...r.name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % colors.length];
    return div().size(16).flex_none().rounded(4).bg(hue).flex().items_center().justify_center()
      .text_size(10).font_semibold().text_color(t.background).child(r.name.slice(0, 1).toUpperCase());
  }

  label(t, text, optional = false, right = null) {
    return h_flex().h(22).items_center().gap(4).text_size(12.5)
      .child(div().text_color(t.muted).child(text))
      .when(optional, (el) => el.child(div().text_color(t.dim).child("[Optional]")))
      .child(div().flex_1())
      .when(Boolean(right), (el) => el.child(right));
  }

  // A field; with `which`, a click opens that list under it.
  field(t, id, which, children) {
    const open = Boolean(which) && this.open === which;
    return h_flex().id(id).h(38).px(12).gap(10).items_center().rounded(8).border(1)
      .border_color(open ? t.accent : t.input).bg(t.background).text_size(13.5)
      .when(Boolean(which), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.toggle(which, cx)))
      .children(children);
  }

  list(t, id, rows) {
    return v_flex().id(id).mt(4).p(4).gap(1).max_h(220).overflow_y_scroll().rounded(8).border(1)
      .border_color(t.border).bg(t.background).text_size(13).children(rows);
  }

  row(t, id, selected, children, onClick) {
    return h_flex().id(id).h(30).flex_none().px(8).gap(8).items_center().rounded(6).cursor_pointer()
      .when(selected, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
      .on_click(onClick).children(children);
  }

  input(t, id, state, lead = null) {
    return h_flex().id(id).h(38).px(12).gap(10).items_center().rounded(8).border(1).border_color(t.input)
      .bg(t.background).text_size(13.5).text_color(t.foreground)
      .when(Boolean(lead), (el) => el.child(lead))
      .child(div().flex_1().min_w(0).child(Input.new(state).w_full()));
  }

  iconButton(t, id, icon, onClick, size = 14) {
    return div().id(id).flex_none().p(4).rounded(5).cursor_pointer().text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((e, cx) => { cx.stop_propagation(); onClick(e, cx); })
      .child(svg(icon).size(size));
  }

  projectSection(t) {
    const p = this.joined();
    // Where a project lives: its first copy's folder, and how many machines have it.
    const where = (x) => `${x.copies[0].parent}/${x.copies[0].name}${x.copies.length > 1 ? ` · ${x.copies.length} machines` : x.copies[0].on ? ` · ${x.copies[0].on}` : ""}`;
    const field = this.field(t, "project", this.projects.length ? "project" : null, p
      ? [this.tile(p, t),
        div().flex_none().text_color(t.foreground).child(p.name),
        div().flex_1().min_w(0).truncate().text_right().text_size(12.5).text_color(t.dim).child(where(p)),
        svg(ICON("chevron-down")).size(14).flex_none().text_color(t.dim)]
      : [div().flex_1().text_color(t.dim).child(this.project === undefined ? "Looking for projects…" : "Pick a project, or choose a folder")]);
    return v_flex().gap(6)
      .child(this.label(t, "Project", false, this.iconButton(t, "pick-folder", ICON("folder-plus"), (_e, cx) => this.chooseFolder(cx))))
      .child(field)
      .when(this.open === "project", (el) => el.child(this.list(t, "project-list", this.projects.map((x, i) =>
        this.row(t, `project-${i}`, x === p, [
          this.tile(x, t),
          div().flex_none().text_color(t.foreground).child(x.name),
          div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(t.dim).child(where(x)),
        ], (_e, cx) => this.chooseProject(x, cx))))));
  }

  // Run on: the project's copies, a list only when there's more than one.
  copySection(t) {
    const r = this.project;
    const copies = this.joined()?.copies ?? [];
    const many = copies.length > 1;
    const name = (c) => c.on ?? (this.hostname || "This computer");
    return v_flex().gap(6)
      .child(this.label(t, "Run on"))
      .child(this.field(t, "machine", many ? "machine" : null, [
        svg(ICON(r?.on ? "server" : "monitor")).size(15).flex_none().text_color(t.muted),
        div().flex_none().text_color(t.foreground).child(r ? name(r) : this.hostname || "This computer"),
        div().flex_1().min_w(0).truncate().text_right().text_size(12.5).text_color(t.dim).child(r?.main ?? ""),
        ...(many ? [svg(ICON("chevron-down")).size(14).flex_none().text_color(t.dim)] : []),
      ]))
      .when(this.open === "machine" && many, (el) => el.child(this.list(t, "machine-list", copies.map((c, i) =>
        this.row(t, `machine-${i}`, c === r, [
          svg(ICON(c.on ? "server" : "monitor")).size(14).flex_none().text_color(t.muted),
          div().flex_none().text_color(t.foreground).child(name(c)),
          div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(t.dim).child(c.main),
        ], (_e, cx) => this.chooseCopy(c, cx))))));
  }

  sourceSection(t) {
    const chip = h_flex().id("base").h(26).px(8).gap(6).items_center().rounded(6).border(1)
      .border_color(this.open === "ref" ? t.accent : t.border).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.toggle("ref", cx))
      .child(svg(ICON("git-branch")).size(12).text_color(t.muted))
      .child(div().max_w(240).truncate().text_size(12).font_family("monospace").text_color(t.foreground).child(this.base ?? "…"))
      .child(svg(OWN("chevrons-up-down")).size(12).text_color(t.dim));
    const tabs = h_flex().gap(20).border_b(1).border_color(t.border)
      .children(TABS.map((tab) => {
        const on = tab.id === this.tab;
        return h_flex().id(`tab-${tab.id}`).pt(2).gap(6).items_center().cursor_pointer()
          .when(on, (el) => el.pb(8).border_b(2).border_color(t.foreground))
          .when(!on, (el) => el.pb(10))
          .text_size(13).text_color(on ? t.foreground : t.muted).hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => this.setTab(tab.id, cx))
          .child(svg(tab.icon).size(14))
          .child(tab.label);
      }));
    const plan = this.plan;
    const icon = plan.kind === "pr" ? "mods/projects/pr.svg" : plan.kind === "existing" || plan.kind === "new" || plan.kind === "issue" ? ICON("git-branch") : null;
    return v_flex().gap(8)
      .child(this.label(t, "Create from", true, chip))
      .when(this.open === "ref", (el) => el.child(v_flex()
        .child(this.input(t, "ref-filter", this.refFilter, svg(ICON("search")).size(14).flex_none().text_color(t.dim)))
        .child(this.list(t, "ref-list", this.filteredRefs().map((ref, i) =>
          this.row(t, `ref-${i}`, ref === this.base, [
            svg(ICON("git-branch")).size(13).flex_none().text_color(ref.startsWith("origin/") ? t.dim : t.muted),
            div().flex_1().min_w(0).truncate().font_family("monospace").text_size(12.5).text_color(t.foreground).child(ref),
          ], (_e, cx) => this.pickBase(ref, cx)))))))
      .child(tabs)
      .child(this.input(t, `source-${this.tab}`, this.sources[this.tab], svg(ICON("search")).size(15).flex_none().text_color(t.dim)))
      .child(h_flex().h(16).gap(6).items_center().text_size(12).text_color(plan.kind === "error" ? t.blocked : t.dim)
        .when(Boolean(icon), (el) => el.child(svg(icon).size(12).flex_none()))
        .child(div().flex_1().min_w(0).truncate().child(this.preview(plan))))
      .when(this.tab === "github" && this.source().trim() !== this.picked, (el) => el.child(this.githubList(t)));
  }

  githubList(t) {
    const { g, items } = this.githubItems();
    if (!g || g.loading) return div().text_size(12).text_color(t.dim).child("Loading open pull requests and issues…");
    if (g.failed) return div().text_size(12).text_color(t.blocked).child("Couldn't list pull requests or issues (is gh logged in?).");
    if (!items.length) return div().text_size(12).text_color(t.dim).child(this.source().trim() ? "No open pull request or issue matches." : "No open pull requests or issues.");
    return this.list(t, "github-list", items.map((x, i) => this.row(t, `gh-${i}`, false, [
      svg(x.kind === "pr" ? "mods/projects/pr.svg" : OWN("circle-dot")).size(13).flex_none()
        .text_color(x.kind === "pr" ? (x.draft ? t.dim : t.ansi2) : t.ansi2),
      div().flex_none().text_size(12).text_color(t.dim).child(`#${x.number}`),
      div().flex_1().min_w(0).truncate().text_color(t.foreground).child(x.title),
      div().flex_none().max_w(140).truncate().text_size(11.5).text_color(t.dim)
        .child(x.kind === "pr" ? x.head : x.author ?? ""),
    ], (_e, cx) => this.pickGitHub(x, cx))));
  }

  agentSection(t) {
    const a = this.agent;
    const chevron = svg(OWN("chevrons-up-down")).size(14).flex_none().text_color(t.dim);
    const field = this.field(t, "agent", this.agents.length ? "agent" : null, a
      ? [this.agentIcon(a, t),
        div().flex_1().min_w(0).truncate().text_color(t.foreground).child(a.name),
        this.iconButton(t, "agent-clear", ICON("x"), (_e, cx) => { this.agent = null; this.open = null; cx.notify(); }),
        chevron]
      : [div().flex_1().text_color(t.dim).child(this.agents.length ? "None: a plain shell" : this.project === undefined ? "Looking for agents…" : "No installed agents found"),
        ...(this.agents.length ? [chevron] : [])]);
    return v_flex().gap(6)
      .child(this.label(t, "Agent", true))
      .child(field)
      .when(this.open === "agent", (el) => el.child(this.list(t, "agent-list", this.agents.map((x, i) =>
        this.row(t, `agent-${i}`, x.name === a?.name, [this.agentIcon(x, t, 15), div().flex_1().text_color(t.foreground).child(x.name)],
          (_e, cx) => { this.agent = x; this.open = null; cx.notify(); })))))
      .when(Boolean(a), (el) => el.child(v_flex().gap(6).pt(10)
        .child(this.label(t, "Prompt", true))
        .child(div().id("prompt").px(12).py(9).rounded(8).border(1).border_color(t.input).bg(t.background)
          .text_size(13.5).text_color(t.foreground).child(Textarea.new(this.prompt).w_full()))));
  }

  parentSection(t) {
    const w = this.parent;
    const tilde = (path) => path.replace(this.homes[key(this.project?.on ?? null, "")] ?? "\u0001", "~");
    const opts = [null, ...this.worktrees];
    return v_flex().gap(6)
      .child(this.label(t, "Parent worktree"))
      .child(this.field(t, "parent", this.worktrees.length ? "parent" : null, [
        svg(ICON("git-branch")).size(14).flex_none().text_color(w ? t.muted : t.dim),
        div().flex_none().text_color(w ? t.foreground : t.dim).child(w ? w.branch ?? "detached" : this.worktrees.length ? "No parent" : "No other worktrees"),
        div().flex_1().min_w(0).truncate().text_right().text_size(12.5).text_color(t.dim).child(w ? tilde(w.path) : ""),
        ...(this.worktrees.length ? [svg(ICON("chevron-down")).size(14).flex_none().text_color(t.dim)] : []),
      ]))
      .when(this.open === "parent", (el) => el.child(this.list(t, "parent-list", opts.map((x, i) =>
        this.row(t, `parent-${i}`, x === w, [
          svg(ICON("git-branch")).size(13).flex_none().text_color(x ? t.muted : t.dim),
          div().flex_none().text_color(x ? t.foreground : t.muted).child(x ? x.branch ?? "detached" : "No parent"),
          div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(t.dim).child(x ? tilde(x.path) : ""),
        ], (_e, cx) => {
          if (x) this.setParent(x);
          else { this.parent = null; this.open = null; this.select(this.project, cx); }
          cx.notify();
        })))))
      .child(div().text_size(11.5).text_color(t.dim).child(w
        ? `Branches from ${w.branch ?? "its parent"} and nests under it in the projects sidebar.`
        : "A child worktree branches from its parent and nests under it in the sidebar."));
  }

  // "Runs setup.sh", with a small switch to skip it this time. Only when the project has one.
  setupSection(t) {
    const on = !this.skipSetup;
    return h_flex().id("setup").gap(8).items_center().cursor_pointer().text_size(12).text_color(t.dim)
      .on_click((_e, cx) => { this.skipSetup = !this.skipSetup; cx.notify(); })
      .child(this.switch(t, on, 26, 15))
      .child(div().flex_none().child(on ? "Runs setup.sh" : "Skips setup.sh"))
      .child(div().flex_1().min_w(0).truncate().text_right().text_size(11.5).child(on ? "before the agent, in its terminal" : "this time"));
  }

  switch(t, on, w, h) {
    const knob = h - 6;
    return h_flex().w(w).h(h).px(2).flex_none().items_center().rounded(h / 2).border(1)
      .border_color(on ? t.accent : t.input).bg(on ? t.accent : t.raised)
      .when(on, (el) => el.justify_end())
      .child(div().size(knob).rounded(knob / 2).bg(on ? t.accent_foreground : t.muted));
  }

  advancedSection(t) {
    return v_flex().gap(14)
      .child(h_flex().id("advanced").gap(8).items_center().cursor_pointer().text_size(13).text_color(t.foreground)
        .on_click((_e, cx) => { this.advanced = !this.advanced; cx.notify(); })
        .child("Advanced")
        .child(svg(this.advanced ? OWN("chevron-up") : ICON("chevron-down")).size(14).text_color(t.muted)))
      .when(this.advanced, (el) => el.child(v_flex().gap(14).pl(4)
        .child(this.parentSection(t))
        .child(v_flex().gap(6).child(this.label(t, "Branch name")).child(this.input(t, "branch-name", this.branchName)))
        .child(v_flex().gap(6).child(this.label(t, "Note")).child(this.input(t, "note", this.note))
          .child(div().text_size(11.5).text_color(t.dim).child("Shown under the worktree in the projects sidebar.")))));
  }

  footer(t) {
    const on = this.createMore;
    const toggle = h_flex().id("create-more").gap(10).items_center().cursor_pointer()
      .on_click((_e, cx) => { this.createMore = !this.createMore; cx.notify(); })
      .child(this.switch(t, on, 34, 20))
      .child(div().text_size(13).text_color(t.muted).child("Create more"));
    const ready = Boolean(this.project) && !this.busy;
    const button = h_flex().id("create").h(36).pl(14).pr(8).gap(10).items_center().rounded(8)
      .bg(t.solid).text_color(t.solid_foreground).text_size(13.5)
      .when(ready, (el) => el.cursor_pointer().hover((s) => s.opacity(0.9)))
      .when(!ready, (el) => el.opacity(0.6))
      .on_click((_e, cx) => { if (ready) this.go(cx); })
      .child(this.busy ? "Creating…" : "Create worktree")
      .child(div().h(20).px(6).flex().items_center().rounded(4).border(1).border_color(t.solid_foreground)
        .opacity(0.55).text_size(11).child("Ctrl ↵"));
    return h_flex().pt(14).gap(10).items_center().child(toggle).child(div().flex_1()).child(button);
  }

  render() {
    const t = theme();
    const status = this.error ? [this.error, t.blocked] : this.done ? [this.done, t.done] : null;
    return v_flex()
      .id("agent-worktree")
      .on_key_down((e, cx) => this.key(e, cx))
      .size_full().pt(20).pb(18).bg(t.popover).text_color(t.foreground).text_size(13)
      .child(h_flex().px(24).pb(10).items_center()
        .child(div().flex_1().font_semibold().text_size(17).text_color(t.foreground).child("Create worktree"))
        .child(this.iconButton(t, "close", ICON("x"), () => closeOverlay(props().overlay), 16)))
      .child(v_flex().id("body").flex_1().min_h(0).overflow_y_scroll().px(24).pt(8).pb(4).gap(18)
        .child(this.projectSection(t))
        .child(this.copySection(t))
        .child(this.sourceSection(t))
        .child(this.agentSection(t))
        .when(Boolean(this.setup), (el) => el.child(this.setupSection(t)))
        .child(this.advancedSection(t)))
      .child(v_flex().px(24)
        .when(Boolean(status), (el) => el.child(div().pt(10).text_size(12.5).text_color(status[1]).child(status[0])))
        .child(this.footer(t)));
  }
}
