// Regular expressions an agent writes, run in the daemon. A pattern like (a+)+$ can take years on
// a line of a few dozen characters, and the daemon's one thread would wait with it: every agent and
// the app would stop. So the shapes that backtrack without end are refused before they run, and the
// text a pattern runs on is kept short. A wildcard (*.ts) is matched without a regular expression.
import { dirname, join } from "node:path";
import { KeptProcess, WorkerStopped } from "../memuse";
import { compiled, selfCommand } from "../self";
import { ToolError } from "./outputs";
import { charsOf, joinRanges, meet, newCheck, type Ranges } from "./regexchars";

/** The longest pattern taken from an agent. */
export const MAX_PATTERN = 500;
/** The most of one text a pattern is run on: its end, where the newest output is. */
export const MAX_SUBJECT = 64 * 1024;
/** The most of one line a pattern is run on. */
export const MAX_LINE = 4096;

/**
 * Why a pattern could backtrack without end, or undefined when it cannot. It looks at the shape only:
 * a backreference, a repeated group that holds a repeat or a choice ((a+)+, (a|a)*, (\w+\s?)*), or
 * repeats in a row that can match the same text (.*.*x, \w*\w+z, a*a*b), which take time that grows
 * as a power of the line's length.
 */
export function riskyPattern(source: string, flags = ""): string | undefined {
  return nestedRepeats(source, flags) ?? repeatsInARow(source, flags);
}

/** Whether the pattern is read with the u or v flag, which changes what \u, \x, \c and \p mean. */
const unicodeFlags = (flags: string) => /[uv]/.test(flags);

function nestedRepeats(source: string, flags: string): string | undefined {
  if (source.length > MAX_PATTERN) return `it is longer than ${MAX_PATTERN} characters`;
  // For each open group: whether it holds a repeat or a choice so far.
  const groups: { inner: boolean }[] = [];
  let lastGroupInner: boolean | undefined;
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    // What a quantifier right here applies to: a group that just closed, or one character.
    const closed = lastGroupInner;
    lastGroupInner = undefined;
    if (c === "\\") {
      const next = source[i + 1] ?? "";
      if (!inClass && (/[1-9]/.test(next) || next === "k")) return "it refers back to a group (\\1, \\k<name>)";
      i++;
      // With u or v, \u{1F600} and \p{L} are one character, and their braces no repeat.
      const close = source.indexOf("}", i);
      if (unicodeFlags(flags) && /[upP]/.test(next) && source[i + 1] === "{") i = close >= 0 ? close : source.length;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
      continue;
    }
    if (c === "[") {
      inClass = true;
      continue;
    }
    if (c === "(") {
      groups.push({ inner: false });
      // (?:, (?=, (?!, (?<=, (?<!, (?<name>
      if (source[i + 1] === "?") {
        i++;
        if (source[i + 1] === "<" && source[i + 2] !== "=" && source[i + 2] !== "!") {
          const end = source.indexOf(">", i);
          if (end > 0) i = end;
        } else if (source[i + 1] === "<") i += 2;
        else i++;
      }
      continue;
    }
    if (c === ")") {
      const group = groups.pop();
      lastGroupInner = group?.inner ?? false;
      // What is inside a group counts for the group around it too.
      if (group?.inner && groups.length) groups[groups.length - 1]!.inner = true;
      continue;
    }
    if (c === "|") {
      if (groups.length) groups[groups.length - 1]!.inner = true;
      continue;
    }
    const counted = c === "{" ? /^\{(\d+)(,(\d*))?\}/.exec(source.slice(i)) : null;
    if (c !== "*" && c !== "+" && c !== "?" && !counted) continue;
    // ? and {0,1} take what is before them at most once; the others repeat it.
    const most = counted ? (counted[2] ? (counted[3] ? Number(counted[3]) : Infinity) : Number(counted[1])) : c === "?" ? 1 : Infinity;
    const repeats = most > 1;
    if (counted) i += counted[0].length - 1;
    // A lazy mark after a quantifier is part of it.
    if (source[i + 1] === "?") i++;
    if (closed && repeats) return "a repeated group holds another repeat or a choice, which can take forever on some text";
    if (groups.length) groups[groups.length - 1]!.inner = true;
  }
  return undefined;
}

