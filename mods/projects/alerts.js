// A desktop notification when an agent turns blocked while the window is in the background.
// Herdr already plays a sound and shows an in-app toast; the OS notification is what's new.

import { exec, window } from "herdr";

// Agents that moved into "blocked" since `seen` (address -> status). The first call has no
// `seen`, so agents already blocked then stay quiet.
export function turnedBlocked(seen, agents) {
  // Agents missing this tick keep their last status, so one that blinks out and returns blocked is not new.
  const next = new Map([...(seen ?? []), ...agents.map((a) => [a.address, a.status])]);
  const fresh = seen ? agents.filter((a) => a.status === "blocked" && seen.get(a.address) !== "blocked") : [];
  return { next, fresh };
}

export class Alerts {
  constructor() { this.seen = null; }

  // Called on every tick with the live agents and the model's projects.
  tick(agents, projects) {
    const { next, fresh } = turnedBlocked(this.seen, agents);
    this.seen = next;
    if (!fresh.length || window().active) return;
    for (const a of fresh) {
      const row = projects.flatMap((p) => p.rows.map((r) => [p, r])).find(([, r]) => r.agents.some((x) => x.address === a.address));
      const where = row ? `${row[0].name}${row[1].branch ? ` · ${row[1].branch}` : ""}` : a.title || a.tab_name || "";
      // No -w: exec kills a program after 30 s, and a click on the notification can't be waited for.
      exec("notify-send", ["-a", "Herdr", "--", `${a.program?.name ?? a.app ?? "Agent"} needs you`, where]).catch(() => {});
    }
  }
}
