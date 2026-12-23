// A window as an agent reads it, and how the agent says which control it means. The helper hands
// over every control it found; here that is thinned to what matters, written out within a budget,
// compared with the last look, and searched. Works on plain lists, so it is tested without a desktop.
import type { Box, Node, Point } from "./protocol";

export interface Item extends Node {
  /** "d12": the name an agent uses for it, the same as long as the control lives. */
  ref: string;
  /** Where its nearest kept container is in the list; -1 at the top. */
  parent: number;
}

const CONTROLS = new Set(["button", "checkbox", "combobox", "textbox", "link", "listitem", "menuitem", "radio", "slider", "spinbutton", "tab", "treeitem", "row", "document"]);
const FIELDS = new Set(["textbox", "combobox", "spinbutton", "slider", "document", "checkbox"]);
/** Boxes around other things: worth a line only when they have a name or something can be done with them. */
const WRAPPERS = new Set(["pane", "group", "custom", "window", "list", "tree", "tablist", "toolbar", "menu", "menubar", "status", "header", "grid", "table"]);
const ROLES = new Set([...CONTROLS, ...WRAPPERS, "text", "img", "progressbar", "columnheader", "tooltip", "calendar"]);

export const has = (item: Pick<Node, "states">, state: string) => (item.states ?? []).includes(state);
export const can = (item: Pick<Node, "can">, what: string) => (item.can ?? []).includes(what);
const works = (item: Node) => ["invoke", "toggle", "select", "expand", "value", "range"].some((what) => can(item, what));
export const isControl = (item: Node) => CONTROLS.has(item.role) || (works(item) && !WRAPPERS.has(item.role)) || ((item.role === "custom" || item.role === "group" || item.role === "pane") && (can(item, "invoke") || can(item, "toggle") || can(item, "value")));
const isContainer = (item: Node) => WRAPPERS.has(item.role) && !isControl(item);

const clean = (text: string | undefined) => (text ?? "").replace(/\s+/g, " ").trim();
/** Names are compared without the marks that differ between what is seen and what a program calls it: "&Save as…" is "save as". */
export const norm = (text: string | undefined) => clean(text).replace(/&(?=\S)/g, "").replace(/(\u2026|\.\.\.)$/, "").replace(/\t.*$/, "").trim().toLowerCase();
export const quote = (text: string, max = 80) => {
  const flat = clean(text);
  return `"${(flat.length > max ? `${flat.slice(0, max - 1)}…` : flat).replace(/"/g, "'")}"`;
};

/**
 * Leaves out what tells an agent nothing: nameless wrappers, a button's own caption repeated as a
 * text inside it, pictures without a name. Depth is counted over what is left.
 */
export function compact(nodes: Node[], refFor: (id: string) => string): Item[] {
  const out: Item[] = [];
  /** Open ancestors: the raw depth, and where the nearest kept one is in `out`. */
  const stack: { depth: number; at: number; shut?: boolean }[] = [];
  for (const node of nodes) {
    while (stack.length && stack.at(-1)!.depth >= node.depth) stack.pop();
    // What a closed menu would show can be chosen, but is not in view.
    const shut = stack.at(-1)?.shut ?? false;
    const parent = stack.at(-1)?.at ?? -1;
    const above = parent >= 0 ? out[parent]! : undefined;
    const name = clean(node.name);
    const inPopup = node.popup !== undefined && node.depth === 0;
    let keep = true;
    if (WRAPPERS.has(node.role) && !isControl(node)) keep = Boolean(name) || can(node, "scroll") || inPopup;
    else if (node.role === "img" || node.role === "text" || node.role === "tooltip" || node.role === "columnheader") keep = Boolean(name || (node.role === "text" && node.value)) || works(node);
    // Said already by what it is in.
    if (keep && above && (node.role === "text" || node.role === "img") && !works(node) && isControl(above) && (norm(above.name).includes(norm(name)) || norm(above.value).includes(norm(name)))) keep = false;
    if (keep && above && isContainer(node) && name && norm(above.name) === norm(name) && isContainer(above) && !can(node, "scroll")) keep = false;
    if (!keep) {
      stack.push({ depth: node.depth, at: parent, shut });
      continue;
    }
    const states = shut && !has(node, "offscreen") ? [...(node.states ?? []), "offscreen"] : node.states;
    out.push({ ...node, ...(states ? { states } : {}), name, ref: refFor(node.id), depth: above ? above.depth + 1 : 0, parent });
    stack.push({ depth: node.depth, at: out.length - 1, shut: shut || (node.role === "menuitem" && has(node, "collapsed")) });
  }
  return out;
}

