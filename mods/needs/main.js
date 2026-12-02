// Needs: the right-panel tab listing what needs the user in each orchestrator program, oldest
// first, then the program's last decisions. The Projects mod reads each lead's needs.json
// (herdr-orchestrate's needs.py rewrites it every 5 minutes) and shares it as "orch.needs".
// A click on the program focuses the lead; a click on a need also pastes its text into the
// lead's input (through the clipboard, without Enter), so the user answers right after it.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { run, shared, theme } from "herdr";

// How long a need has been open: 5m, 3h, 2d.
function age(iso) {
  const m = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60000));
  return m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}

function program(lead, t) {
  const focus = () => run("agent.focus", { terminal: lead.address });
  const fill = (text) => (_e, cx) => {
    cx.write_to_clipboard(text);
    focus();
    run("terminal.paste");
  };
  const header = h_flex().id(`lead-${lead.address}`).h(28).px(8).gap(7).items_center().rounded(6).cursor_pointer()
    .hover((el) => el.bg(t.hover)).on_click(focus)
    .child(div().flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground).child(lead.program))
    .child(div().flex_none().text_size(11).text_color(lead.stale ? t.blocked : t.dim)
      .child(`${lead.name} · ${lead.stale ? "stale, " : ""}checked ${age(lead.updated)} ago`));
  const needs = lead.needs.length
    ? lead.needs.map((n, i) => h_flex().id(`need-${lead.address}-${i}`).min_h(24).px(8).gap(8).items_start().rounded(6)
      .cursor_pointer().hover((el) => el.bg(t.hover)).on_click(fill(n.text))
      .child(div().flex_none().w(26).pt(1).text_size(10.5).text_color(age(n.first_seen).endsWith("d") ? t.blocked : t.dim).child(age(n.first_seen)))
      .child(div().flex_1().min_w(0).text_size(12).text_color(n.kind === "source-stale" ? t.dim : t.foreground).child(n.text)))
    : [div().px(8).text_size(12).text_color(t.dim).child("Nothing needs you.")];
  const decided = (lead.decisions ?? []).map((d, i) => div().id(`dec-${lead.address}-${i}`).px(8).text_size(11)
    .text_color(t.dim).child(`decided: ${d.decision} -> ${d.why}`));
  return v_flex().gap(2).pb(8).border_b(1).border_color(t.border)
    .child(header).children(needs)
    .when(decided.length > 0, (el) => el.child(div().px(8).pt(4).text_size(10.5).text_color(t.muted).child("Last decisions")).children(decided));
}

export default class Needs extends View {
  init(_props, cx) {
    cx.timer.every(15000, (cx) => cx.notify()); // ages move even when the list does not
  }

  render() {
    const t = theme();
    const leads = shared("orch.needs") ?? [];
    return v_flex().id("needs").size_full().bg(t.chrome).text_size(12.5).p(8).gap(8).overflow_y_scroll()
      .child(h_flex().h(24).px(8).gap(6).items_center().text_size(11.5).text_color(t.dim)
        .child(svg("mods/needs/needs.svg").size(13)).child(div().flex_1().child("What needs you")))
      .when(leads.length === 0, (el) => el.child(div().px(8).text_color(t.dim)
        .child("No orchestrator lead with a needs list. A lead gets one with orch needs repos add.")))
      .children(leads.map((lead) => program(lead, t)));
  }
}
