// Runs the projects-menu popup (../main.js) under Node with agent-worktree's stubs, against a
// throwaway git repo: teardown.sh before removing a worktree (single and Clean up), its
// failure and Remove anyway, the main checkout's menu, Setup & teardown… and Set/Reset icon.
//
//   node mods/projects-menu/test/harness.mjs        (KEEP=1 leaves the scratch dir)
import { register } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const stubsUrl = new URL("../../agent-worktree/test/stubs.mjs", import.meta.url).href;
register(`data:text/javascript,${encodeURIComponent(`
  export async function resolve(spec, ctx, next) {
    return ["herdr", "gpui-kit", "gpui-base"].includes(spec) ? { url: ${JSON.stringify(stubsUrl)}, shortCircuit: true } : next(spec, ctx);
  }`)}`);
const { world, cx, settle } = await import(stubsUrl);
const { default: ProjectsMenu } = await import("../main.js");

const S = realpathSync(mkdtempSync(join(process.env.TMPDIR || tmpdir(), "projects-menu-")));
const HOME = join(S, "home"), APP = join(S, "app"), REPO = join(S, "demo");
mkdirSync(HOME);
mkdirSync(join(S, "bin"));
const env = {
  ...process.env, HOME, SHELL: "/bin/sh", EDITOR: "", VISUAL: "", PATH: `${join(S, "bin")}:${process.env.PATH}`, GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
};
Object.assign(world, { env, home: HOME, appHome: APP });
const sh = (cwd, cmd, ...args) => execFileSync(cmd, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
sh(S, "git", "init", "-q", "-b", "main", REPO);
sh(REPO, "git", "commit", "-q", "--allow-empty", "-m", "first");
sh(REPO, "git", "remote", "add", "origin", "git@github.com:Acme/Demo.git");
const SAME = "acme/demo", DIR = join(APP, "repos", "acme_demo");
const WTS = join(HOME, ".herdr/worktrees/demo");
const addWt = (b) => { sh(REPO, "git", "worktree", "add", "-q", "-b", b, join(WTS, b)); return { path: join(WTS, b), branch: b, main: REPO, on: null, spaces: [`sp-${b}`], agents: 0 }; };
const branchExists = (b) => { try { sh(REPO, "git", "show-ref", "--verify", "--quiet", `refs/heads/${b}`); return true; } catch { return false; } };

async function open(props) {
  world.props = { overlay: "ov", ...props };
  world.opened = []; world.closed = []; world.runs = []; world.notes = [];
  const v = new ProjectsMenu();
  v.init(world.props, cx);
  await settle();
  v.render();
  return v;
}
// The menu's items as { id, label, action }.
const items = (v) => { v.item = (id, label, action) => ({ id, label, action }); return v.items(); };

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

await test("main checkout: only Rename, never a remove", async () => {
  const v = await open({ kind: "worktree", worktree: { path: REPO, branch: "main", main: REPO, on: null, isMain: true, confirm: true } });
  eq("items", items(v).map((x) => x.id), ["rename-wt"]);
  eq("no confirm", v.removing, null);
  const w = await open({ kind: "worktree", worktree: { path: "/x", branch: "b", main: REPO, on: null } });
  eq("a worktree", items(w).map((x) => x.id), ["rename-wt", "remove-wt"]);
});

await test("Setup & teardown…: makes both scripts from the template, opens them in the editor", async () => {
  const v = await open({ kind: "project", project: { id: "p", main: REPO, name: "demo", on: null, same: SAME } });
  const ids = items(v).map((x) => x.id);
  eq("items", [ids.includes("scripts"), ids.includes("icon"), ids.includes("icon-reset")], [true, true, false]);
  items(v).find((x) => x.id === "scripts").action(cx);
  await settle();
  eq("files", [existsSync(join(DIR, "setup.sh")), /HERDR_PARENT/.test(readFileSync(join(DIR, "teardown.sh"), "utf8"))], [true, true]);
  eq("space.new", world.runs.at(-1), { command: "space.new", args: { name: "demo scripts", folder: DIR, machine: "", argv: ["nano", "setup.sh", "teardown.sh"] } });
  eq("closed", world.closed, ["ov"]);
  // A second time keeps what's there.
  writeFileSync(join(DIR, "setup.sh"), "# mine\n");
  items(v).find((x) => x.id === "scripts").action(cx);
  await settle();
  eq("kept", readFileSync(join(DIR, "setup.sh"), "utf8"), "# mine\n");
});

await test("template-only teardown runs nothing; Remove removes", async () => {
  const wt = addWt("plain");
  const v = await open({ kind: "worktree", worktree: { ...wt, confirm: true } });
  v.removeWorktree(v.removing, false, cx);
  await settle();
  eq("removed", [existsSync(wt.path), branchExists("plain"), world.runs.map((r) => r.args.id)], [false, true, ["sp-plain"]]);
});

await test("teardown.sh runs in the worktree with the variables, then the worktree goes", async () => {
  writeFileSync(join(DIR, "teardown.sh"), `echo "$HERDR_MAIN|$HERDR_WORKTREE|$HERDR_BRANCH|$HERDR_PARENT|$PWD" > ${S}/td-ran\n`);
  const wt = addWt("good");
  world.shared["projects.parents"] = { [wt.path]: "/the/parent" };
  const v = await open({ kind: "worktree", worktree: { ...wt, confirm: true } });
  v.removeWorktree(v.removing, true, cx);
  await settle();
  eq("ran", readFileSync(join(S, "td-ran"), "utf8").trim(), `${REPO}|${wt.path}|good|/the/parent|${wt.path}`);
  eq("removed", [existsSync(wt.path), branchExists("good")], [false, false]);
});

await test("a failing teardown.sh keeps everything and reopens with its output; Remove anyway", async () => {
  writeFileSync(join(DIR, "teardown.sh"), "echo compose is down already >&2\nexit 4\n");
  const wt = addWt("bad");
  let v = await open({ kind: "worktree", worktree: { ...wt, confirm: true } });
  v.removeWorktree(v.removing, true, cx);
  await settle();
  eq("kept", [existsSync(wt.path), world.runs.length], [true, 0]);
  const reopened = world.opened.at(-1);
  eq("reopened", [reopened.props.worktree.teardown, reopened.props.worktree.deleteBranch, world.closed], ["teardown.sh exited with 4:\ncompose is down already", true, ["ov"]]);
  v = await open(reopened.props);
  v.render();
  v.removeWorktree(v.removing, v.removing.deleteBranch, cx, true);
  await settle();
  eq("removed anyway", [existsSync(wt.path), branchExists("bad")], [false, false]);
});

await test("Clean up: teardown per worktree; failures stay listed, then Remove anyway", async () => {
  writeFileSync(join(DIR, "teardown.sh"), 'case "$HERDR_BRANCH" in fail*) echo "no $HERDR_BRANCH"; exit 1;; esac\n');
  const ok = addWt("ok-one"), bad = addWt("fail-one");
  const list = [ok, bad].map((w) => ({ ...w, pr: 1, state: "MERGED" }));
  const v = await open({ kind: "project", project: { id: "p", main: REPO, name: "demo", on: null, same: SAME, cleanup: list } });
  v.confirmCleanup(list, cx);
  await settle();
  v.cleanup(cx);
  await settle();
  eq("after", [existsSync(ok.path), existsSync(bad.path), v.cleaning.failed, v.cleaning.list.map((w) => w.output)], [false, true, true, ["teardown.sh exited with 1:\nno fail-one"]]);
  eq("not closed", world.closed, []);
  v.render();
  v.cleanup(cx);
  await settle();
  eq("removed anyway", [existsSync(bad.path), branchExists("fail-one"), world.closed], [false, false, ["ov"]]);
});

await test("Clean up all: worktrees of two repos, each with its own main and teardown.sh", async () => {
  const REPO2 = join(S, "other");
  sh(S, "git", "init", "-q", "-b", "main", REPO2);
  sh(REPO2, "git", "commit", "-q", "--allow-empty", "-m", "first");
  sh(REPO2, "git", "remote", "add", "origin", "git@github.com:Acme/Other.git");
  const p2 = join(WTS, "other-b");
  sh(REPO2, "git", "worktree", "add", "-q", "-b", "other-b", p2);
  mkdirSync(join(APP, "repos", "acme_other"), { recursive: true });
  writeFileSync(join(APP, "repos", "acme_other", "teardown.sh"), `echo "$HERDR_MAIN" > ${S}/td-other\n`);
  writeFileSync(join(DIR, "teardown.sh"), "# nothing\n");
  const a = addWt("all-one");
  const list = [{ ...a, pr: 1, state: "MERGED" }, { path: p2, branch: "other-b", main: REPO2, on: null, spaces: ["sp-other"], agents: 0, pr: 2, state: "CLOSED" }];
  const v = await open({ kind: "cleanup", list });
  await settle();
  eq("confirm lists both", [v.cleaning.list.length, v.cleaning.dirty], [2, []]);
  v.cleanup(cx);
  await settle();
  eq("removed", [existsSync(a.path), existsSync(p2), branchExists("all-one"), sh(REPO2, "git", "branch", "--list", "other-b")], [false, false, false, ""]);
  eq("second repo's teardown ran with its main", readFileSync(join(S, "td-other"), "utf8").trim(), REPO2);
  eq("closed", world.closed, ["ov"]);
});

await test("Clean up all: the same path on two machines is tracked apart", async () => {
  writeFileSync(join(DIR, "teardown.sh"), "# nothing\n");
  world.machines.push({ name: "m1", layout: "ready" });
  const a = addWt("two-m");
  const remote = { ...a, on: "m1", pr: 1, state: "MERGED" }, local = { ...a, pr: 1, state: "MERGED" };
  const v = await open({ kind: "cleanup", list: [remote, local] });
  await settle();
  eq("both clean", v.cleaning.dirty, []);
  v.cleaning.dirty = [`m1|${a.path}`];
  world.execs.length = 0;
  v.cleanup(cx);
  await settle();
  eq("remote copy untouched", world.execs.some((e) => e.on === "m1" && e.args[0] === "worktree" && e.args[1] === "remove"), false);
  eq("local copy removed", existsSync(a.path), false);
  world.machines.pop();
});

await test("Clean up all: an item's own repo identity picks teardown.sh", async () => {
  const other = join(APP, "repos", "acme_elsewhere");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "teardown.sh"), `echo ran > ${S}/td-same\n`);
  writeFileSync(join(DIR, "teardown.sh"), "# nothing\n");
  const a = addWt("same-one");
  const v = await open({ kind: "cleanup", list: [{ ...a, pr: 1, state: "MERGED", same: "acme/elsewhere" }] });
  await settle();
  v.cleanup(cx);
  await settle();
  eq("its teardown ran", existsSync(join(S, "td-same")), true);
});

