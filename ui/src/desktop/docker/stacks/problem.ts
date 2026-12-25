// Where in a compose file the thing is that compose complains about. It names a line when the
// YAML itself is wrong, and otherwise the part by its path ("services.web.ports.1") or a service
// by its name. Pure, so it is tested without a page.

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const indent = (line: string): number => line.length - line.trimStart().length;
const said = (line: string): boolean => line.trim() !== "" && !line.trimStart().startsWith("#");

/** The line (from zero) of a key or, for a number, of an item of a list, among the lines that belong to the line `at`; -1 for none. */
function under(lines: string[], at: number, name: string): number {
  const outer = at < 0 ? -1 : indent(lines[at]!);
  let inner: number | null = null;
  let item = 0;
  for (let index = at + 1; index < lines.length; index++) {
    const line = lines[index]!;
    if (!said(line)) continue;
    const dash = /^\s*-(\s|$)/.test(line);
    // A list may stand as far out as the key it belongs to.
    if (indent(line) < outer || (indent(line) === outer && !dash)) return -1;
    inner ??= indent(line);
    if (indent(line) !== inner) continue;
    if (/^\d+$/.test(name) && dash) { if (item++ === Number(name)) return index; }
    else if (new RegExp(`^\\s*(["']?)${escape(name)}\\1\\s*:`).test(line)) return index;
  }
  return -1;
}

/** The line, from one, that a message is about; null when it does not say. */
export function lineOf(message: string, text: string): number | null {
  if (!text) return null;
  const lines = text.split("\n");
  const named = /\bline (\d+)/i.exec(message);
  if (named) return Math.max(1, Math.min(lines.length, Number(named[1])));
  // The longest path in it, followed as far as the file goes along.
  const path = [...message.matchAll(/\b(?:services|networks|volumes|configs|secrets)(?:\.[\w-]+)+/g)].map((match) => match[0].split(".")).sort((a, b) => b.length - a.length)[0]
    ?? (/\bservice "([\w.-]+)"/.test(message) ? ["services", /\bservice "([\w.-]+)"/.exec(message)![1]!] : null);
  if (!path) return null;
  let at = -1;
  for (const part of path) { const next = under(lines, at, part); if (next < 0) break; at = next; }
  // "additional properties 'imagee' not allowed": the word itself is what is wrong.
  const word = /propert(?:y|ies) '?([\w-]+)'?/i.exec(message)?.[1];
  const wrong = at >= 0 && word ? under(lines, at, word) : -1;
  // Nothing but the heading was found: that says no more than the message does.
  return wrong >= 0 ? wrong + 1 : at > 0 && indent(lines[at]!) > 0 ? at + 1 : null;
}
