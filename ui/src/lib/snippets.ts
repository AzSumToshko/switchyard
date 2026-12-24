// The user's own snippets: reading a snippets file in the format VS Code and Zed share, and
// turning a snippet's body into the template CodeMirror fills in (its tab stops are written
// "${1:name}", and it knows nothing of variables or choices). Nothing here touches the page.
//
// A snippet is text to insert. Nothing in it is run: a variable is one of a short fixed list
// (the file's name, today's date), and any other is left out.
import { parseJsonc, type FileProblem } from "./jsonc";

export interface Snippet {
  /** What the file calls it. */
  name: string;
  /** What is typed to get it. */
  prefixes: string[];
  /** The text, in the file's own way of writing tab stops and variables. */
  body: string;
  description?: string;
  /** The languages it is for, in lower case; undefined means every language. */
  scope?: string[];
}

/** More than this in one file is not a set of snippets written by hand; the rest is left out and said so. */
const MAX_SNIPPETS = 2000;

const quoted = (text: string): string => `"${text.length > 60 ? `${text.slice(0, 59)}…` : text}"`;
/** A text, or a list of texts (the lines of a body, the several prefixes), as a list; null for anything else. */
const texts = (value: unknown): string[] | null => (typeof value === "string" ? [value] : Array.isArray(value) && value.every((item) => typeof item === "string") ? (value as string[]) : null);

/**
 * Reads a snippets file: { "Name": { "prefix": "log" or ["a", "b"], "body": "text" or ["line", "line"],
 * "description"?: "...", "scope"?: "typescript,javascript" } }. Comments and a comma after the
 * last item are allowed.
 */
export function readSnippets(text: string): { ok: boolean; snippets: Snippet[]; problems: FileProblem[] } {
  const parsed = parseJsonc(text);
  if (!parsed.ok) return { ok: false, snippets: [], problems: [{ level: "error", line: parsed.line, text: `This cannot be read as JSON. ${parsed.message}` }] };
  if (parsed.value === undefined) return { ok: true, snippets: [], problems: [] };
  if (typeof parsed.value !== "object" || parsed.value === null || Array.isArray(parsed.value)) return { ok: false, snippets: [], problems: [{ level: "error", line: parsed.places.lineOf(parsed.value) ?? 1, text: "Snippets are written as one block in { }: each snippet's name, then the snippet." }] };

  const snippets: Snippet[] = [];
  const problems: FileProblem[] = [];
  for (const [name, held] of Object.entries(parsed.value as Record<string, unknown>)) {
    const line = parsed.places.keyLine(parsed.value, name);
    if (snippets.length >= MAX_SNIPPETS) { problems.push({ level: "problem", line, text: `Only the first ${MAX_SNIPPETS} snippets are used. ${quoted(name)} and what follows are left out.` }); break; }
    if (typeof held !== "object" || held === null || Array.isArray(held)) { problems.push({ level: "problem", line, text: `${quoted(name)} has to be a block in { } with a "prefix" and a "body". It is left out.` }); continue; }
    const given = held as { prefix?: unknown; body?: unknown; description?: unknown; scope?: unknown };
    const prefixes = texts(given.prefix)?.map((prefix) => prefix.trim()).filter(Boolean);
    if (!prefixes?.length) { problems.push({ level: "problem", line, text: `${quoted(name)} has no "prefix" (what is typed to get it), so it could never be offered. It is left out.` }); continue; }
    const lines = texts(given.body);
    if (!lines) { problems.push({ level: "problem", line, text: `${quoted(name)} has no "body": the text to insert, in double quotes, or its lines in [ ]. It is left out.` }); continue; }
    const snippet: Snippet = { name, prefixes: [...new Set(prefixes)], body: lines.join("\n") };
    if (typeof given.description === "string" && given.description.trim()) snippet.description = given.description.trim();
    if (given.scope !== undefined) {
      const scope = typeof given.scope === "string" ? given.scope.split(",").map((language) => language.trim().toLowerCase()).filter(Boolean) : null;
      if (!scope) { problems.push({ level: "problem", line: parsed.places.keyLine(held, "scope") ?? line, text: `The "scope" of ${quoted(name)} has to be language names in one text, with commas between them. The snippet is left out.` }); continue; }
      // An empty scope is no limit, as in VS Code.
      if (scope.length) snippet.scope = scope;
    }
    snippets.push(snippet);
  }
  return { ok: true, snippets, problems };
}

