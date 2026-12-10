// The kanban mod's contract: a board of the issues assigned to me in Jira (through
// Atlassian's `acli`) and Linear (GraphQL through `curl`), in four columns.
//
// mods/kanban/issues.js   pure: parse tracker output, columns, links to worktrees, names
// mods/kanban/trackers.js talks to the trackers and the app: fetch, move, start work
// mods/kanban/main.js     the Alt+I dialog

export type Column = "todo" | "doing" | "review" | "done";
export type Tracker = "jira" | "linear";

/** A Linear workflow state, kept on each Linear issue so a move can pick its target. */
export interface LinearState {
  id: string;
  name: string;
  /** Linear's state type: triage | backlog | unstarted | started | completed | canceled */
  type: string;
  position: number;
}

export interface Issue {
  tracker: Tracker;
  /** Which login fetched it: "jira", or a key of KanbanConfig.linear ("team"). Moves use the same login. */
  account: string;
  /** What writes use: the Jira key, or the Linear issue UUID. */
  id: string;
  /** What people read: "FOC-149", "ENG-12". */
  key: string;
  title: string;
  /** The status name as the tracker shows it: "In Review". */
  status: string;
  column: Column;
  /** Jira: https://<site>/browse/<key>. Linear: the issue's url field. */
  url: string;
  /** Jira project key or Linear team key: "FOC", "ENG". */
  team: string;
  /** Linear only: every state of the issue's team. */
  states?: LinearState[];
}

/** One entry of shared "projects.index" (written by mods/projects/model.js publish()). */
export interface IndexRow {
  project: string;
  machine: string | null;
  path: string;
  branch: string | null;
  main: string;
  pr: { number: number; state: string; title: string; url: string; ci: string | null; jobs: unknown[] } | null;
}

/** A worktree whose branch names the issue. */
export interface WorkLink {
  path: string;
  machine: string | null;
  branch: string;
  pr: IndexRow["pr"];
}

export interface Card extends Issue {
  /** Worktrees whose branch contains the key, in index order. Empty when none. */
  links: WorkLink[];
}

/** ~/.config/herdr-app/kanban.json. A tracker left out is not asked. */
export interface KanbanConfig {
  jira?: {
    /** "acme.atlassian.net", for browser links. */
    site: string;
    /** Default: assignee = currentUser() AND (statusCategory != Done OR resolved >= -14d) ORDER BY updated DESC */
    jql?: string;
    /** Status to transition to per column. Defaults: To Do, In Progress, In Review, Done.
     *  Workflows differ: Acme's review status is "In review". */
    statuses?: Partial<Record<Column, string>>;
  };
  /** Linear logins by name, one per workspace: { "team": { headerFile: "~/.config/herdr-app/linear-team.header" } }.
   *  headerFile holds one line, `Authorization: lin_api_...`, chmod 600; it is passed as
   *  `curl -H @file` so a key is never in argv. Each login is asked once, however many
   *  projects use it. */
  linear?: Record<string, { headerFile: string }>;
  /** Start work's first prompt. {key}, {title}, {url} and {status} are filled from the
   *  issue; other text, unknown placeholders included, is kept as written.
   *  Default: DEFAULT_PROMPT, "{key}: {title}\n{url}". */
  prompt?: string;
  /** Which tracker each Herdr project uses, keyed by its main checkout (~ allowed):
   *  { "~/projects/acme/backend": { tracker: "jira", project: "FOC" },
   *    "~/projects/acme/widgets": { tracker: "linear", account: "team", team: "WID" } }.
   *  Start work opens the dialog on the project an issue belongs to. */
  projects?: Record<string, ProjectTracker>;
  /** The same per Herdr folder (shared "projects.folders", by name, any case): every project
   *  in it, today's and future ones: { "work": { tracker: "jira" }, "team": { tracker: "linear", account: "team" } }.
   *  An entry in `projects` wins over its folder's. */
  folders?: Record<string, ProjectTracker>;
}

/** shared "projects.folders" (mods/projects/folders.js). */
export interface FoldersState {
  /** color: a theme color name (ansi1..ansi6), set from the folder's menu. */
  folders: { id: string; name: string; path: string | null; color?: string }[];
  /** "<machine>|<main>" -> folder id, or null for "in no folder". */
  of: Record<string, string | null>;
}

/** shared "projects.known": "<machine>|<main>" -> project. */
export type Known = Record<string, { on: string | null; main: string; name: string }>;

/** project / team narrow which issues belong to the project; left out, every issue of that
 *  login does. The first matching entry (in key order) wins. */
export type ProjectTracker =
  | { tracker: "jira"; project?: string }
  | { tracker: "linear"; account: string; team?: string };

export interface FetchResult {
  issues: Issue[];
  /** One line per login that failed: "Jira: <first line of stderr>", "Linear (team): <GraphQL error>".
   *  The other logins still show. */
  errors: string[];
  /** The accounts that failed ("jira", or a Linear login name), in the same order as errors. */
  failed: string[];
}

// --- mods/kanban/issues.js ---------------------------------------------------------

