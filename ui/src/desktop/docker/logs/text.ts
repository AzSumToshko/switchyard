// What one line of a log is made of: its colours, what is searched in it, how serious it is and
// the data it carries. Everything here works on plain text and gives places in it, never HTML:
// what a container prints is not to be trusted.
import type { LogLevel } from "../../../../../src/docker/types";

/** A part of a line that looks different; `cls` are classes of docker-logs.css. */
export interface Run { from: number; to: number; cls: string }

// ---------------- colours ----------------

const COLOURS = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;
const named = (index: number): string => `${index >= 8 ? "b-" : ""}${COLOURS[index % 8]}`;
/** Everything a program writes to steer a terminal, and characters nobody sees. Only colours are taken from it. */
const CODES = /\x1b\[([\d;:]*)m|\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[()][A-Z0-9]|\x1b[^[\]]?|[\x00-\x08\x0b-\x1f\x7f]/g;

/**
 * The nearest of the sixteen colours a theme has. A colour written out as red, green and blue was
 * chosen for somebody else's background: on ours it may not be readable, the theme's own is.
 */
export function nearest(r: number, g: number, b: number): string {
  const most = Math.max(r, g, b);
  const least = Math.min(r, g, b);
  if (most - least < 36) return named(most < 64 ? 0 : most < 150 ? 8 : most < 220 ? 7 : 15);
  const span = most - least;
  const hue = (most === r ? ((g - b) / span + 6) % 6 : most === g ? (b - r) / span + 2 : (r - g) / span + 4) * 60;
  const base = hue < 20 || hue >= 335 ? 1 : hue < 75 ? 3 : hue < 160 ? 2 : hue < 200 ? 6 : hue < 260 ? 4 : 5;
  return named(base + (most + least > 330 ? 8 : 0));
}
function indexed(index: number): string {
  if (!(index >= 0 && index < 256)) return "";
  if (index < 16) return named(index);
  if (index >= 232) { const grey = 8 + (index - 232) * 10; return nearest(grey, grey, grey); }
  const at = index - 16;
  const step = (value: number) => (value ? 55 + value * 40 : 0);
  return nearest(step(Math.floor(at / 36)), step(Math.floor(at / 6) % 6), step(at % 6));
}

interface Look { fg: string; bg: string; bold: boolean; dim: boolean; italic: boolean; under: boolean; strike: boolean; swap: boolean }
const PLAIN: Look = { fg: "", bg: "", bold: false, dim: false, italic: false, under: false, strike: false, swap: false };

/** Takes one colour code ("1;31", "38;5;208", "48:2::10:20:30") into how the text looks from there on. */
function turn(look: Look, code: string): Look {
  const next = { ...look };
  const parts = code.split(";").map((part) => part.split(":").map((value) => (value === "" ? 0 : Number(value))));
  for (let at = 0; at < parts.length; at++) {
    const [first = 0, ...own] = parts[at]!;
    if (first === 38 || first === 48) {
      // The colour follows in the same part ("38:5:n") or in the ones after it ("38;5;n").
      const rest = own.length ? own : parts.slice(at + 1).map((part) => part[0]!);
      const colour = rest[0] === 5 ? indexed(rest[1] ?? -1) : rest[0] === 2 ? nearest(...(rest.slice(own.length >= 5 ? 2 : 1).concat(0, 0, 0).slice(0, 3) as [number, number, number])) : "";
      if (!own.length) at += rest[0] === 5 ? 2 : rest[0] === 2 ? 4 : 1;
      if (first === 38) next.fg = colour; else next.bg = colour;
    } else if (first === 0) Object.assign(next, PLAIN);
    else if (first === 1) next.bold = true;
    else if (first === 2) next.dim = true;
    else if (first === 3) next.italic = true;
    else if (first === 4 || first === 21) next.under = own[0] !== 0 || !own.length;
    else if (first === 7) next.swap = true;
    else if (first === 9) next.strike = true;
    else if (first === 22) next.bold = next.dim = false;
    else if (first === 23) next.italic = false;
    else if (first === 24) next.under = false;
    else if (first === 27) next.swap = false;
    else if (first === 29) next.strike = false;
    else if (first >= 30 && first <= 37) next.fg = named(first - 30);
    else if (first === 39) next.fg = "";
    else if (first >= 40 && first <= 47) next.bg = named(first - 40);
    else if (first === 49) next.bg = "";
    else if (first >= 90 && first <= 97) next.fg = named(first - 82);
    else if (first >= 100 && first <= 107) next.bg = named(first - 92);
  }
  return next;
}
function classes(look: Look): string {
  const fg = look.swap ? look.bg : look.fg;
  const bg = look.swap ? look.fg || "ink" : look.bg;
  return [fg && `a-${fg}`, bg && `on-${bg}`, look.bold && "a-bold", look.dim && "a-dim", look.italic && "a-italic", look.under && "a-under", look.strike && "a-strike"].filter(Boolean).join(" ");
}

/** The line without its codes: what is shown, searched and copied. */
export const plainOf = (text: string): string => {
  CODES.lastIndex = 0;
  return CODES.test(text) ? text.replace(CODES, "") : text;
};

/** Where the line has colours. The places are those of plainOf(text). */
export function ansi(text: string): Run[] {
  if (!text.includes("\x1b[")) return [];
  const runs: Run[] = [];
  let look = PLAIN;
  let at = 0;
  let length = 0;
  const take = (to: number) => {
    const size = to - at;
    if (size > 0) { const cls = classes(look); if (cls) runs.push({ from: length, to: length + size, cls }); length += size; }
  };
  for (const code of text.matchAll(CODES)) {
    take(code.index);
    at = code.index + code[0].length;
    if (code[1] !== undefined) look = turn(look, code[1]);
  }
  take(text.length);
  return runs;
}

// ---------------- lines that carry data ----------------

const MESSAGE = /^(?:msg|message|event|text|body)$/i;
/** What the view itself says before each line: these can be left out in the list ("j-skip"). */
const SAID_ALREADY = /^(?:level|lvl|severity|time|timestamp|ts|@timestamp)$/i;
/** What is the same in every line of a program. */
const DULL = /^(?:pid|hostname|v|version|service|logger|name|caller)$/i;
/** A plain value after a name, with the comma that goes with it. */
const SCALAR = /\s*(?:"(?:[^"\\]|\\.)*"|-?[\d.]+)\s*,\s*/y;
const TOKENS = /"((?:[^"\\]|\\.)*)"(\s*:)?|[{}[\],:]/g;
const PAIR = /(^|\s)([A-Za-z_][\w.@/-]*)=("(?:[^"\\]|\\.)*"|\S*)/g;
/** The program's own time at the start of a line. */
const STAMP = /^\[?\d{4}[-/]\d\d[-/]\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z| ?UTC| ?[+-]\d\d:?\d\d)?\]?/;
/** Further into a line nobody reads it as it stands: it is opened. */
const DRESSED = 4000;