/** Whether a snippet is for a file whose language goes by any of `names` (in lower case). One without a scope is for every file. */
export const scopeAllows = (snippet: Pick<Snippet, "scope">, names: readonly string[]): boolean => !snippet.scope || snippet.scope.some((language) => names.includes(language));

/**
 * How much of a prefix has been typed, for a prefix that does not start like a word ("!", "#if",
 * "<div"): the length of its longest beginning that the text before the cursor ends with. The
 * completion then starts that far back. Zero when none of it is there.
 */
export function typedOf(prefix: string, before: string): number {
  for (let length = Math.min(prefix.length, before.length); length > 0; length--) {
    if (before.endsWith(prefix.slice(0, length))) return length;
  }
  return 0;
}

// ---- a snippet's body ----

/** Where a snippet is being inserted: what its variables are filled from. */
export interface SnippetPlace {
  /** The file's path, with either slash. */
  path?: string;
  now?: Date;
}

const two = (value: number): string => String(value).padStart(2, "0");

/**
 * The variables a body may name. The ones for a file are empty when the place has no file. The
 * clipboard is not read (a page reads it only when the user pastes), so CLIPBOARD is empty.
 */
export function snippetVariables(place: SnippetPlace = {}): Record<string, string> {
  const path = place.path ?? "";
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const file = path.slice(cut + 1);
  const dot = file.lastIndexOf(".");
  const now = place.now ?? new Date();
  return {
    TM_FILENAME: file,
    TM_FILENAME_BASE: dot > 0 ? file.slice(0, dot) : file,
    TM_DIRECTORY: cut > 0 ? path.slice(0, cut) : "",
    TM_FILEPATH: path,
    CURRENT_YEAR: String(now.getFullYear()),
    CURRENT_YEAR_SHORT: two(now.getFullYear() % 100),
    CURRENT_MONTH: two(now.getMonth() + 1),
    CURRENT_DATE: two(now.getDate()),
    CURRENT_HOUR: two(now.getHours()),
    CURRENT_MINUTE: two(now.getMinutes()),
    CURRENT_SECOND: two(now.getSeconds()),
    CLIPBOARD: "",
  };
}

/** A part of a body: plain text, a tab stop (with what it starts as), or a variable (with what stands in when it is empty). */
type Part = { text: string } | { stop: number; inside: Part[] } | { variable: string; inside: Part[] };

/** Past a transform ("/pattern/format/flags"), to the brace that closes the placeholder it is in. Returns the place after that brace. */
function skipTransform(body: string, from: number): number {
  let depth = 0;
  for (let at = from; at < body.length; at++) {
    const char = body[at];
    if (char === "\\") at++;
    else if (char === "$" && body[at + 1] === "{") { depth++; at++; }
    else if (char === "}") { if (depth === 0) return at + 1; depth--; }
  }
  return body.length;
}

