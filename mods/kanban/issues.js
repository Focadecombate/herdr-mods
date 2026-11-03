// What the board is made of, without talking to anything: tracker output parsed into
// issues, issues sorted into columns, joined to worktrees and to the project they belong to,
// and the branch and first prompt Start work proposes. Shapes are in types.d.ts.

export const COLUMNS = { todo: "To do", doing: "In progress", review: "In review", done: "Done" };

// Assigned to me, open or finished in the last two weeks; canceled ones are dropped later.
export const LINEAR_QUERY = `query {
  viewer {
    assignedIssues(first: 100, orderBy: updatedAt, filter: { or: [
      { state: { type: { nin: ["completed", "canceled"] } } },
      { completedAt: { gt: "-P14D" } }
    ] }) {
      nodes {
        id identifier title url
        state { name type }
        team { key states { nodes { id name type position } } }
      }
    }
  }
}`;

export const isReview = (status) => /review/i.test(status);

export function columnOf(tracker, status, category) {
  if (tracker === "jira") {
    if (category === "new") return "todo";
    if (category === "indeterminate") return isReview(status) ? "review" : "doing";
    if (category === "done") return /cancel/i.test(status) ? null : "done";
    return null;
  }
  if (["triage", "backlog", "unstarted"].includes(category)) return "todo";
  if (category === "started") return isReview(status) ? "review" : "doing";
  if (category === "completed") return "done";
  return null;
}

export function parseJira(stdout, site) {
  const data = JSON.parse(stdout);
  const items = Array.isArray(data) ? data : data.issues ?? [];
  return items.flatMap((item) => {
    const status = item.fields?.status ?? {};
    const column = columnOf("jira", status.name ?? "", status.statusCategory?.key ?? "");
    if (!column) return [];
    return [{
      tracker: "jira", account: "jira", id: item.key, key: item.key, title: item.fields?.summary ?? "",
      status: status.name ?? "", column, url: `https://${site}/browse/${item.key}`, team: item.key.split("-")[0],
    }];
  });
}

export function parseLinear(stdout, account) {
  const data = JSON.parse(stdout);
  if (data.errors?.length) throw new Error(data.errors[0].message);
  return (data.data?.viewer?.assignedIssues?.nodes ?? []).flatMap((node) => {
    const column = columnOf("linear", node.state.name, node.state.type);
    if (!column) return [];
    return [{
      tracker: "linear", account, id: node.id, key: node.identifier, title: node.title,
      status: node.state.name, column, url: node.url, team: node.team.key, states: node.team.states.nodes,
    }];
  });
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function linkWork(issues, index) {
  return issues.map((issue) => {
    // The key anywhere in a branch, not glued to letters before it or digits after it.
    const namesKey = new RegExp(`(^|[^a-z0-9])${escape(issue.key)}(?![0-9])`, "i");
    return {
      ...issue,
      links: index
        .filter((row) => row.branch && namesKey.test(row.branch))
        .map((row) => ({ path: row.path, machine: row.machine, branch: row.branch, pr: row.pr })),
    };
  });
}

const inside = (p, dir) => p === dir || p.startsWith(dir + "/");

// The folder a known project is in, by the rule in mods/projects/folders.js folderOf.
function folderOf(folders, id, project) {
  if (id in folders.of) return folders.folders.find((f) => f.id === folders.of[id]) ?? null;
  let best = null;
  for (const f of folders.folders) {
    if (f.path && !project.on && inside(project.main, f.path) && (!best || f.path.length > best.path.length)) best = f;
  }
  return best;
}

export function folderFor(main, folders) {
  if (!folders) return null;
  return folderOf(folders, `|${main}`, { on: null, main });
}

export function withFolders(cfg, folders, known) {
  const byName = Object.fromEntries(Object.entries(cfg.folders ?? {}).map(([name, entry]) => [name.toLowerCase(), entry]));
  const projects = { ...(cfg.projects ?? {}) };
  for (const [id, project] of Object.entries(known ?? {})) {
    if (project.on || project.main in projects) continue;
    const folder = folderOf(folders ?? { folders: [], of: {} }, id, project);
    const entry = folder && byName[folder.name.toLowerCase()];
    if (entry) projects[project.main] = entry;
  }
  return { ...cfg, projects };
}

export const expand = (path, home) => (path === "~" ? home : path.startsWith("~/") ? home + path.slice(1) : path);

function matches(entry, issue) {
  if (entry.tracker !== issue.tracker) return false;
  if (entry.tracker === "jira") return !entry.project || entry.project === issue.team;
  return entry.account === issue.account && (!entry.team || entry.team === issue.team);
}

export function projectFor(issue, cfg, home) {
  // cfg is undefined while kanban.json is being read: cached cards draw before it.
  const found = Object.entries(cfg?.projects ?? {}).find(([, entry]) => matches(entry, issue));
  return found ? expand(found[0], home) : null;
}

export function branchFor(issue) {
  const slug = `${issue.key} ${issue.title}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug.slice(0, 48).replace(/-+$/, "");
}

export const labelOf = (account) => (account === "jira" ? "Jira" : `Linear · ${account}`);

export function sourcesOf(cfg) {
  const accounts = [...(cfg?.jira ? ["jira"] : []), ...Object.keys(cfg?.linear ?? {})];
  return accounts.map((account) => ({ account, label: labelOf(account) }));
}

export function keepCached(fresh, cached) {
  const stale = (cached ?? []).filter((issue) => fresh.failed.includes(issue.account));
  return [...fresh.issues, ...stale];
}

export function promptFor(issue) {
  return `${issue.key}: ${issue.title}\n${issue.url}`;
}
