// Folders over projects: an optional level for grouping, e.g. every project of one company.
// Kept in shared state (persisted, seen by every mod) as
//   { folders: [{ id, name, path, color? }], of: { [projectId]: folderId | null } }
// `color` is a theme color name (ansi1..ansi6), so it follows the theme; none: the accent.
// A folder with a `path` collects every project whose main checkout is under it, on this
// computer; `of` places a project by hand (null: in no folder), and wins over a path.
// The projects-menu mod writes the same shape; keep the two in step.

import { shared } from "herdr";

export const FOLDERS = "projects.folders";
const inside = (p, dir) => p === dir || p.startsWith(dir + "/");

export function readFolders() {
  const s = shared(FOLDERS);
  // "" is a broken id from before ids stopped using NUL; ignore it.
  const of = Object.fromEntries(Object.entries(s?.of ?? {}).filter(([k]) => k));
  return { folders: s?.folders ?? [], of };
}

// The folder a project is in, or null. `p`: { id, main, on, members? }; a project joined
// across machines has one member per machine, and the first one placed by hand wins.
export function folderOf(state, p) {
  const members = p.members ?? [p];
  for (const m of members) if (m.id in state.of) return state.folders.find((f) => f.id === state.of[m.id]) ?? null;
  let best = null;
  for (const m of members) {
    for (const f of state.folders) {
      if (f.path && !m.on && inside(m.main, f.path) && (!best || f.path.length > best.path.length)) best = f;
    }
  }
  return best;
}
