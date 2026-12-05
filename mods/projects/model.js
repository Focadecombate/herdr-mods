// The live tree: the scanned projects joined with today's spaces and agents, and the
// shared "projects.index" and "projects.lastAgent" built from it.

import { spaces, agents, panes, shared, setShared } from "herdr";
import { RANK, inside, key, place, worst } from "./util.js";

// A worktree whose PR is merged or closed: its work is done, so it can be cleaned up.
export const done = (r) => Boolean(!r.main && r.pr && (r.pr.state === "MERGED" || r.pr.state === "CLOSED"));

// Worth a /code-review: a worktree with changes or an open or draft PR, and no agent busy in it.
// Herdr turns "done" into "idle" once the user looks, so only working and blocked hold it back.
export const reviewable = (p, r) => !p.other && !r.main && !done(r)
  && Boolean(r.ins || r.del || r.ahead || r.pr?.state === "OPEN" || r.pr?.state === "DRAFT")
  && !r.agents.some((a) => a.status === "working" || a.status === "blocked");

// Review starts an agent, so a double click must not start two: true once per path per 5 s.
const reviewed = new Map();
export function firstReview(path, now = Date.now()) {
  if (now - (reviewed.get(path) ?? -Infinity) < 5000) return false;
  reviewed.set(path, now);
  return true;
}

// Projects, each checkout with its spaces' agents and its PR; spaces outside every
// project go under "Other", except `pinned` ones (the Orchestrators section shows them).
// `trees` and `prs` are what data.js scanned.
export function buildModel(trees, prs, pinned = new Set()) {
  const all = spaces();
  // When each agent's tab last changed, for the sidebar's quiet fade (view.js agentRow).
  const tabChanged = new Map(all.flatMap((s) => (s.tabs ?? []).map((x) => [x.id, x.changed_at])));
  const ags = agents().map((a) => ({ ...a, tabChangedAt: tabChanged.get(a.tab) ?? null }));
  // Each space's place, once: place() per space per checkout made the render run out of time.
  const ps = panes();
  const places = new Map(all.map((s) => [s.id, place(s, ps)]));
  const used = new Set();
  const perTree = Object.entries(trees).map(([k, tr]) => {
    const rows = tr.checkouts.map((c, i) => {
      // The spaces showing this checkout: their place is in it and in no deeper checkout.
      const mine = all.filter((s) => (s.machine ?? null) === tr.on && (() => {
        const at = places.get(s.id);
        return at && inside(at, c.path) && !tr.checkouts.some((o) => o.path.length > c.path.length && inside(at, o.path));
      })());
      mine.forEach((s) => used.add(s.id));
      const ids = new Set(mine.map((s) => s.id));
      const rowAgents = ags.filter((a) => ids.has(a.space));
      return {
        ...c, main: i === 0, on: tr.on, repo: tr.main, tree: k, github: tr.github,
        spaceIds: [...ids],
        space: mine.find((s) => s.active) ?? mine[0] ?? null,
        active: mine.some((s) => s.active),
        agents: rowAgents,
        status: worst(rowAgents.map((a) => a.status)),
        // The PR of its branch, else of the branch it pushes to.
        pr: i === 0 ? null : (prs[k] ?? {})[c.branch] ?? (c.upstream && (prs[k] ?? {})[c.upstream]) ?? null,
      };
    });
    // Main first, then the ones with a space, then the rest; each by attention.
    rows.sort((a, b) => b.main - a.main || Boolean(b.space) - Boolean(a.space) || (RANK[a.status] ?? 4) - (RANK[b.status] ?? 4));
    return { ...tr, id: k, rows };
  });
  // One project per repo: the same origin on several machines joins into one, this
  // computer's copy first. Each row keeps its machine (r.on).
  const joined = [];
  for (const p of perTree.sort((a, b) => Boolean(a.on) - Boolean(b.on) || (a.on ?? "").localeCompare(b.on ?? ""))) {
    const into = joined.find((j) => j.same === p.same);
    const member = { id: p.id, on: p.on, main: p.main };
    if (!into) { joined.push({ ...p, members: [member], machines: [p.on] }); continue; }
    into.members.push(member);
    into.machines.push(p.on);
    into.rows = [...into.rows, ...p.rows];
  }
  const names = shared("projects.names") ?? {};
  const labels = shared("projects.labels") ?? {};
  for (const p of joined) {
    p.label = names[p.same] ?? null;
    p.repoName = p.name;
    if (p.label) p.name = p.label;
    for (const r of p.rows) r.label = labels[r.path] ?? null;
  }
  const remoteOnly = (p) => p.machines.every(Boolean);
  for (const p of joined) {
    p.remote = p.machines.some(Boolean);
    p.joined = p.machines.length > 1;
    p.rows.sort((a, b) => b.main - a.main || Boolean(a.on) - Boolean(b.on) || Boolean(b.space) - Boolean(a.space) || (RANK[a.status] ?? 4) - (RANK[b.status] ?? 4));
    if (remoteOnly(p)) p.on = p.machines[0];
  }
  const projects = joined;
  const other = all.filter((s) => !used.has(s.id) && !pinned.has(s.id)).map((s) => {
    const rowAgents = ags.filter((a) => a.space === s.id);
    return { path: places.get(s.id) ?? "", branch: s.name, space: s, active: s.active, agents: rowAgents, status: worst(rowAgents.map((a) => a.status)), pr: null };
  });
  if (other.length) projects.push({ id: "other", on: null, main: "", name: "Other", rows: other, other: true });
  const rank = (p) => Math.min(...p.rows.map((r) => RANK[r.status] ?? 4), 4);
  return projects.sort((a, b) => (a.other - b.other) || rank(a) - rank(b) || a.name.localeCompare(b.name));
}

