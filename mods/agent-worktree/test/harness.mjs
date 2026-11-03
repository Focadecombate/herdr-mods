// Runs the agent-worktree dialog (../main.js) under Node against throwaway git repos and
// checks what each create path really does: the worktree, its branch and upstream, and the
// space.new it asks for. Also checks the Project and Run on lists (copies joined by origin).
//
//   node mods/agent-worktree/test/harness.mjs        (KEEP=1 leaves the scratch dir)
//
// "herdr", "gpui-kit" and "gpui-base" resolve to ./stubs.mjs (a loader hook below). exec
// runs real processes with HOME set to a scratch home, so worktrees land in
// <scratch>/home/.herdr/worktrees, never ~/.herdr. A fake `gh` first on PATH answers for
// PRs 1 (same repo), 2 and 3 (forks; 3's head is "main") and issue 7. The scratch dir
// (under $TMPDIR) holds a bare origin.git, its clone repos/demo, a second clone box/demo
// standing for a copy on machine "box", and repos/other (no origin). Issue 8's branch exists
// locally, issue 9's only on origin. app/ stands for ~/.config/herdr-app (repos/<id>/setup.sh),
// and a fake `claude` writes the arguments it got to ./agent-args. Needs node >= 20.6.
import { register } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const here = new URL(".", import.meta.url);
register(`data:text/javascript,${encodeURIComponent(`
  const stubs = ${JSON.stringify(new URL("stubs.mjs", here).href)};
  export async function resolve(spec, ctx, next) {
    return ["herdr", "gpui-kit", "gpui-base"].includes(spec) ? { url: stubs, shortCircuit: true } : next(spec, ctx);
  }`)}`);
const { world, cx, settle } = await import("./stubs.mjs");
const { default: AgentWorktree } = await import("../main.js");

