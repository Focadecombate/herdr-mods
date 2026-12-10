// Runs the kanban mod's issues.js and trackers.js under Node: parsing real-shaped tracker
// output, linking issues to worktrees, and what moves and Start work ask of acli, curl and
// the app. Fake `acli` and `curl` first on PATH write their arguments to <scratch>/calls
// and answer from fixtures, so nothing reaches Jira or Linear.
//
//   node mods/kanban/test/harness.mjs        (KEEP=1 leaves the scratch dir)
//
// "herdr", "gpui-kit" and "gpui-base" resolve to agent-worktree's test stubs, with recording
// elements from ui-stubs.mjs so the board's render can be read.
import { register } from "node:module";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const stubsUrl = new URL("./ui-stubs.mjs", import.meta.url).href;
register(`data:text/javascript,${encodeURIComponent(`
  export async function resolve(spec, ctx, next) {
    return ["herdr", "gpui-kit", "gpui-base"].includes(spec) ? { url: ${JSON.stringify(stubsUrl)}, shortCircuit: true } : next(spec, ctx);
  }`)}`);
const { world } = await import(stubsUrl);
const { columnOf, configProblem, parseJira, parseLinear, linkWork, withFolders, folderFor, projectFor, branchFor, promptFor, keepCached, sourcesOf } = await import("../issues.js");
const { fetchIssues, moveIssue, startWork } = await import("../trackers.js");

// --- scratch home with fake acli and curl -------------------------------------------
const S = realpathSync(mkdtempSync(join(process.env.TMPDIR || tmpdir(), "kanban-")));
const HOME = join(S, "home"), BIN = join(S, "bin"), CALLS = join(S, "calls");
mkdirSync(HOME); mkdirSync(BIN);
world.home = HOME;
world.appHome = join(S, "app");
mkdirSync(world.appHome);
world.env = { ...process.env, HOME, PATH: `${BIN}:${process.env.PATH}`, CALLS, FIX: S };

const tool = (name, body) => {
  writeFileSync(join(BIN, name), `#!/bin/sh\nprintf '%s\\n' "${name}" "$@" "--" >> "$CALLS"\n${body}\n`);
  chmodSync(join(BIN, name), 0o755);
};
// acli: search answers jira.json, or fails like a signed-out acli when $FIX/acli-fails exists
// (only the search when $FIX/search-fails exists).
tool("acli", `
if [ -e "$FIX/acli-fails" ]; then echo "not logged in, run: acli jira auth login" >&2; exit 1; fi
case "$*" in
  *"workitem search"*) if [ -e "$FIX/search-fails" ]; then echo "timed out" >&2; exit 1; fi; cat "$FIX/jira.json" ;;
  *) echo '{}' ;;
esac`);
// curl: a mutation answers success. A query answers linear.json for the "team" login and
// me.json for the "me" login (told apart by the header file), or a GraphQL auth error for
// "me" when $FIX/me-fails exists.
tool("curl", `
case "$*" in
  *issueUpdate*) if [ -e "$FIX/move-reply.json" ]; then cat "$FIX/move-reply.json"; else echo '{"data":{"issueUpdate":{"success":true}}}'; fi ;;
  *linear-me.header*) if [ -e "$FIX/me-fails" ]; then echo '{"errors":[{"message":"Authentication required"}]}'; else cat "$FIX/me.json"; fi ;;
  *) cat "$FIX/linear.json" ;;
esac`);
const calls = () => {
  let text = "";
  try { text = readFileSync(CALLS, "utf8"); } catch {}
  return text.split("--\n").filter(Boolean).map((c) => c.trim().split("\n"));
};
const resetCalls = () => rmSync(CALLS, { force: true });

// --- fixtures ----------------------------------------------------------------------------
// Shaped like real `acli jira workitem search --json` output (acli 1.3.40): no fields.project,
// and Acme's status names ("Issue created", "In review", "Canceled" under done).
const jiraIssue = (key, summary, status, category) =>
  ({ expand: "", id: "1", self: "https://x/rest/api/3/issue/1", key,
    fields: { summary, status: { name: status, statusCategory: { key: category } } } });