/**
 * A pattern an agent wrote, made safe to run: refused with the reason when its shape can backtrack
 * without end. With `loose`, text that is not a valid pattern is matched as it is written.
 */
export function agentRegex(source: string, flags = "i", options: { loose?: boolean; what?: string } = {}): RegExp {
  const what = options.what ?? "The pattern";
  let regex: RegExp;
  try {
    regex = new RegExp(source, flags);
  } catch (err) {
    if (!options.loose) throw new ToolError(`${what} is not a regular expression: ${(err as Error).message}.`);
    return new RegExp(escapeRegex(source.slice(0, MAX_PATTERN * 2)), flags);
  }
  const risky = riskyPattern(source, flags);
  if (risky) throw new ToolError(`${what} /${source.slice(0, 80)}${source.length > 80 ? "…" : ""}/ is refused: ${risky}. Write a simpler one, e.g. a plain word or "ready|listening".`);
  return regex;
}

// ---- repeats in a row ----
//
// A search runs in a process of its own that is stopped at its deadline (below), so one the shape
// check misjudges costs no more than that; still, every agent's waits share two such processes, so
// a search should end by itself in good time. Each search reads at most MAX_LINE characters of a
// line and MAX_SUBJECT in all. On that, one repeat such as .* costs time that grows with the square
// of the line (about half a second for 64 KB of the worst text on a fast computer), and that is the
// most a pattern is allowed. Two repeats that can trade characters between them (.*.*x, .*a.*x,
// \w+\w+x) cost the cube or more, and are refused; so are repeats of up to a few characters that
// multiply (.?.?.?.?.?...). Repeats one after another that cannot trade (\d+\.\d+, .*: \d+) cost
// no more than one, but each choice holding one (.*a|.*b|.*c) costs as much again, so at most
// MOST_REPEATS such choices are taken.

/** The most sequences (the whole pattern, or each choice in it) that may hold repeats of no fixed count (*, +, {2,}, or a span of more than WIDE). */
const MOST_REPEATS = 1;
/** A counted repeat whose span is longer than this is counted as one of no fixed count. */
const WIDE = 32;

type Piece =
  /**
   * One character's worth: a letter, an escape, a class or the dot. `flags` are the ones it is
   * read with: the pattern's, changed by the groups around it such as (?s:...) or (?-i:...).
   */
  | { kind: "char"; source: string; flags: string; min: number; max: number }
  /** A group; a lookaround matches no characters of its own. */
  | { kind: "group"; source: string; flags: string; look: boolean; alts: Piece[][]; min: number; max: number }
  /** ^, $, \b and \B: a place, not a character. */
  | { kind: "edge" };

