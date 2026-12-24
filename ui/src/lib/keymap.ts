// The editor's keys: Zed's default keymap as far as it names commands this editor has, and over
// it the user's own keymap file, written in Zed's format. Nothing here touches the page: it
// reads keymaps, says what is wrong with one, and answers "which command is this key".
//
// A keymap only ever names a command. A binding to a name this editor does not have is listed as
// a problem and left out, and the arguments Zed lets a binding carry are never used: a key runs
// the command as it stands in the list of commands, and nothing else.
import type { KeymapSection } from "../../zed/types";
import { parseJsonc, type FileProblem } from "./jsonc";

/** Where a binding holds: anywhere on the Code page, or only while the keyboard is in a file's text. */
export type Scope = "page" | "editor";

/** One shortcut: one keystroke or two in a row ("ctrl-k ctrl-s"), and the command it runs. */
export interface Binding { strokes: string[]; id: string; scope: Scope }
/** A shortcut of the user's own. No command (null) means: this key does nothing here. */
export interface UserBinding { strokes: string[]; id: string | null; scope: Scope; line?: number }

/** The keys in force: the user's first (the later in their file, the earlier here), then what is left of the defaults. */
export interface Keys { mine: UserBinding[]; defaults: Binding[] }

/** Something to tell about a keymap: that it cannot be read, a binding that is left out, or a default key it takes away. */
export type KeymapProblem = FileProblem;

// ---- keystrokes ----

const MODIFIERS = ["ctrl", "alt", "shift", "cmd"] as const;

/** Zed writes a key pressed with Shift as the sign it types: ctrl-" is Ctrl+Shift+', ctrl-? is Ctrl+Shift+/. */
const SHIFTED = new Map(Object.entries({ '"': "'", "?": "/", ">": ".", "<": ",", ":": ";", "{": "[", "}": "]", "|": "\\", "~": "`", _: "-", "+": "=", "!": "1", "@": "2", "#": "3", $: "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0" }));

/** A keystroke as it is written, taken apart: the keys held down, by the names used here, and the key pressed. */
function partsOf(stroke: string): { held: string[]; key: string } {
  const parts = stroke.toLowerCase().split("-");
  // A keystroke that ends in "-" is the minus key itself ("ctrl--").
  let key = parts.pop() ?? "";
  if (key === "" && parts.length && parts[parts.length - 1] === "") { parts.pop(); key = "-"; }
  const plain = SHIFTED.get(key);
  if (plain !== undefined) { key = plain; parts.push("shift"); }
  return { held: parts.map((part) => (part === "control" ? "ctrl" : part === "super" || part === "win" || part === "secondary" ? "ctrl" : part)), key };
}

/** "shift-ctrl-P" and "ctrl-shift-p" are the same keystroke: this is the one way it is written here. */
export function canonical(stroke: string): string {
  const { held, key } = partsOf(stroke);
  return [...MODIFIERS.filter((modifier) => held.includes(modifier)), key].join("-");
}

const CODE_KEYS: Record<string, string> = {
  BracketLeft: "[", BracketRight: "]", Backslash: "\\", Slash: "/", Backquote: "`", Minus: "-", Equal: "=", Comma: ",", Period: ".", Semicolon: ";", Quote: "'",
  ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down", Escape: "escape", Enter: "enter", NumpadEnter: "enter", Backspace: "backspace", Delete: "delete",
  PageUp: "pageup", PageDown: "pagedown", Home: "home", End: "end", Tab: "tab", Space: "space", Insert: "insert",
};

/**
 * The keystroke of a key event, written as Zed's keymap writes it. Letters and signs are taken
 * from where the key is on the keyboard, not from what it types, so the shortcuts are the same
 * on a Cyrillic layout as on a Latin one.
 */
export function strokeOf(event: { code: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }): string | null {
  const { code: at } = event;
  let key: string | undefined;
  if (/^Key[A-Z]$/.test(at)) key = at.slice(3).toLowerCase();
  else if (/^Digit\d$/.test(at)) key = at.slice(5);
  else if (/^F\d{1,2}$/.test(at)) key = at.toLowerCase();
  else key = CODE_KEYS[at];
  if (!key) return null;
  return [event.ctrlKey || event.metaKey ? "ctrl" : "", event.altKey ? "alt" : "", event.shiftKey ? "shift" : "", key].filter(Boolean).join("-");
}

/** The keys a keyboard can send here (what `strokeOf` can answer), by the names a keymap gives them. */
const NAMED_KEYS = new Set(Object.values(CODE_KEYS));
const isKey = (key: string): boolean => /^[a-z0-9]$/.test(key) || /^f([1-9]|1\d|2[0-4])$/.test(key) || NAMED_KEYS.has(key);

