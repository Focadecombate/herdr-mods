// What the board is made of, without talking to anything: tracker output parsed into
// issues, issues sorted into columns, joined to worktrees and to the project they belong to,
// and the branch and first prompt Start work proposes. Shapes are in types.d.ts.

export const COLUMNS = { todo: "To do", doing: "In progress", review: "In review", done: "Done" };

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

export const isReview = (status) => /\breview/i.test(status);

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
  const found = Object.entries(cfg?.projects ?? {}).find(([, entry]) => matches(entry, issue));
  return found ? expand(found[0], home) : null;
}

export function branchFor(issue) {
  const slug = `${issue.key} ${issue.title}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug.slice(0, 48).replace(/-+$/, "");
}

const isObject = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

export function configProblem(cfg) {
  if (!isObject(cfg)) return "it must be a JSON object";
  if (cfg.prompt !== undefined && typeof cfg.prompt !== "string") return '"prompt" must be a string';
  for (const [name, login] of Object.entries(cfg.linear ?? {})) {
    if (name === "jira") return 'a Linear login cannot be named "jira"';
    if (!isObject(login) || typeof login.headerFile !== "string") return `linear["${name}"] needs a "headerFile"`;
  }
  for (const section of ["projects", "folders"]) {
    for (const [name, entry] of Object.entries(cfg[section] ?? {})) {
      if (!isObject(entry) || !["jira", "linear"].includes(entry.tracker)) return `${section}["${name}"] needs a "tracker" of "jira" or "linear"`;
    }
  }
  return null;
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

export const DEFAULT_PROMPT = "{key}: {title}\n{url}";

export function promptFor(issue, template = DEFAULT_PROMPT) {
  return template.replace(/\{(key|title|url|status)\}/g, (_m, field) => issue[field]);
}