/** The pattern as pieces, in choices of sequences. Undefined when it cannot be read as one. */
function pieces(source: string, flags: string): Piece[][] | undefined {
  const unicode = unicodeFlags(flags);
  // The flags that change what a character matches (i and s; m only moves ^ and $), as they stand
  // where the reading is: a group (?s:...) or (?i-s:...) changes them for what is inside it.
  let now = flags.replace(/[gmy]/g, "");
  let i = 0;
  const alts = (): Piece[][] => {
    const out: Piece[][] = [[]];
    while (i < source.length && source[i] !== ")") {
      if (source[i] === "|") {
        out.push([]);
        i++;
        continue;
      }
      const piece = atom();
      quantify(piece);
      out[out.length - 1]!.push(piece);
    }
    return out;
  };
  const atom = (): Piece => {
    const start = i;
    const c = source[i]!;
    if (c === "^" || c === "$") {
      i++;
      return { kind: "edge" };
    }
    if (c === "\\") {
      const next = source[i + 1] ?? "";
      i += 2;
      if (next === "b" || next === "B") return { kind: "edge" };
      if (unicode) {
        if (next === "u" && source[i] === "{") i = source.indexOf("}", i) + 1 || source.length;
        else if (next === "u") {
          i += 4;
          // \uD83D\uDE00 is one character with u: U+1F600, not two.
          if (/^[dD][89abAB]/.test(source.slice(i - 4, i - 2)) && /^\\u[dD][c-fC-F]/.test(source.slice(i, i + 4))) i += 6;
        } else if (next === "x") i += 2;
        else if (next === "c") i += 1;
        else if ((next === "p" || next === "P") && source[i] === "{") i = source.indexOf("}", i) + 1 || source.length;
        return { kind: "char", source: source.slice(start, i), flags: now, min: 1, max: 1 };
      }
      // Without u or v, as the agents' patterns run, JavaScript reads these more loosely: \u takes
      // four hex digits or is the letter u, \x two or is x, \c a letter or is a backslash (the c
      // after it is a character of its own), \p and \P are letters, and \0 takes up to two more
      // octal digits. So \u{0,4000} is the letter u repeated, and its repeat counts.
      if (next === "u" && /^[0-9a-f]{4}/i.test(source.slice(i, i + 4))) i += 4;
      else if (next === "x" && /^[0-9a-f]{2}/i.test(source.slice(i, i + 2))) i += 2;
      else if (next === "c" && /^[a-z]/i.test(source[i] ?? "")) i += 1;
      else if (next === "c") {
        i -= 1;
        return { kind: "char", source: "\\\\", flags: now, min: 1, max: 1 };
      } else if (next === "0") i += /^[0-7]{0,2}/.exec(source.slice(i, i + 2))![0].length;
      return { kind: "char", source: source.slice(start, i), flags: now, min: 1, max: 1 };
    }
    if (c === "[") {
      i++;
      // With v, a class may hold classes of its own ([\w--[a-z]]).
      let depth = 1;
      while (i < source.length) {
        if (source[i] === "\\") i += 2;
        else if (source[i] === "]" && --depth === 0) break;
        else if (source[i] === "[" && flags.includes("v")) (depth++, i++);
        else i++;
      }
      i++;
      return { kind: "char", source: source.slice(start, i), flags: now, min: 1, max: 1 };
    }
    if (c === "(") {
      i++;
      let look = false;
      const outside = now;
      if (source[i] === "?") {
        const head = source.slice(i, i + 3);
        if (head.startsWith("?=") || head.startsWith("?!")) (look = true), (i += 2);
        else if (head === "?<=" || head === "?<!") (look = true), (i += 3);
        else if (head.startsWith("?<")) i = source.indexOf(">", i) + 1 || source.length;
        else {
          // (?: and (?i:, (?-i:, (?is-m: which turn flags on and off for what is inside the group.
          const modifiers = /^\?([a-z]*)(?:-([a-z]*))?:/i.exec(source.slice(i));
          // Any other (? is not a pattern JavaScript takes; it is not judged (refused below).
          if (!modifiers || /[^ims]/.test(`${modifiers[1]}${modifiers[2] ?? ""}`)) throw new Error("unknown group");
          const off = new Set(modifiers[2] ?? "");
          now = [...new Set(`${now}${modifiers[1]}`)].filter((flag) => !off.has(flag) && flag !== "m").join("");
          i += modifiers[0].length;
        }
      }
      const inner = alts();
      now = outside;
      i++; // )
      return { kind: "group", source: source.slice(start, i), flags: outside, look, alts: inner, min: 1, max: 1 };
    }
    // A letter or the dot. With u or v a pair of surrogates is one character, and a repeat after it
    // repeats both; without, each half is one, and a repeat repeats the second half only.
    i += unicode && source.codePointAt(i)! > 0xffff ? 2 : 1;
    return { kind: "char", source: source.slice(start, i), flags: now, min: 1, max: 1 };
  };
  const quantify = (piece: Piece): void => {
    const c = source[i];
    const counted = c === "{" ? /^\{(\d+)(,(\d*))?\}/.exec(source.slice(i)) : null;
    if (c !== "*" && c !== "+" && c !== "?" && !counted) return;
    const [min, max] = counted ? [Number(counted[1]), counted[2] ? (counted[3] ? Number(counted[3]) : Infinity) : Number(counted[1])] : c === "*" ? [0, Infinity] : c === "+" ? [1, Infinity] : [0, 1];
    i += counted ? counted[0].length : 1;
    if (source[i] === "?") i++; // lazy
    if (piece.kind !== "edge") Object.assign(piece, { min, max });
  };
  try {
    const out = alts();
    return i >= source.length ? out : undefined;
  } catch {
    return undefined;
  }
}

