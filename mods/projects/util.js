// Small helpers the projects modules share.

import { panes } from "herdr";

export const RANK = { blocked: 0, done: 1, working: 2, idle: 3 };
export const ICON = (name) => `mods/workspace-chrome/${name}.svg`;
export const inside = (p, dir) => p === dir || p.startsWith(dir + "/");
// A project or place id: "<machine>|<path>". Not NUL: shared state cuts strings at NUL.
export const key = (on, path) => `${on ?? ""}|${path}`;
export const worst = (statuses) => statuses.reduce((w, s) => ((RANK[s] ?? 4) < (RANK[w] ?? 4) ? s : w), null);

// Where a space is now: its first terminal's live folder, else where it was made.
// `panes()` is a host call that copies every pane: callers looping over spaces pass it once.
export function place(s, ps = panes()) {
  const tabs = new Set((s.tabs ?? []).map((t) => t.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder || null;
}