/**
 * How a line of data is easier to read as it stands: names and signs step back, the message comes
 * forward, and what the view says itself is marked, so that it can be left out. The text stays
 * what was printed: that is what is searched, selected and copied.
 */
export function dress(text: string): Run[] {
  const head = text.slice(0, DRESSED);
  const brace = head.search(/\{\s*"/);
  const runs: Run[] = [];
  if (brace >= 0 && /[}\]…]\s*$/.test(text)) {
    let name = "";
    let depth = 0;
    TOKENS.lastIndex = brace;
    for (let found = TOKENS.exec(head); found; found = TOKENS.exec(head)) {
      const [whole, word, colon] = found;
      const at = found.index;
      if (word === undefined) {
        runs.push({ from: at, to: at + 1, cls: "j-sign" });
        if (whole === "{" || whole === "[") depth++; else if (whole === "}" || whole === "]") depth--;
      } else if (colon) {
        SCALAR.lastIndex = at + whole.length;
        if (depth === 1 && SAID_ALREADY.test(word) && SCALAR.test(head)) { runs.push({ from: at, to: SCALAR.lastIndex, cls: "j-skip" }); TOKENS.lastIndex = SCALAR.lastIndex; name = ""; continue; }
        runs.push({ from: at, to: at + whole.length, cls: "j-name" });
        name = word;
        continue;
      } else if (MESSAGE.test(name)) runs.push({ from: at + 1, to: at + 1 + word.length, cls: "j-said" });
      else if (DULL.test(name)) runs.push({ from: at, to: at + whole.length, cls: "j-name" });
      name = "";
    }
    return runs;
  }
  let pairs = 0;
  let covered = 0;
  for (const found of head.matchAll(PAIR)) {
    const at = found.index + found[1]!.length;
    const name = found[2]!;
    const end = found.index + found[0].length;
    pairs++;
    covered += found[0].length;
    if (SAID_ALREADY.test(name) && head[end] === " ") { runs.push({ from: at, to: end + 1, cls: "j-skip" }); continue; }
    runs.push({ from: at, to: at + name.length + 1, cls: "j-name" });
    if (MESSAGE.test(name)) runs.push({ from: at + name.length + 1, to: end, cls: "j-said" });
  }
  // "retry=3" in a sentence is part of the sentence.
  if (pairs >= 2 && covered > head.length * 0.6) return runs;
  const stamp = STAMP.exec(head)?.[0];
  return stamp ? [{ from: 0, to: stamp.length, cls: "j-name" }] : [];
}

