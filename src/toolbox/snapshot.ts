// What an agent reads about a page, and how it says which element it means.
//
// The page is read (by page.js.txt, inside the browser) into a flat list of items. Everything here
// works on that list and nothing else, so it can be tested without a browser: writing the list out
// within a size budget, saying what changed between two looks, and finding the one element a
// target such as `Save`, `button "Save"` or `css=.primary` names.

export interface Item {
  ref: string;
  role: string;
  name: string;
  /** How many regions (navigation, dialog, form...) it sits inside. */
  depth: number;
  states?: string[];
  value?: string;
  href?: string;
  type?: string;
  tag?: string;
  hint?: string;
  placeholder?: string;
  level?: number;
  options?: string[];
  optionCount?: number;
  container?: boolean;
  /** An iframe from another site: what is in it cannot be read from here. */
  closed?: boolean;
  src?: string;
  partial?: boolean;
  /** The row, card or list entry it belongs to: items of one entry share a number. */
  group?: number;
  box: [number, number, number, number];
  inView: boolean;
}

export interface PageData {
  url: string;
  title: string;
  items: Item[];
  truncated?: boolean;
  viewport: [number, number];
  scroll: [number, number];
  size: [number, number];
  ready?: string;
  counter?: number;
}

const INTERACTIVE = new Set(["link", "button", "textbox", "searchbox", "checkbox", "radio", "slider", "spinbutton", "combobox", "listbox", "file", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "treeitem", "clickable"]);
const EDITABLE = new Set(["textbox", "searchbox", "combobox", "spinbutton", "slider", "listbox", "file", "checkbox", "radio", "switch"]);
export const isInteractive = (item: Item) => INTERACTIVE.has(item.role);

const quote = (text: string, max = 80) => `"${(text.length > max ? `${text.slice(0, max - 1)}…` : text).replace(/"/g, "'")}"`;

/** A rough count of the tokens a text costs a model: about four characters each. */
export const tokens = (text: string) => Math.ceil(text.length / 4);

/** One item as one line, the way it appears in a snapshot and in every message that names an element. */
export function line(item: Item, options: { links?: boolean; refs?: boolean } = {}): string {
  if (item.container) {
    const what = item.role === "iframe" && item.closed ? `iframe from another site${item.src ? ` ${item.src}` : ""} (not readable; click by coordinates)` : item.role;
    return `[${what}${item.name ? ` ${quote(item.name, 60)}` : ""}]`;
  }
  if (item.role === "heading") return `${"#".repeat(Math.min(item.level ?? 2, 6))} ${item.name}`;
  if (item.role === "text") return item.name;
  if (!INTERACTIVE.has(item.role)) return `${options.refs === false ? "" : `${item.ref} `}${item.role}${item.name ? ` ${quote(item.name, 160)}` : ""}`;
  let out = `${item.ref} ${item.role === "clickable" ? item.tag ?? "clickable" : item.role}`;
  out += item.name ? ` ${quote(item.name)}` : item.hint ? ` (unnamed, ${item.hint})` : " (unnamed)";
  if (item.value !== undefined && item.role !== "file") out += ` = ${quote(item.value)}`;
  else if (item.role === "file" && item.value) out += ` = ${quote(item.value)}`;
  const extra = [...(item.type ? [item.type] : []), ...(item.states ?? [])];
  if (item.placeholder && !item.value) extra.push(`placeholder ${quote(item.placeholder, 40)}`);
  if (extra.length) out += ` [${extra.join(", ")}]`;
  if (item.options?.length) out += ` options: ${item.options.slice(0, 8).join(" | ")}${(item.optionCount ?? 0) > 8 ? ` | … ${item.optionCount} in all` : ""}`;
  if (options.links && item.href) out += ` -> ${item.href.length > 70 ? `${item.href.slice(0, 69)}…` : item.href}`;
  return out;
}

export interface SnapshotOptions {
  /** Upper bound on the text returned, in characters. */
  maxChars?: number;
  /** Start at this item, to read on where an earlier snapshot stopped. */
  offset?: number;
  /** "none": controls, headings and regions only. "brief": text cut short. "full": all of it. */
  text?: "none" | "brief" | "full";
  links?: boolean;
  viewportOnly?: boolean;
}

export interface Snapshot {
  text: string;
  /** Items written out, and the item to continue from when it did not all fit. */
  shown: number;
  next?: number;
  total: number;
}

const shape = (item: Item) => `${item.role}/${item.depth}/${item.container ? 1 : 0}`;