// Leads for the Orchestrators section: live agents that started workers with `hc run`
// (`terminals()` records the starter as `parent`) or adopted them with a `lead` label,
// each with its live workers. A lead stays
// while it lives, after its workers are removed: `seen` is the set of leads so far, and the
// returned `seen` keeps the ones still live. A worker that starts its own workers stays
// under its lead. Named after the lead's space.
export function orchestrators(terms, ags, sps, seen) {
  const live = terms.filter((k) => k.state === "live");
  const alive = new Set(live.map((k) => k.address));
  const byAgent = new Map(ags.map((a) => [a.address, a]));
  const statusOf = (k) => byAgent.get(k.address)?.status ?? k.status ?? null;
  // Its lead: the terminal that started it, else one it was adopted by (`hc label <t> lead=<lead>`).
  const leadOf = (k) => (k.parent && alive.has(k.parent) ? k.parent : k.labels?.lead && alive.has(k.labels.lead) ? k.labels.lead : null);
  const kids = (address) => live.filter((k) => leadOf(k) === address);
  const leads = live.filter((k) => !leadOf(k) && (seen.has(k.address) || kids(k.address).length));
  const list = leads.map((k) => {
    const a = byAgent.get(k.address);
    const space = a?.space ?? k.labels?.["herdr.space"] ?? null;
    const children = kids(k.address).map((c) => ({
      address: c.address, name: c.name ?? byAgent.get(c.address)?.title ?? c.address, status: statusOf(c),
      title: byAgent.get(c.address)?.title ?? c.title ?? "", tab: byAgent.get(c.address)?.tab ?? null,
    }));
    return {
      address: k.address, space, name: sps.find((s) => s.id === space)?.name ?? k.name ?? k.address,
      title: a?.title ?? k.title ?? "", tab: a?.tab ?? null, own: statusOf(k), children,
      status: worst([statusOf(k), ...children.map((c) => c.status)]),
    };
  });
  list.sort((x, y) => (RANK[x.status] ?? 4) - (RANK[y.status] ?? 4) || x.name.localeCompare(y.name));
  return { list, seen: new Set(leads.map((k) => k.address)) };
}

// The agent a terminal runs, as a short name ("claude", "opencode", "codex"): the program
// table's key, else what the agent reports, else null for a plain shell or program.
const GENERIC = ["agent", "program", "shell"];
const APPS = { "claude-code": "claude" };
export function agentName(a) {
  const k = a.program?.key;
  if (k && !GENERIC.includes(k) && a.program?.shell !== true) return k;
  return a.app ? APPS[a.app] ?? a.app : null;
}

// shared "projects.lastAgent": { [key(machine, worktreePath)]: agentName }, the agent last
// seen in each worktree, so a closed one can be resumed. Kept after the agent goes.
export const LAST_AGENT = "projects.lastAgent";

// shared "projects.index": every worktree with its spaces, PR (with CI and its jobs) and
// agents, for the jump and overview mods. Written only when it changed; `state.published`
// and `state.lastAgent` keep the last ones written.
export function publish(state, projects) {
  const rows = projects.filter((p) => !p.other).flatMap((p) => p.rows.map((r) => [p, r]));
  const index = rows.map(([p, r]) => ({
    project: p.name, machine: r.on ?? null, path: r.path, branch: r.branch, main: r.main,
    space: r.space?.id ?? null,
    spaces: r.spaceIds ?? [],
    pr: r.pr ? { number: r.pr.number, state: r.pr.state, title: r.pr.title, url: r.pr.url, ci: r.pr.ci ?? null, jobs: r.pr.jobs ?? [] } : null,
    agents: r.agents.map((a) => ({ terminal: a.address ?? a.terminal ?? a.id, name: a.name ?? a.app ?? "agent", status: a.status, title: a.title || a.tab_name || "" })),
  }));
  const json = JSON.stringify(index);
  if (json !== state.published) { state.published = json; setShared("projects.index", index); }

  const last = { ...(shared(LAST_AGENT) ?? {}) };
  for (const [, r] of rows) {
    // The most recently changed agent in the row wins.
    const a = [...r.agents].sort((x, y) => (y.seq ?? 0) - (x.seq ?? 0)).find(agentName);
    if (a) last[key(r.on, r.path)] = agentName(a);
  }
  const lastJson = JSON.stringify(last);
  if (lastJson !== state.lastAgent && lastJson !== JSON.stringify(shared(LAST_AGENT) ?? {})) setShared(LAST_AGENT, last);
  state.lastAgent = lastJson;
}
