// What the tree is made of: git and gh answers per project, the import file, and icons.

import { spaces, exec, shared, setShared, notify, home } from "herdr";
import { readFolders, FOLDERS } from "./folders.js";
import { key, place } from "./util.js";

export const KNOWN = "projects.known";
export const ICONS = "projects.icons.v2"; // bump to look again after changing how icons are picked

export async function git(cwd, args, on) {
  const r = await exec("git", ["--no-optional-locks", ...args], { cwd, on });
  return r.code === 0 ? (r.stdout ?? "").trim() : null;
}

// The repo a folder is in: { main, name }, or null outside git.
export async function repoOf(folder, on) {
  const common = await git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"], on);
  if (!common) return null;
  const main = common.endsWith("/.git") ? common.slice(0, -5) : common;
  return { main, name: main.split("/").pop() };
}

// Its checkouts, the main one first: [{ path, branch }].
async function checkouts(main, on) {
  const out = await git(main, ["worktree", "list", "--porcelain"], on);
  if (!out) return [{ path: main, branch: null }];
  return out.split(/\n\n+/).map((block) => {
    const lines = block.split("\n");
    const path = lines.find((l) => l.startsWith("worktree "))?.slice(9);
    if (!path || lines.some((l) => l === "bare" || l.startsWith("prunable"))) return null;
    const branch = lines.find((l) => l.startsWith("branch "))?.slice(7).replace(/^refs\/heads\//, "") ?? "detached";
    return { path, branch };
  }).filter(Boolean);
}

async function diffstat(path, on) {
  const s = (await git(path, ["diff", "--shortstat", "HEAD"], on)) ?? "";
  const n = (re) => Number(s.match(re)?.[1] ?? 0);
  return { ins: n(/(\d+) insertion/), del: n(/(\d+) deletion/) };
}

const FAIL = ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"];
const WAIT = ["QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED", "EXPECTED"];
const SKIP = ["SKIPPED", "NEUTRAL", "STALE"];
const JOB_ORDER = { fail: 0, pending: 1, pass: 2, skipped: 3 };

// One rollup entry (a CheckRun or a StatusContext) as pass | fail | pending | skipped.
function jobState(c) {
  if (FAIL.includes(c.conclusion) || FAIL.includes(c.state)) return "fail";
  if (SKIP.includes(c.conclusion)) return "skipped";
  if (WAIT.includes(c.status) || WAIT.includes(c.state) || (c.status && c.status !== "COMPLETED" && !c.conclusion)) return "pending";
  return "pass";
}

// A PR's checks: [{ name, state, url }], failing first. Names several workflows share
// ("image / image") get their workflow in front.
function jobsOf(rollup) {
  const list = (rollup ?? []).map((c) => ({ c, name: c.name || c.context || "check" }));
  const count = {};
  for (const { name } of list) count[name] = (count[name] ?? 0) + 1;
  return list
    .map(({ c, name }) => ({
      name: count[name] > 1 && c.workflowName ? `${c.workflowName} › ${name}` : name,
      state: jobState(c),
      url: c.detailsUrl || c.targetUrl || null,
    }))
    .sort((a, b) => JOB_ORDER[a.state] - JOB_ORDER[b.state]);
}

// The jobs as one word: fail | pending | pass, or null when there are none.
function ci(jobs) {
  if (!jobs.length) return null;
  if (jobs.some((j) => j.state === "fail")) return "fail";
  if (jobs.some((j) => j.state === "pending")) return "pending";
  return "pass";
}

// The repo's PRs by head branch (an open one wins, then the newest): branch -> PR.
async function pullRequests(main, on) {
  const r = await exec("gh", ["pr", "list", "--state", "all", "--limit", "100", "--json", "number,state,isDraft,headRefName,title,url,statusCheckRollup"], { cwd: main, on });
  if (r.code !== 0) return {};
  const byBranch = {};
  for (const pr of JSON.parse(r.stdout || "[]")) {
    const had = byBranch[pr.headRefName];
    if (had && (had.state === "OPEN" || had.number > pr.number)) continue;
    const jobs = jobsOf(pr.statusCheckRollup);
    byBranch[pr.headRefName] = { number: pr.number, state: pr.isDraft ? "DRAFT" : pr.state, title: pr.title, url: pr.url, ci: ci(jobs), jobs };
  }
  return byBranch;
}

// How far a checkout is from where it's going, in one git call: against its upstream when
// it has one ({ ahead, behind }), else against the repo's default branch (behind only).
async function drift(path, tracked, on) {
  if (tracked) {
    const [behind, ahead] = ((await git(path, ["rev-list", "--left-right", "--count", "@{u}...HEAD"], on)) ?? "").split(/\s+/).map(Number);
    return { ahead: ahead || 0, behind: behind || 0 };
  }
  const behind = Number(await git(path, ["rev-list", "--count", "HEAD..refs/remotes/origin/HEAD"], on));
  return { ahead: 0, behind: behind || 0 };
}

// The projects and their checkouts: { repos, trees, open }. Git runs only for what you can
// see: projects with an open space (`open`), expanded ones (`state.shown`), and ones not
// loaded yet. The rest keep their last answer (`state.trees`) until expanded.
//   repos: key(on, place) -> { main, name } | null
//   trees: key(on, main) -> { on, main, name, same, github, checkouts: [{ path, branch, upstream, ins, del, pushed, ahead?, behind? }] }
export async function scan(state) {
  const repos = {};
  for (const s of spaces()) {
    const at = place(s);
    if (!at) continue;
    const k = key(s.machine, at);
    repos[k] = k in state.repos ? state.repos[k] : await repoOf(at, s.machine).catch(() => null);
  }
  // Projects stay after their last space closes: remember every one seen (shared
  // "projects.known", { [key(on, main)]: { on, main, name } }) until Remove project.
  const known = { ...(shared(KNOWN) ?? {}) };
  let added = false;
  for (const [k, r] of Object.entries(repos)) {
    if (!r) continue;
    const on = k.slice(0, k.indexOf("|")) || null;
    const kk = key(on, r.main);
    if (!known[kk]) { known[kk] = { on, main: r.main, name: r.name }; added = true; }
  }
  if (added) setShared(KNOWN, known);
  const sources = [
    ...Object.entries(repos).filter(([, r]) => r).map(([k, r]) => [k.slice(0, k.indexOf("|")) || null, r]),
    ...Object.values(known).map((r) => [r.on ?? null, r]),
  ];
  const open = new Set(sources.slice(0, Object.values(repos).filter(Boolean).length).map(([on, r]) => key(on, r.main)));
  const trees = {};
  for (const [on, r] of sources) {
    const tk = key(on, r.main);
    if (trees[tk]) continue;
    if (state.trees[tk] && !open.has(tk) && !state.shown.has(tk)) { trees[tk] = state.trees[tk]; continue; }
    const list = await checkouts(r.main, on);
    // The repo's identity across machines: origin as owner/repo, else its folder name.
    const url = (await git(r.main, ["remote", "get-url", "origin"], on)) ?? "";
    const same = url.replace(/\.git$/, "").split(/[/:]/).slice(-2).join("/").toLowerCase() || r.name.toLowerCase();
    // Branches pushed somewhere: they can have a PR made.
    const ups = (await git(r.main, ["for-each-ref", "--format=%(refname:short) %(upstream:short)", "refs/heads"], on)) ?? "";
    // branch -> its upstream's branch on the remote ("origin/dev/x" -> "dev/x"), which a PR
    // is named after when the local branch is called something else.
    const upstream = new Map(ups.split("\n").filter((l) => l.split(" ")[1]).map((l) => {
      const [b, u] = l.split(" ");
      return [b, u.slice(u.indexOf("/") + 1)];
    }));
    for (const [i, c] of list.entries()) {
      Object.assign(c, await diffstat(c.path, on));
      c.pushed = upstream.has(c.branch);
      c.upstream = upstream.get(c.branch) ?? null;
      if (i > 0) Object.assign(c, await drift(c.path, c.pushed, on));
    }
    trees[tk] = { on, main: r.main, name: r.name, same, github: /github\.com/.test(url) ? same : null, checkouts: list };
  }
  return { repos, trees, open };
}

// PRs per tree: key(on, main) -> branch -> PR. Like git: only projects open or expanded,
// and ones never asked; the rest keep `state.prs`.
export async function scanPRs(state) {
  const prs = {};
  for (const [k, tr] of Object.entries(state.trees)) {
    const wanted = !(k in state.prs) || state.open?.has(k) || state.shown.has(k);
    prs[k] = wanted ? await pullRequests(tr.main, tr.on).catch(() => ({})) : state.prs[k];
  }
  return prs;
}

// Adds projects and folders from a file, for moving projects in from another tool:
//   { projects: [{ on, main, folder? }], folders: [{ name, path? }] }
// `folder` is a folder name; folders are matched by name and made when missing.
export async function importProjects() {
  const file = `${home()}/.config/herdr-app/projects-import.json`;
  const r = await exec("cat", [file]);
  if (r.code !== 0) { notify({ title: `Nothing to import: ${file} not found` }); return; }
  const data = JSON.parse(r.stdout);
  const state = readFolders();
  const folders = [...state.folders];
  const of = { ...state.of };
  const byName = (name) => folders.find((f) => f.name.toLowerCase() === name.toLowerCase());
  for (const f of data.folders ?? []) {
    if (!byName(f.name)) folders.push({ id: `f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name: f.name, path: f.path ?? null });
  }
  const known = { ...(shared(KNOWN) ?? {}) };
  for (const p of data.projects ?? []) {
    const on = p.on || null;
    const k = key(on, p.main);
    known[k] = { on, main: p.main, name: p.main.split("/").pop() };
    if (p.folder) {
      let f = byName(p.folder);
      if (!f) { f = { id: `f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name: p.folder, path: null }; folders.push(f); }
      of[k] = f.id;
    }
  }
  setShared(FOLDERS, { folders, of });
  setShared(KNOWN, known);
  await exec("rm", ["-f", file]);
  setShared("projects.changed", Date.now());
  notify({ title: `Imported ${(data.projects ?? []).length} projects` });
}