/**
 * Finds a stretch of the list, starting at `from`, that repeats the same pattern of items over and
 * over (rows of a table, cards in a list). Returns how long one repetition is and how many there are.
 */
export function repetition(items: Item[], from: number): { period: number; count: number } | undefined {
  for (let period = 1; period <= 8; period++) {
    if (from + period * 5 > items.length) break;
    let count = 1;
    outer: for (;; count++) {
      const at = from + count * period;
      if (at + period > items.length) break;
      for (let i = 0; i < period; i++) if (shape(items[from + i]!) !== shape(items[at + i]!)) break outer;
      // A repetition of several items is one row or card: its items belong together, and not to the next one.
      if (period > 1 && !oneGroup(items, at, period)) break;
    }
    if (period > 1 && !oneGroup(items, from, period)) continue;
    // A single link repeated five times is a short menu, not a long list: only bother when it saves real room.
    // A toolbar of ten different buttons is not a list; one kind of thing fifteen times over is.
    if (period === 1 ? count >= 15 : count >= 5) return { period, count };
  }
  return undefined;
}

const oneGroup = (items: Item[], from: number, period: number) => {
  const group = items[from]!.group;
  // Without a row or card around them, items that merely alternate (a toolbar, a menu) are not a list.
  if (group === undefined) return false;
  for (let i = 1; i < period; i++) if (items[from + i]!.group !== group) return false;
  return items[from + period]?.group !== group;
};

/** How many repetitions of a long list are written out before the rest is summed up. */
const SHOWN_REPEATS = 3;

/** The page as text: a headline, then one line per item, indented by region, within the budget. */
export function formatSnapshot(page: PageData, options: SnapshotOptions = {}): Snapshot {
  const maxChars = Math.max(400, options.maxChars ?? 6000);
  const textMode = options.text ?? "brief";
  const all = page.items;
  const wanted = (item: Item) => (!options.viewportOnly || item.inView || item.container) && (item.role !== "text" || textMode !== "none");
  const head = `${page.title ? `${quote(page.title, 80)} ` : ""}${page.url}\n${page.viewport[0]}x${page.viewport[1]}${page.size[1] > page.viewport[1] + 4 ? `, scrolled ${page.scroll[1]} of ${page.size[1]}px` : ""}, ${all.filter(isInteractive).length} controls`;
  const lines: string[] = [];
  let used = head.length + 1;
  let i = Math.max(0, options.offset ?? 0);
  let shown = 0;
  let next: number | undefined;
  let pendingText: { depth: number; parts: string[]; chars: number } | undefined;

  const flush = () => {
    if (!pendingText) return true;
    const text = `${"  ".repeat(pendingText.depth)}${pendingText.parts.join(" · ")}`;
    pendingText = undefined;
    if (used + text.length + 1 > maxChars) return false;
    lines.push(text);
    used += text.length + 1;
    return true;
  };
  const add = (item: Item): boolean => {
    if (item.role === "text" && textMode === "brief") {
      // Runs of text are put on one line, each piece cut short: enough to know what the page says.
      const piece = item.name.length > 90 ? `${item.name.slice(0, 89)}…` : item.name;
      if (pendingText && pendingText.depth === item.depth && pendingText.chars + piece.length < 240) {
        pendingText.parts.push(piece);
        pendingText.chars += piece.length + 3;
        return true;
      }
      if (!flush()) return false;
      pendingText = { depth: item.depth, parts: [piece], chars: piece.length };
      return used + piece.length + item.depth * 2 + 1 <= maxChars;
    }
    if (!flush()) return false;
    const text = `${"  ".repeat(item.depth)}${line(item, { links: options.links })}`;
    if (used + text.length + 1 > maxChars) return false;
    lines.push(text);
    used += text.length + 1;
    return true;
  };

  while (i < all.length) {
    const item = all[i]!;
    if (!wanted(item)) {
      i++;
      continue;
    }
    const repeat = textMode === "full" ? undefined : repetition(all, i);
    const keep = repeat ? (repeat.period === 1 ? 6 : SHOWN_REPEATS) : 0;
    if (repeat && repeat.count > keep + 1) {
      const first = keep * repeat.period;
      let ok = true;
      for (let k = 0; k < first && ok; k++) if (wanted(all[i + k]!)) ok = add(all[i + k]!);
      if (!ok || !flush()) {
        next = i;
        break;
      }
      const rest = all.slice(i + first, i + repeat.count * repeat.period);
      const controls = rest.filter(isInteractive);
      const note = `${"  ".repeat(item.depth)}… ${repeat.count - keep} more like these${controls.length ? ` (${controls[0]!.ref} to ${controls.at(-1)!.ref})` : ""}; browser_find lists them, or snapshot with offset=${i + first}`;
      lines.push(note);
      used += note.length + 1;
      shown += first;
      i += repeat.count * repeat.period;
      continue;
    }
    if (!add(item)) {
      next = i;
      break;
    }
    shown++;
    i++;
  }
  if (next === undefined && !flush()) next = Math.max(0, i - 1);
  const tail: string[] = [];
  if (next !== undefined) {
    const left = all.length - next;
    tail.push(`… ${left} more item${left === 1 ? "" : "s"} not shown. Read on with offset=${next}, or use browser_find to look for something.`);
  }
  if (page.truncated) tail.push("The page is very large; only its first part was read. Use browser_find, or snapshot a part of it with scope.");
  if (!all.length) tail.push(page.ready === "loading" ? "The page is still loading." : "The page shows nothing: no text and no controls.");
  return { text: [head, ...lines, ...tail].join("\n"), shown, next, total: all.length };
}

