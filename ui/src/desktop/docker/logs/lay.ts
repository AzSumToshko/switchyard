// Which of the kept lines are shown and where each of them lies: the sums behind a list that has
// tens of thousands of lines and draws only those in sight. All of it is worked out anew after a
// change; what costs something for a line (searching it, measuring it) is remembered on the line.
import type { LogLevel, LogLine } from "../../../../../src/docker/types";
import { levelPasses, plainOf, type Finder, type LevelFilter } from "./text";

/** Something that happened between the lines, said by a quiet divider. */
export interface Note { kind: "stopped" | "started" | "gone" | "lost" | "day"; text: string }

export interface Entry extends LogLine {
  /** Its number among the kept lines: the next one has the next number, whatever was dropped before them. */
  i: number;
  /** The text without colour codes. */
  plain: string;
  /** Its level, or that of the line it goes on from. */
  deep: LogLevel | null;
  note: Note | null;
  /** Whether it has what is searched for, and which search that was. */
  hit: boolean;
  hitOf: Finder | null;
  /** How high it was drawn, and under which layout that was measured. */
  high: number;
  layout: number;
  /** It came while the user was looking, in a quiet moment: it fades in. */
  fresh: boolean;
}
export const entryOf = (line: LogLine, deep: LogLevel | null = line.level, note: Note | null = null, plain = plainOf(line.text)): Entry => ({ ...line, i: 0, plain, deep, note, hit: false, hitOf: null, high: 0, layout: -1, fresh: false });

export const LINE = 20;
export const NOTE = 32;
/** A longer line is cut in the list; opened, it is shown whole. */
export const SHOWN = 2000;

// ---------------- what is shown ----------------

export interface Want {
  level: LevelFilter;
  find: Finder | null;
  /** Only lines that have what is searched for. */
  only: boolean;
  /** Only this container's; empty for all. */
  container: string;
  /** Everything up to this one was cleared away. */
  after: Entry | null;
  /** A divider where a new day begins, for times that do not say the day. */
  days: boolean;
}
export interface Arranged {
  view: Entry[];
  /** The shown lines that have what is searched for, in order. */
  hits: Entry[];
  /** How many there are, whatever level is chosen. */
  lines: number;
  warnings: number;
  errors: number;
  /** Letters in the longest shown line. */
  longest: number;
  /** The search was given up: it takes too long on these lines. */
  slow: boolean;
  /** When today began, and when the day of the last shown line is over: where the next divider belongs. */
  today: number;
  dayEnd: number;
}

