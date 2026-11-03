// agent-worktree's herdr stub, plus `hc` and an `exec` that answers like herdr-app and hc
// without a window. `fake` is the terminals the "app" holds: { address, labels }.
import { world } from "../../agent-worktree/test/stubs.mjs";
export * from "../../agent-worktree/test/stubs.mjs";

export const fake = { terminals: [], next: 20, delay: 0, fail: false, calls: [], execReply: null, labelReply: null };

export async function hc(args) {
  fake.calls.push(["hc", ...args]);
  if (args[0] === "ls") {
    const want = Object.fromEntries(args.filter((_a, i) => args[i - 1] === "--label").map((a) => a.split("=")));
    const terminals = fake.terminals.filter((t) => Object.entries(want).every(([k, v]) => t.labels[k] === v));
    return { code: 0, stdout: JSON.stringify({ terminals }), stderr: "" };
  }
  if (args[0] === "label") {
    if (fake.labelReply) return fake.labelReply;
    const t = fake.terminals.find((x) => x.address === args[1]);
    const [k, v] = args[2].split("=");
    t.labels[k] = v;
    return { code: 0, stdout: "{}", stderr: "" };
  }
  if (args[0] === "kill") {
    fake.terminals = fake.terminals.filter((x) => x.address !== args[1]);
    return { code: 0, stdout: "{}", stderr: "" };
  }
  throw new Error(`stub: hc ${args.join(" ")}`);
}

export async function exec(command, args) {
  fake.calls.push(["exec", command, ...args]);
  if (command !== "herdr-app" || args[1] !== "pane.split") throw new Error(`stub: ${command}`);
  await new Promise((r) => setTimeout(r, fake.delay));
  if (fake.execReply) return fake.execReply;
  if (fake.fail) throw new Error("herdr-app is not running");
  const address = `t${fake.next++}`;
  fake.terminals.push({ address, labels: {} });
  world.panes.push({ pane: `p${address}`, terminal: address, tab: world.focused.tab });
  return { code: 0, stdout: JSON.stringify({ pane: `p${address}`, terminal: address }), stderr: "" };
}
