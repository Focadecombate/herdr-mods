// Prompts: a palette of saved prompts. Opened with `mod.open:prompts` (Alt+Shift+P) as a
// dialog. Enter sends the picked prompt to the agent that was focused when it opened.
// Prompts come from <appHome>/prompts.json (shape in prompts.js). Type to filter, ↑/↓ to
// move, Esc to close.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { appHome, closeOverlay, focused, hc, notify, props, readTextFile, settings, theme } from "herdr";
import { filterPrompts, parsePrompts, DEFAULTS } from "./prompts.js";

const ICON = (name) => `mods/workspace-chrome/${name}.svg`;
const ROW = 34;
const filePath = () => `${appHome()}/prompts.json`;

export default class Prompts extends View {
  init(_props, cx) {
    // Read before the dialog takes focus: afterwards focused() is this dialog.
    this.target = focused()?.agent ?? null;
    this.loaded = false;
    this.sent = false;
    this.prompts = DEFAULTS;
    this.problem = null;
    this.at = 0;
    this.top = 0;
    this.fits = 6;
    this.input = InputState.new({ placeholder: "Send a prompt to the focused agent…" });
    this.input.on("change", (_e, cx) => { this.at = 0; this.top = 0; cx.notify(); });
    this.input.on("submit", () => this.send(this.rows()[this.at]));
    this.input.focus();
    cx.timer.after(300, () => this.input.focus());
    cx.spawn(async (cx) => {
      const path = filePath();
      try {
        ({ prompts: this.prompts, problem: this.problem } = parsePrompts(await readTextFile(path), path));
      } catch (e) {
        this.problem = `${path}: ${e?.message ?? e}, showing defaults.`;
      }
      this.loaded = true;
      cx.notify();
    });
  }

  rows() {
    return filterPrompts(this.prompts, this.input.value());
  }

  close() {
    closeOverlay(props().overlay);
  }

  send(p) {
    if (!p || !this.target || !this.loaded || this.sent) return;
    this.sent = true;
    this.close();
    const fail = (body) => notify({ title: `Could not send ${p.name}`, body, level: "warning" });
    // "--" keeps a prompt starting with "-" from being read as a flag. hc prints its error JSON to stdout.
    hc(["send", this.target, "--", p.text]).then(
      (r) => { if (r.code !== 0) fail((r.stderr.trim() || r.stdout.trim())); },
      (e) => fail(String(e?.message ?? e)),
    );
  }

  move(by) {
    const n = this.rows().length;
    if (n) this.at = (this.at + by + n) % n;
  }

  follow(n) {
    if (this.at < this.top) this.top = this.at;
    if (this.at >= this.top + this.fits) this.top = this.at - this.fits + 1;
    this.top = Math.max(0, Math.min(this.top, n - this.fits));
  }

  row(t, p, i) {
    return h_flex().id(`prompts-${i}`).h(ROW).flex_none().mx(6).px(10).gap(8).items_center().rounded(7).cursor_pointer()
      .when(i === this.at, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
      .on_click(() => this.send(p))
      .child(div().flex_none().max_w(200).truncate().text_color(t.foreground).font_semibold().child(p.name))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(p.text.replace(/\s+/g, " ")));
  }

  render() {
    const t = theme();
    const rows = this.rows();
    this.at = Math.max(0, Math.min(this.at, rows.length - 1));
    this.follow(rows.length);
    const note = (text) => div().mx(14).flex_none().text_size(11.5).text_color(t.blocked).child(text);
    return v_flex()
      .id("prompts")
      .on_key_down((e, cx) => {
        if (e.key === "escape") this.close();
        else if (e.key === "down" || (e.key === "n" && e.modifiers.control)) this.move(1);
        else if (e.key === "up" || (e.key === "p" && e.modifiers.control)) this.move(-1);
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .size_full().pt(14).pb(8).gap(10).bg(t.popover).text_color(t.foreground).text_size(13)
      .child(h_flex().mx(14).h(38).flex_none().px(12).gap(10).items_center().rounded(9).border(1)
        .border_color(t.accent).bg(t.background)
        .child(svg(ICON("search")).size(15).flex_none().text_color(t.dim))
        .child(Input.new(this.input).flex_1().text_size(13.5).text_color(t.foreground))
        .child(div().flex_none().text_size(11).text_color(t.dim).child("Esc")))
      .when(!this.target, (el) => el.child(note("No agent is focused, so nothing will be sent.")))
      .when(Boolean(this.problem), (el) => el.child(note(this.problem)))
      .child(rows.length
        ? v_flex().id("prompts-list").flex_1().min_h(0).overflow_hidden()
          .on_size_change((size, cx) => {
            const fits = Math.max(1, Math.floor(size.height / (settings().zoom ?? 1) / ROW));
            if (fits !== this.fits) { this.fits = fits; cx.notify(); }
          })
          .on_scroll_wheel((e, cx) => {
            const step = e.delta.y < 0 ? 1 : e.delta.y > 0 ? -1 : 0;
            this.top = Math.max(0, Math.min(this.top + step, rows.length - this.fits));
            this.at = Math.max(this.top, Math.min(this.at, this.top + this.fits - 1));
            cx.notify();
          })
          .children(rows.slice(this.top, this.top + this.fits).map((p, k) => this.row(t, p, this.top + k)))
        : div().flex_1().px(20).pt(8).text_color(t.dim).child("Nothing matches."))
      .child(div().mx(14).flex_none().truncate().text_size(11).text_color(t.dim).child(`Edit ${filePath()}`));
  }
}
