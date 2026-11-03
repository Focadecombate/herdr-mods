// Runs the nvim mod's toggle under Node with a stubbed herdr: the three states (no nvim,
// nvim with a pane, nvim parked), the double press, and the cases that must do nothing.
//
//   node mods/nvim/test/harness.mjs
import { register } from "node:module";
import assert from "node:assert/strict";

const stubUrl = new URL("./herdr-stub.mjs", import.meta.url).href;
const uiUrl = new URL("../../agent-worktree/test/stubs.mjs", import.meta.url).href;
register(`data:text/javascript,${encodeURIComponent(`
  export async function resolve(spec, ctx, next) {
    if (spec === "herdr") return { url: ${JSON.stringify(stubUrl)}, shortCircuit: true };
    if (["gpui-kit", "gpui-base"].includes(spec)) return { url: ${JSON.stringify(uiUrl)}, shortCircuit: true };
    return next(spec, ctx);
  }`)}`);
const { world, cx, settle } = await import(uiUrl);
const { fake } = await import(stubUrl);
const { default: Nvim } = await import("../main.js");

const TAB = "tab1";
function reset() {
  Object.assign(fake, { terminals: [], calls: [], delay: 0, fail: false, next: 20 });
  Object.assign(world, { runs: [], closed: [], notes: [], panes: [], errors: [] });
  world.focused = { space: "s1", tab: TAB, pane: "p1", terminal: "t1", shown: null, agent: null, cwd: "/work/repo" };
}
// One Alt+E opens the popup, which toggles and closes itself.
async function press(n = 1) {
  for (let i = 0; i < n; i++) {
    world.props = { overlay: `ov${i}` };
    new Nvim().init(world.props, cx);
  }
  await settle();
  assert.deepEqual(world.errors, []);
}
const starts = () => fake.calls.filter((c) => c[0] === "exec");
let passed = 0;
const test = async (name, f) => { reset(); await f(); passed++; console.log(`ok  ${name}`); };

await test("no nvim for the tab: starts one right of the focused pane in its folder, labeled", async () => {
  await press();
  assert.equal(starts().length, 1);
  assert.deepEqual(JSON.parse(starts()[0][4]), { argv: ["nvim", "."], folder: "/work/repo", place: "right" });
  assert.equal(fake.terminals[0].labels["herdr-mods.nvim"], TAB);
  assert.deepEqual(world.closed, ["ov0"]);
});

await test("nvim with a pane: parks it", async () => {
  await press();
  await press();
  assert.deepEqual(world.runs, [{ command: "terminal.park", args: { terminal: "t20" } }]);
  assert.equal(starts().length, 1);
});

await test("nvim without a pane: keeps it right and focuses it", async () => {
  await press();
  world.panes = [];
  await press();
  assert.deepEqual(world.runs, [
    { command: "terminal.keep", args: { terminal: "t20", place: "right" } },
    { command: "pane.focus", args: { terminal: "t20" } },
  ]);
  assert.equal(starts().length, 1);
});

await test("double press while starting: one nvim, both popups close", async () => {
  fake.delay = 30;
  await press(2);
  assert.equal(starts().length, 1);
  assert.equal(fake.terminals.length, 1);
  assert.deepEqual(world.closed.sort(), ["ov0", "ov1"]);
});

await test("another tab's nvim is not this tab's", async () => {
  await press();
  world.focused = { ...world.focused, tab: "tab2", cwd: "/other" };
  await press();
  assert.equal(starts().length, 2);
  assert.deepEqual(world.runs, []);
});

await test("a mod pane (no terminal or folder) does nothing", async () => {
  world.focused = { ...world.focused, terminal: null, cwd: null };
  await press();
  assert.equal(starts().length, 0);
  assert.deepEqual(world.closed, ["ov0"]);
});

await test("a failed start is reported and the next press can try again", async () => {
  fake.fail = true;
  await press();
  assert.equal(world.notes.length, 1);
  fake.fail = false;
  await press();
  assert.equal(fake.terminals.length, 1);
});

console.log(`${passed} passed`);