export interface Carried { /** What stands before the data: a time, a name. */ before: string; value: Record<string, unknown> | unknown[] }

/** The data in a line: JSON, alone or after some words, or a row of name=value. Null when it has none. */
export function carried(text: string): Carried | null {
  const said = text.trimEnd();
  if (/[}\]]$/.test(said)) {
    // A bracket may be part of the words before ("[worker] {…}"): each start is tried, a few of them.
    let at = -1;
    for (let turns = 0; turns < 4; turns++) {
      const next = said.slice(at + 1).search(/[{[]/);
      if (next < 0) break;
      at += next + 1;
      try {
        const value: unknown = JSON.parse(said.slice(at));
        if (value && typeof value === "object" && Object.keys(value).length) return { before: said.slice(0, at).trim(), value: value as Carried["value"] };
      } catch { /* not from here */ }
    }
  }
  const value: Record<string, unknown> = {};
  let covered = 0;
  for (const found of said.matchAll(PAIR)) {
    covered += found[0].length;
    const raw = found[3]!;
    let text = raw;
    if (raw.startsWith('"')) { try { text = JSON.parse(raw) as string; } catch { text = raw.slice(1, -1); } }
    value[found[2]!] = text;
  }
  return Object.keys(value).length >= 2 && covered > said.length * 0.6 ? { before: "", value } : null;
}

// ---------------- searching ----------------

export interface Finder {
  /** Whether the line has it. */
  test(text: string): boolean;
  /** Where it is, the first `most` of them. */
  places(text: string, most?: number): [number, number][];
}
export interface Search { find: Finder | null; /** Why it cannot be searched for; empty when it can. */ problem: string }

/** A group that repeats inside a repeat: on the wrong line it takes longer than anybody lives. */
const ENDLESS = /\((?:[^()\\]|\\.)*(?:[+*]|\{\d+,\})(?:[^()\\]|\\.)*\)(?:[+*]|\{\d+,\d*\})/;

/** Words as they are typed, or an expression between slashes. Capital letters make no difference. */
export function searchFor(query: string): Search {
  const typed = query.trim();
  if (!typed) return { find: null, problem: "" };
  // "/api/v2" is a path; only what is closed with a slash is an expression.
  const between = /^\/(.+)\/i?$/.exec(typed)?.[1];
  if (between && ENDLESS.test(between)) return { find: null, problem: "A repeat inside a repeat could take forever here. Write it another way." };
  try {
    const source = between ?? typed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const once = new RegExp(source, "i");
    const all = new RegExp(source, "gi");
    return {
      problem: "",
      find: {
        test: (text) => once.test(text),
        places(text, most = 100) {
          const found: [number, number][] = [];
          all.lastIndex = 0;
          for (let match = all.exec(text); match && found.length < most; match = all.exec(text)) {
            if (match[0]) found.push([match.index, match.index + match[0].length]);
            // An expression that matches nothing ("a*") would stand still.
            else all.lastIndex++;
          }
          return found;
        },
      },
    };
  } catch (err) {
    return { find: null, problem: `Not a valid expression: ${String((err as Error).message).replace(/^Invalid regular expression: (?:\/.*\/\w*: )?/, "")}.` };
  }
}

// ---------------- pieces to draw ----------------

export interface Piece { text: string; cls: string; hit: boolean }

/** Cuts a line where its look changes: colours, data and what was searched for lie over each other. */
export function pieces(text: string, layers: Run[], hits: [number, number][], upto = text.length): Piece[] {
  const end = Math.min(text.length, upto);
  if (!layers.length && !hits.length) return end ? [{ text: text.slice(0, end), cls: "", hit: false }] : [];
  const cuts = new Set<number>([0, end]);
  for (const { from, to } of layers) { cuts.add(from); cuts.add(to); }
  for (const [from, to] of hits) { cuts.add(from); cuts.add(to); }
  const places = [...cuts].filter((at) => at >= 0 && at <= end).sort((a, b) => a - b);
  const found: Piece[] = [];
  // Both lists are in order and do not overlap within themselves: one walk over each is enough.
  let layer = 0;
  let hit = 0;
  for (let index = 0; index + 1 < places.length; index++) {
    const from = places[index]!;
    while (layer < layers.length && layers[layer]!.to <= from) layer++;
    while (hit < hits.length && hits[hit]![1] <= from) hit++;
    const under = layers[layer];
    const over = hits[hit];
    found.push({ text: text.slice(from, places[index + 1]), cls: under && under.from <= from ? under.cls : "", hit: Boolean(over && over[0] <= from) });
  }
  return found;
}

// ---------------- how serious ----------------

/** What is shown: everything, or a level and what is worse than it. */
export type LevelFilter = "all" | "info" | "warn" | "error";
export const LEVEL_FILTERS: { id: LevelFilter; label: string }[] = [
  { id: "all", label: "All levels" }, { id: "info", label: "Without debug" }, { id: "warn", label: "Warnings and up" }, { id: "error", label: "Errors only" },
];
const RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const FLOOR: Record<LevelFilter, number> = { all: 0, info: 1, warn: 2, error: 3 };
/** A line that does not say its level is told apart from debug only: most programs print plain words for information. */
export const levelPasses = (level: LogLevel | null, filter: LevelFilter): boolean => (level ? RANK[level] : 1) >= FLOOR[filter];
export const LEVEL_WORDS: Record<LogLevel, string> = { error: "Error", warn: "Warning", info: "Information", debug: "Debug" };

const CONTINUES = /^(?:\s+\S|at |Caused by: |\.\.\. \d+ (?:more|common)|Traceback |During handling of|The above exception|[)}\]]+[,;]?\s*$|(?:[\w$]+\.)+[A-Z][\w$]*(?::|$))/;
/**
 * Whether a line goes on with the one before it. An error says its level once and then prints
 * where it happened over many lines: they belong to it, and are shown and hidden with it.
 */