/** Jira: statusCategory.key new -> todo, indeterminate -> doing (review when the status
 *  name passes isReview), done -> done, except a name matching /cancel/i -> null.
 *  Linear: state type triage | backlog | unstarted -> todo, started -> doing (review when
 *  the name passes isReview), completed -> done. canceled -> null (not on the board). */
export function columnOf(tracker: Tracker, status: string, category: string): Column | null;

/** `acli jira workitem search --json` stdout (acli 1.3.40, checked against
 *  acme.atlassian.net): an array of Jira issues
 *  { key, fields: { summary, status: { name, statusCategory: { key } }, ... } }.
 *  The default fields carry no project: team is the key's prefix (ACME-1206 -> ACME).
 *  Issues whose column is null are dropped. */
export function parseJira(stdout: string, site: string): Issue[];

/** Linear GraphQL response for LINEAR_QUERY. A response with `errors` throws
 *  Error(errors[0].message). Canceled issues are dropped. */
export function parseLinear(stdout: string, account: string): Issue[];

/** Joins issues to worktrees: a branch links when it contains the key, case-insensitively,
 *  not followed by another digit (FOC-14 does not match foc-149-x). */
export function linkWork(issues: Issue[], index: IndexRow[]): Card[];

/** cfg with `folders` turned into `projects` entries: every project in `known` on this
 *  computer (on: null) whose folder, by the rule in mods/projects/folders.js folderOf (`of`
 *  by hand wins, else the folder with the longest `path` containing main), is named in
 *  cfg.folders. Explicit cfg.projects entries keep their place and win; derived ones follow
 *  in `known` order, keyed by main. cfg itself is not changed. */
export function withFolders(cfg: KanbanConfig, folders: FoldersState, known: Known): KanbanConfig;

/** The folder a project's main checkout (on this computer) is in, by the same rule; null
 *  when none, or when there are no folders yet. Cards take its color. */
export function folderFor(main: string, folders: FoldersState | undefined): FoldersState["folders"][number] | null;

/** The main checkout (~ expanded with `home`) of the project the issue belongs to, by
 *  cfg.projects; null when none matches. Jira entries match on issue.team = project, Linear
 *  entries on issue.account = account and issue.team = team. */
export function projectFor(issue: Issue, cfg: KanbanConfig, home: string): string | null;

/** The branch Start work proposes: "<KEY>-<title slug>", lowercase, at most 48 characters,
 *  no trailing dash. */
export function branchFor(issue: Issue): string;

/** The board's sources, one per login, for the filter chips: Jira first, then each Linear
 *  login in config order, labelled "Jira" and "Linear · <name>". Empty when cfg is not read. */
export function sourcesOf(cfg: KanbanConfig | undefined): { account: string; label: string }[];

/** Why a parsed kanban.json cannot be used, or null: not an object, a non-string prompt, a
 *  Linear login named "jira" or without a headerFile, a projects or folders entry without a
 *  tracker of "jira" or "linear". The board shows it on the setup screen as "kanban.json: <problem>". */
export function configProblem(cfg: unknown): string | null;

/** A source's label: "Jira" for the jira account, else "Linear · <account>". */
export function labelOf(account: string): string;

/** True when a status name has a word starting with "review" (/\breview/i: "Code Review",
 *  "Reviewing", not "Preview"): the columns and Linear moves share it. */
export function isReview(status: string): boolean;

/** path with a leading "~" or "~/" replaced by home. */
export function expand(path: string, home: string): string;

/** The board after a refresh: the fresh issues, plus the cached issues of every account that
 *  failed this time, so a login that is down shows its last cards instead of none. */
export function keepCached(fresh: FetchResult, cached: Issue[] | null): Issue[];

export const DEFAULT_PROMPT: string;

/** The agent's first message: template (default DEFAULT_PROMPT) with {key}, {title}, {url}
 *  and {status} filled from the issue. */
export function promptFor(issue: Issue, template?: string): string;

export const LINEAR_QUERY: string;

/** Column labels, left to right: { todo: "To do", doing: "In progress", review: "In review", done: "Done" }.
 *  Headers and error messages use these. */
export const COLUMNS: Record<Column, string>;

// --- mods/kanban/trackers.js -------------------------------------------------------

/** Asks Jira (when cfg.jira) and every login in cfg.linear, each once through exec (30 s limit). */
export function fetchIssues(cfg: KanbanConfig): Promise<FetchResult>;

/** Writes the column back. Jira: `acli jira workitem transition --key <key> --status <name> --yes`.
 *  Linear: with the issue's own login (cfg.linear[issue.account]), issueUpdate(id, { stateId }) with the team's lowest-position state for the column
 *  (todo: unstarted, doing: started not isReview, review: started isReview, done: completed).
 *  Rejects with Error("No <Column label> state in team <team>") when the team has none, and
 *  with the tracker's message when the write fails. */
/** Resolves with the status name the issue was moved to. */
export function moveIssue(issue: Issue, column: Column, cfg: KanbanConfig): Promise<string>;

/** Opens agent-worktree's dialog: props { text: branchFor, prompt: promptFor(issue, cfg.prompt), folder? }.
 *  folder is projectFor(issue); when null it is left out and the dialog uses the focused
 *  space's project. */
export function startWork(issue: Issue, cfg: KanbanConfig): void;