/**
 * A keystroke from the user's file, in the one spelling used here; or why it cannot be read. The
 * default keymap is not held to this (a key this keyboard cannot send does no harm there), but
 * the user is told, so that a shortcut that can never fire is not taken for one that works.
 */
export function readStroke(written: string): { stroke: string } | { why: string } {
  const { held, key } = partsOf(written);
  const odd = held.find((part) => part !== "ctrl" && part !== "alt" && part !== "shift");
  if (odd === "cmd") return { why: "there is no Cmd key here: write ctrl" };
  if (odd !== undefined) return { why: odd === "fn" ? "the Fn key cannot be part of a shortcut" : `"${odd}" is not ctrl, alt or shift` };
  if (!key) return { why: "it names no key" };
  if (!isKey(key)) return { why: key.includes("+") ? "the parts of a keystroke are joined with -, as in ctrl-shift-p" : `"${key}" is not a key this editor knows` };
  return { stroke: canonical(written) };
}

/** One keystroke as it is shown: "ctrl-shift-p" is "Ctrl+Shift+P". The key itself may be a minus ("ctrl--"). */
function strokeLabel(stroke: string): string {
  const minus = stroke.endsWith("-");
  const parts = (minus ? stroke.slice(0, -1) : stroke).split("-").filter(Boolean);
  if (minus) parts.push("-");
  return parts.map((part) => (part.length === 1 ? part.toUpperCase() : part[0]!.toUpperCase() + part.slice(1))).join("+");
}
/** A shortcut as it is shown beside a command: "Ctrl+K Ctrl+S". */
export const keysLabel = (strokes: readonly string[]): string => strokes.map(strokeLabel).join(" ");

// ---- contexts ----

// Zed's contexts that mean something here. A binding in any other context (the agent panel, the
// debugger, the terminal) is for a part of Zed this page does not have.
const SCOPES: Record<string, Scope> = { "": "page", Workspace: "page", Pane: "page", Editor: "editor", "Editor && mode == full": "editor", "Editor && !agent_diff": "editor", "Editor && extension == md": "editor", "!AcpThread > Editor && mode == full": "editor", "!Terminal": "page" };
// The same contexts however their spaces are written ("Editor&&mode==full"), for a file typed by hand.
const SPACELESS = new Map(Object.entries(SCOPES).map(([context, scope]) => [context.replace(/\s+/g, ""), scope]));

/** Where the bindings of a block of a keymap hold, or undefined for a context this editor does not have. */
export const scopeOf = (context: string | undefined): Scope | undefined => SPACELESS.get((context ?? "").replace(/\s+/g, ""));

// ---- the default keymap ----

/**
 * The bindings of Zed's default keymap that name a command this editor has. `notTaken` are first
 * keystrokes that stay with Switchyard; `extra` are keys for what Zed leaves to its menus, used
 * only for a command the keymap gave no key at all.
 */
export function defaultBindings(sections: readonly KeymapSection[], known: (id: string) => boolean, options: { notTaken?: ReadonlySet<string>; extra?: readonly (readonly [keys: string, id: string])[] } = {}): Binding[] {
  const bindings: Binding[] = [];
  for (const section of sections) {
    const scope = SCOPES[section.context ?? ""];
    if (!scope) continue;
    for (const [keys, action] of Object.entries(section.bindings)) {
      const id = typeof action === "string" ? action : Array.isArray(action) ? action[0] : null;
      if (!id || !known(id)) continue;
      const strokes = keys.trim().split(/\s+/).map(canonical);
      if (strokes.length > 2 || options.notTaken?.has(strokes[0]!)) continue;
      bindings.push({ strokes, id, scope });
    }
  }
  for (const [keys, id] of options.extra ?? []) {
    if (!bindings.some((binding) => binding.id === id)) bindings.push({ strokes: [keys], id, scope: "page" });
  }
  return bindings;
}

// ---- the user's keymap ----

export interface UserKeymap {
  /** False when the text could not be read as a keymap at all; nothing of it is to be used then. */
  ok: boolean;
  /** The bindings, in the order of the file. */
  bindings: UserBinding[];
  problems: KeymapProblem[];
}

const quoted = (text: string): string => `"${text.length > 60 ? `${text.slice(0, 59)}…` : text}"`;

/**
 * Reads a keymap file in Zed's format: a list of blocks, each with an optional "context" and its
 * "bindings" of keystrokes to a command's name, to [name, arguments] or to null. Comments and a
 * comma after the last item are allowed, as in Zed. `known` says whether a name is a command here.
 */