const key = (item: Item) => `${item.role}|${item.name}|${item.value ?? ""}|${(item.states ?? []).filter((state) => state !== "focused").join(",")}`;

export interface Diff {
  /** Nothing on the page is different. */
  same: boolean;
  /** So much changed that the list of changes would be longer than the page: read the page instead. */
  replaced: boolean;
  text: string;
}

/** What is different on the page between two looks, as a short list an agent can act on. */
export function diffPages(before: PageData | undefined, after: PageData, options: { maxLines?: number } = {}): Diff {
  if (!before) return { same: false, replaced: true, text: "" };
  const maxLines = options.maxLines ?? 30;
  const lines: string[] = [];
  if (before.url !== after.url) lines.push(`Address: ${before.url} -> ${after.url}`);
  if (before.title !== after.title) lines.push(`Title: ${quote(before.title)} -> ${quote(after.title)}`);
  const old = new Map(before.items.map((item) => [item.ref, item]));
  const now = new Map(after.items.map((item) => [item.ref, item]));
  let added = after.items.filter((item) => !old.has(item.ref));
  let removed = before.items.filter((item) => !now.has(item.ref));
  // A page that draws itself again from scratch hands out new elements for the same things. What
  // reads the same in the same place is the same thing, whatever element it is now.
  if (added.length && removed.length) {
    const same = (item: Item) => `${key(item)}|${item.depth}`;
    const pool = new Map<string, number>();
    for (const item of removed) pool.set(same(item), (pool.get(same(item)) ?? 0) + 1);
    const matched = new Map<string, number>();
    added = added.filter((item) => {
      const left = pool.get(same(item)) ?? 0;
      if (!left) return true;
      pool.set(same(item), left - 1);
      matched.set(same(item), (matched.get(same(item)) ?? 0) + 1);
      return false;
    });
    removed = removed.filter((item) => {
      const taken = matched.get(same(item)) ?? 0;
      if (!taken) return true;
      matched.set(same(item), taken - 1);
      return false;
    });
  }
  const changed = after.items.filter((item) => old.has(item.ref) && key(old.get(item.ref)!) !== key(item));
  const kept = after.items.length - added.length;
  // Another document, or nearly everything swapped out: a list of changes would say less than the page itself.
  if (before.items.length && kept < Math.max(1, before.items.length * 0.3) && added.length > 8) return { same: false, replaced: true, text: lines.join("\n") };

  // Text swapped in place (a counter, a status line) reads better as one change than as one line gone and one new.
  const gone = [...removed];
  for (const item of [...added]) {
    if (item.role !== "text" && item.role !== "status" && item.role !== "alert") continue;
    const twin = gone.findIndex((other) => other.role === item.role && other.depth === item.depth && Math.abs(other.box[1] - item.box[1]) < 6 && Math.abs(other.box[0] - item.box[0]) < 6);
    if (twin < 0) continue;
    lines.push(`~ ${quote(gone[twin]!.name, 60)} -> ${quote(item.name, 100)}`);
    gone.splice(twin, 1);
    added.splice(added.indexOf(item), 1);
  }
  for (const item of changed) {
    const was = old.get(item.ref)!;
    const parts: string[] = [];
    if (was.name !== item.name) parts.push(`${quote(was.name, 50)} -> ${quote(item.name, 80)}`);
    if ((was.value ?? "") !== (item.value ?? "")) parts.push(`value ${quote(was.value ?? "", 40)} -> ${quote(item.value ?? "", 60)}`);
    const wasStates = new Set(was.states ?? []);
    const nowStates = new Set(item.states ?? []);
    const on = [...nowStates].filter((state) => !wasStates.has(state) && state !== "focused");
    const off = [...wasStates].filter((state) => !nowStates.has(state) && state !== "focused");
    if (on.length) parts.push(`now ${on.join(", ")}`);
    if (off.length) parts.push(`no longer ${off.join(", ")}`);
    if (parts.length) lines.push(`~ ${isInteractive(item) ? `${item.ref} ` : ""}${item.role === "text" ? "" : `${item.role} `}${was.name === item.name && item.name ? `${quote(item.name, 50)} ` : ""}${parts.join("; ")}`.trim());
  }
  let more = 0;
  for (const item of added) {
    if (lines.length >= maxLines) {
      more++;
      continue;
    }
    lines.push(`+ ${"  ".repeat(Math.min(item.depth, 3))}${line(item).slice(0, 200)}`);
  }
  // When much is new, the caller moved to another view: what the old one held is of little use to it.
  const goneShown = gone.filter((item) => item.role !== "text" || item.name.length > 3).slice(0, added.length > 8 ? 4 : 12);
  for (const item of goneShown) {
    if (lines.length >= maxLines + 8) {
      more++;
      continue;
    }
    lines.push(`- ${line(item).slice(0, 120)}`);
  }
  more += gone.length - goneShown.length;
  if (more > 0) lines.push(`… and ${more} more change${more === 1 ? "" : "s"}; take a snapshot to see the page as it is now.`);
  if (before.scroll[1] !== after.scroll[1] && !lines.length) lines.push(`Scrolled to ${after.scroll[1]} of ${after.size[1]}px.`);
  return { same: lines.length === 0, replaced: false, text: lines.join("\n") };
}

