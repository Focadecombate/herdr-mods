// node mods/projects/test/alerts.mjs : the transition logic of alerts.js, without the app.
import { register } from "node:module";
import assert from "node:assert/strict";

const stubs = `data:text/javascript,${encodeURIComponent("export const exec = async (c, a) => { (globalThis.execs ??= []).push([c, a]); }; export const window = () => ({ active: false }); export const spaces = () => [], agents = () => [], panes = () => [], shared = () => null, setShared = () => {};")}`;
register(`data:text/javascript,${encodeURIComponent(`export async function resolve(s, c, n) { return s === "herdr" ? { url: ${JSON.stringify(stubs)}, shortCircuit: true } : n(s, c); }`)}`);
const { turnedBlocked, Alerts } = await import("../alerts.js");
const { reviewable, firstReview } = await import("../model.js");

const ag = (address, status) => ({ address, status });
const first = turnedBlocked(null, [ag("a", "blocked"), ag("b", "working")]);
assert.deepEqual(first.fresh, [], "agents already blocked at the first tick stay quiet");
const t2 = turnedBlocked(first.next, [ag("a", "blocked"), ag("b", "blocked"), ag("c", "blocked")]);
assert.deepEqual(t2.fresh.map((a) => a.address), ["b", "c"], "a transition and a new blocked agent fire, a still-blocked one does not");
const t3 = turnedBlocked(t2.next, [ag("a", "idle"), ag("b", "blocked")]);
assert.deepEqual(t3.fresh, [], "leaving blocked or staying blocked does not fire");
assert.deepEqual(turnedBlocked(t3.next, [ag("a", "blocked")]).fresh.map((a) => a.address), ["a"], "blocked again fires again");

const t4 = turnedBlocked(t3.next, [ag("b", "blocked")]);
assert.equal(t4.next.get("a"), "idle", "an agent absent this tick keeps its last status");
assert.deepEqual(turnedBlocked(t4.next, [ag("a", "idle"), ag("b", "blocked")]).fresh, [], "still blocked after a gap does not fire again");
const gone = turnedBlocked(turnedBlocked(null, [ag("a", "blocked")]).next, []);
assert.deepEqual(turnedBlocked(gone.next, [ag("a", "blocked")]).fresh, [], "vanishing for one tick and returning blocked does not fire");

const al = new Alerts();
al.tick([ag("a", "working")], []);
al.tick([{ address: "a", status: "blocked", title: "T" }], []);
assert.equal(globalThis.execs[0][1].indexOf("--"), 2, "-- comes before title and body");
assert.equal(globalThis.execs[0][1].length, 5);
const wt = (o) => ({ main: false, agents: [], ins: 0, del: 0, ahead: 0, pr: null, ...o });
const P = { other: false };
assert.equal(reviewable(P, wt({ ins: 3 })), true, "dirty tree");
assert.equal(reviewable(P, wt({ pr: { state: "OPEN" } })), true, "open PR with a clean tree and nothing ahead");
assert.equal(reviewable(P, wt({ pr: { state: "DRAFT" } })), true, "draft PR");
assert.equal(reviewable(P, wt({ ins: 3, pr: { state: "MERGED" } })), false, "merged PR: Clean up is the action");
assert.equal(reviewable(P, wt({ ahead: 2, pr: { state: "CLOSED" } })), false, "closed PR");
assert.equal(reviewable(P, wt({})), false, "nothing to review");
assert.equal(reviewable(P, wt({ ins: 1, agents: [{ status: "working" }] })), false, "a busy agent");
assert.equal(reviewable(P, wt({ ins: 1, main: true })), false, "main checkout");
assert.equal(reviewable({ other: true }, wt({ ins: 1 })), false, "Other group");
assert.equal(firstReview("/w/a", 1000), true);
assert.equal(firstReview("/w/a", 3000), false, "a second click within 5 s");
assert.equal(firstReview("/w/b", 3000), true, "another path");
assert.equal(firstReview("/w/a", 6001), true, "after 5 s");
console.log("all passed");
