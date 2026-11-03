// Neovim: Alt+E toggles nvim beside the focused pane, in that pane's folder, one per tab.
// Hiding parks the terminal (the pane goes, nvim keeps running); the next press gives it a
// pane again. The terminal itself is the record: it carries the label herdr-mods.nvim=<tab>,
// and `hc ls --label` lists only live ones. Opened with `mod.open:nvim` (keys.json): a
// 1px frameless popup that toggles on init and closes itself, because a mod with place
// "none" is not loaded for an `nvim.toggle` key command to reach.

import { View, div } from "gpui-kit";
import { exec, hc, run, focused, panes, closeOverlay, notify, props } from "herdr";
import { LABEL, decide } from "./toggle.js";

// When the last start began. A second press while one is starting would start another; the
// guard expires so a spawn cancelled with its popup cannot block Alt+E until reload.
let startedAt = 0;

// A herdr-app or hc result's stdout, or an Error carrying why it failed (hc prints its error JSON to stdout).
function out(r) {
  if (r.code !== 0) throw new Error(r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`);
  return r.stdout;
}

async function liveNvim(tab) {
  const found = JSON.parse(out(await hc(["ls", "--label", `${LABEL}=${tab}`, "--json"])) || "{}").terminals?.[0];
  if (!found) return null;
  return { address: found.address, shown: panes().some((p) => p.terminal === found.address) };
}

// `focus` is read by the caller before the popup takes focus.
async function toggle(focus) {
  if (Date.now() - startedAt < 5000) return;
  startedAt = Date.now();
  try {
    const act = decide(focus, focus?.tab ? await liveNvim(focus.tab) : null);
    if (act.do === "park") run("terminal.park", { terminal: act.terminal });
    else if (act.do === "keep") {
      run("terminal.keep", { terminal: act.terminal, place: "right" });
      run("pane.focus", { terminal: act.terminal });
    } else if (act.do === "start") {
      const args = { direction: "right", pane: act.pane, argv: ["nvim", "."] };
      const { terminal } = JSON.parse(out(await exec("herdr-app", ["do", "pane.split", JSON.stringify(args)])));
      try {
        out(await hc(["label", terminal, `${LABEL}=${act.tab}`]));
      } catch (e) {
        await hc(["kill", terminal]).catch(() => {});
        throw e;
      }
    }
  } catch (e) {
    notify({ title: `Neovim: ${e?.message ?? e}` });
  } finally {
    startedAt = 0;
  }
}

export default class Nvim extends View {
  init(_props, cx) {
    const overlay = props()?.overlay;
    const focus = focused();
    cx.spawn(async () => {
      await toggle(focus);
      closeOverlay(overlay);
    });
  }

  render() {
    return div();
  }
}
