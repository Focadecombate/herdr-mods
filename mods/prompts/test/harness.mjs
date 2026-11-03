// Runs the prompts mod under Node with stubbed herdr: defaults, the bad-file message, the
// filter, sending to the focused agent, and no agent focused. Nothing reaches a real agent.
//
//   node mods/prompts/test/harness.mjs
import { register } from "node:module";
import { mkdtempSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const stubsUrl = new URL("./stubs.mjs", import.meta.url).href;
register(`data:text/javascript,${encodeURIComponent(`
  export async function resolve(spec, ctx, next) {
    return ["herdr", "gpui-kit", "gpui-base"].includes(spec) ? { url: ${JSON.stringify(stubsUrl)}, shortCircuit: true } : next(spec, ctx);
  }`)}`);
const { world, cx, settle } = await import(stubsUrl);
// Every string under an element; the Input stub is not a recording element, so it is skipped.
const texts = (x) => (typeof x === "string" ? [x] : Array.isArray(x?.node?.children) ? x.node.children.flatMap(texts) : []);
const { default: Prompts } = await import("../main.js");

const APP = realpathSync(mkdtempSync(join(tmpdir(), "prompts-")));
world.appHome = APP;
const file = join(APP, "prompts.json");

// Opens the palette as the app would: init, then the file load settles.
async function open({ focused, json }) {
  rmSync(file, { force: true });
  if (json !== undefined) writeFileSync(file, json);
  world.focused = focused;
  world.hcCalls.length = 0;
  world.notes.length = 0;
  world.closed.length = 0;
  world.props = { overlay: "ov1" };
  const v = new Prompts();
  v.init({}, cx);
  await settle();
  return v;
}
const shown = (v) => texts(v.render());
const AGENT = { space: "s1", tab: "tb1", pane: null, terminal: "t3", shown: null, agent: "m1/t7", cwd: "/x" };

let failed = 0;
const test = async (name, f) => {
  try { await f(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n${e.stack}`); }
};

await test("missing file shows the four defaults and where the file lives", async () => {
  const v = await open({ focused: AGENT });
  const t = shown(v);
  for (const p of ["/code-review", "/verify", "/pr-comments", "/simplify"]) assert.ok(t.includes(p), p);
  assert.ok(t.includes(`Edit ${file}`));
  assert.equal(v.problem, null);
});

await test("bad JSON and a wrong shape each give one line plus the defaults", async () => {
  for (const json of ["{nope", '{"name":"a"}', '[{"name":"a"}]', '[{"name":1,"text":"x"}]']) {
    const v = await open({ focused: AGENT, json });
    const t = shown(v);
    assert.ok(v.problem?.startsWith(file), json);
    assert.ok(t.includes(v.problem), json);
    assert.ok(t.includes("/verify"), json);
  }
});

await test("a good file replaces the defaults", async () => {
  const v = await open({ focused: AGENT, json: JSON.stringify([{ name: "tests", text: "Run the tests." }]) });
  const t = shown(v);
  assert.ok(t.includes("tests") && !t.includes("/verify"));
});

await test("typing filters by name and by text, case-insensitively", async () => {
  const v = await open({ focused: AGENT, json: JSON.stringify([
    { name: "Review", text: "/code-review" }, { name: "tests", text: "Run the SUITE." }, { name: "plan", text: "think" }]) });
  v.input.type("review", cx);
  assert.deepEqual(v.rows().map((p) => p.name), ["Review"]);
  v.input.type("suite", cx);
  assert.deepEqual(v.rows().map((p) => p.name), ["tests"]);
  v.input.type("zzz", cx);
  assert.ok(shown(v).includes("Nothing matches."));
  v.input.type("", cx);
  assert.equal(v.rows().length, 3);
});

await test("Enter sends the picked prompt to the focused agent, then closes", async () => {
  const v = await open({ focused: AGENT });
  v.input.type("verify", cx);
  v.input.submit(cx);
  await settle();
  assert.deepEqual(world.hcCalls, [["send", "m1/t7", "--", "/verify"]]);
  assert.deepEqual(world.closed, ["ov1"]);
  assert.equal(world.notes.length, 0);
});

await test("Down moves the pick", async () => {
  const v = await open({ focused: AGENT });
  v.move(1);
  v.input.submit(cx);
  assert.deepEqual(world.hcCalls, [["send", "m1/t7", "--", "/verify"]]);
});

await test("a terminal without an agent gets nothing, and the palette says so", async () => {
  const v = await open({ focused: { ...AGENT, agent: null } });
  assert.ok(shown(v).some((s) => s.includes("No agent is focused")));
  v.input.submit(cx);
  await settle();
  assert.deepEqual(world.hcCalls, []);
});

await test("Enter before prompts.json is read sends nothing; a second Enter sends nothing more", async () => {
  rmSync(file, { force: true });
  world.focused = AGENT;
  world.hcCalls.length = 0;
  world.props = { overlay: "ov1" };
  const v = new Prompts();
  v.init({}, cx);
  v.input.submit(cx);
  await settle();
  assert.deepEqual(world.hcCalls, []);
  v.input.submit(cx);
  v.input.submit(cx);
  await settle();
  assert.equal(world.hcCalls.length, 1);
});

await test("a refused send warns with stderr", async () => {
  const v = await open({ focused: AGENT });
  world.hcReply = { code: 1, stdout: "", stderr: "t7 is blocked\n" };
  v.input.submit(cx);
  await settle();
  world.hcReply = { code: 0, stdout: "", stderr: "" };
  assert.equal(world.notes.length, 1);
  assert.equal(world.notes[0].level, "warning");
  assert.equal(world.notes[0].body, "t7 is blocked");
});

await test("a refused send with an empty stderr warns with stdout", async () => {
  const v = await open({ focused: AGENT });
  world.hcReply = { code: 1, stdout: '{"error":"no such terminal"}\n', stderr: "" };
  v.input.submit(cx);
  await settle();
  world.hcReply = { code: 0, stdout: "", stderr: "" };
  assert.equal(world.notes[0].body, '{"error":"no such terminal"}');
});

await test("no agent focused: says so and sends nothing", async () => {
  for (const focused of [null, { ...AGENT, agent: null, terminal: null }]) {
    const v = await open({ focused });
    assert.ok(shown(v).some((s) => s.includes("No agent is focused")));
    v.input.submit(cx);
    await settle();
    assert.deepEqual(world.hcCalls, []);
    assert.deepEqual(world.closed, []);
  }
});

rmSync(APP, { recursive: true, force: true });
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
