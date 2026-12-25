// Regular expressions an agent writes, run in the daemon. A pattern like (a+)+$ can take years on
// a line of a few dozen characters, and the daemon's one thread would wait with it: every agent and
// the app would stop. So the shapes that backtrack without end are refused before they run, and the
// text a pattern runs on is kept short. A wildcard (*.ts) is matched without a regular expression.
import { ToolError } from "./outputs";

/** The longest pattern taken from an agent. */
export const MAX_PATTERN = 500;
/** The most of one text a pattern is run on: its end, where the newest output is. */
export const MAX_SUBJECT = 64 * 1024;
/** The most of one line a pattern is run on. */
export const MAX_LINE = 4096;

/**
 * Why a pattern could backtrack without end, or undefined when it cannot. It looks at the shape only:
 * a backreference, or a repeated group that holds a repeat or a choice ((a+)+, (a|a)*, (\w+\s?)*).
 */
export function riskyPattern(source: string): string | undefined {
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
  const risky = riskyPattern(source);
  if (risky) throw new ToolError(`${what} /${source.slice(0, 80)}${source.length > 80 ? "…" : ""}/ is refused: ${risky}. Write a simpler one, e.g. a plain word or "ready|listening".`);
  return regex;
}

export const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---- running a pattern with a time limit ----

/** How long one search may take before the pattern counts as one that never ends. */
export const MATCH_MS = 1500;

/**
 * The searches run in a worker of their own, so a pattern that slipped past the shape check (.*.*x
 * on a long line takes minutes) is stopped after MATCH_MS instead of stopping the daemon. The
 * worker's code is a string, which also works inside the one compiled executable.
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
};`;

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

class Matcher {
  private worker: Worker | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private seq = 0;
  /** When it was last given work, to close the least used when there are too many. */
  used = Date.now();
  /** Searches given and not yet done. */
  busy = 0;
  readonly slow = slow;

  private start(): Worker {
    workerUrl ??= URL.createObjectURL(new Blob([WORKER_CODE], { type: "application/javascript" }));
    const worker = new Worker(workerUrl);
    // A worker waiting for work does not keep the daemon (or a test) alive.
    (worker as unknown as { unref?: () => void }).unref?.();
    return worker;
  }

  /** The first of `texts` the pattern matches, one search at a time. */
  find(source: string, flags: string, texts: string[], ms = MATCH_MS): Promise<Found | undefined> {
    this.used = Date.now();
    this.busy++;
    const run = this.queue.then(() => this.once(source, flags, texts, ms)).finally(() => this.busy--);
    this.queue = run.catch(() => {});
    return run;
  }

  close(): void {
    this.worker?.terminate();
    this.worker = undefined;
  }

  private once(source: string, flags: string, texts: string[], ms: number): Promise<Found | undefined> {
    if (this.slow.has(`${flags}/${source}`)) return Promise.reject(new ToolError(slowSaid(source)));
    if (!texts.length) return Promise.resolve(undefined);
    const worker = (this.worker ??= this.start());
    const id = ++this.seq;
    return new Promise((done, fail) => {
      const timer = setTimeout(() => {
        // The only way to stop a search that runs on is to end the worker it runs in.
        worker.terminate();
        if (this.worker === worker) this.worker = undefined;
        if (this.slow.size > 200) this.slow.clear();
        this.slow.add(`${flags}/${source}`);
        fail(new ToolError(slowSaid(source)));
      }, ms);
      worker.onmessage = (event: MessageEvent) => {
        const answer = event.data as { id: number; index?: number; at?: number; text?: string; error?: string };
        if (answer.id !== id) return;
        clearTimeout(timer);
        if (answer.error) fail(new ToolError(`The pattern could not be used: ${answer.error}.`));
        else done(answer.index! >= 0 ? { index: answer.index!, at: answer.at!, text: answer.text! } : undefined);
      };
      worker.onerror = (event) => {
        clearTimeout(timer);
        worker.terminate();
        if (this.worker === worker) this.worker = undefined;
        fail(new ToolError(`The pattern could not be used: ${(event as ErrorEvent).message ?? "the search failed"}.`));
      };
      worker.postMessage({ id, source, flags, texts });
    });
  }
}

const slowSaid = (source: string) => `The pattern /${source.slice(0, 80)}${source.length > 80 ? "…" : ""}/ took too long to search with and was stopped. Write a simpler one: a plain word, or fewer repeats such as .* next to each other.`;

/**
 * One queue of searches per lane: per agent (its caller key), so the patterns one agent writes,
 * each allowed to run for MATCH_MS, never make another agent's wait. What has no lane shares one.
 */
const MAX_LANES = 16;
const lanes = new Map<string, Matcher>();
function matcherFor(lane = ""): Matcher {
  let found = lanes.get(lane);
  if (!found) {
    if (lanes.size >= MAX_LANES) {
      const idle = [...lanes.entries()].filter(([, one]) => !one.busy).sort((a, b) => a[1].used - b[1].used)[0];
      if (idle) {
        idle[1].close();
        lanes.delete(idle[0]);
      }
    }
    // Too many busy at once: the newest shares the queue of what has no lane, rather than a worker of its own.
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
  /** Whether one text matches, its end searched when it is long. */
  test(text: string): Promise<boolean>;
}

export function agentPattern(source: string, flags = "i", options: { loose?: boolean; what?: string; lane?: string } = {}): AgentPattern {
  const regex = agentRegex(source, flags, options);
  const cleanFlags = regex.flags.replace(/[gy]/g, "");
  const matcher = matcherFor(options.lane);
  return {
    source: regex.source,
    flags: cleanFlags,
    find: (texts) => {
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
      return matcher.find(regex.source, cleanFlags, kept).then((found) => (found ? { ...found, index: found.index + skipped } : undefined));
    },
    test: (text) => matcher.find(regex.source, cleanFlags, [capSubject(text)]).then(Boolean),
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
