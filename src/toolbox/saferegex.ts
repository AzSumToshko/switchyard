// Regular expressions an agent writes, run in the daemon. A pattern like (a+)+$ can take years on
// a line of a few dozen characters, and the daemon's one thread would wait with it: every agent and
// the app would stop. So the shapes that backtrack without end are refused before they run, and the
// text a pattern runs on is kept short. A wildcard (*.ts) is matched without a regular expression.
import { KeptWorker, WorkerStopped } from "../memuse";
import { ToolError } from "./outputs";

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
  return nestedRepeats(source) ?? repeatsInARow(source, flags);
}

function nestedRepeats(source: string): string | undefined {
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
// Ending a Worker does not stop a regular expression that is running in it (measured on Bun
// 1.3.14: the core stays busy until the search ends by itself, and the Worker's memory stays), so
// a search has to end by itself in good time. Each search reads at most MAX_LINE characters of a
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
  /** One character's worth: a letter, an escape, a class or the dot. */
  | { kind: "char"; source: string; min: number; max: number }
  /** A group; a lookaround matches no characters of its own. */
  | { kind: "group"; source: string; look: boolean; alts: Piece[][]; min: number; max: number }
  /** ^, $, \b and \B: a place, not a character. */
  | { kind: "edge" };

/** The pattern as pieces, in choices of sequences. Undefined when it cannot be read as one. */
function pieces(source: string): Piece[][] | undefined {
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
      if (next === "u" && source[i] === "{") i = source.indexOf("}", i) + 1 || source.length;
      else if (next === "u") i += 4;
      else if (next === "x") i += 2;
      else if (next === "c") i += 1;
      else if ((next === "p" || next === "P") && source[i] === "{") i = source.indexOf("}", i) + 1 || source.length;
      return { kind: "char", source: source.slice(start, i), min: 1, max: 1 };
    }
    if (c === "[") {
      i++;
      while (i < source.length && source[i] !== "]") i += source[i] === "\\" ? 2 : 1;
      i++;
      return { kind: "char", source: source.slice(start, i), min: 1, max: 1 };
    }
    if (c === "(") {
      i++;
      let look = false;
      if (source[i] === "?") {
        const head = source.slice(i, i + 3);
        if (head.startsWith("?=") || head.startsWith("?!")) (look = true), (i += 2);
        else if (head === "?<=" || head === "?<!") (look = true), (i += 3);
        else if (head.startsWith("?<")) i = source.indexOf(">", i) + 1 || source.length;
        else i += 2; // (?:
      }
      const inner = alts();
      i++; // )
      return { kind: "group", source: source.slice(start, i), look, alts: inner, min: 1, max: 1 };
    }
    // A letter, the dot, or a character of a pair that makes one.
    i += c.codePointAt(0)! > 0xffff ? 2 : 1;
    return { kind: "char", source: source.slice(start, i), min: 1, max: 1 };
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

/**
 * The characters tried to tell which pieces can match the same character: all of ASCII, some
 * others that fold or are wide, and every character the pattern names itself (so two ranges that
 * meet share one of their ends).
 */
function alphabet(source: string): string[] {
  const named = [...source].concat([...source.matchAll(/\\u\{([0-9a-f]+)\}|\\u([0-9a-f]{4})|\\x([0-9a-f]{2})/gi)].map((m) => String.fromCodePoint(parseInt(m[1] ?? m[2] ?? m[3]!, 16))));
  const base = Array.from({ length: 128 }, (_, n) => String.fromCharCode(n)).concat(["\u00a0", "\u00e9", "\u00df", "\u0130", "\u017f", "\u212a", "\u0416", "\u4e2d", "\u2028", "\ufeff", "\ud83d"]);
  return [...new Set(base.concat(named))];
}

interface Span {
  /** Which characters of the alphabet it can match. */
  set: boolean[];
  /** How many ways it can be split: max - min + 1, or Infinity for a repeat with no fixed count. */
  ways: number;
  /** Whether it always takes at least one character: a repeat before it that cannot match its first stops there. */
  takes: boolean;
}

function repeatsInARow(source: string, flags: string): string | undefined {
  const tree = pieces(source);
  if (!tree) return undefined;
  const plain = flags.replace(/[gmy]/g, "");
  const letters = alphabet(source);
  const sets = new Map<string, boolean[]>();
  const setOf = (part: string): boolean[] => {
    let set = sets.get(part);
    if (!set) {
      try {
        const one = new RegExp(`^(?:${part})$`, plain);
        set = letters.map((letter) => one.test(letter));
      } catch {
        set = [];
      }
      // Matches none of the letters tried: it is not known what it matches, so it may match anything.
      if (!set.some(Boolean)) set = letters.map(() => true);
      sets.set(part, set);
    }
    return set;
  };
  const meet = (a: boolean[], b: boolean[]) => a.some((yes, n) => yes && b[n]);
  const union = (piece: Piece): boolean[] => {
    if (piece.kind === "char") return setOf(piece.source);
    if (piece.kind === "edge") return letters.map(() => false);
    const all = letters.map(() => false);
    for (const one of piece.alts.flat()) union(one).forEach((yes, n) => (all[n] ||= yes));
    return all;
  };
  const empty = (piece: Piece): boolean => {
    if (piece.kind === "edge" || piece.min === 0) return true;
    if (piece.kind === "char") return false;
    try {
      return piece.look || new RegExp(`^(?:${piece.source})$`, plain).test("");
    } catch {
      return true;
    }
  };
  // The characters a piece can start with: a repeat before it can take some of its text only if it
  // can match the first of them (\d+(\.\d+)? cannot trade, .*\d+ can).
  const first = (piece: Piece): boolean[] => {
    if (piece.kind !== "group") return union(piece);
    const all = letters.map(() => false);
    if (piece.look) return all;
    for (const alt of piece.alts) {
      for (const one of alt) {
        first(one).forEach((yes, n) => (all[n] ||= yes));
        if (!empty(one)) break;
      }
    }
    return all;
  };
  const endless = (piece: Piece): boolean => piece.kind !== "edge" && (piece.max === Infinity || piece.max - piece.min > WIDE || (piece.kind === "group" && piece.alts.flat().some(endless)));
  // Sequences that hold a repeat with no fixed count: each costs time that grows with the square of the line.
  let searched = 0;
  let why: string | undefined;

  type Open = Span & { since: boolean[][] };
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
 * How long a worker is left to finish a search that ran out of time before it is ended. A pattern
 * that passed the shape check ends by itself well before this; ending the worker would not stop
 * the search anyway (memuse.ts), and would cost its memory for good.
 */
export const LATE_MS = 30_000;

/**
 * The searches run in a worker, so the daemon's thread never waits for one. A search that runs
 * longer than MATCH_MS is answered as too slow at once, and its worker is given back to the pool
 * only when it is done, so no more than POOL searches run at any time. The worker's code is a
 * string, which also works inside the one compiled executable.
 */
const WORKER_CODE = `self.onmessage = (event) => {
  const { id, source, flags, texts } = event.data;
  try {
    const regex = new RegExp(source, flags.replace(/[gy]/g, ""));
    for (let i = 0; i < texts.length; i++) {
      const found = regex.exec(texts[i]);
      if (found) return postMessage({ id, index: i, at: found.index, text: found[0] });
    }
    postMessage({ id, index: -1 });
  } catch (err) {
    postMessage({ id, error: String((err && err.message) || err) });
  }
};
postMessage({ ready: true });`;

export interface Found {
  /** Which of the texts matched. */
  index: number;
  /** Where in it, and what matched. */
  at: number;
  text: string;
}

/** Patterns that already ran out of time, in any lane: refused at once from then on, by everyone. */
const slow = new Set<string>();
let workerUrl: string | undefined;

/**
 * The workers every lane shares. Bun does not give back a worker's memory when it ends
 * (src/memuse.ts), so there are two for the whole daemon rather than one per agent: two, so that
 * one agent's slow search does not hold up another's. Each runs one search at a time, so a
 * search's time is its own. A worker is ended only when a search in it runs out of time, and the
 * next search starts its replacement. The second is started only when two searches meet.
 */
const POOL = 2;
const idle: KeptWorker[] = Array.from({ length: POOL }, () => new KeptWorker(() => (workerUrl ??= URL.createObjectURL(new Blob([WORKER_CODE], { type: "application/javascript" })))));
const waitingForWorker: ((worker: KeptWorker) => void)[] = [];

/** A worker of the pool for one search: a free one, the last used first, or the first one freed. */
function takeWorker(): Promise<KeptWorker> {
  const free = idle.pop();
  return free ? Promise.resolve(free) : new Promise((done) => waitingForWorker.push(done));
}

function giveBack(worker: KeptWorker): void {
  const next = waitingForWorker.shift();
  if (next) next(worker);
  else idle.push(worker);
}

/** One lane's searches, one at a time, in whichever worker of the pool is free. */
class Matcher {
  private queue: Promise<unknown> = Promise.resolve();
  /** When it was last given work, to forget the least used when there are too many. */
  used = Date.now();
  /** Searches given and not yet done. */
  busy = 0;
  readonly slow = slow;

  /** The first of `texts` the pattern matches, one search at a time. */
  find(source: string, flags: string, texts: string[], ms = MATCH_MS): Promise<Found | undefined> {
    this.used = Date.now();
    this.busy++;
    const run = this.queue.then(() => this.once(source, flags, texts, ms)).finally(() => this.busy--);
    this.queue = run.catch(() => {});
    return run;
  }

  private async once(source: string, flags: string, texts: string[], ms: number): Promise<Found | undefined> {
    if (this.slow.has(`${flags}/${source}`)) throw new ToolError(slowSaid(source));
    if (!texts.length) return undefined;
    const worker = await takeWorker();
    let busy: Promise<void> | undefined;
    try {
      // Another lane may have found it slow while this one waited for a worker.
      if (this.slow.has(`${flags}/${source}`)) throw new ToolError(slowSaid(source));
      const answer = await worker.send<{ index?: number; at?: number; text?: string; error?: string }>({ source, flags, texts }, ms, LATE_MS);
      if (answer.error) throw new ToolError(`The pattern could not be used: ${answer.error}.`);
      return answer.index! >= 0 ? { index: answer.index!, at: answer.at!, text: answer.text! } : undefined;
    } catch (error) {
      if (error instanceof WorkerStopped && error.why === "timeout") {
        // The search goes on in its worker until it ends; the pattern is refused from now on.
        busy = error.settled;
        if (this.slow.size > 200) this.slow.clear();
        this.slow.add(`${flags}/${source}`);
        throw new ToolError(slowSaid(source));
      }
      if (error instanceof WorkerStopped) throw new ToolError(`The pattern could not be used: ${error.message || "the search failed"}.`);
      throw error;
    } finally {
      if (busy) void busy.then(() => giveBack(worker));
      else giveBack(worker);
    }
  }
}

const slowSaid = (source: string) => `The pattern /${source.slice(0, 80)}${source.length > 80 ? "…" : ""}/ took too long to search with and was stopped. Write a simpler one: a plain word, or fewer repeats such as .* next to each other.`;

/**
 * One queue of searches per lane: per agent (its caller key), so the patterns one agent writes
 * wait for each other and not for another agent's. A lane holds only its queue; the workers are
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
    found = new Matcher();
    lanes.set(lane, found);
  }
  return found;
}

/** A pattern an agent wrote, checked, and searched with in a worker that is stopped when it takes too long. */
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
    return matcher.find(regex.source, cleanFlags, kept, options.ms).then((found) => (found ? { ...found, index: found.index + skipped } : undefined));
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