/** States worth a word: the ones that are not how such a control usually is. */
const shownStates = (item: Item) => (item.states ?? []).filter((state) => state !== "offscreen" && state !== "unchecked" && !(state === "collapsed" && item.role !== "combobox" && item.role !== "treeitem"));

/** One control as one line, as in a snapshot and in every message that names it. */
export function line(item: Item, valueMax = 80): string {
  if (isContainer(item)) return `[${item.role}${item.name ? ` ${quote(item.name, 60)}` : ""}${can(item, "scroll") ? ` ${item.ref}, scrolls${item.scrolled !== undefined ? `, at ${item.scrolled}%` : ""}` : ""}]`;
  if (item.role === "text" && !works(item)) return quote(item.name || item.value || "", 160).slice(1, -1);
  let out = `${item.ref} ${item.role}`;
  out += item.name ? ` ${quote(item.name)}` : item.hint ? ` (unnamed, ${quote(item.hint, 50)})` : item.aid && !/^\d+$/.test(item.aid) ? ` (unnamed, id=${item.aid})` : " (unnamed)";
  // A link's value is its address, a list entry's is often its name again.
  if (item.value !== undefined && item.value !== "" && norm(item.value) !== norm(item.name)) out += ` = ${quote(item.value, valueMax)}${(item.length ?? item.value.length) > valueMax ? ` (${item.length ?? item.value.length} characters)` : ""}`;
  const extra = shownStates(item);
  if (item.keys) extra.push(item.keys);
  if (extra.length) out += ` [${extra.join(", ")}]`;
  return out;
}

export interface Written {
  text: string;
  /** Where to read on, when it did not all fit. */
  next?: number;
}

/** The controls as text: one line each, indented, long lists summed up, within the budget. */
export function write(items: Item[], options: { budget?: number; offset?: number; hidden?: boolean; valueMax?: number } = {}): Written {
  const budget = Math.min(Math.max(options.budget ?? 6000, 300), 60_000);
  const shown = (item: Item) => options.hidden || !has(item, "offscreen");
  const lines: string[] = [];
  let used = 0;
  let next: number | undefined;
  let hidden = 0;
  for (let i = options.offset ?? 0; i < items.length; i++) {
    const item = items[i]!;
    if (!shown(item)) {
      hidden++;
      continue;
    }
    // Rows of a list, one after the other: the first few say what they are like.
    let run = 1;
    if (item.role !== "text") while (i + run < items.length && items[i + run]!.role === item.role && items[i + run]!.parent === item.parent && !isContainer(item)) run++;
    const pad = "  ".repeat(Math.min(item.depth, 8));
    const cut = run > 20 && !options.offset;
    // The first few in view say what the entries are like; the note names the rest, which the next offset starts with.
    let end = i;
    if (cut) for (let seen = 0; end < i + run - 1 && seen < 8; end++) if (shown(items[end]!)) seen++;
    const part = cut ? items.slice(i, end) : [item];
    const texts = part.filter(shown).map((entry) => pad + line(entry, options.valueMax));
    if (cut) texts.push(`${pad}… ${i + run - end} more ${item.role}s like these (${items[end]!.ref} to ${items[i + run - 1]!.ref}); find="…" looks among them, offset=${end} reads on`);
    const size = texts.reduce((sum, text) => sum + text.length + 1, 0);
    if (used + size > budget) {
      next = i;
      break;
    }
    lines.push(...texts);
    used += size;
    if (cut) i += run - 1;
  }
  if (next !== undefined) lines.push(`… ${items.length - next} more not shown. Read on with offset=${next}, or look for something with find="…".`);
  else if (hidden) lines.push(`(${hidden} more hidden or scrolled out of view; they can be targets too)`);
  return { text: lines.join("\n"), next };
}

// ---- what an action changed ----

const face = (item: Item) => `${item.role}|${item.name}|${item.value ?? ""}|${(item.states ?? []).filter((state) => state !== "focused" && state !== "offscreen").join(",")}`;