export function readUserKeymap(text: string, known: (id: string) => boolean): UserKeymap {
  const parsed = parseJsonc(text);
  if (!parsed.ok) return { ok: false, bindings: [], problems: [{ level: "error", line: parsed.line, text: `This cannot be read as JSON. ${parsed.message}` }] };
  if (parsed.value === undefined) return { ok: true, bindings: [], problems: [] };
  if (!Array.isArray(parsed.value)) return { ok: false, bindings: [], problems: [{ level: "error", line: parsed.places.lineOf(parsed.value) ?? 1, text: "A keymap is a list of blocks: it starts with [ and ends with ]." }] };

  const bindings: UserBinding[] = [];
  const problems: KeymapProblem[] = [];
  for (const [index, section] of (parsed.value as unknown[]).entries()) {
    const at = parsed.places.itemLine(parsed.value, index);
    if (typeof section !== "object" || section === null || Array.isArray(section)) { problems.push({ level: "problem", line: at, text: "Each item of the list is a block in { } with \"bindings\" in it. This one is not, and is left out." }); continue; }
    const block = section as { context?: unknown; bindings?: unknown };
    const held = block.bindings;
    if (typeof held !== "object" || held === null || Array.isArray(held)) { problems.push({ level: "problem", line: at, text: "This block has no \"bindings\", so there is nothing in it to use." }); continue; }
    const entries = Object.entries(held as Record<string, unknown>);
    if (block.context !== undefined && typeof block.context !== "string") { problems.push({ level: "problem", line: parsed.places.keyLine(block, "context") ?? at, text: "A context is a name in double quotes. This block is left out." }); continue; }
    const scope = scopeOf(block.context);
    if (!scope) {
      problems.push({ level: "note", line: parsed.places.keyLine(block, "context") ?? at, text: `The context ${quoted(block.context ?? "")} is for a part of Zed this editor does not have. ${entries.length === 1 ? "Its binding is" : `Its ${entries.length} bindings are`} not used. Editor, Workspace and Pane are understood, and a block without a context holds everywhere.` });
      continue;
    }
    for (const [keys, action] of entries) {
      const line = parsed.places.keyLine(held, keys);
      const written = keys.trim().split(/\s+/).filter(Boolean);
      if (!written.length) { problems.push({ level: "problem", line, text: "A binding without a key is left out." }); continue; }
      if (written.length > 2) { problems.push({ level: "problem", line, text: `${quoted(keys)} has ${written.length} steps. A shortcut here is one keystroke, or two in a row.` }); continue; }
      const strokes: string[] = [];
      let unread = "";
      for (const one of written) {
        const read = readStroke(one);
        if ("why" in read) { unread = written.length > 1 ? `${quoted(keys)} cannot be read as keys: in ${quoted(one)}, ${read.why}.` : `${quoted(keys)} cannot be read as a key: ${read.why}.`; break; }
        strokes.push(read.stroke);
      }
      if (unread) { problems.push({ level: "problem", line, text: unread }); continue; }

      let id: string | null;
      if (action === null) id = null;
      else if (typeof action === "string") id = action;
      else if (Array.isArray(action) && typeof action[0] === "string") {
        id = action[0];
        // Zed lets a binding hand its action something (which task to start, which text to type). Nothing of that is taken here.
        if (action.length > 1 && known(id)) problems.push({ level: "note", line, text: `What comes after ${quoted(id)} in the brackets is not used here. The key runs the command as it is.` });
      } else { problems.push({ level: "problem", line, text: `${quoted(keys)} has to name a command in double quotes, or be null to take the key away.` }); continue; }
      if (id !== null && !known(id)) { problems.push({ level: "problem", line, text: `${quoted(id)} is not a command of this editor, so ${quoted(keys)} is left as it was.` }); continue; }
      // A key with neither Ctrl nor Alt types or moves the cursor. The user may mean it (Vim's keys are such), so it is only said.
      if (id !== null && !/^(ctrl|alt)-/.test(strokes[0]!) && !/^(shift-)?f\d+$/.test(strokes[0]!)) problems.push({ level: "note", line, text: `${quoted(keys)} is pressed without Ctrl or Alt. In a file's text it no longer types or moves the cursor: it runs the command.` });
      bindings.push({ strokes, id, scope, ...(line === undefined ? {} : { line }) });
    }
  }
  return { ok: true, bindings, problems };
}

/** A binding of the user's holds where a default one does when it is for the whole page, or both are for the same place. */
const covers = (mine: Scope, other: Scope): boolean => mine === "page" || mine === other;
const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((stroke, index) => stroke === b[index]);

