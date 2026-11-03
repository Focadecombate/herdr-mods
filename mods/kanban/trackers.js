// Talking to the trackers and the app: fetch my issues from Jira (acli, its own login) and
// each Linear login (GraphQL through curl, the key read by curl from a header file so it is
// never in argv), write a move back, and open the Create worktree dialog for Start work.

import { exec, home, openOverlay } from "herdr";
import { COLUMNS, LINEAR_QUERY, parseJira, parseLinear, projectFor, branchFor, promptFor } from "./issues.js";

const DEFAULT_JQL = "assignee = currentUser() AND (statusCategory != Done OR resolved >= -14d) ORDER BY updated DESC";
const DEFAULT_STATUSES = { todo: "To Do", doing: "In Progress", review: "In Review", done: "Done" };
const LINEAR_API = "https://api.linear.app/graphql";

const expand = (path) => (path.startsWith("~/") ? home() + path.slice(1) : path);
const firstLine = (r) => ((r.stderr || r.stdout || "").trim().split("\n")[0] || `exit ${r.code}`);

async function run(command, args) {
  const r = await exec(command, args);
  if (r.code !== 0) throw new Error(firstLine(r));
  return r.stdout ?? "";
}

async function fetchJira(jira) {
  const out = await run("acli", ["jira", "workitem", "search", "--jql", jira.jql ?? DEFAULT_JQL, "--limit", "100", "--json"]);
  return parseJira(out, jira.site);
}

// One GraphQL request with a Linear login; the raw response body.
function linear(login, body) {
  return run("curl", [
    "-sS", "--max-time", "25", "-H", `@${expand(login.headerFile)}`, "-H", "Content-Type: application/json",
    "-d", JSON.stringify(body), LINEAR_API,
  ]);
}

export async function fetchIssues(cfg) {
  const asks = [];
  if (cfg.jira) asks.push(["jira", "Jira", () => fetchJira(cfg.jira)]);
  for (const [name, login] of Object.entries(cfg.linear ?? {})) {
    asks.push([name, `Linear (${name})`, async () => parseLinear(await linear(login, { query: LINEAR_QUERY }), name)]);
  }
  const results = await Promise.allSettled(asks.map(([, , ask]) => ask()));
  const issues = [], errors = [], failed = [];
  results.forEach((r, i) => {
    const [account, label] = asks[i];
    if (r.status === "fulfilled") issues.push(...r.value);
    else { errors.push(`${label}: ${r.reason?.message ?? r.reason}`); failed.push(account); }
  });
  return { issues, errors, failed };
}

// The team's state for a column: its type, review told apart by name, lowest position first.
function linearState(issue, column) {
  const fits = {
    todo: (s) => s.type === "unstarted",
    doing: (s) => s.type === "started" && !/review/i.test(s.name),
    review: (s) => s.type === "started" && /review/i.test(s.name),
    done: (s) => s.type === "completed",
  }[column];
  const state = (issue.states ?? []).filter(fits).sort((a, b) => a.position - b.position)[0];
  if (!state) throw new Error(`No ${COLUMNS[column]} state in team ${issue.team}`);
  return state;
}

const MOVE = "mutation($id: String!, $stateId: String!) { issueUpdate(id: $id, input: { stateId: $stateId }) { success } }";

export async function moveIssue(issue, column, cfg) {
  if (issue.tracker === "jira") {
    const status = cfg.jira?.statuses?.[column] ?? DEFAULT_STATUSES[column];
    await run("acli", ["jira", "workitem", "transition", "--key", issue.key, "--status", status, "--yes"]);
    return;
  }
  const login = cfg.linear?.[issue.account];
  if (!login) throw new Error(`No Linear login "${issue.account}" in kanban.json`);
  const state = linearState(issue, column);
  const data = JSON.parse(await linear(login, { query: MOVE, variables: { id: issue.id, stateId: state.id } }));
  if (data.errors?.length) throw new Error(data.errors[0].message);
  if (!data.data?.issueUpdate?.success) throw new Error(`Linear did not move ${issue.key}`);
}

export function startWork(issue, cfg) {
  const folder = projectFor(issue, cfg, home());
  const props = { text: branchFor(issue), prompt: promptFor(issue), ...(folder ? { folder } : {}) };
  openOverlay({ mod: "agent-worktree", kind: "dialog", width: 560, height: 0.86, props });
}
