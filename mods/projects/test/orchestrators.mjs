// node mods/projects/test/orchestrators.mjs : which agents the Orchestrators section shows.
import { register } from "node:module";
import assert from "node:assert/strict";

const stubs = `data:text/javascript,${encodeURIComponent("export const spaces = () => [], agents = () => [], panes = () => [], shared = () => null, setShared = () => {};")}`;
register(`data:text/javascript,${encodeURIComponent(`export async function resolve(s, c, n) { return s === "herdr" ? { url: ${JSON.stringify(stubs)}, shortCircuit: true } : n(s, c); }`)}`);
const { orchestrators } = await import("../model.js");

const term = (address, o = {}) => ({ address, state: "live", status: "idle", parent: null, name: null, labels: {}, ...o });
const sp = [{ id: "s1", name: "Acme orchestrator" }, { id: "s2", name: "ACME-1270" }];
const ags = [
  { address: "t2d", space: "s1", status: "idle", title: "Herdr workers", tab: "tb1" },
  { address: "t2g", space: "s1", status: "working", title: "rebase" },
  { address: "t26", space: "s2", status: "idle" },
];

const one = orchestrators([term("t2d"), term("t2g", { parent: "t2d", name: "rebase-conflicts" }), term("t26")], ags, sp, new Set());
assert.deepEqual(one.list.map((o) => o.address), ["t2d"], "an agent that started a worker is a lead; a lone agent is not");
assert.equal(one.list[0].name, "Acme orchestrator", "a lead is named after its space");
assert.equal(one.list[0].space, "s1");
assert.equal(one.list[0].tab, "tb1", "a lead in a pane carries its tab, so a click focuses it");
assert.deepEqual(one.list[0].children.map((c) => [c.address, c.name, c.status]), [["t2g", "rebase-conflicts", "working"]], "workers by hc name, status from agents()");
assert.equal(one.list[0].status, "working", "a lead shows the most urgent status of itself and its workers");
assert.deepEqual([...one.seen], ["t2d"]);

const later = orchestrators([term("t2d"), term("t26")], ags, sp, one.seen);
assert.deepEqual(later.list.map((o) => [o.address, o.children.length]), [["t2d", 0]], "a lead stays while it lives, after its workers are removed");
const gone = orchestrators([term("t26")], ags, sp, later.seen);
assert.deepEqual(gone.list, [], "a lead that ended is dropped");
assert.deepEqual([...gone.seen], [], "and forgotten");

const nested = orchestrators([term("a"), term("b", { parent: "a" }), term("c", { parent: "b" })], [], [], new Set());
assert.deepEqual(nested.list.map((o) => o.address), ["a"], "a worker that starts its own workers stays under its lead");
assert.deepEqual(nested.list[0].children.map((c) => c.address), ["b"]);

const headless = orchestrators([term("h"), term("h1", { parent: "h" })], [], [], new Set());
assert.equal(headless.list[0].tab, null, "a lead with no pane has no tab, so a click gives it one");

const finished = orchestrators([term("a"), term("b", { parent: "a", state: "exited" })], [], [], new Set());
assert.deepEqual(finished.list, [], "finished workers don't make a lead");

const rank = orchestrators([term("x"), term("x1", { parent: "x" }), term("y"), term("y1", { parent: "y", status: "blocked" })], [], [], new Set());
assert.deepEqual(rank.list.map((o) => o.address), ["y", "x"], "leads with a blocked worker come first");
const adopted = orchestrators([term("L"), term("w1", { parent: "L" }), term("a", { labels: { lead: "L" } })], [], [], new Set());
assert.deepEqual(adopted.list[0].children.map((c) => c.address), ["w1", "a"], "an agent labeled lead=<lead> nests under it");
const orphan = orchestrators([term("a", { labels: { lead: "gone" } })], [], [], new Set());
assert.deepEqual(orphan.list, [], "a lead label pointing at a dead terminal is ignored");
console.log("orchestrators: ok");