/** Reads a body from `from`. `nested` means: inside a placeholder, up to the brace that closes it. */
function readParts(body: string, from: number, nested: boolean): { parts: Part[]; next: number } {
  const parts: Part[] = [];
  let text = "";
  const flush = () => { if (text) { parts.push({ text }); text = ""; } };
  let at = from;
  while (at < body.length) {
    const char = body[at]!;
    if (nested && char === "}") { flush(); return { parts, next: at + 1 }; }
    // A backslash makes the sign after it plain: \$ is a dollar, \} a brace, \\ a backslash.
    if (char === "\\" && (body[at + 1] === "$" || body[at + 1] === "}" || body[at + 1] === "\\")) { text += body[at + 1]; at += 2; continue; }
    if (char !== "$") { text += char; at++; continue; }

    const bare = /^(?:(\d+)|([A-Za-z_]\w*))/.exec(body.slice(at + 1, at + 80));
    if (bare) {
      flush();
      parts.push(bare[1] !== undefined ? { stop: Number(bare[1]), inside: [] } : { variable: bare[2]!, inside: [] });
      at += 1 + bare[0].length;
      continue;
    }
    const braced = body[at + 1] === "{" ? /^(?:(\d+)|([A-Za-z_]\w*))/.exec(body.slice(at + 2, at + 80)) : null;
    if (!braced) { text += char; at++; continue; }
    const after = at + 2 + braced[0].length;
    const make = (inside: Part[]): Part => (braced[1] !== undefined ? { stop: Number(braced[1]), inside } : { variable: braced[2]!, inside });
    const sign = body[after];
    if (sign === "}") { flush(); parts.push(make([])); at = after + 1; }
    else if (sign === ":") { const held = readParts(body, after + 1, true); flush(); parts.push(make(held.parts)); at = held.next; }
    else if (sign === "/") { flush(); parts.push(make([])); at = skipTransform(body, after + 1); }
    else if (sign === "|" && braced[1] !== undefined) {
      // A choice ("${1|one,two|}"): there is no list to pick from here, so it starts as the first one.
      const end = body.indexOf("|}", after + 1);
      if (end < 0) { text += char; at++; continue; }
      const first = /^(?:\\.|[^,\\])*/.exec(body.slice(after + 1, end))![0].replace(/\\(.)/g, "$1");
      flush();
      parts.push(make(first ? [{ text: first }] : []));
      at = end + 2;
    } else { text += char; at++; }
  }
  flush();
  return { parts, next: at };
}

/**
 * A snippet's body as a CodeMirror template. Tab stops keep their numbers and what they start
 * as; a stop written twice shows the same text in both places and is typed in both at once; a
 * variable becomes its value (an unknown or empty one becomes what the body gives in its place,
 * or nothing); a choice starts as its first item. Where the body has no $0, the cursor ends after
 * the snippet. A stop inside another stop's starting text is only text, and so is a stop whose
 * starting text has a brace or a line break in it: the template cannot say either.
 */
export function toTemplate(body: string, place: SnippetPlace = {}): string {
  const values = snippetVariables(place);
  const { parts } = readParts(body, 0, false);

  const plain = (list: Part[]): string => list.map((part) => ("text" in part ? part.text : "stop" in part ? plain(part.inside) : valueOf(part))).join("");
  const valueOf = (part: { variable: string; inside: Part[] }): string => (Object.hasOwn(values, part.variable) && values[part.variable]) || plain(part.inside);

  // What each stop starts as: the first text given for its number, wherever in the body that is.
  const starts = new Map<number, string>();
  const collect = (list: Part[]): void => {
    for (const part of list) {
      if ("text" in part) continue;
      if ("stop" in part) { const start = plain(part.inside); if (start && !starts.has(part.stop)) starts.set(part.stop, start); }
      collect(part.inside);
    }
  };
  collect(parts);

  const literal = (text: string): string => text.replace(/[{}]/g, "\\$&");
  let last = false;
  const out = parts.map((part) => {
    if ("text" in part) return literal(part.text);
    if ("variable" in part) return literal(valueOf(part));
    const start = starts.get(part.stop) ?? "";
    if (/[{}\r\n]/.test(start)) return literal(start);
    if (part.stop === 0) last = true;
    return start ? `\${${part.stop}:${start}}` : `\${${part.stop}}`;
  }).join("");
  return last ? out : `${out}\${0}`;
}