// --- scratch repos -----------------------------------------------------------
const S = realpathSync(mkdtempSync(join(process.env.TMPDIR || tmpdir(), "agent-worktree-")));
const HOME = join(S, "home");
mkdirSync(HOME);
mkdirSync(join(S, "bin"));
const env = {
  ...process.env, HOME, PATH: `${join(S, "bin")}:${process.env.PATH}`, GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
};
world.env = env;
world.home = HOME;
world.appHome = join(S, "app");
const sh = (cwd, cmd, ...args) => execFileSync(cmd, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const git = (cwd, ...args) => { try { return sh(cwd, "git", ...args); } catch { return null; } };
const commit = (cwd, msg) => { writeFileSync(join(cwd, `${msg}.txt`), msg); sh(cwd, "git", "add", "."); sh(cwd, "git", "commit", "-qm", msg); };

const ORIGIN = join(S, "origin.git"), SEED = join(S, "seed"), DEMO = join(S, "repos/demo"), BOX = join(S, "box/demo"), OTHER = join(S, "repos/other");
sh(S, "git", "init", "-q", "--bare", "-b", "main", ORIGIN);
sh(S, "git", "init", "-q", "-b", "main", SEED);
commit(SEED, "readme");
sh(SEED, "git", "remote", "add", "origin", ORIGIN);
sh(SEED, "git", "push", "-q", "origin", "main");
sh(SEED, "git", "switch", "-qc", "feature/login"); commit(SEED, "login"); sh(SEED, "git", "push", "-q", "origin", "feature/login");
sh(SEED, "git", "switch", "-qc", "remote-only", "main"); commit(SEED, "remote"); sh(SEED, "git", "push", "-q", "origin", "remote-only");
sh(SEED, "git", "switch", "-q", "--detach", "main"); commit(SEED, "fork2"); sh(SEED, "git", "push", "-q", "origin", "HEAD:refs/pull/2/head");
const FORK2 = git(SEED, "rev-parse", "HEAD");
sh(SEED, "git", "switch", "-q", "--detach", "main"); commit(SEED, "fork3"); sh(SEED, "git", "push", "-q", "origin", "HEAD:refs/pull/3/head");
const FORK3 = git(SEED, "rev-parse", "HEAD");
sh(SEED, "git", "switch", "-qc", "9-remote-issue", "main"); commit(SEED, "issue9"); sh(SEED, "git", "push", "-q", "origin", "9-remote-issue");
sh(S, "git", "clone", "-q", ORIGIN, DEMO);
sh(DEMO, "git", "branch", "--no-track", "local-branch", "origin/main");
sh(DEMO, "git", "switch", "-q", "local-branch"); commit(DEMO, "local"); sh(DEMO, "git", "switch", "-q", "main");
sh(DEMO, "git", "switch", "-qc", "8-slow-startup"); commit(DEMO, "issue8"); sh(DEMO, "git", "switch", "-q", "main");
sh(S, "git", "clone", "-q", ORIGIN, BOX);
sh(S, "git", "init", "-q", "-b", "main", OTHER);
commit(OTHER, "other");
const MAIN = git(DEMO, "rev-parse", "origin/main");

const json = (o) => `'${JSON.stringify(o)}'`;
writeFileSync(join(S, "bin/gh"), `#!/bin/sh
case "$1 $2 $3" in
  "pr view 1"|"pr view https://github.com/acme/demo/pull/1") echo ${json({ number: 1, headRefName: "feature/login", title: "Add login", isCrossRepository: false })} ;;
  "pr view 2") echo ${json({ number: 2, headRefName: "patch-1", title: "Fix a typo", isCrossRepository: true })} ;;
  "pr view 3") echo ${json({ number: 3, headRefName: "main", title: "Fork work on main", isCrossRepository: true })} ;;
  "issue view 7"|"issue view https://github.com/acme/demo/issues/7") echo ${json({ number: 7, title: "Crash on start: null config!" })} ;;
  "issue view 8") echo ${json({ number: 8, title: "Slow startup" })} ;;
  "issue view 9") echo ${json({ number: 9, title: "Remote issue" })} ;;
  "pr list --state") echo ${json([{ number: 1, title: "Add login", headRefName: "feature/login", isCrossRepository: false, isDraft: false, author: { login: "a" } }])} ;;
  "issue list --state") echo ${json([{ number: 7, title: "Crash on start: null config!", author: { login: "b" } }])} ;;
  *) echo "no such thing: $*" >&2; exit 1 ;;
esac
`, { mode: 0o755 });

writeFileSync(join(S, "bin/claude"), `#!/bin/sh\nprintf '%s\\n' "$@" > agent-args\n`, { mode: 0o755 });

// --- driving the dialog --------------------------------------------------------
world.machines = [{ name: null, layout: "ready" }, { name: "box", layout: "ready" }, { name: "gone", layout: "unavailable" }];
world.spaces = [{ id: "s1", machine: null, folder: DEMO, tabs: [], active: true }];
world.shared["projects.known"] = {
  [`|${OTHER}`]: { on: null, main: OTHER, name: "other" },
  [`box|${BOX}`]: { on: "box", main: BOX, name: "demo" },
  [`gone|/nowhere/demo`]: { on: "gone", main: "/nowhere/demo", name: "demo" },
};

async function open(props = {}, focusedCwd = null) {
  world.props = { overlay: "ov", ...props };
  world.focused = focusedCwd ? { cwd: focusedCwd } : null;
  const v = new AgentWorktree();
  v.init(world.props, cx);
  await settle();
  v.render();
  return v;
}
// Types into the dialog like a user would, then creates. Returns the branch and the space.new.
async function create(v, { tab = "smart", text = "", prompt = "", branchName = "", note = "" } = {}) {
  if (tab !== v.tab) v.setTab(tab, cx);
  v.sources[tab].type(text, cx);
  if (prompt) v.prompt.type(prompt, cx);
  if (branchName) v.branchName.type(branchName, cx);
  if (note) v.note.set_value(note);
  await settle();
  const preview = v.preview(v.plan);
  v.render();
  world.runs = [];
  const branch = await v.create();
  await settle();
  return { branch, preview, run: world.runs.at(-1) };
}
const WT = (repo, b) => join(HOME, ".herdr/worktrees", repo, b);
const info = (path) => ({
  exists: existsSync(path),
  branch: git(path, "branch", "--show-current"),
  upstream: git(path, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"),
  head: git(path, "rev-parse", "HEAD"),
});

let failed = 0;
const eq = (what, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
};
async function test(name, f) {
  world.errors = [];
  try {
    await f();
    if (world.errors.length) throw world.errors[0];
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n     ${e?.stack ?? e}`);
  }
}

// --- the Project and Run on lists ----------------------------------------------
await test("projects: open space + known copies joined by origin, this computer first", async () => {
  world.execs = [];
  const v = await open({}, DEMO);
  eq("projects", v.projects.map((p) => [p.name, p.copies.map((c) => [c.on, c.main])]),
    [["demo", [[null, DEMO], ["box", BOX]]], ["other", [[null, OTHER]]]]);
  eq("chosen", [v.project.on, v.project.main], [null, DEMO]);
  eq("unreachable machine never asked", world.execs.some((x) => x.on === "gone"), false);
  v.open = "project"; v.render(); v.open = "machine"; v.render();
});

await test("projects: props {folder, machine} pick the project and the copy; Run on switches copies", async () => {
  const v = await open({ folder: BOX, machine: "box" });
  eq("chosen", [v.project.on, v.project.main], ["box", BOX]);
  eq("joined", v.joined().copies.length, 2);
  v.chooseCopy(v.joined().copies[0], cx);
  await settle();
  eq("now", [v.project.on, v.project.main, v.base], [null, DEMO, "origin/main"]);
  v.chooseProject(v.projects[1], cx);
  await settle();
  eq("other", [v.project.main, v.base, v.refs], [OTHER, "main", ["main"]]);
});

// --- the create paths ------------------------------------------------------------
await test("smart: a name makes a new branch from origin/main, no upstream", async () => {
  const v = await open({}, DEMO);
  const r = await create(v, { text: "Fix the login bug", prompt: "do it" });
  eq("branch", r.branch, "fix-the-login-bug");
  eq("worktree", info(WT("demo", "fix-the-login-bug")), { exists: true, branch: "fix-the-login-bug", upstream: null, head: MAIN });
  eq("space.new", r.run, { command: "space.new", args: { folder: WT("demo", "fix-the-login-bug"), machine: "", argv: ["claude"], task: "do it" } });
});

await test("smart: empty source names the branch from the prompt", async () => {
  const v = await open({}, DEMO);
  const r = await create(v, { prompt: "Refactor the parser module please now" });
  eq("branch", r.branch, "agent/refactor-the-parser-module-please");
  eq("worktree", info(WT("demo", "agent-refactor-the-parser-module-please")).branch, "agent/refactor-the-parser-module-please");
});

await test("smart: #1 checks out a same-repo PR tracking origin", async () => {
  const v = await open({}, DEMO);
  const r = await create(v, { text: "#1" });
  eq("preview", r.preview.startsWith("PR #1 · feature/login"), true);
  const w = info(WT("demo", "feature-login"));
  eq("worktree", [w.branch, w.upstream, w.head], ["feature/login", "origin/feature/login", git(DEMO, "rev-parse", "origin/feature/login")]);
});

await test("github: a PR URL resolves the same way", async () => {
  const v = await open({}, DEMO);
  v.setTab("github", cx);
  v.sources.github.type("https://github.com/acme/demo/pull/1", cx);
  await settle();
  eq("plan", [v.plan.kind, v.plan.head], ["pr", "feature/login"]);
  eq("list", v.githubItems().items.length, 0); // filtered by the URL text
});

await test("github: picking from the list, then a fork PR #2 from refs/pull/2/head", async () => {
  const v = await open({}, DEMO);
  v.setTab("github", cx);
  await settle();
  eq("list", v.githubItems().items.map((x) => x.number), [1, 7]);
  const r = await create(v, { tab: "github", text: "2" });
  eq("branch", r.branch, "patch-1");
  eq("worktree", info(WT("demo", "patch-1")), { exists: true, branch: "patch-1", upstream: null, head: FORK2 });
});

await test("fork PR whose head is main (already a local branch) gets its own branch", async () => {
  const v = await open({}, DEMO);
  const r = await create(v, { text: "#3" });
  eq("branch", r.branch, "pr-3-main");
  eq("worktree", info(WT("demo", "pr-3-main")), { exists: true, branch: "pr-3-main", upstream: null, head: FORK3 });
});

await test("issue #7 makes <n>-<title> from the base", async () => {
  const v = await open({}, DEMO);
  const r = await create(v, { text: "#7" });
  eq("branch", r.branch, "7-crash-on-start-null-config");
  eq("worktree", info(WT("demo", "7-crash-on-start-null-config")), { exists: true, branch: "7-crash-on-start-null-config", upstream: null, head: MAIN });
});

await test("branch tab: an existing local branch", async () => {
  const v = await open({}, DEMO);
  const r = await create(v, { tab: "branch", text: "local-branch" });
  eq("worktree", info(WT("demo", "local-branch")), { exists: true, branch: "local-branch", upstream: null, head: git(DEMO, "rev-parse", "local-branch") });
  eq("branch", r.branch, "local-branch");
});

await test("smart: origin/remote-only makes a local branch tracking it", async () => {
  const v = await open({}, DEMO);
  const r = await create(v, { text: "origin/remote-only" });
  eq("preview", r.preview, "Existing branch origin/remote-only · new local remote-only tracking it");
  eq("worktree", info(WT("demo", "remote-only")), { exists: true, branch: "remote-only", upstream: "origin/remote-only", head: git(DEMO, "rev-parse", "origin/remote-only") });
});

await test("parent worktree from the focused terminal: the child branches from it and is recorded", async () => {
  const parent = WT("demo", "7-crash-on-start-null-config");
  sh(parent, "git", "commit", "-q", "--allow-empty", "-m", "parent work");
  const v = await open({}, join(parent));
  eq("parent", v.parent?.path, parent);
  eq("base", v.base, "7-crash-on-start-null-config");
  const r = await create(v, { text: "child work", note: "a note" });
  eq("worktree", info(WT("demo", "child-work")), { exists: true, branch: "child-work", upstream: null, head: git(parent, "rev-parse", "HEAD") });
  eq("parents", world.shared["projects.parents"][WT("demo", "child-work")], parent);
  eq("notes", world.shared["projects.notes"][WT("demo", "child-work")], "a note");
  eq("space", r.run.args.folder, WT("demo", "child-work"));
});

await test("parent worktree from props {folder, parent} (a worktree's + in the sidebar)", async () => {
  const parent = WT("demo", "feature-login");
  const v = await open({ folder: parent, machine: null, parent });
  eq("parent/base", [v.parent?.path, v.base], [parent, "feature/login"]);
  await create(v, { text: "login child" });
  eq("head", info(WT("demo", "login-child")).head, git(parent, "rev-parse", "HEAD"));
});

await test("branch name override: on a new name, a PR and an existing branch", async () => {
  const v = await open({}, DEMO);
  let r = await create(v, { text: "some task", branchName: "custom/name" });
  eq("new", [r.branch, info(WT("demo", "custom-name")).branch], ["custom/name", "custom/name"]);
  v.branchName.set_value("");
  r = await create(v, { tab: "branch", text: "local-branch", branchName: "lb-copy" });
  eq("existing", [r.preview, info(WT("demo", "lb-copy")).head, info(WT("demo", "lb-copy")).upstream],
    ["New branch lb-copy from local-branch", git(DEMO, "rev-parse", "local-branch"), null]);
  v.branchName.set_value("");
  r = await create(v, { tab: "smart", text: "#1", branchName: "login-review" });
  eq("pr", [info(WT("demo", "login-review")).branch, info(WT("demo", "login-review")).head], ["login-review", git(DEMO, "rev-parse", "origin/feature/login")]);
});

await test("a name that already exists is refused", async () => {
  const v = await open({}, DEMO);
  await create(v, { tab: "name", text: "custom/name" }).then(() => { throw new Error("no error"); }, (e) => eq("error", /already exists/.test(e.message), true));
});

await test("another machine's copy: worktree in that copy, space.new on that machine", async () => {
  const v = await open({ folder: BOX, machine: "box" });
  const r = await create(v, { text: "box task" });
  eq("worktree", git(BOX, "worktree", "list", "--porcelain").includes(WT("demo", "box-task")), true);
  eq("space.new", [r.run.args.machine, r.run.args.folder], ["box", WT("demo", "box-task")]);
});

await test("issue #8 whose branch exists locally checks it out", async () => {
  const v = await open({}, DEMO);
  const r = await create(v, { text: "#8" });
  eq("preview", r.preview, "Issue #8 · existing branch 8-slow-startup");
  eq("worktree", info(WT("demo", "8-slow-startup")), { exists: true, branch: "8-slow-startup", upstream: null, head: git(DEMO, "rev-parse", "8-slow-startup") });
});

await test("issue #9 whose branch is only on origin tracks it", async () => {
  const v = await open({}, DEMO);
  const r = await create(v, { text: "#9" });
  eq("preview", r.preview, "Issue #9 · existing branch origin/9-remote-issue · new local 9-remote-issue tracking it");
  eq("worktree", info(WT("demo", "9-remote-issue")), { exists: true, branch: "9-remote-issue", upstream: "origin/9-remote-issue", head: git(DEMO, "rev-parse", "origin/9-remote-issue") });
});

// --- setup.sh ------------------------------------------------------------------
// What Herdr does with space.new's argv and task: runs argv with the task as its last argument.
const start = (args) => {
  try { return { code: 0, out: sh(args.folder, ...args.argv, ...(args.task ? [args.task] : [])) }; }
  catch (e) { return { code: e.status, out: String(e.stdout) }; }
};
await test("setup.sh: only comments runs nothing; a real one runs in the terminal, then the agent gets its task", async () => {
  const v0 = await open({}, DEMO);
  const dir = join(world.appHome, "repos", v0.project.same.replace(/\//g, "_"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "setup.sh"), "# nothing yet\n\n#   pnpm install\n");
  let r = await create(await open({}, DEMO), { text: "setup none", prompt: "hi" });
  eq("comments only", r.run.args.argv, ["claude"]);

  writeFileSync(join(dir, "setup.sh"), 'echo "$HERDR_MAIN|$HERDR_WORKTREE|$HERDR_BRANCH|$HERDR_PARENT|$PWD" > setup-ran\necho "it\'s set up"\nexit 3\n');
  const parent = WT("demo", "feature-login");
  const v = await open({ folder: parent, machine: null, parent });
  eq("dialog knows", Boolean(v.setup), true);
  r = await create(v, { text: "setup work", prompt: "first 'message' $HOME" });
  const at = WT("demo", "setup-work");
  eq("task kept", r.run.args.task, "first 'message' $HOME");
  eq("argv ends with the agent", r.run.args.argv.slice(-1), ["claude"]);
  const ran = start(r.run.args);
  eq("ran", [ran.code, /it's set up/.test(ran.out), /setup\.sh failed \(exit 3\)/.test(ran.out)], [0, true, true]);
  eq("vars", readFileSync(join(at, "setup-ran"), "utf8").trim(), `${DEMO}|${at}|setup-work|${parent}|${at}`);
  eq("agent got the task", readFileSync(join(at, "agent-args"), "utf8"), "first 'message' $HOME\n");

  // No agent: setup, then the shell (Herdr's, after argv ends).
  const v2 = await open({}, DEMO);
  v2.agent = null;
  r = await create(v2, { text: "setup shell" });
  eq("no task", "task" in r.run.args, false);
  const ran2 = start(r.run.args);
  eq("shell", [ran2.code, existsSync(join(WT("demo", "setup-shell"), "setup-ran")), existsSync(join(WT("demo", "setup-shell"), "agent-args"))], [0, true, false]);

  // Skipped this time.
  const v3 = await open({}, DEMO);
  v3.skipSetup = true;
  v3.render();
  r = await create(v3, { text: "setup skipped", prompt: "go" });
  eq("skipped", [r.run.args.argv, r.run.args.task], [["claude"], "go"]);
  rmSync(dir, { recursive: true });
});

await test("go(): closes the dialog; with Create more, clears and stays", async () => {
  const v = await open({}, DEMO);
  v.sources.smart.type("go one", cx);
  await settle();
  v.go(cx);
  await settle();
  eq("closed", [world.closed.at(-1), v.error], ["ov", ""]);
  v.createMore = true;
  v.sources.smart.type("go two", cx);
  await settle();
  v.go(cx);
  await settle();
  eq("stays", [v.done, v.source(), v.error], ["Created go-two.", "", ""]);
  eq("the next one sees it", v.existingPlan("go-two"), { kind: "existing", branch: "go-two" });
  v.render();
});

// The other side of kanban's startWork contract: the dialog honors props.text and props.prompt.
// Reached from: a kanban card's Start work button.
await test("props: text prefills Smart and plans it, prompt prefills the agent's message", async () => {
  const v = await open({ folder: DEMO, machine: null, text: "foc-149-weekly-ci-digests", prompt: "FOC-149: Weekly CI digests" });
  eq("smart", v.sources.smart.value(), "foc-149-weekly-ci-digests");
  eq("prompt", v.prompt.value(), "FOC-149: Weekly CI digests");
  eq("planned like typing", [v.plan.kind, v.plan.branch], ["new", "foc-149-weekly-ci-digests"]);
  const plain = await open({ folder: DEMO, machine: null });
  eq("without props, empty", [plain.sources.smart.value(), plain.prompt.value(), plain.plan.kind], ["", "", "empty"]);
});

console.log(`\n${failed ? `${failed} failed` : "all passed"} (scratch: ${S}${process.env.KEEP ? ", kept" : ", removed"})`);
if (!process.env.KEEP) rmSync(S, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
