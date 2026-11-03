// node mods/projects/test/alerts.mjs : the transition logic of alerts.js, without the app.
import { register } from "node:module";
import assert from "node:assert/strict";

const stubs = `data:text/javascript,${encodeURIComponent("export const exec = async () => {}; export const window = () => ({ active: false });")}`;
register(`data:text/javascript,${encodeURIComponent(`export async function resolve(s, c, n) { return s === "herdr" ? { url: ${JSON.stringify(stubs)}, shortCircuit: true } : n(s, c); }`)}`);
const { turnedBlocked } = await import("../alerts.js");

const ag = (address, status) => ({ address, status });
const first = turnedBlocked(null, [ag("a", "blocked"), ag("b", "working")]);
assert.deepEqual(first.fresh, [], "agents already blocked at the first tick stay quiet");
const t2 = turnedBlocked(first.next, [ag("a", "blocked"), ag("b", "blocked"), ag("c", "blocked")]);
assert.deepEqual(t2.fresh.map((a) => a.address), ["b", "c"], "a transition and a new blocked agent fire, a still-blocked one does not");
const t3 = turnedBlocked(t2.next, [ag("a", "idle"), ag("b", "blocked")]);
assert.deepEqual(t3.fresh, [], "leaving blocked or staying blocked does not fire");
assert.deepEqual(turnedBlocked(t3.next, [ag("a", "blocked")]).fresh.map((a) => a.address), ["a"], "blocked again fires again");
console.log("all passed");