const JIRA = [
  jiraIssue("FOC-149", "Weekly CI digests", "Issue created", "new"),
  jiraIssue("FOC-150", "Retry flaky upload", "In review", "indeterminate"),
  jiraIssue("FOC-151", "Drop legacy export", "In Progress", "indeterminate"),
  jiraIssue("FOC-140", "Ship the board", "Done", "done"),
  jiraIssue("FOC-139", "Not needed", "Canceled", "done"),
];
writeFileSync(join(S, "jira.json"), JSON.stringify(JIRA));

const ENG_STATES = [
  { id: "s-backlog", name: "Backlog", type: "backlog", position: 0 },
  { id: "s-todo", name: "Todo", type: "unstarted", position: 1 },
  { id: "s-doing", name: "In Progress", type: "started", position: 2 },
  { id: "s-review", name: "In Review", type: "started", position: 3 },
  { id: "s-done", name: "Done", type: "completed", position: 4 },
  { id: "s-cancel", name: "Canceled", type: "canceled", position: 5 },
];
const linearIssue = (id, identifier, title, stateId, states = ENG_STATES) => {
  const s = states.find((x) => x.id === stateId);
  return { id, identifier, title, url: `https://linear.app/acme/issue/${identifier}`, state: { name: s.name, type: s.type },
    team: { key: identifier.split("-")[0], states: { nodes: states } } };
};
const LINEAR = { data: { viewer: { assignedIssues: { nodes: [
  linearIssue("u-12", "ENG-12", "Fix login redirect", "s-review"),
  linearIssue("u-13", "ENG-13", "Triage dashboards", "s-backlog"),
  linearIssue("u-14", "ENG-14", "Old idea", "s-cancel"),
] } } } };
writeFileSync(join(S, "linear.json"), JSON.stringify(LINEAR));
const ME_STATES = ENG_STATES.map((x) => ({ ...x, id: `me-${x.id}` }));
writeFileSync(join(S, "me.json"), JSON.stringify({ data: { viewer: { assignedIssues: { nodes: [
  linearIssue("u-3", "ME-3", "Personal chore", "me-s-todo", ME_STATES),
] } } } }));
// Two Linear logins: "team" (team ENG) and "me" (team ME), one Jira.
const HEADER = join(S, "linear-team.header"), ME_HEADER = join(S, "linear-me.header");
writeFileSync(HEADER, "Authorization: lin_api_SECRET\n");
writeFileSync(ME_HEADER, "Authorization: lin_api_MINE\n");
const CFG = {
  jira: { site: "acme.atlassian.net" },
  linear: { team: { headerFile: HEADER }, me: { headerFile: ME_HEADER } },
  projects: {
    "~/projects/acme/backend": { tracker: "jira", project: "FOC" },
    "~/projects/acme/widgets": { tracker: "linear", account: "team", team: "ENG" },
    "/abs/personal": { tracker: "linear", account: "me" },
  },
};

