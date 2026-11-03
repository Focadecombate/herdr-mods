// Neovim: Alt+E toggles nvim beside the focused pane, in that pane's folder, one per tab.
// Hiding parks the terminal (the pane goes, nvim keeps running); the next press gives it a
// pane again. The terminal itself is the record: it carries the label herdr-mods.nvim=<tab>,
// and `hc ls --label` lists only live ones. Opened with `mod.open:nvim` (keys.json): a
// 1px frameless popup that toggles on init and closes itself, because a mod with place
// "none" is not loaded for an `nvim.toggle` key command to reach.

import { View, div } from "gpui-kit";
import { exec, hc, run, focused, panes, closeOverlay, notify, props } from "herdr";
import { LABEL, decide } from "./toggle.js";

// A second press while the first is still starting nvim would start another.
let busy = false;

async function liveNvim(tab) {
  const r = await hc(["ls", "--label", `${LABEL}=${tab}`, "--json"]);
  const found = JSON.parse(r.stdout || "{}").terminals?.[0];
  if (!found) return null;
  return { address: found.address, shown: panes().some((p) => p.terminal === found.address) };
}

async function toggle() {
  if (busy) return;
  busy = true;
  try {
    const focus = focused();
    const act = decide(focus, focus?.tab ? await liveNvim(focus.tab) : null);
    if (act.do === "park") run("terminal.park", { terminal: act.terminal });
    else if (act.do === "keep") {
      run("terminal.keep", { terminal: act.terminal, place: "right" });
      run("pane.focus", { terminal: act.terminal });
    } else if (act.do === "start") {
      const args = { argv: ["nvim", "."], folder: act.folder, place: "right" };
      const r = await exec("herdr-app", ["do", "terminal.open", JSON.stringify(args)]);
      await hc(["label", JSON.parse(r.stdout).terminal, `${LABEL}=${act.tab}`]);
    }
  } catch (e) {
    notify({ title: `Neovim: ${e?.message ?? e}` });
  } finally {
    busy = false;
  }
}

export default class Nvim extends View {
  init(_props, cx) {
    const overlay = props()?.overlay;
    cx.spawn(async () => {
      await toggle();
      closeOverlay(overlay);
    });
  }

  render() {
    return div();
  }
}