interface Span {
  /** The characters it can match. */
  set: Ranges;
  /** How many ways it can be split: max - min + 1, or Infinity for a repeat with no fixed count. */
  ways: number;
  /** Whether it always takes at least one character: a repeat before it that cannot match its first stops there. */
  takes: boolean;
}

/**
 * Keeps what is worked out for each piece: a group nested 166 deep is asked about once per level
 * that holds it, and would otherwise be worked out again each time.
 */
function remembered<T>(work: (piece: Piece) => T): (piece: Piece) => T {
  const known = new Map<Piece, T>();
  return (piece) => {
    if (known.has(piece)) return known.get(piece)!;
    const value = work(piece);
    known.set(piece, value);
    return value;
  };
}

function repeatsInARow(source: string, flags: string): string | undefined {
  const tree = pieces(source, flags);
  // What cannot be read cannot be judged, so it is refused (a pattern JavaScript takes always can be).
  if (!tree) return "it could not be read as a pattern";
  newCheck();
  // Which characters each piece matches, exactly (regexchars.ts), so two repeats share a character
  // exactly when their ranges meet.
  const sets = new Map<string, Ranges>();
  const setOf = (part: string, partFlags: string): Ranges => {
    const key = `${partFlags}/${part}`;
    let set = sets.get(key);
    if (!set) sets.set(key, (set = charsOf(part, partFlags)));
    return set;
  };
  const union: (piece: Piece) => Ranges = remembered((piece) => {
    if (piece.kind === "char") return setOf(piece.source, piece.flags);
    if (piece.kind === "edge") return [];
    return piece.alts.flat().reduce<Ranges>((all, one) => joinRanges(all, union(one)), []);
  });
  // Whether it can match no characters at all: optional, a place, or a group with a choice that can.
  const empty: (piece: Piece) => boolean = remembered((piece) => {
    if (piece.kind === "edge" || piece.min === 0) return true;
    if (piece.kind === "char") return false;
    return piece.look || piece.alts.some((alt) => alt.every(empty));
  });
  // The characters a piece can start with: a repeat before it can take some of its text only if it
  // can match the first of them (\d+(\.\d+)? cannot trade, .*\d+ can).
  const first: (piece: Piece) => Ranges = remembered((piece) => {
    if (piece.kind !== "group") return union(piece);
    let all: Ranges = [];
    if (piece.look) return all;
    for (const alt of piece.alts) {
      for (const one of alt) {
        all = joinRanges(all, first(one));
        if (!empty(one)) break;
      }
    }
    return all;
  });
  const endless: (piece: Piece) => boolean = remembered((piece) => piece.kind !== "edge" && (piece.max === Infinity || piece.max - piece.min > WIDE || (piece.kind === "group" && piece.alts.flat().some(endless))));
  // Sequences that hold a repeat with no fixed count: each costs time that grows with the square of the line.
  let searched = 0;
  let why: string | undefined;

  type Open = Span & { since: Ranges[] };
  // One sequence. A group that is neither repeated nor a choice is walked as part of it; one that
  // is optional too, with what came before copied, as what is inside it counts only when it is taken.
  const check = (sequence: Piece[], last: boolean): void => {
    let costly = false;
    const walk = (list: Piece[], before: Open[], atEnd: boolean): void => {
      // Repeats at the very end of the pattern always succeed at once, so they never search back.
      let end = list.length;
      // So do the ones before them, as long as what follows can match nothing (.*\d* is free, .*\d+ is not).
      for (let tail = list[end - 1]; atEnd && tail?.kind === "char" && tail.max > tail.min; tail = list[end - 1]) {
        end--;
        if (tail.min > 0) break;
      }
      for (let n = 0; n < list.length && !why; n++) {
        const piece = list[n]!;
        if (piece.kind === "edge") continue;
        if (piece.kind === "group" && !piece.look && piece.max === 1 && piece.alts.length === 1) {
          if (piece.min === 1) {
            walk(piece.alts[0]!, before, atEnd && n === list.length - 1);
          } else {
            const inside = before.map((one) => ({ ...one, since: [...one.since] }));
            const copies = new Set(inside);
            walk(piece.alts[0]!, inside, false);
            before.push(...inside.filter((one) => !copies.has(one)));
          }
          continue;
        }
        // What is inside a group is a sequence of its own too.
        if (piece.kind === "group") for (const alt of piece.alts) check(alt, false);
        const free = n >= end;
        const set = union(piece);
        // A lookaround reads the text where it stands again, all that its repeat can match.
        const starts = piece.kind === "group" && piece.look ? set : first(piece);
        const span: Span = { set, ways: endless(piece) ? Infinity : piece.kind === "group" && piece.max <= 1 ? piece.alts.length + (piece.min === 0 ? 1 : 0) : piece.max - piece.min + 1, takes: !empty(piece) };
        if (piece.kind === "group" && piece.look && !piece.alts.flat().some(endless)) continue;
        if (span.ways > 1 && !free) {
          // A choice's own sequences are counted when they are checked.
          if (span.ways === Infinity && !(piece.kind === "group" && !piece.look && piece.max <= 1)) costly = true;
          // The repeats before that could give it characters: nothing they cannot match came between.
          const trading = before.filter((one) => meet(one.set, starts) && one.since.every((between) => meet(between, set)));
          const endlessOnes = trading.filter((one) => one.ways === Infinity).length + (span.ways === Infinity ? 1 : 0);
          const ways = [...trading, span].reduce<number>((all, one) => (one.ways === Infinity ? all : all * one.ways), 1);
          if (endlessOnes >= 2) why ??= "it has two repeats that can match the same text (like .*.* or \\w+\\w+), which takes very long on a long line";
          else if (ways > (endlessOnes ? 64 : 4096)) why ??= "it has many optional parts that can match the same text, which takes very long on some text";
        }
        if (span.takes) {
          // A character every way must take here: a repeat before that cannot match it stops before it.
          for (let k = before.length - 1; k >= 0; k--) if (!meet(before[k]!.set, starts)) before.splice(k, 1);
          for (const one of before) one.since.push(set);
        }
        if (span.ways > 1 && !free) before.push({ ...span, since: [] });
      }
    };
    walk(sequence, [], last);
    if (costly && ++searched > MOST_REPEATS) why ??= `it has more than ${MOST_REPEATS} choices or groups with a repeat such as .* or \\w+ in them`;
  };
  for (const alt of tree) {
    check(alt, true);
    if (why) return why;
  }
  return undefined;
}