// A repo's icon, once per repo: a logo or favicon file in this computer's copy, else the
// GitHub owner's avatar when the owner is an organization. Kept in mods/projects/.icons
// (install.sh skips dot folders) and listed in shared "projects.icons" ("" = none found).
// `pending`: the repos being looked at now, so a second call doesn't start them again.
export async function findIcons(trees, pending) {
  const icons = shared(ICONS) ?? {};
  const byRepo = {};
  for (const tr of Object.values(trees)) if (!byRepo[tr.same] || !tr.on) byRepo[tr.same] = tr;
  const todo = Object.values(byRepo).filter((tr) => !(tr.same in icons) && !pending.has(tr.same));
  if (!todo.length) return false;
  for (const tr of todo) pending.add(tr.same);
  const dir = `${home()}/.config/herdr-app/mods/projects/.icons`;
  await exec("mkdir", ["-p", dir]);
  const found = {};
  for (const tr of todo) {
    const slug = tr.same.replace(/[^a-z0-9._-]+/g, "_");
    // Square app icons first (apple-touch-icon is opaque, so it reads on a dark sidebar),
    // then the organization's avatar, and a logo only as a last resort: logos are
    // usually wide wordmarks that shrink to a smear at 18px.
    const files = tr.on ? [] : ((await git(tr.main, ["ls-files"], null)) ?? "").split("\n")
      .filter((f) => /\.(svg|png)$/i.test(f) && !/node_modules|test|fixture|vendor|email/i.test(f));
    const rank = [/(^|\/)apple-touch-icon[^/]*\.png$/i, /(^|\/)(favicon|icon|app-icon)[^/]*\.png$/i, /(^|\/)(favicon|icon|app-icon)\.svg$/i];
    const pickBy = (re) => files.filter((f) => re.test(f)).sort((a, b) => a.split("/").length - b.split("/").length || a.length - b.length)[0];
    const copy = async (f) => {
      const ext = f.split(".").pop().toLowerCase();
      return (await exec("cp", [`${tr.main}/${f}`, `${dir}/${slug}.${ext}`])).code === 0 ? `mods/projects/.icons/${slug}.${ext}` : "";
    };
    let rel = "";
    for (const re of rank) { const f = pickBy(re); if (f) { rel = await copy(f); break; } }
    if (!rel && tr.github) {
      const owner = tr.github.split("/")[0];
      const type = await exec("gh", ["api", `users/${owner}`, "--jq", ".type"]);
      if (type.code === 0 && type.stdout.trim() === "Organization") {
        const got = await exec("curl", ["-sfL", "-o", `${dir}/${slug}.png`, `https://github.com/${owner}.png?size=64`]);
        if (got.code === 0) rel = `mods/projects/.icons/${slug}.png`;
      }
    }
    if (!rel) { const f = pickBy(/(^|\/)logo\.(svg|png)$/i); if (f) rel = await copy(f); }
    found[tr.same] = rel;
  }
  setShared(ICONS, { ...(shared(ICONS) ?? {}), ...found });
  // Done: a repo whose entry is later reset (projects-menu's Reset icon) is looked at again.
  for (const tr of todo) pending.delete(tr.same);
  return true;
}


// What needs the user, per orchestrator lead: <store>/needs.json, which herdr-orchestrate's
// needs.py rewrites on each 'orch needs refresh'. A lead's store path is in ~/.herdr/orchestrate/.current-<id>
// on the lead's own machine: "desktop/t2y" is t2y there; a bare "t4" is on this computer.
export async function leadNeeds(addresses) {
  const out = {};
  for (const a of addresses) {
    const slash = a.lastIndexOf("/");
    const on = slash < 0 ? undefined : a.slice(0, slash);
    const id = a.slice(slash + 1);
    const p = await exec("sh", ["-c", 'cat "$HOME/.herdr/orchestrate/.current-$1"', "sh", id], { on });
    if (p.code !== 0 || !p.stdout.trim()) continue;
    const r = await exec("cat", [`${p.stdout.trim()}/needs.json`], { on });
    if (r.code !== 0) continue;
    try { out[a] = JSON.parse(r.stdout); } catch { /* half-written file: next tick */ }
  }
  return out;
}