// --- runner ----------------------------------------------------------------------------
let failed = 0;
// Compares by value; object key order does not matter.
const canon = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort()) : x));
const eq = (what, got, want) => {
  if (canon(got) !== canon(want)) throw new Error(`${what}: got ${canon(got)}, want ${canon(want)}`);
};
async function test(name, f) {
  world.errors = [];
  resetCalls();
  for (const flag of ["acli-fails", "search-fails", "me-fails", "move-reply.json"]) rmSync(join(S, flag), { force: true });
  try {
    await f();
    if (world.errors.length) throw world.errors[0];
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n     ${e?.stack ?? e}`);
  }
}
const pick = (issues) => issues.map((i) => [i.key, i.column, i.status]);

// Reached from: the board's columns (Alt+I), every refresh.
await test("parseJira: keys, columns by status category, review by name, browse URLs", async () => {
  const issues = parseJira(JSON.stringify(JIRA), "acme.atlassian.net");
  eq("columns, canceled dropped", pick(issues), [
    ["FOC-149", "todo", "Issue created"], ["FOC-150", "review", "In review"], ["FOC-151", "doing", "In Progress"], ["FOC-140", "done", "Done"],
  ]);
  eq("first", { ...issues[0] }, {
    tracker: "jira", account: "jira", id: "FOC-149", key: "FOC-149", title: "Weekly CI digests", status: "Issue created", column: "todo",
    url: "https://acme.atlassian.net/browse/FOC-149", team: "FOC",
  });
  eq("empty", parseJira("[]", "acme.atlassian.net"), []);
});

// Reached from: the board's columns (Alt+I), every refresh.
await test("parseLinear: state types to columns, review by name, canceled dropped, errors thrown", async () => {
  const issues = parseLinear(JSON.stringify(LINEAR), "team");
  eq("columns", pick(issues), [["ENG-12", "review", "In Review"], ["ENG-13", "todo", "Backlog"]]);
  eq("ids and links", [issues[0].tracker, issues[0].account, issues[0].id, issues[0].team, issues[0].url], ["linear", "team", "u-12", "ENG", "https://linear.app/acme/issue/ENG-12"]);
  eq("team states kept for moves", issues[0].states.map((s) => s.id), ENG_STATES.map((s) => s.id));
  let err = null;
  try { parseLinear(JSON.stringify({ errors: [{ message: "Authentication required" }] }), "team"); } catch (e) { err = e.message; }
  eq("error", err, "Authentication required");
  eq("columnOf canceled", columnOf("linear", "Canceled", "canceled"), null);
  eq("review is a word, not part of one", ["Code Review", "Reviewing", "Preview", "Previewing"].map((s) => columnOf("linear", s, "started")),
    ["review", "review", "doing", "doing"]);
});

// Reached from: opening the board, when kanban.json parses but cannot be used.
await test("configProblem: entries the board cannot use are named, not crashed on", async () => {
  eq("good", configProblem(CFG), null);
  eq("null project", configProblem({ ...CFG, projects: { "~/x": null } }), 'projects["~/x"] needs a "tracker" of "jira" or "linear"');
  eq("null folder", configProblem({ ...CFG, folders: { team: null } }), 'folders["team"] needs a "tracker" of "jira" or "linear"');
  eq("null login", configProblem({ ...CFG, linear: { team: null } }), 'linear["team"] needs a "headerFile"');
  eq("login named jira", configProblem({ ...CFG, linear: { jira: { headerFile: HEADER } } }), 'a Linear login cannot be named "jira"');
  eq("prompt", configProblem({ ...CFG, prompt: 5 }), '"prompt" must be a string');
  eq("not an object", configProblem([]), "it must be a JSON object");
});

// Reached from: a card's PR and CI line, and its jump to the worktree.
await test("linkWork: a branch links by key, any case, never a longer number", async () => {
  const issues = parseJira(JSON.stringify(JIRA), "acme.atlassian.net");
  const pr = { number: 7, state: "OPEN", title: "Digests", url: "https://github.com/a/b/pull/7", ci: "pass", jobs: [] };
  const index = [
    { project: "esteira", machine: null, path: "/w/esteira/foc-149-weekly", branch: "foc-149-weekly-ci-digests", main: "/p/esteira", pr },
    { project: "esteira", machine: "box", path: "/w/esteira/feat", branch: "feature/FOC-149", main: "/p/esteira", pr: null },
    { project: "esteira", machine: null, path: "/w/esteira/foc-1490", branch: "FOC-1490-other", main: "/p/esteira", pr: null },
    { project: "esteira", machine: null, path: "/p/esteira", branch: null, main: "/p/esteira", pr: null },
  ];
  const cards = linkWork(issues, index);
  eq("FOC-149", cards[0].links, [
    { path: "/w/esteira/foc-149-weekly", machine: null, branch: "foc-149-weekly-ci-digests", pr },
    { path: "/w/esteira/feat", machine: "box", branch: "feature/FOC-149", pr: null },
  ]);
  eq("others have none", cards.slice(1).map((c) => c.links.length), [0, 0, 0]);
  eq("cards keep the issue", [cards[0].key, cards[0].column], ["FOC-149", "todo"]);
});

// Reached from: a card's Move menu, Jira issue.
await test("moveIssue Jira: transitions by status name, configured names win", async () => {
  const [, review] = parseJira(JSON.stringify(JIRA), "acme.atlassian.net");
  await moveIssue(review, "done", CFG);
  eq("default name", calls(), [["acli", "jira", "workitem", "transition", "--key", "FOC-150", "--status", "Done", "--yes"]]);
  resetCalls();
  await moveIssue(review, "review", { ...CFG, jira: { ...CFG.jira, statuses: { review: "In review" } } });
  eq("configured name", calls()[0].slice(-4), ["FOC-150", "--status", "In review", "--yes"]);
  writeFileSync(join(S, "acli-fails"), "");
  let err = null;
  try { await moveIssue(review, "done", CFG); } catch (e) { err = e.message; }
  rmSync(join(S, "acli-fails"));
  eq("failure says why", err, "not logged in, run: acli jira auth login");
});

// Reached from: a card's Move menu, Linear issue.
await test("moveIssue Linear: picks the team's state, sends it with the key file, never the key", async () => {
  const [eng12, eng13] = parseLinear(JSON.stringify(LINEAR), "team");
  await moveIssue(eng13, "review", CFG);
  const [call] = calls();
  eq("curl", call[0], "curl");
  const argv = call.join(" ");
  eq("header from its own login's file", [call.includes(`@${HEADER}`), call.includes(`@${ME_HEADER}`)], [true, false]);
  eq("key not in argv", argv.includes("lin_api_SECRET"), false);
  eq("mutation for the issue", [argv.includes("issueUpdate"), argv.includes("u-13"), argv.includes("s-review")], [true, true, true]);
  resetCalls();
  await moveIssue(eng12, "doing", CFG);
  eq("started, not review", calls()[0].join(" ").includes("s-doing"), true);

  const noReview = ENG_STATES.filter((s) => s.id !== "s-review");
  const [bare] = parseLinear(JSON.stringify({ data: { viewer: { assignedIssues: { nodes: [linearIssue("u-20", "OPS-20", "x", "s-todo", noReview)] } } } }), "team");
  let err = null;
  try { await moveIssue(bare, "review", CFG); } catch (e) { err = e.message; }
  eq("no review state", err, "No In review state in team OPS");

  const shuffled = [{ id: "s-ready", name: "Ready for dev", type: "unstarted", position: 7 }, ...ENG_STATES];
  const [eng30] = parseLinear(JSON.stringify({ data: { viewer: { assignedIssues: { nodes: [linearIssue("u-30", "ENG-30", "x", "s-doing", shuffled)] } } } }), "team");
  resetCalls();
  await moveIssue(eng30, "todo", CFG);
  eq("lowest position wins, not list order", [calls()[0].join(" ").includes("s-todo"), calls()[0].join(" ").includes("s-ready")], [true, false]);
});

// Reached from: a card's Move, when Linear refuses the write.
await test("moveIssue Linear: a refused or failed write rejects with Linear's reason", async () => {
  const [eng12] = parseLinear(JSON.stringify(LINEAR), "team");
  const reject = async () => { try { await moveIssue(eng12, "done", CFG); return null; } catch (e) { return e.message; } };
  writeFileSync(join(S, "move-reply.json"), JSON.stringify({ errors: [{ message: "Entity not found" }] }));
  eq("GraphQL error", await reject(), "Entity not found");
  writeFileSync(join(S, "move-reply.json"), JSON.stringify({ data: { issueUpdate: { success: false } } }));
  eq("success: false", await reject(), "Linear did not move ENG-12");
  rmSync(join(S, "move-reply.json"));
  eq("no such login", await (async () => { try { await moveIssue({ ...eng12, account: "gone" }, "done", CFG); } catch (e) { return e.message; } })(),
    'No Linear login "gone" in kanban.json');
});

// Reached from: opening the board (Alt+I) and its refresh.
await test("fetchIssues: one tracker failing leaves the other on the board", async () => {
  let r = await fetchIssues(CFG);
  eq("every login", r.issues.map((i) => [i.key, i.account]).sort(), [
    ["ENG-12", "team"], ["ENG-13", "team"], ["FOC-140", "jira"], ["FOC-149", "jira"], ["FOC-150", "jira"], ["FOC-151", "jira"], ["ME-3", "me"],
  ]);
  eq("no errors", [r.errors, r.failed], [[], []]);
  eq("each Linear login asked once", calls().filter((c) => c[0] === "curl").length, 2);
  eq("acli asked for my issues as JSON", calls().find((c) => c[0] === "acli").slice(1, 4), ["jira", "workitem", "search"]);

  writeFileSync(join(S, "acli-fails"), "");
  resetCalls();
  r = await fetchIssues(CFG);
  rmSync(join(S, "acli-fails"));
  eq("linear still shows", r.issues.map((i) => i.key).sort(), ["ENG-12", "ENG-13", "ME-3"]);
  eq("jira error", r.errors, ["Jira: not logged in, run: acli jira auth login"]);
  eq("jira failed", r.failed, ["jira"]);

  writeFileSync(join(S, "me-fails"), "");
  r = await fetchIssues(CFG);
  rmSync(join(S, "me-fails"));
  eq("one Linear login failing", r.errors, ["Linear (me): Authentication required"]);
  eq("me failed", r.failed, ["me"]);
  eq("the rest still show", r.issues.some((i) => i.key === "ENG-12") && r.issues.some((i) => i.key === "FOC-149"), true);

  resetCalls();
  r = await fetchIssues({ linear: { team: CFG.linear.team } });
  eq("unconfigured tracker is not asked", calls().map((c) => c[0]), ["curl"]);
  eq("and is no error", r.errors, []);
});

// Reached from: a card's project label, and Start work's folder.
await test("projectFor: each issue to the project whose tracker login and team match", async () => {
  const [focus] = parseJira(JSON.stringify(JIRA), "acme.atlassian.net");
  const [eng12] = parseLinear(JSON.stringify(LINEAR), "team");
  const me3 = parseLinear(readFileSync(join(S, "me.json"), "utf8"), "me")[0];
  eq("jira by project key", projectFor(focus, CFG, HOME), `${HOME}/projects/acme/backend`);
  eq("linear by login and team", projectFor(eng12, CFG, HOME), `${HOME}/projects/acme/widgets`);
  eq("linear login with no team filter", projectFor(me3, CFG, HOME), "/abs/personal");
  eq("same team, other login", projectFor({ ...eng12, account: "me", team: "ENG" }, { projects: { "/x": { tracker: "linear", account: "team", team: "ENG" } } }, HOME), null);
  eq("unmapped jira project", projectFor({ ...focus, team: "OPS" }, CFG, HOME), null);
  eq("config not read yet (cached cards draw first)", projectFor(focus, undefined, HOME), null);
});

// Reached from: opening the board, which reads kanban.json, "projects.folders" and "projects.known".
await test("withFolders: a folder's tracker covers its projects, by hand or by path; explicit entries win", async () => {
  const folders = {
    folders: [{ id: "f1", name: "work", path: null }, { id: "f2", name: "TEAM", path: "/p/acme" }, { id: "f3", name: "personal", path: null }],
    of: { "|/p/acme/backend": "f1", "|/p/acme/frontend": "f1", "|/p/acme/moved-out": null, "|/p/mine": "f3" },
  };
  const known = {
    "|/p/acme/backend": { on: null, main: "/p/acme/backend", name: "backend" },
    "|/p/acme/frontend": { on: null, main: "/p/acme/frontend", name: "frontend" },
    "|/p/acme/widgets": { on: null, main: "/p/acme/widgets", name: "widgets" },
    "|/p/acme/moved-out": { on: null, main: "/p/acme/moved-out", name: "moved-out" },
    "box|/p/acme/remote": { on: "box", main: "/p/acme/remote", name: "remote" },
    "|/p/mine": { on: null, main: "/p/mine", name: "mine" },
  };
  const cfg = {
    folders: { work: { tracker: "jira" }, team: { tracker: "linear", account: "team" } },
    projects: { "/p/acme/frontend": { tracker: "linear", account: "me" } },
  };
  const out = withFolders(cfg, folders, known);
  eq("projects", Object.entries(out.projects), [
    ["/p/acme/frontend", { tracker: "linear", account: "me" }],
    ["/p/acme/backend", { tracker: "jira" }],
    ["/p/acme/widgets", { tracker: "linear", account: "team" }],
  ]);
  eq("cfg untouched", Object.keys(cfg.projects), ["/p/acme/frontend"]);
  eq("no folders: same projects", withFolders({ projects: { "/x": { tracker: "jira" } } }, folders, known).projects, { "/x": { tracker: "jira" } });
});

// Reached from: a card's colored edge and folder name.
await test("folderFor: a project's folder, by hand or by path, for its color", async () => {
  const folders = {
    folders: [{ id: "f1", name: "work", path: null, color: "ansi4" }, { id: "f2", name: "team", path: "/p/acme" }],
    of: { "|/p/acme/backend": "f1", "|/p/acme/out": null },
  };
  eq("by hand", folderFor("/p/acme/backend", folders)?.color, "ansi4");
  eq("by path", folderFor("/p/acme/widgets", folders)?.name, "team");
  eq("taken out by hand", folderFor("/p/acme/out", folders), null);
  eq("none", folderFor("/elsewhere", folders), null);
  eq("no folders yet", folderFor("/p/acme/backend", undefined), null);
});

// Reached from: the board's cache, when a refresh has a login failing.
await test("keepCached: a failed login keeps its cached cards, the rest come fresh", async () => {
  const cached = [...parseJira(JSON.stringify(JIRA), "acme.atlassian.net"), ...parseLinear(JSON.stringify(LINEAR), "team")];
  const freshEv = parseLinear(JSON.stringify(LINEAR), "team").slice(0, 1);
  const kept = keepCached({ issues: freshEv, errors: ["Jira: down"], failed: ["jira"] }, cached);
  eq("fresh team, cached jira", kept.map((i) => [i.key, i.account]), [
    ["ENG-12", "team"], ["FOC-149", "jira"], ["FOC-150", "jira"], ["FOC-151", "jira"], ["FOC-140", "jira"],
  ]);
  eq("nothing failed: only fresh", keepCached({ issues: freshEv, errors: [], failed: [] }, cached).map((i) => i.key), ["ENG-12"]);
  eq("no cache", keepCached({ issues: freshEv, errors: ["x"], failed: ["jira"] }, null).map((i) => i.key), ["ENG-12"]);
});

// Reached from: the source chips in the board's header (the filter).
await test("sourcesOf: one chip per login, in config order, even with no issues", async () => {
  eq("all", sourcesOf(CFG), [
    { account: "jira", label: "Jira" }, { account: "team", label: "Linear · team" }, { account: "me", label: "Linear · me" },
  ]);
  eq("linear only", sourcesOf({ linear: { team: CFG.linear.team } }), [{ account: "team", label: "Linear · team" }]);
  eq("nothing configured", sourcesOf({}), []);
  eq("config not read yet", sourcesOf(undefined), []);
});

// Reached from: a card's Start work button.
await test("startWork: opens the Create worktree dialog with branch, prompt and the team's repo", async () => {
  const [focus] = parseJira(JSON.stringify(JIRA), "acme.atlassian.net");
  eq("branch", branchFor(focus), "foc-149-weekly-ci-digests");
  eq("long titles", branchFor({ ...focus, title: "A very long title that keeps going well past the limit of a branch" }).length <= 48, true);
  eq("prompt", promptFor(focus), "FOC-149: Weekly CI digests\nhttps://acme.atlassian.net/browse/FOC-149");

  world.opened = [];
  startWork(focus, CFG);
  eq("dialog", { mod: world.opened[0].mod, props: world.opened[0].props }, {
    mod: "agent-worktree",
    props: { text: "foc-149-weekly-ci-digests", prompt: promptFor(focus), folder: `${HOME}/projects/acme/backend` },
  });
  startWork(focus, { ...CFG, projects: {} });
  eq("no project: no folder", "folder" in world.opened[1].props, false);
});

// Reached from: a card's Start work button, with "prompt" set in kanban.json.
await test("startWork: the first prompt follows kanban.json's template", async () => {
  const [focus] = parseJira(JSON.stringify(JIRA), "acme.atlassian.net");
  eq("placeholders", promptFor(focus, "Work on {key} ({status}): {title}\nSee {url}"),
    "Work on FOC-149 (Issue created): Weekly CI digests\nSee https://acme.atlassian.net/browse/FOC-149");
  eq("unknown placeholders stay", promptFor(focus, "{key} {nope}"), "FOC-149 {nope}");

  world.opened = [];
  startWork(focus, { ...CFG, prompt: "/plan {key}: {title}" });
  eq("dialog prompt", world.opened[0].props.prompt, "/plan FOC-149: Weekly CI digests");
});

// --- the board view (main.js) ------------------------------------------------------------
const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
const { default: Kanban } = await import("../main.js");
const { cx, settle } = await import(stubsUrl);
writeFileSync(join(world.appHome, "kanban.json"), JSON.stringify({ jira: CFG.jira, prompt: "/plan {key}" }));
world.shared = {};
const searches = () => calls().filter((c) => c[0] === "acli" && c.includes("search")).length;

// Reached from: Start work on a cached card, clicked as the board opens.
await test("board: Start work before kanban.json is read waits, then uses its prompt", async () => {
  const [focus] = parseJira(JSON.stringify(JIRA), "acme.atlassian.net");
  store.set("cache", JSON.stringify({ at: Date.now(), issues: [focus] }));
  world.props = { overlay: "ov" }; world.opened = []; world.closed = [];
  const v = new Kanban();
  v.init(world.props, cx);
  v.start({ ...focus, links: [] }, cx);
  await settle();
  eq("dialog once, with the configured prompt", world.opened.map((o) => o.props.prompt), ["/plan FOC-149"]);
  eq("board closed", world.closed, ["ov"]);
});

// Reached from: a move (or r) while the 60 s poll is fetching.
await test("board: a refresh asked for during a fetch runs after it", async () => {
  const v = new Kanban();
  v.init({ overlay: "ov" }, cx);
  v.refresh(cx);
  await settle();
  eq("two searches", searches(), 2);
});

// Reached from: Move on a card, while Jira's search is timing out.
await test("board: a move the tracker took shows in its new column, even if the next fetch fails", async () => {
  const [focus] = parseJira(JSON.stringify(JIRA), "acme.atlassian.net");
  store.set("cache", JSON.stringify({ fetched: { jira: 1000 }, issues: [focus] }));
  writeFileSync(join(S, "search-fails"), "");
  const v = new Kanban();
  v.init({ overlay: "ov" }, cx);
  await settle();
  eq("failed fetch keeps the cached card and its time", [v.issues.map((i) => [i.key, i.column]), v.fetched.jira], [[["FOC-149", "todo"]], 1000]);
  v.move({ ...focus, links: [] }, "doing", cx);
  await settle();
  rmSync(join(S, "search-fails"));
  eq("moved, with the status Jira was sent", v.issues.map((i) => [i.key, i.column, i.status]), [["FOC-149", "doing", "In Progress"]]);
});

// Reached from: Move on one of two cards with the same key in two Linear workspaces.
await test("board: cards are told apart by login, not only by key", async () => {
  const [eng12] = parseLinear(JSON.stringify(LINEAR), "team");
  const twin = { ...eng12, account: "me" };
  store.set("cache", JSON.stringify({ at: 1000, issues: [eng12, twin] }));
  const v = new Kanban();
  v.init({ overlay: "ov" }, cx);
  v.move({ ...eng12, links: [] }, "done", cx);
  eq("only that card is moving", [v.isMoving(eng12), v.isMoving(twin)], [true, false]);
  await settle();
});

// Reached from: the setup screen, after fixing kanban.json by deleting it.
await test("board: a deleted kanban.json clears the old parse error", async () => {
  const path = join(world.appHome, "kanban.json"), good = readFileSync(path, "utf8");
  writeFileSync(path, "{ nope");
  const v = new Kanban();
  v.init({ overlay: "ov" }, cx);
  await settle();
  eq("error shown", v.configError.startsWith("kanban.json:"), true);
  rmSync(path);
  v.refresh(cx);
  await settle();
  writeFileSync(path, good);
  eq("cleared", v.configError, "");
});

// Reached from: Alt+I with a damaged "hidden" filter, and Start work with a bad prompt.
await test("board: damaged state and config are reported, not swallowed", async () => {
  store.set("hidden", "{ nope");
  const v = new Kanban();
  v.init({ overlay: "ov" }, cx);
  await settle();
  eq("opens with every source shown", v.hidden.size, 0);
  store.delete("hidden");

  const path = join(world.appHome, "kanban.json"), good = readFileSync(path, "utf8");
  writeFileSync(path, JSON.stringify({ jira: CFG.jira, prompt: 5 }));
  world.notes = []; world.opened = []; world.closed = [];
  const w = new Kanban();
  w.init({ overlay: "ov" }, cx);
  const [focus] = parseJira(JSON.stringify(JIRA), "acme.atlassian.net");
  w.start({ ...focus, links: [] }, cx);
  await settle();
  writeFileSync(path, good);
  eq("no dialog, board left open", [world.opened.length, world.closed.length], [0, 0]);
  eq("told why", w.configError, 'kanban.json: "prompt" must be a string');
});

// --- the board as drawn ------------------------------------------------------------------
const { texts, byId, callsOf } = await import(stubsUrl);
const BOARD = {
  jira: CFG.jira, linear: { team: CFG.linear.team },
  projects: { "~/projects/acme/backend": { tracker: "jira", project: "FOC" } },
};
async function board(cfg, cache) {
  writeFileSync(join(world.appHome, "kanban.json"), JSON.stringify(cfg));
  store.delete("hidden");
  if (cache) store.set("cache", JSON.stringify(cache)); else store.delete("cache");
  const v = new Kanban();
  v.init({ overlay: "ov" }, cx);
  await settle();
  return v;
}
const header = (v) => texts(v.render()).find((s) => s.includes("issues")) ?? "";

// Reached from: Alt+I, then the chips in the header.
await test("board: chips show and hide a source's cards, and the count says so", async () => {
  const v = await board(BOARD);
  const ids = () => callsOf(v.render(), "id").filter((id) => id.startsWith("c-"));
  eq("all cards", ids().length, 6);
  eq("chips", ["src-jira", "src-team"].map((id) => texts(byId(v.render(), id))), [["Jira", "4"], ["Linear · team", "2"]]);
  v.toggleSource("team", cx);
  eq("team hidden", ids().every((id) => id.startsWith("c-jira:")), true);
  eq("count", header(v).startsWith("4 of 6 issues"), true);
  eq("kept", store.get("hidden"), '["team"]');
});

// Reached from: Alt+I, with the project's folder colored in the Projects tree.
await test("board: a card takes its folder's color and names folder and repo", async () => {
  world.shared["projects.folders"] = { folders: [{ id: "f1", name: "work", path: join(HOME, "projects/acme"), color: "ansi3" }], of: {} };
  const v = await board(BOARD);
  const card = byId(v.render(), "c-jira:FOC-149");
  eq("folder › repo", texts(card).includes("work › backend"), true);
  eq("key in the folder color", texts(byId(card, "k-jira:FOC-149")).concat(callsOf(byId(card, "k-jira:FOC-149"), "text_color")), ["FOC-149", "ansi3"]);
  eq("Linear card, no folder: theme colors", callsOf(byId(v.render(), "k-team:ENG-12"), "text_color"), ["accent"]);
  world.shared["projects.folders"] = undefined;
});

// Reached from: the header, when one login is failing and the others are not.
await test("board: the update time is the oldest source's, so a failing login shows its age", async () => {
  const old = Date.now() - 3 * 3600_000;
  writeFileSync(join(S, "search-fails"), "");
  const v = await board(BOARD, { fetched: { jira: old, team: old }, issues: [] });
  rmSync(join(S, "search-fails"));
  eq("team fresh, jira kept", [v.fetched.team > old, v.fetched.jira], [true, old]);
  eq("header", header(v).includes("updated 3h ago"), true);
});

// Reached from: Alt+I with a kanban.json that parses but has a null entry.
await test("board: an unusable kanban.json shows the setup screen with the problem", async () => {
  const v = await board({ ...BOARD, projects: { "~/x": null } });
  eq("problem shown", texts(v.render()).includes('kanban.json: projects["~/x"] needs a "tracker" of "jira" or "linear"'), true);
  writeFileSync(join(world.appHome, "kanban.json"), JSON.stringify({ jira: CFG.jira, prompt: "/plan {key}" }));
});

console.log(`\n${failed ? `${failed} failed` : "all passed"} (scratch: ${S}${process.env.KEEP ? ", kept" : ", removed"})`);
if (!process.env.KEEP) rmSync(S, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