// ---- saying which element ----

export interface Target {
  ref?: string;
  css?: string;
  /** Looked for among names and texts, the exact one before a partial one. */
  text?: string;
  role?: string;
  name?: string;
  label?: string;
  placeholder?: string;
  testid?: string;
  xy?: [number, number];
}

const ROLE_WORDS = new Set([...INTERACTIVE, "heading", "img", "dialog", "alert", "status", "navigation", "main", "form", "region", "table", "iframe"]);

/** Reads a target as an agent writes it: a ref, `prefix=value`, a line copied from a snapshot, a selector, or plain words. */
export function parseTarget(input: string): Target {
  const text = input.trim();
  if (/^e\d+$/.test(text)) return { ref: text };
  const copied = /^(e\d+)\s+\w+/.exec(text);
  if (copied) return { ref: copied[1]! };
  const xy = /^(?:xy=)?\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(text);
  if (xy) return { xy: [Number(xy[1]), Number(xy[2])] };
  const prefixed = /^(ref|css|text|label|placeholder|testid|role|name)=([\s\S]*)$/i.exec(text);
  if (prefixed) {
    const [, kind, rest] = prefixed as unknown as [string, string, string];
    const value = rest.trim().replace(/^"([\s\S]*)"$/, "$1");
    if (kind.toLowerCase() === "role") {
      const named = /^(\w+)\s+(?:name=)?"?([\s\S]*?)"?$/.exec(rest.trim());
      return named && named[2] ? { role: named[1]!.toLowerCase(), name: named[2] } : { role: value.toLowerCase() };
    }
    return { [kind.toLowerCase()]: value } as Target;
  }
  const role = /^(\w+)\s+"([\s\S]+)"$/.exec(text);
  if (role && ROLE_WORDS.has(role[1]!.toLowerCase())) return { role: role[1]!.toLowerCase(), name: role[2]! };
  // Looks like a selector, not like words: "#save", ".btn.primary", "button[type=submit]", "nav > a".
  if (/^[#.\[]\S/.test(text) || /^[a-z][\w-]*(?:[#.\[][^\s]+|\s*>\s*\S+)/.test(text) || /^[a-z][\w-]*:(?:nth|first|last|not|has)/.test(text)) return { css: text };
  return { text: text.replace(/^"([\s\S]*)"$/, "$1") };
}

const norm = (text: string | undefined) => (text ?? "").replace(/\s+/g, " ").trim().toLowerCase();

export interface Resolved {
  item?: Item;
  error?: string;
}

/** Where each item sits: the names of the regions around it, for telling two "Save" buttons apart. */
function places(items: Item[]): Map<string, string> {
  const out = new Map<string, string>();
  const stack: Item[] = [];
  for (const item of items) {
    while (stack.length && stack.at(-1)!.depth >= item.depth) stack.pop();
    const named = stack.filter((region) => region.name || region.role === "dialog").at(-1) ?? stack.at(-1);
    if (named) out.set(item.ref, `${named.role}${named.name ? ` ${quote(named.name, 40)}` : ""}`);
    if (item.container) stack.push(item);
  }
  return out;
}

const describeMany = (found: Item[], items: Item[]) => {
  const where = places(items);
  return found.slice(0, 6).map((item) => `${isInteractive(item) ? line(item) : `${item.ref} ${item.role === "text" ? "text" : item.role} ${quote(item.name, 60)}`}${where.get(item.ref) ? ` in ${where.get(item.ref)}` : ""}`).join("; ");
};

/** Letters two texts share, as a share of the shorter one: enough to offer "Versions" for "Versons". */
function closeness(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a.includes(b) || b.includes(a)) return 0.9;
  const grams = (text: string) => new Set(Array.from({ length: Math.max(1, text.length - 1) }, (_, i) => text.slice(i, i + 2)));
  const [x, y] = [grams(a), grams(b)];
  let both = 0;
  for (const gram of x) if (y.has(gram)) both++;
  return both / Math.max(1, Math.min(x.size, y.size));
}

/**
 * Finds the one item a target means. Exact names win over partial ones and controls win over plain
 * text; when several are left it does not guess but says which they are, and when none is, it
 * offers the closest names it has. `want: "field"` prefers something a value can be put into.
 */
export function resolveTarget(items: Item[], target: Target, options: { nth?: number; want?: "field" | "any" } = {}): Resolved {
  if (target.ref) {
    const item = items.find((candidate) => candidate.ref === target.ref);
    return item ? { item } : { error: `${target.ref} is not on the page any more (the page changed or navigated since that snapshot). Take a new snapshot, or name the element by its text.` };
  }
  const pick = (found: Item[], what: string): Resolved => {
    if (options.nth) return found[options.nth - 1] ? { item: found[options.nth - 1] } : { error: `There are only ${found.length} matches for ${what}, so there is no number ${options.nth}.` };
    if (found.length === 1) return { item: found[0] };
    // The same control drawn twice (once for wide screens, once for narrow) leaves one in view.
    const inView = found.filter((item) => item.inView && !(item.states ?? []).includes("hidden"));
    if (inView.length === 1 && found.every((item) => norm(item.name) === norm(found[0]!.name) && item.role === found[0]!.role) && found.length === 2) return { item: inView[0] };
    return { error: `${found.length} elements match ${what}: ${describeMany(found, items)}${found.length > 6 ? `; and ${found.length - 6} more` : ""}. Say which by its ref, or add nth.` };
  };
  const field = (list: Item[]) => (options.want === "field" && list.some((item) => EDITABLE.has(item.role)) ? list.filter((item) => EDITABLE.has(item.role)) : list);
  const controls = items.filter(isInteractive);

  if (target.role) {
    const role = target.role === "input" ? "textbox" : target.role;
    const ofRole = items.filter((item) => item.role === role || (role === "textbox" && item.role === "searchbox") || (item.role === "clickable" && item.tag === role));
    if (target.name === undefined) return ofRole.length ? pick(ofRole, role) : { error: `There is no ${role} on the page.${suggest(items, role)}` };
    const q = norm(target.name);
    const exact = ofRole.filter((item) => norm(item.name) === q);
    const found = exact.length ? exact : ofRole.filter((item) => norm(item.name).includes(q));
    if (found.length) return pick(found, `${role} ${quote(target.name)}`);
    const other = items.filter((item) => norm(item.name) === q);
    return { error: `There is no ${role} named ${quote(target.name)}.${other.length ? ` ${quote(target.name)} is on the page as: ${describeMany(other, items)}.` : suggest(ofRole.length ? ofRole : items, target.name)}` };
  }
  if (target.label !== undefined || target.placeholder !== undefined) {
    const q = norm(target.label ?? target.placeholder);
    const of = (item: Item) => (target.label !== undefined ? norm(item.name) : norm(item.placeholder ?? item.name));
    const pool = controls.filter((item) => EDITABLE.has(item.role));
    const exact = pool.filter((item) => of(item) === q);
    const found = exact.length ? exact : pool.filter((item) => of(item).includes(q));
    const what = `${target.label !== undefined ? "label" : "placeholder"} ${quote(target.label ?? target.placeholder ?? "")}`;
    return found.length ? pick(found, what) : { error: `No field has the ${what}.${suggest(pool, q)}` };
  }
  if (target.testid !== undefined) {
    const found = items.filter((item) => item.hint === target.testid);
    return found.length ? pick(found, `test id ${quote(target.testid)}`) : { error: `Nothing has the test id ${quote(target.testid)}. Try css=[data-testid="${target.testid}"].` };
  }
  if (target.text !== undefined) {
    const q = norm(target.text);
    if (!q) return { error: "The target is empty. Give a ref from a snapshot, a text, or a selector." };
    const tiers: Item[][] = [
      field(controls.filter((item) => norm(item.name) === q)),
      field(controls.filter((item) => norm(item.placeholder) === q || norm(item.hint) === q || (norm(item.value) === q && item.role !== "textbox"))),
      items.filter((item) => !isInteractive(item) && !item.container && norm(item.name) === q),
      field(controls.filter((item) => norm(item.name).includes(q))),
      items.filter((item) => !isInteractive(item) && !item.container && norm(item.name).includes(q)),
      items.filter((item) => item.container && norm(item.name).includes(q)),
    ];
    for (const tier of tiers) if (tier.length) return pick(tier, quote(target.text));
    return { error: `Nothing on the page matches ${quote(target.text)}.${suggest(items, q)}` };
  }
  return { error: "The target could not be read. Give a ref from a snapshot (e12), a text, role \"name\", css=<selector>, or x,y." };
}

function suggest(items: Item[], wanted: string): string {
  const q = norm(wanted);
  const scored = items.filter((item) => item.name && !item.container).map((item) => ({ item, score: closeness(norm(item.name).slice(0, 60), q) })).filter((entry) => entry.score >= 0.5).sort((a, b) => b.score - a.score || Number(isInteractive(b.item)) - Number(isInteractive(a.item)));
  const seen = new Set<string>();
  const best = scored.filter((entry) => !seen.has(entry.item.name) && seen.add(entry.item.name)).slice(0, 4).map((entry) => entry.item);
  if (best.length) return ` Closest: ${best.map((item) => (isInteractive(item) ? line(item) : quote(item.name, 50))).join("; ")}.`;
  const some = items.filter(isInteractive).slice(0, 8);
  return some.length ? ` The page has: ${some.map((item) => line(item)).join("; ")}${items.filter(isInteractive).length > 8 ? "; …" : ""}.` : " The page has no controls right now; it may still be loading (browser_wait), or be empty.";
}

/** Looks through the page for what a query names, instead of reading all of it. */
export function findItems(page: PageData, query: { text?: string; role?: string; limit?: number; offset?: number }): { text: string; count: number } {
  const q = norm(query.text);
  const role = query.role?.toLowerCase();
  const where = places(page.items);
  const matches = page.items.filter((item) => {
    if (role && item.role !== role && !(role === "text" && item.role === "heading") && !(item.role === "clickable" && item.tag === role)) return false;
    if (!q) return Boolean(role);
    return [item.name, item.value, item.href, item.hint, item.placeholder].some((field) => norm(field).includes(q));
  });
  const limit = Math.min(Math.max(query.limit ?? 20, 1), 100);
  const from = Math.max(0, query.offset ?? 0);
  const shown = matches.slice(from, from + limit);
  const what = [role, query.text ? quote(query.text) : ""].filter(Boolean).join(" ");
  if (!matches.length) return { count: 0, text: `Nothing matches ${what}.${q ? suggest(page.items, q) : ""}` };
  const body = shown.map((item) => {
    const base = isInteractive(item) ? line(item, { links: true }) : `${item.ref} ${item.role === "text" ? "text" : item.role} ${quote(item.name, 140)}`;
    return `${base}${where.get(item.ref) ? `  (in ${where.get(item.ref)})` : ""}${item.inView ? "" : "  (off screen)"}`;
  });
  const more = matches.length - from - shown.length;
  return { count: matches.length, text: [`${matches.length} match${matches.length === 1 ? "" : "es"} for ${what}:`, ...body, ...(more > 0 ? [`… ${more} more; pass offset=${from + shown.length}.`] : [])].join("\n") };
}