/**
 * The keys in force once the user's bindings are laid over the defaults. Of two bindings of the
 * user's to the same keys in the same place the later one holds, as in Zed. A default goes when
 * the user gave its keys another meaning (or none) wherever it held; so does a one-key default
 * whose key the user made the first step of a two-step shortcut, and a two-step default whose
 * first step the user gave a command of its own. What that takes away is told in `notes`.
 */
export function mergeKeymaps(defaults: readonly Binding[], user: readonly UserBinding[]): { keys: Keys; notes: KeymapProblem[] } {
  const notes: KeymapProblem[] = [];
  const mine: UserBinding[] = [];
  for (const binding of [...user].reverse()) {
    if (!mine.some((later) => later.scope === binding.scope && same(later.strokes, binding.strokes))) mine.push(binding);
  }
  // A key that is a shortcut by itself is used at once, so it cannot also start a longer one.
  const reachable = mine.filter((binding) => {
    if (binding.strokes.length !== 2) return true;
    const alone = mine.find((other) => other.strokes.length === 1 && other.id !== null && other.strokes[0] === binding.strokes[0] && covers(other.scope, binding.scope));
    if (alone) notes.push({ level: "problem", line: binding.line, text: `"${binding.strokes.join(" ")}" can never be reached: "${alone.strokes[0]}" is a shortcut by itself in this file${alone.line ? ` (line ${alone.line})` : ""}.` });
    return !alone;
  });

  const left: Binding[] = [];
  for (const binding of defaults) {
    const taken = reachable.find((other) => covers(other.scope, binding.scope) && (same(other.strokes, binding.strokes)
      || (other.id !== null && other.strokes[0] === binding.strokes[0] && other.strokes.length !== binding.strokes.length)));
    if (!taken) { left.push(binding); continue; }
    // Saying "these keys ran X before" for the same keys would be noise; the shorter and the longer shortcut are worth a word.
    if (!same(taken.strokes, binding.strokes)) notes.push({ level: "note", line: taken.line, text: `${keysLabel(binding.strokes)} no longer runs ${binding.id}: ${keysLabel([binding.strokes[0]!])} is now ${taken.strokes.length === 1 ? "a shortcut by itself" : "the first step of a shortcut of yours"}.` });
  }
  // A key taken away that nothing was on is likely a slip (another context, another spelling), so it is said.
  for (const binding of reachable) {
    if (binding.id !== null || defaults.some((other) => same(other.strokes, binding.strokes) && covers(binding.scope, other.scope))) continue;
    const elsewhere = defaults.some((other) => same(other.strokes, binding.strokes));
    notes.push({ level: "note", line: binding.line, text: `Nothing is on "${binding.strokes.join(" ")}" ${elsewhere ? "in a file's text, so there is nothing to take away there. It is a key of the whole page: take it away in a block without a context" : "by default, so there is nothing to take away"}.` });
  }
  return { keys: { mine: reachable, defaults: left }, notes };
}

/** The keys shown beside a command: the user's own if they gave it any, else the default. Undefined when it has none. */
export function keysOf(keys: Keys, id: string): string[] | undefined {
  return (keys.mine.find((binding) => binding.id === id) ?? keys.defaults.find((binding) => binding.id === id))?.strokes;
}

/** What a key press leads to, in the order to try it: commands to run until one applies, then (`wait`) holding the key as the first step of a shortcut. */
export type Step = { run: string } | { wait: true };

/**
 * What to do with a keystroke. `scopes` are the places the keyboard is in, nearest first (a
 * file's text, then the page); `first` is the keystroke held from before, when this one is the
 * second step of a shortcut. The user's bindings are asked before the defaults, whatever the
 * place: their keymap is the last word. A shortcut they bound to nothing is not looked for any
 * further, so the key goes on to whatever else wants it.
 */
export function stepsFor(keys: Keys, scopes: readonly Scope[], first: string | null, stroke: string): Step[] {
  const steps: Step[] = [];
  const wanted = first === null ? [stroke] : [first, stroke];
  let silenced = false;
  for (const group of [keys.mine, keys.defaults] as const) {
    if (!silenced) {
      for (const scope of scopes) {
        const found = group.find((binding) => binding.scope === scope && same(binding.strokes, wanted));
        if (!found) continue;
        if (found.id === null) { silenced = true; break; }
        steps.push({ run: found.id });
      }
    }
    // A key bound to nothing by itself may still be the first step of a longer shortcut.
    if (first === null && group.some((binding) => binding.strokes.length === 2 && binding.strokes[0] === stroke && binding.id !== null && scopes.includes(binding.scope))) {
      steps.push({ wait: true });
      return steps;
    }
  }
  return steps;
}