/** What is different between two looks at a window, as a few lines. Empty when nothing is. */
export function diff(before: Item[], after: Item[], maxLines = 24): string {
  const seen = (list: Item[]) => list.filter((item) => !has(item, "offscreen"));
  const [was, now] = [seen(before), seen(after)];
  const old = new Map(was.map((item) => [item.ref, item]));
  const current = new Map(now.map((item) => [item.ref, item]));
  let added = now.filter((item) => !old.has(item.ref));
  let removed = was.filter((item) => !current.has(item.ref));
  // The same thing drawn again under a new id is no change.
  const pool = new Map<string, number>();
  for (const item of removed) pool.set(face(item), (pool.get(face(item)) ?? 0) + 1);
  const twins = new Map<string, number>();
  added = added.filter((item) => {
    const left = pool.get(face(item)) ?? 0;
    if (!left) return true;
    pool.set(face(item), left - 1);
    twins.set(face(item), (twins.get(face(item)) ?? 0) + 1);
    return false;
  });
  removed = removed.filter((item) => {
    const left = twins.get(face(item)) ?? 0;
    if (!left) return true;
    twins.set(face(item), left - 1);
    return false;
  });
  const lines: string[] = [];
  for (const item of now) {
    const from = old.get(item.ref);
    if (!from || isContainer(item) || face(from) === face(item)) continue;
    const parts: string[] = [];
    if (from.name !== item.name) parts.push(`${quote(from.name, 50)} -> ${quote(item.name, 80)}`);
    if ((from.value ?? "") !== (item.value ?? "")) parts.push(`${quote(from.value ?? "", 50)} -> ${quote(item.value ?? "", 100)}`);
    const on = (item.states ?? []).filter((state) => !has(from, state) && state !== "focused");
    const off = (from.states ?? []).filter((state) => !has(item, state) && state !== "focused" && !(state === "unchecked" || state === "checked" || state === "expanded" || state === "collapsed"));
    if (on.length) parts.push(`now ${on.join(", ")}`);
    if (off.length) parts.push(`no longer ${off.join(", ")}`);
    if (parts.length) lines.push(`~ ${item.role === "text" ? "" : `${item.ref} ${item.role} ${from.name === item.name && item.name ? `${quote(item.name, 50)} ` : ""}`}${parts.join("; ")}`);
  }
  lines.push(...added.map((item) => `+ ${line(item)}`), ...removed.slice(0, added.length > 8 ? 4 : 12).map((item) => `- ${line(item)}`));
  const rest = lines.length - maxLines;
  return [...lines.slice(0, maxLines), ...(rest > 0 ? [`… and ${rest} more changes; desktop_snapshot shows the window as it is now.`] : [])].join("\n");
}

// ---- saying which control ----

export type Target = { ref: string } | { point: Point } | { aid: string } | { role: string; name?: string } | { text: string };

/** Reads a target as an agent writes it: d12, "x,y", id=…, role "name", a line copied from a snapshot, or plain words. */
export function parseTarget(input: string): Target {
  const text = input.trim();
  const ref = /^#?(d\d+)(?=$|\s+\[?[a-z])/.exec(text) ?? /^#(\d+)$/.exec(text);
  if (ref) return { ref: ref[1]!.startsWith("d") ? ref[1]! : `d${ref[1]}` };
  const point = /^(?:xy=)?\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(text);
  if (point) return { point: [Math.round(Number(point[1])), Math.round(Number(point[2]))] };
  const prefixed = /^(id|text|name|role|ref)=([\s\S]+)$/i.exec(text);
  if (prefixed) {
    const kind = prefixed[1]!.toLowerCase();
    const value = prefixed[2]!.trim().replace(/^"([\s\S]*)"$/, "$1");
    if (kind === "id") return { aid: value };
    if (kind === "ref") return { ref: value };
    if (kind === "role") return { role: value.toLowerCase() };
    return { text: value };
  }
  const named = /^(\w+)\s+"([\s\S]+)"$/.exec(text);
  const role = named?.[1]!.toLowerCase();
  if (named && role && ROLES.has(alias(role))) return { role: alias(role), name: named[2]! };
  return { text: text.replace(/^"([\s\S]*)"$/, "$1") };
}

const alias = (role: string) => ({ input: "textbox", edit: "textbox", field: "textbox", option: "listitem", item: "listitem", hyperlink: "link", dropdown: "combobox", select: "combobox", image: "img", dialog: "window", menuitemcheckbox: "menuitem" })[role] ?? role;

export interface Resolved {
  item?: Item;
  error?: string;
}

/** The named thing around a control, for telling two "Save" buttons apart. */
function place(items: Item[], item: Item): string {
  for (let at = item.parent; at >= 0; at = items[at]!.parent) if (items[at]!.name) return ` in ${items[at]!.role} ${quote(items[at]!.name, 40)}`;
  return "";
}