/** An expression may be hard on long lines; the page must go on answering. */
const PATIENCE_MS = 250;
const dayNotes = new Map<number, Entry>();
/** One divider for each day, always the same one, so what was measured of it holds. */
function dayNote(start: number): Entry {
  let found = dayNotes.get(start);
  if (!found) dayNotes.set(start, (found = entryOf({ seq: 0, c: "", at: start, err: false, level: null, text: "" }, null, { kind: "day", text: new Date(start).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" }) })));
  return found;
}

/** Adds one of the kept lines to what is shown, if it is wanted. */
function add(found: Arranged, entry: Entry, { find, only, container, level }: Want): void {
  if (container && entry.c !== container) return;
  if (!entry.note) {
    found.lines++;
    if (entry.deep === "error") found.errors++;
    else if (entry.deep === "warn") found.warnings++;
    if (!levelPasses(entry.deep, level)) return;
    if (find) {
      if (entry.hitOf !== find) { entry.hit = find.test(entry.plain); entry.hitOf = find; }
      if (entry.hit) found.hits.push(entry);
      else if (only) return;
    }
    if (entry.plain.length > found.longest) found.longest = Math.min(SHOWN, entry.plain.length);
  } else if (find && only) return;
  if (entry.at >= found.dayEnd) {
    const start = new Date(entry.at).setHours(0, 0, 0, 0);
    // Today goes without saying, until lines of another day stand before it.
    if (start !== found.today || found.view.length) { const note = dayNote(start); note.i = entry.i - 0.5; found.view.push(note); }
    found.dayEnd = new Date(start).setDate(new Date(start).getDate() + 1);
  }
  found.view.push(entry);
}

export function arrange(entries: Entry[], want: Want, clock: () => number = () => performance.now(), now = Date.now()): Arranged {
  const found: Arranged = { view: [], hits: [], lines: 0, warnings: 0, errors: 0, longest: 0, slow: false, today: new Date(now).setHours(0, 0, 0, 0), dayEnd: want.days ? -Infinity : Infinity };
  const begun = clock();
  for (let at = indexAmong(entries, want.after) + 1; at < entries.length; at++) {
    if (want.find && (at & 127) === 0 && clock() - begun > PATIENCE_MS) return { ...arrange(entries, { ...want, find: null, only: false }, clock, now), slow: true };
    add(found, entries[at]!, want);
  }
  return found;
}

/**
 * Brings what is shown up to date after lines came at the end and the oldest were dropped, looking
 * at those alone: with twenty thousand lines kept, that is most of the work saved, many times a
 * second. Gives how many shown lines went at the front.
 */
export function extend(found: Arranged, entries: Entry[], added: number, dropped: Entry[], want: Want): number {
  const first = entries[0]?.i ?? Infinity;
  const cleared = want.after?.i ?? -Infinity;
  for (const entry of dropped) {
    if (entry.note || entry.i <= cleared || (want.container && entry.c !== want.container)) continue;
    found.lines--;
    if (entry.deep === "error") found.errors--;
    else if (entry.deep === "warn") found.warnings--;
  }
  const gone = indexOfPlace(found.view, first - 0.5);
  if (gone) found.view.splice(0, gone);
  const hits = indexOfPlace(found.hits, first);
  if (hits) found.hits.splice(0, hits);
  for (let at = Math.max(0, entries.length - added); at < entries.length; at++) add(found, entries[at]!, want);
  return gone;
}

/** Gives the kept lines their numbers, one after the other. */
export function number(entries: Entry[], first = 0): Entry[] {
  for (let at = 0; at < entries.length; at++) entries[at]!.i = first + at;
  return entries;
}
/** Where a line is among the kept ones; -1 when it has been dropped. */
export function indexAmong(entries: Entry[], entry: Entry | null): number {
  if (!entry || !entries.length) return -1;
  const at = entry.i - entries[0]!.i;
  return entries[at] === entry ? at : -1;
}

/** The first of the shown lines that stands at or after a place among the kept ones. */
export function indexOfPlace(view: Entry[], place: number): number {
  let low = 0;
  let high = view.length;
  while (low < high) { const middle = (low + high) >> 1; if (view[middle]!.i < place) low = middle + 1; else high = middle; }
  return low;
}
/** Where a line is among the shown ones; -1 when it is not. */
export function indexIn(view: Entry[], entry: Entry | null): number {
  if (!entry) return -1;
  const at = indexOfPlace(view, entry.i);
  return view[at] === entry ? at : -1;
}

// ---------------- where it lies ----------------

export interface Layout {
  /** Grows whenever what was measured no longer holds: another width, wrapping switched. */
  number: number;
  /** Letters in a row of the text; 0 when lines are not wrapped. */
  letters: number;
  /** Lines of data are shown without their level and time. */
  brief: boolean;
}
/** About as much as is left out then. */
const LEFT_OUT = 50;

/** How high a line is: as it was measured, or what its length says until it has been drawn. */
export function heightOf(entry: Entry, layout: Layout): number {
  if (entry.layout === layout.number) return entry.high;
  if (entry.note) return NOTE;
  if (!layout.letters) return LINE;
  const length = Math.min(SHOWN, entry.plain.length) - (layout.brief && entry.plain.charCodeAt(0) === 123 ? LEFT_OUT : 0);
  return length > layout.letters ? LINE * Math.ceil(length / layout.letters) : LINE;
}

/**
 * Where each line begins; one more at the end says where the last one ends. What is known already
 * is taken over: `same` lines that are as high as before, after `gone` were taken off the front.
 */
export function stack(view: Entry[], layout: Layout, known?: { tops: Float64Array; gone: number; same: number }): Float64Array {
  const tops = new Float64Array(view.length + 1);
  let at = 0;
  if (known && known.same > 0) {
    const { gone, same } = known;
    const base = known.tops[gone]!;
    if (base) for (; at <= same; at++) tops[at] = known.tops[at + gone]! - base;
    else { tops.set(known.tops.subarray(gone, gone + same + 1)); at = same + 1; }
    at = same;
  }
  let top = tops[at]!;
  for (; at < view.length; at++) { tops[at] = top; top += heightOf(view[at]!, layout); }
  tops[view.length] = top;
  return tops;
}

/** The line at a height: the last one that begins at or above it. */
export function lineAt(tops: Float64Array, y: number): number {
  let low = 0;
  let high = Math.max(0, tops.length - 2);
  while (low < high) { const middle = (low + high + 1) >> 1; if (tops[middle]! <= y) low = middle; else high = middle - 1; }
  return low;
}

// ---------------- over time ----------------

/** Puts older lines among the kept ones by their time. What was kept stays in its order. */
export function merge(older: Entry[], kept: Entry[]): Entry[] {
  const all: Entry[] = [];
  let at = 0;
  for (const entry of older) {
    while (at < kept.length && kept[at]!.at <= entry.at) all.push(kept[at++]!);
    all.push(entry);
  }
  for (; at < kept.length; at++) all.push(kept[at]!);
  return all;
}

export interface Column {
  from: number;
  to: number;
  lines: number;
  warnings: number;
  errors: number;
  hits: number;
  /** Nothing was printed for so long that the time is left out. */
  quiet: boolean;
}
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const STEPS = [100, 200, 500, SECOND, 2 * SECOND, 5 * SECOND, 10 * SECOND, 15 * SECOND, 30 * SECOND, MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR, 4 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY, 30 * DAY, 90 * DAY, 365 * DAY, 3650 * DAY];
/** How many columns a left-out time takes. */
export const QUIET = 3;

/**
 * How many lines there were over time, in at most `most` columns. A container that stopped last
 * week beside one that prints now would leave everything in the last column, so the largest quiet
 * times are left out and marked.
 */
export function density(entries: Entry[], most: number, find: Finder | null): Column[] {
  let first = Infinity;
  let last = -Infinity;
  const gaps: { from: number; to: number }[] = [];
  for (const { at, note } of entries) {
    if (note) continue;
    if (first === Infinity) first = last = at;
    if (at - last > MINUTE) {
      gaps.push({ from: last, to: at });
      if (gaps.length > 40) gaps.sort((a, b) => b.to - b.from - (a.to - a.from)).length = 8;
    }
    // Several containers are not perfectly in order: only forward counts.
    if (at > last) last = at;
    if (at < first) first = at;
  }
  if (first === Infinity || most < QUIET * 8) return [];
  let rest = last - first;
  const cuts: { from: number; to: number }[] = [];
  for (const gap of gaps.sort((a, b) => b.to - b.from - (a.to - a.from))) {
    const size = gap.to - gap.from;
    if (cuts.length >= 6 || size < rest * 0.25) break;
    cuts.push(gap);
    rest -= size;
  }
  cuts.sort((a, b) => a.from - b.from);
  const parts = [...cuts.map((cut, at) => ({ from: at ? cuts[at - 1]!.to : first, to: cut.from })), { from: cuts.at(-1)?.to ?? first, to: last }];
  const room = most - cuts.length * QUIET;
  const count = (step: number) => parts.reduce((all, part) => all + Math.floor(part.to / step) - Math.floor(part.from / step) + 1, 0);
  const step = STEPS.find((size) => count(size) <= room) ?? (last - first + 1);
  // Columns begin at whole times, so they stay what they are while new ones come.
  const columns: Column[] = [];
  const starts: number[] = [];
  parts.forEach((part, at) => {
    if (at) for (let turn = 0; turn < QUIET; turn++) columns.push({ from: cuts[at - 1]!.from, to: cuts[at - 1]!.to, lines: 0, warnings: 0, errors: 0, hits: 0, quiet: true });
    starts.push(columns.length);
    for (let bucket = Math.floor(part.from / step); bucket <= Math.floor(part.to / step); bucket++) columns.push({ from: bucket * step, to: (bucket + 1) * step, lines: 0, warnings: 0, errors: 0, hits: 0, quiet: false });
  });
  let part = 0;
  for (const entry of entries) {
    if (entry.note) continue;
    while (part + 1 < parts.length && entry.at >= parts[part + 1]!.from) part++;
    while (part > 0 && entry.at < parts[part]!.from) part--;
    const column = columns[Math.min(columns.length - 1, starts[part]! + Math.floor(entry.at / step) - Math.floor(parts[part]!.from / step))];
    if (!column) continue;
    column.lines++;
    if (entry.deep === "error") column.errors++;
    else if (entry.deep === "warn") column.warnings++;
    if (find && entry.hitOf === find && entry.hit) column.hits++;
  }
  return columns;
}

/** The column a time falls in. */
export function columnAt(columns: Column[], at: number): number {
  let low = 0;
  let high = columns.length - 1;
  while (low < high) { const middle = (low + high + 1) >> 1; if (columns[middle]!.from <= at) low = middle; else high = middle - 1; }
  return Math.max(0, low);
}

// ---------------- text that is selected ----------------

/** A place in the text of a line. */
export interface Spot { entry: Entry; at: number }
/** What is selected, from where it was begun to where it has got: it may go on over lines that are not drawn. */
export interface Selected { from: Spot; to: Spot }
export const inOrder = ({ from, to }: Selected): [Spot, Spot] => (from.entry.i < to.entry.i || (from.entry === to.entry && from.at <= to.at) ? [from, to] : [to, from]);

/** The selected text: whole lines between the two ends, dividers left out. */
export function selectedText(view: Entry[], selected: Selected): string {
  const [first, last] = inOrder(selected);
  const lines: string[] = [];
  for (let at = indexOfPlace(view, first.entry.i); at < view.length && view[at]!.i <= last.entry.i; at++) {
    const entry = view[at]!;
    if (entry.note) continue;
    lines.push(entry.plain.slice(entry === first.entry ? first.at : 0, entry === last.entry ? last.at : undefined));
  }
  return lines.join("\n");
}
