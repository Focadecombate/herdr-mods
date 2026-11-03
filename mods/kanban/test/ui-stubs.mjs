// agent-worktree's stubs, with elements that keep what render() built: each element records
// its method calls and children, so a test can find a card by id and read its text and
// colors. theme() answers each color's own name (t.ansi3 is "ansi3").
export * from "../../agent-worktree/test/stubs.mjs";

function el() {
  const node = { calls: [], children: [] };
  const self = new Proxy(function () {}, {
    get(_t, k) {
      if (k === "node") return node;
      if (k === "then") return undefined;
      if (k === "when") return (cond, f) => (cond ? f(self) : self);
      if (k === "hover") return () => self;
      if (k === "child") return (c) => { if (c != null && c !== false) node.children.push(c); return self; };
      if (k === "children") return (cs) => { for (const c of cs ?? []) if (c != null && c !== false) node.children.push(c); return self; };
      return (...args) => { node.calls.push([k, ...args]); return self; };
    },
  });
  return self;
}
export const div = el, svg = el, image = el, v_flex = el, h_flex = el;
export const theme = () => new Proxy({}, { get: (_t, k) => k });

// Every string under an element, in order.
export const texts = (x) => (typeof x === "string" ? [x] : x?.node ? x.node.children.flatMap(texts) : []);
// The first element whose id() is id.
export function byId(x, id) {
  if (!x?.node) return null;
  if (x.node.calls.some(([k, v]) => k === "id" && v === id)) return x;
  for (const c of x.node.children) { const found = byId(c, id); if (found) return found; }
  return null;
}
// The arguments of every call named k under an element.
export const callsOf = (x, k) => (x?.node ? [...x.node.calls.filter((c) => c[0] === k).map((c) => c[1]), ...x.node.children.flatMap((c) => callsOf(c, k))] : []);