export const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---- running a pattern with a time limit ----

/** How long one search may take before the pattern counts as one that never ends. */
export const MATCH_MS = 1500;

/**
 * The searches run in helper processes (searchchild.ts), never on the daemon's thread. A search
 * that runs longer than MATCH_MS is answered as too slow, and its process is stopped at once, which
 * gives back its core and its memory; the next search starts a new one.
 *
 * Why processes and not Workers: a regular expression cannot be stopped while it runs. Ending a
 * Worker leaves its thread running until the search ends by itself (Bun 1.3.14), which for a
 * pattern the shape check misjudges can be hours, with a core and about 30 MB held all that time.
 * So a pool of Workers either grows without bound or, capped, makes every other agent's waits fail
 * while its workers are held. A process is really stopped (measured: 16 ms from kill to exit,
 * nothing left running). The costs, measured on an idle computer: about 120 ms to start one (from
 * source; the packed program alike), which is paid when a helper is first needed, after a search ran
 * out of time (it is started again at once) and after IDLE_MS without searches; then about a third
 * of a millisecond a search, as in a Worker; and more memory, 55 to 80 MB in use against about 25
 * for a Worker, which is why idle helpers are stopped. Keeping a Worker for the first short part of
 * a search would not help: a search that outlives that part keeps the Worker's thread until it ends
 * by itself, so it is the same runaway, only in a thread that cannot be stopped.
 */
