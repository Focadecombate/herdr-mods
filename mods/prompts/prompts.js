// Parsing and filtering for the prompts palette, kept apart from the UI so Node can test it.

export const DEFAULTS = ["/code-review", "/verify", "/pr-comments", "/simplify"].map((s) => ({ name: s, text: s }));

// The file's text as { prompts, problem }. A missing file (null) gives the defaults; bad
// JSON or a wrong shape gives the defaults plus one line saying so.
export function parsePrompts(text, path) {
  if (text === null) return { prompts: DEFAULTS, problem: null };
  const bad = (why) => ({ prompts: DEFAULTS, problem: `${path}: ${why}, showing defaults.` });
  let data;
  try { data = JSON.parse(text); } catch { return bad("not valid JSON"); }
  const ok = Array.isArray(data) && data.every((p) => p && typeof p.name === "string" && typeof p.text === "string");
  return ok ? { prompts: data, problem: null } : bad('expected an array of { "name", "text" }');
}

// Prompts whose name or text contains the query, case-insensitive.
export function filterPrompts(prompts, query) {
  const q = query.trim().toLowerCase();
  return q ? prompts.filter((p) => `${p.name}\n${p.text}`.toLowerCase().includes(q)) : prompts;
}
