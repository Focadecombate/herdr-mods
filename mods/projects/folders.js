// Folders over projects: an optional level for grouping, e.g. every project of one company.
// Kept in shared state (persisted, seen by every mod) as
//   { folders: [{ id, name, path }], of: { [projectId]: folderId | null } }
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

// The folder a project is in, or null. `p`: { id, main, on }.
export function folderOf(state, p) {
  if (p.id in state.of) return state.folders.find((f) => f.id === state.of[p.id]) ?? null;
  let best = null;
  for (const f of state.folders) {
    if (f.path && !p.on && inside(p.main, f.path) && (!best || f.path.length > best.path.length)) best = f;
  }
  return best;
}