const POOL = 2;
/**
 * A helper with no search for this long is stopped: each holds 55 to 80 MB in use (Bun 1.3.14 on
 * Windows), so none is kept while no agent waits. An agent's wait searches again as output comes,
 * so a helper stays started through it.
 */
const IDLE_MS = 2 * 60_000;

/**
 * How a helper is started: this same build with "search-child" (src/cli.ts), in its own folder, so
 * that nothing in the daemon's or an agent's folder (a bunfig.toml or .env from source) is read.
 */
const searchCommand = () => ({ argv: selfCommand("search-child"), cwd: compiled ? dirname(process.execPath) : join(import.meta.dir, "..") });

export interface Found {
  /** Which of the texts matched. */
  index: number;
  /** Where in it, and what matched. */
  at: number;
  text: string;
}

/**
 * Patterns that ran out of time: refused at once in the lane where that happened, and in every lane
 * once that happened in two lanes, until SLOW_MS after the last time. A search may run out of time
 * once only because the computer was busy then, and one agent's slow search on text of its own is
 * no reason to refuse the same pattern to every other agent until the daemon restarts.
 */
const SLOW_MS = 10 * 60_000;
const slow = new Map<string, { lanes: Set<string>; at: number }>();

function isSlow(key: string, lane: string): boolean {
  const found = slow.get(key);
  if (!found) return false;
  if (Date.now() - found.at > SLOW_MS) {
    slow.delete(key);
    return false;
  }
  return found.lanes.size >= 2 || found.lanes.has(lane);
}

function noteSlow(key: string, lane: string): void {
  if (slow.size > 200) for (const [one, entry] of slow) if (Date.now() - entry.at > SLOW_MS) slow.delete(one);
  if (slow.size > 200) slow.clear();
  const found = slow.get(key) ?? { lanes: new Set<string>(), at: 0 };
  found.lanes.add(lane);
  found.at = Date.now();
  slow.set(key, found);
}

/**
 * The helpers every lane shares: two, so that one agent's slow search does not hold up another's.
 * Each runs one search at a time, so a search's time is its own. A search waits for the first one
 * free (waitingForHelper); as every search ends or is stopped by its deadline, no search waits for
 * one that runs on. The second is started only when two searches meet.
 */
const helpers = Array.from({ length: POOL }, () => new KeptProcess(searchCommand, { idleMs: IDLE_MS }));
const idle: KeptProcess[] = [...helpers];
/**
 * Searches waiting for a helper, in turn; but a search from a lane whose search ran out of time in
 * the last LATE_LANE_MS waits behind every other: an agent that sends pattern after pattern that
 * never ends then holds up only itself, and another agent's wait gets the next helper freed.
 */
const waitingForHelper: { take: (helper: KeptProcess) => void; late: boolean }[] = [];
const LATE_LANE_MS = 60_000;
/** Searches stopped at their deadline so far. */
let stopped = 0;

/**
 * A helper of the pool for one search: a free one whose process is ready (the last used first),
 * else any free one, else the first one freed. One just stopped at a deadline takes a moment to
 * start again, so a ready one is taken before it.
 */
function takeHelper(late: boolean): Promise<KeptProcess> {
  let at = idle.length - 1;
  while (at > 0 && !idle[at]!.listening) at--;
  const free = idle.splice(at, 1)[0];
  if (free) return Promise.resolve(free);
  return new Promise<KeptProcess>((take) => waitingForHelper.push({ take, late }));
}

function giveBack(helper: KeptProcess): void {
  const at = waitingForHelper.findIndex((one) => !one.late);
  const next = waitingForHelper.splice(at >= 0 ? at : 0, 1)[0]?.take;
  if (next) next(helper);
  else idle.push(helper);
}

/**
 * When the helpers cannot be started (or keep dying), every search would wait for a start that
 * fails, up to START_MS each, and start one again (19/2.2). After two such failures in a row, for
 * OUTAGE_MS: a plain word or phrase is searched here, which takes time in proportion to the text;
 * any other pattern is refused at once and the agent told why. Then the helpers are tried again.
 */