const describe = (items: Item[], found: Item[]) => `${found.slice(0, 6).map((item) => `${item.role === "text" && !works(item) ? `${item.ref} text ${quote(item.name, 60)}` : line(item, 40)}${place(items, item)}`).join("; ")}${found.length > 6 ? `; and ${found.length - 6} more` : ""}`;

function closeness(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a.includes(b) || b.includes(a)) return Math.min(a.length, b.length) >= 3 ? 0.9 : 0.4;
  const grams = (text: string) => new Set(Array.from({ length: Math.max(1, text.length - 1) }, (_, i) => text.slice(i, i + 2)));
  const [x, y] = [grams(a), grams(b)];
  return [...x].filter((gram) => y.has(gram)).length / Math.max(1, Math.min(x.size, y.size));
}

/** What comes nearest to a name that matched nothing, from `pool` (all items when not given); `items` is the whole list. */
function closest(items: Item[], wanted: string, pool: Item[] = items): string {
  const q = norm(wanted);
  const scored = pool.filter((item) => item.name && !isContainer(item)).map((item) => ({ item, score: closeness(norm(item.name).slice(0, 60), q) })).filter((entry) => entry.score >= 0.5).sort((a, b) => b.score - a.score || Number(isControl(b.item)) - Number(isControl(a.item)));
  const seen = new Set<string>();
  const best = scored.filter((entry) => !seen.has(entry.item.name) && seen.add(entry.item.name)).slice(0, 4).map((entry) => entry.item);
  if (best.length) return ` Closest: ${describe(items, best)}.`;
  const some = pool.filter((item) => isControl(item) && item.name && !has(item, "offscreen"));
  return some.length ? ` The window has: ${describe(items, some)}.` : " The window shows no controls that can be read. desktop_screenshot or desktop_ocr shows what is there, and a point \"x,y\" can be clicked.";
}

/**
 * Finds the one control a target means. Exact names win over partial ones, controls over plain
 * text, what is in view over what is scrolled away. It never guesses between several.
 */
export function resolve(items: Item[], target: Exclude<Target, { point: Point }>, options: { nth?: number; field?: boolean } = {}): Resolved {
  const pick = (found: Item[], what: string): Resolved => {
    const inView = found.filter((item) => !has(item, "offscreen"));
    const list = inView.length ? inView : found;
    if (options.nth) return list[options.nth - 1] ? { item: list[options.nth - 1] } : { error: `There are only ${list.length} matches for ${what}, so there is no number ${options.nth}.` };
    if (list.length === 1) return { item: list[0] };
    // One inside the other under the same name (a list entry and the button that fills it) is one thing to a person.
    const inner = list.filter((item) => list.every((other) => other === item || inside(items, item, other)));
    if (inner.length === 1 && works(inner[0]!)) return { item: inner[0] };
    return { error: `${list.length} controls match ${what}: ${describe(items, list)}. Say which by its ref, or add nth.` };
  };
  if ("ref" in target) {
    const item = items.find((entry) => entry.ref === target.ref);
    return item ? { item } : { error: `${target.ref} is not in the window any more (it changed since that snapshot). Take a new desktop_snapshot, or name the control by its text.` };
  }
  if ("aid" in target) {
    const found = items.filter((item) => item.aid?.toLowerCase() === target.aid.toLowerCase());
    const ids = [...new Set(items.filter((item) => isControl(item) && item.aid && !/^\d+$/.test(item.aid)).map((item) => item.aid!))].slice(0, 12);
    return found.length ? pick(found, `id=${target.aid}`) : { error: `No control has the automation id ${quote(target.aid)}.${ids.length ? ` There are: ${ids.join(", ")}.` : ""}` };
  }
  if ("role" in target) {
    const ofRole = items.filter((item) => item.role === target.role || (target.role === "textbox" && item.role === "document"));
    if (target.name === undefined) return ofRole.length ? pick(ofRole, target.role) : { error: `There is no ${target.role} in the window.${closest(items, target.role)}` };
    const q = norm(target.name);
    const exact = ofRole.filter((item) => norm(item.name) === q);
    const found = exact.length ? exact : ofRole.filter((item) => norm(item.name).includes(q));
    if (found.length) return pick(found, `${target.role} ${quote(target.name)}`);
    const other = items.filter((item) => norm(item.name) === q);
    return { error: `There is no ${target.role} named ${quote(target.name)}.${other.length ? ` ${quote(target.name)} is there as: ${describe(items, other)}.` : closest(items, target.name, ofRole.length ? ofRole : items)}` };
  }
  const q = norm(target.text);
  if (!q) return { error: "The target is empty. Give a ref from desktop_snapshot, a text, or a point." };
  const prefer = (list: Item[]) => (options.field && list.some((item) => FIELDS.has(item.role)) ? list.filter((item) => FIELDS.has(item.role)) : list);
  const controls = items.filter(isControl);
  const plain = items.filter((item) => !isControl(item) && !isContainer(item));
  const tiers = [
    prefer(controls.filter((item) => norm(item.name) === q)),
    controls.filter((item) => item.aid?.toLowerCase() === q || norm(item.hint) === q),
    plain.filter((item) => norm(item.name) === q),
    prefer(controls.filter((item) => norm(item.name).includes(q))),
    controls.filter((item) => norm(item.value) === q),
    plain.filter((item) => norm(item.name).includes(q)),
    items.filter((item) => isContainer(item) && norm(item.name) === q),
  ];
  for (const tier of tiers) if (tier.length) return pick(tier, quote(target.text));
  // A bare number painted on a screenshot, when nothing is called that.
  if (/^\d+$/.test(q)) {
    const marked = items.find((item) => item.ref === `d${q}`);
    if (marked) return { item: marked };
  }
  return { error: `Nothing in the window matches ${quote(target.text)}.${closest(items, target.text)}` };
}