export const continues = (text: string): boolean => CONTINUES.test(text);

// ---------------- times ----------------

export type Times = "off" | "time" | "date" | "ago";
export const TIMES: { id: Times; label: string; hint: string }[] = [
  { id: "time", label: "Time", hint: "14:31:05.204" }, { id: "date", label: "Date and time", hint: "2026-12-25 14:31:05" }, { id: "ago", label: "How long ago", hint: "12s" }, { id: "off", label: "No times", hint: "" },
];
const two = (value: number) => String(value).padStart(2, "0");
export const clockOf = (at: number): string => { const time = new Date(at); return `${two(time.getHours())}:${two(time.getMinutes())}:${two(time.getSeconds())}.${String(time.getMilliseconds()).padStart(3, "0")}`; };
export const dateOf = (at: number): string => { const time = new Date(at); return `${time.getFullYear()}-${two(time.getMonth() + 1)}-${two(time.getDate())}`; };
export function agoOf(at: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 1) return "now";
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
  return `${Math.floor(seconds / 86_400)}d ${Math.floor(seconds / 3600) % 24}h`;
}
export const timeOf = (at: number, times: Times, now: number): string => (times === "off" ? "" : times === "time" ? clockOf(at) : times === "date" ? `${dateOf(at)} ${clockOf(at)}` : agoOf(at, now));

// ---------------- names ----------------

export type LogNames = Record<string, { name: string; service: string }>;

/**
 * What each container is called beside its lines: its service. Where two of them share it, its
 * number or its stack is added after it, so that what is left of a name that is cut still says it.
 */
export function labelsOf(ids: string[], names: LogNames): Map<string, string> {
  const found = new Map<string, string>();
  const own = ids.map((id) => {
    const { name = id.slice(0, 12), service = "" } = names[id] ?? {};
    // Compose names them "stack-service-1".
    const parts = service ? new RegExp(`^(.*?)[-_]?${service.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[-_](\\d+)$`).exec(name) : null;
    return { id, ways: [...(service ? [service] : []), ...(parts ? [`${service}-${parts[2]}`, `${service} ${parts[1]}`] : []), name] };
  });
  for (const { id, ways } of own) found.set(id, ways.find((way) => own.every((other) => other.id === id || !other.ways.includes(way))) ?? ways.at(-1)!);
  return found;
}