export class Outage {
  private failures = 0;
  private at = 0;
  constructor(private readonly ms = 2 * 60_000) {}
  failed(now = Date.now()): void {
    this.failures++;
    this.at = now;
  }
  worked(): void {
    this.failures = 0;
  }
  /** Whether the helpers are left alone now. */
  now(now = Date.now()): boolean {
    return this.failures >= 2 && now - this.at < this.ms;
  }
}
const outage = new Outage();

/**
 * A pattern with no special characters, searched without a helper: undefined when the pattern is
 * not plain, null when it is and nothing matched. A plain pattern cannot take long however it is
 * searched (RegExp.source writes "/" as "\/", which is plain too).
 */
export function plainSearch(source: string, flags: string, texts: string[]): Found | null | undefined {
  const text = source.replace(/\\\//g, "/");
  if (/[\\^$.*+?()[\]{}|]/.test(text)) return undefined;
  const regex = new RegExp(text, flags.replace(/[gy]/g, ""));
  for (const [index, one] of texts.entries()) {
    const match = regex.exec(one);
    if (match) return { index, at: match.index, text: match[0] };
  }
  return null;
}

const outageSaid = "Pattern searches are not working right now: the search helper could not be started twice in a row. A plain word or phrase still works; try the pattern again in a few minutes.";

/** How many searches were stopped at their deadline, how many wait for a helper, and how many helpers run, for tests and the record. */
export function regexPool(): { stopped: number; waiting: number; running: number } {
  return { stopped, waiting: waitingForHelper.length, running: helpers.filter((one) => one.running).length };
}

/** One lane's searches, one at a time, in whichever helper of the pool is free. */
class Matcher {
  private queue: Promise<unknown> = Promise.resolve();
  /** When it was last given work, to forget the least used when there are too many. */
  used = Date.now();
  /** Searches given and not yet done. */
  busy = 0;
  /** When a search of this lane last ran out of time. */
  private lateAt = 0;

  constructor(private readonly lane: string) {}

  /**
   * The first of `texts` the pattern matches, one search at a time. `caller` is the lane of whoever
   * asks: when too many lanes are busy it shares this queue, and a pattern that runs out of time is
   * then noted against its own lane, not this queue's owner (19/2.3).
   */
  find(source: string, flags: string, texts: string[], ms = MATCH_MS, caller = this.lane): Promise<Found | undefined> {
    this.used = Date.now();
    this.busy++;
    const run = this.queue.then(() => this.once(source, flags, texts, ms, caller)).finally(() => this.busy--);
    this.queue = run.catch(() => {});
    return run;
  }

  private async once(source: string, flags: string, texts: string[], ms: number, caller: string): Promise<Found | undefined> {
    if (isSlow(`${flags}/${source}`, caller)) throw new ToolError(slowSaid(source));
    if (!texts.length) return undefined;
    if (outage.now()) {
      const found = plainSearch(source, flags, texts);
      if (found === undefined) throw new ToolError(outageSaid);
      return found ?? undefined;
    }
    const helper = await takeHelper(Date.now() - this.lateAt < LATE_LANE_MS);
    try {
      // It may have been found slow (here, or in two other lanes) while this one waited for a helper.
      if (isSlow(`${flags}/${source}`, caller)) throw new ToolError(slowSaid(source));
      const answer = await helper.send<{ index?: number; at?: number; text?: string; error?: string }>({ source, flags, texts }, ms);
      outage.worked();
      if (answer.error) throw new ToolError(`The pattern could not be used: ${answer.error}.`);
      return answer.index! >= 0 ? { index: answer.index!, at: answer.at!, text: answer.text! } : undefined;
    } catch (error) {
      if (error instanceof WorkerStopped && error.why === "timeout") {
        // Its helper was stopped, and the pattern is refused for a while (isSlow).
        stopped++;
        this.lateAt = Date.now();
        noteSlow(`${flags}/${source}`, caller);
        throw new ToolError(slowSaid(source));
      }
      if (error instanceof WorkerStopped) {
        outage.failed();
        throw new ToolError(`The pattern could not be used: ${error.message || "the search failed"}.`);
      }
      throw error;
    } finally {
      // One stopped at a deadline is started again at once: the next search, often another agent's
      // wait, then does not wait for it to start.
      if (!helper.running) helper.warm();
      giveBack(helper);
    }
  }
}

const slowSaid = (source: string) => `The pattern /${source.slice(0, 80)}${source.length > 80 ? "…" : ""}/ took too long to search with and was stopped. Write a simpler one: a plain word, or fewer repeats such as .* next to each other.`;

/**
 * One queue of searches per lane: per agent (its caller key), so the patterns one agent writes
 * wait for each other and not for another agent's. A lane holds only its queue; the helpers are
 * shared. What has no lane shares one.
 */
const MAX_LANES = 64;
const lanes = new Map<string, Matcher>();
function matcherFor(lane = ""): Matcher {
  let found = lanes.get(lane);
  if (!found) {
    if (lanes.size >= MAX_LANES) {
      const idleLane = [...lanes.entries()].filter(([, one]) => !one.busy).sort((a, b) => a[1].used - b[1].used)[0];
      if (idleLane) lanes.delete(idleLane[0]);
    }
    // Too many busy at once: the newest shares the queue of what has no lane.
    if (lanes.size >= MAX_LANES) return lanes.get("") ?? [...lanes.values()][0]!;
    found = new Matcher(lane);
    lanes.set(lane, found);
  }
  return found;
}

/** A pattern an agent wrote, checked, and searched with in a helper process that is stopped when it takes too long. */
export interface AgentPattern {
  source: string;
  flags: string;
  /** The first of `texts` that matches, each cut to MAX_LINE and all of them together to MAX_SUBJECT from the end. */
  find(texts: string[]): Promise<Found | undefined>;
  /** Whether one text matches, searched line by line as find does: its end when it is long. */
  test(text: string): Promise<boolean>;
}

export function agentPattern(source: string, flags = "i", options: { loose?: boolean; what?: string; lane?: string; ms?: number } = {}): AgentPattern {
  const regex = agentRegex(source, flags, options);
  const cleanFlags = regex.flags.replace(/[gy]/g, "");
  const matcher = matcherFor(options.lane);
  const find = (texts: string[]): Promise<Found | undefined> => {
    // The newest lines are what is waited for, so the cut keeps the end.
    const kept: string[] = [];
    let size = 0;
    for (let i = texts.length - 1; i >= 0 && size < MAX_SUBJECT; i--) {
      const line = capLine(texts[i]!);
      kept.push(line);
      size += line.length + 1;
    }
    kept.reverse();
    const skipped = texts.length - kept.length;
    return matcher.find(regex.source, cleanFlags, kept, options.ms, options.lane ?? "").then((found) => (found ? { ...found, index: found.index + skipped } : undefined));
  };
  return {
    source: regex.source,
    flags: cleanFlags,
    find,
    // Line by line, as find: one search never reads more than MAX_LINE of a line.
    test: (text) => find(text.split("\n")).then(Boolean),
  };
}

/** The end of a long text, which is what a pattern is run on. */
export const capSubject = (text: string, max = MAX_SUBJECT) => (text.length > max ? text.slice(-max) : text);

/** One line as a pattern sees it: its start, up to MAX_LINE characters. */
export const capLine = (line: string) => (line.length > MAX_LINE ? line.slice(0, MAX_LINE) : line);

/**
 * A wildcard as in a file name, "*" for any run of characters and "?" for one, matched without
 * case and in time that grows with the length of the name, however many stars it has.
 */
export function wildcard(glob: string): { test(text: string): boolean } {
  const pattern = glob.toLowerCase().replace(/\*+/g, "*");
  return { test: (text: string) => wildcardMatch(pattern, text.toLowerCase()) };
}

function wildcardMatch(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let after = 0;
  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) {
      p++;
      t++;
    } else if (p < pattern.length && pattern[p] === "*") {
      star = p++;
      after = t;
    } else if (star >= 0) {
      p = star + 1;
      t = ++after;
    } else return false;
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}