const inside = (items: Item[], item: Item, outer: Item): boolean => {
  for (let at = item.parent; at >= 0; at = items[at]!.parent) if (items[at] === outer) return true;
  return false;
};

/** What to press when a text was named: the control it is the caption of, or itself. */
export function pressable(items: Item[], item: Item): Item {
  if (isControl(item)) return item;
  for (let at = item.parent; at >= 0; at = items[at]!.parent) if (isControl(items[at]!) && items[at]!.role !== "document") return items[at]!;
  return item;
}

/** The nearest thing around a control that can be scrolled (itself included). */
export function scroller(items: Item[], item?: Item): Item | undefined {
  for (let entry = item; entry; entry = entry.parent >= 0 ? items[entry.parent] : undefined) if (can(entry, "scroll")) return entry;
  if (item) return undefined;
  const area = (entry: Item) => entry.box[2] * entry.box[3];
  return items.filter((entry) => can(entry, "scroll") && !has(entry, "offscreen")).sort((a, b) => area(b) - area(a))[0];
}

/** The smallest control under a point that can be worked without the pointer. */
export function under(items: Item[], [x, y]: Point): Item | undefined {
  const hits = items.filter((item) => !has(item, "offscreen") && x >= item.box[0] && x < item.box[0] + item.box[2] && y >= item.box[1] && y < item.box[1] + item.box[3] && item.box[2] > 0);
  const smallest = hits.sort((a, b) => a.box[2] * a.box[3] - b.box[2] * b.box[3])[0];
  // Only when nothing smaller lies there: a canvas inside a big "clickable" pane is still a canvas.
  return smallest && isControl(smallest) && !["document", "textbox", "listitem", "row"].includes(smallest.role) && works(smallest) ? smallest : undefined;
}

export const centre = ([x, y, w, h]: Box): Point => [Math.round(x + w / 2), Math.round(y + h / 2)];

/** Controls worth a numbered box on a screenshot: in view, not lying under one another, the first `max`. */
export function marks(items: Item[], bounds: Box, max = 90): Item[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const [x, y, w, h] = item.box;
    if (!isControl(item) || has(item, "offscreen") || has(item, "disabled") || item.popup || w < 4 || h < 4) return false;
    if (x + w <= bounds[0] || y + h <= bounds[1] || x >= bounds[0] + bounds[2] || y >= bounds[1] + bounds[3]) return false;
    const key = item.box.join(",");
    return !seen.has(key) && Boolean(seen.add(key));
  }).slice(0, max);
}

/** Lines that hold a text, with where each is. */
export function find(items: Item[], text: string, limit = 25): string {
  const q = norm(text);
  const found = items.filter((item) => [item.name, item.value, item.hint, item.aid].some((field) => norm(field).includes(q)) && !(isContainer(item) && !item.name));
  if (!found.length) return `Nothing in the window matches ${quote(text)}.${closest(items, text)}`;
  const lines = found.slice(0, limit).map((item) => `${item.role === "text" && !works(item) ? `${item.ref} text ${quote(item.name, 140)}` : line(item, 160)}${place(items, item)}${has(item, "offscreen") ? " (not in view)" : ""}`);
  return [`${found.length} match${found.length === 1 ? "" : "es"} for ${quote(text)}:`, ...lines, ...(found.length > limit ? [`… and ${found.length - limit} more; use a longer text.`] : [])].join("\n");
}
