// Stand-ins for the app's modules ("herdr", "gpui-kit", "gpui-base") so main.js runs under
// Node. harness.mjs maps all three names to this file. `world` is what the app would know
// (spaces, shared state, props…) and what the mod did (runs, closed overlays, exec calls).
// exec runs real processes; a machine name other than null runs locally too, so a "remote"
// copy is just another folder.
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";

export const world = {
  spaces: [], panes: [], focused: null, props: {}, shared: {}, home: "", appHome: "", env: process.env,
  machines: [{ name: null, layout: "ready" }],
  agents: [{ name: "Claude", run: ["claude"], installed: true }],
  runs: [], closed: [], opened: [], notes: [], execs: [], errors: [],
};

// --- gpui-kit / gpui-base: elements accept any chain; hover styles and `when` run. ---
function el() {
  const self = new Proxy(function () {}, {
    get(_t, k) {
      if (k === "then") return undefined;
      if (k === "when") return (cond, f) => (cond ? f(self) : self);
      if (k === "hover") return (f) => (f(self), self);
      return () => self;
    },
  });
  return self;
}
export class View {}
export const div = el, svg = el, image = el, v_flex = el, h_flex = el;
export const Input = { new: el }, Textarea = { new: el };
class State {
  static new(opts) { return new State(opts); }
  constructor() { this.text = ""; this.handlers = {}; }
  on(event, f) { (this.handlers[event] ??= []).push(f); }
  value() { return this.text; }
  set_value(v) { this.text = v; }
  focus() {}
  // What typing does: set the text, then the change handlers run.
  type(v, cx) { this.text = v; for (const f of this.handlers.change ?? []) f({}, cx); }
  submit(cx) { for (const f of this.handlers.submit ?? []) f({}, cx); }
}
export const InputState = State, TextareaState = State;

// --- a cx whose spawned work and timers can be awaited (settle) ---
const tasks = new Set();
const track = (p) => {
  const t = p.catch((e) => world.errors.push(e));
  tasks.add(t);
  t.finally(() => tasks.delete(t));
  return t;
};
export const cx = {
  notify() {},
  focus_handle() { return { focus() {} }; },
  stop_propagation() {},
  spawn(f) { return track(Promise.resolve().then(() => f(cx))); },
  timer: {
    after(_ms, f) {
      let cancelled = false;
      track(new Promise((r) => setTimeout(r, 0)).then(() => { if (!cancelled) f(cx); }));
      return { cancel() { cancelled = true; } };
    },
    every() { return { cancel() {} }; },
  },
};
export async function settle() {
  while (tasks.size) await Promise.all([...tasks]);
}

// --- herdr ---
export function exec(command, args = [], { cwd, on } = {}) {
  world.execs.push({ command, args, cwd, on: on ?? null });
  const m = world.machines.find((x) => x.name === (on ?? null));
  if (!m || m.layout === "unavailable") return Promise.reject(new Error(`machine ${on} is unreachable`));
  return new Promise((resolve, reject) => {
    const p = spawn(command, args, { cwd: cwd ?? world.home, env: world.env });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("error", reject);
    p.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
export const spaces = () => world.spaces;
export const panes = () => world.panes;
export const focused = () => world.focused;
export const machines = () => world.machines;
export const props = () => world.props;
export const home = () => world.home;
export const appHome = () => world.appHome;
export const readTextFile = (path) => readFile(path, "utf8").catch(() => null);
export const knownAgents = async () => world.agents;
export const pickFolder = async () => world.pickFolder ?? null;
export const shared = (k) => world.shared[k];
export const setShared = (k, v) => { world.shared[k] = structuredClone(v); };
export const run = (command, args) => { world.runs.push({ command, args }); };
export const closeOverlay = (id) => { world.closed.push(id); };
export const openOverlay = (spec) => { world.opened.push(spec); return `ov${world.opened.length}`; };
export const notify = (n) => { world.notes.push(n); return "n"; };
export const writeTextFile = async (path, text, expected) => {
  if (expected !== null) throw new Error("stub: only creating");
  await writeFile(path, text, { flag: "wx" });
  return null;
};
export const theme = () => new Proxy({}, { get: () => "#808080" });
