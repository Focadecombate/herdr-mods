export const LABEL = "herdr-mods.nvim";

// What Alt+E does for the focused tab. `nvim` is the tab's live nvim terminal ({ address,
// shown }) or null; `focus` is herdr's focused(). Pure, so the three states are testable.
export function decide(focus, nvim) {
  if (!focus?.tab) return { do: "none" };
  if (nvim) return nvim.shown ? { do: "park", terminal: nvim.address } : { do: "keep", terminal: nvim.address };
  if (!focus.terminal || !focus.cwd) return { do: "none" };
  return { do: "start", tab: focus.tab, folder: focus.cwd };
}