await test("folder color: a swatch sets the folder's color, none clears it", async () => {
  world.shared["projects.folders"] = { folders: [{ id: "f1", name: "work", path: null }, { id: "f2", name: "team", path: null }], of: {} };
  const v = await open({ kind: "folder", folder: "f1" });
  v.setColor("f1", "ansi4");
  eq("set", world.shared["projects.folders"].folders.map((f) => f.color ?? null), ["ansi4", null]);
  eq("closed", world.closed, ["ov"]);
  v.setColor("f1", null);
  eq("cleared", "color" in world.shared["projects.folders"].folders[0], false);
  eq("other folders untouched", world.shared["projects.folders"].folders[1], { id: "f2", name: "team", path: null });

  v.setColor("f2", "ansi5");
  const r = await open({ kind: "folder", folder: "f2" });
  items(r).find((i) => i.id === "rename").action(cx);
  r.input.set_value("everything");
  r.input.submit(cx);
  await settle();
  eq("renaming keeps the color", world.shared["projects.folders"].folders[1], { id: "f2", name: "everything", path: null, color: "ansi5" });
});

await test("Set icon… copies the file and sets the entry; Reset icon forgets it", async () => {
  const png = join(S, "logo.PNG");
  writeFileSync(png, "png");
  const v = await open({ kind: "project", project: { id: "p", main: REPO, name: "demo", on: null, same: SAME } });
  eq("wrong type", await v.setIcon(SAME, join(S, "logo.gif")), "Pick an svg, png or jpg file.");
  eq("missing", /No such file/.test(await v.setIcon(SAME, join(S, "nope.png"))), true);
  eq("ok", await v.setIcon(SAME, `"${png}"`), null);
  eq("entry", world.shared["projects.icons.v2"][SAME], "mods/projects/.icons/acme_demo-custom.png");
  eq("file", readFileSync(join(APP, "mods/projects/.icons/acme_demo-custom.png"), "utf8"), "png");
  const v2 = await open({ kind: "project", project: { id: "p", main: REPO, name: "demo", on: null, same: SAME } });
  items(v2).find((x) => x.id === "icon-reset").action(cx);
  await settle();
  eq("reset", [SAME in world.shared["projects.icons.v2"], existsSync(join(APP, "mods/projects/.icons/acme_demo-custom.png"))], [false, false]);
});

console.log(`\n${failed ? `${failed} failed` : "all passed"} (scratch: ${S}${process.env.KEEP ? ", kept" : ", removed"})`);
if (!process.env.KEEP) rmSync(S, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
