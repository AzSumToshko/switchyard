// What containers print. A session follows one container or several as one stream: what they printed
// before, in the order of time, and then each line as it comes. A container that stops and starts
// again goes on in the same session, without a line twice.
import { randomUUID } from "node:crypto";
import { open as openFile } from "node:fs/promises";
import { rm } from "../files";
import { join } from "node:path";
import { plain } from "./cli";
import { DockerError, demux } from "./engine";
import { freshPath, hostProblem, targetFolder } from "./hostfiles";
import type { JobHandle } from "./jobs";
import { each, MAX_WAIT_MS, pause, type DockerService, type Routes } from "./service";
import type { ContainerRow, LogLevel, LogLine, LogOlder, LogRead } from "./types";

/** A longer line is cut: one line of a megabyte would hold up the page that shows it. */
const MAX_LINE = 16 * 1024;
const RING = 20_000;
const RING_CHARS = 48 * 1024 * 1024;
const READ_LINES = 2000;
const READ_CHARS = 4 * 1024 * 1024;
const UNREAD_MS = 60_000;
/** After the first new line, how long others may join it: a chatty container is not asked for line by line. */
const GATHER_MS = 50;
const MAX_CONTAINERS = 200;
/** A container whose old lines take longer to find does not hold up the others'. */
const BACKLOG_MS = 8000;

/** Something to wait for that rings more than once. */
export class Bell {
  private waiting = new Set<() => void>();
  ring(): void { for (const wake of [...this.waiting]) wake(); }
  /** Resolves when it rings, or after `ms`. */
  heard(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.waiting.delete(done); resolve(); };
      const timer = setTimeout(done, Math.max(0, ms));
      this.waiting.add(done);
    });
  }
}

// ---------------- what a line says of itself ----------------

const WORDS: [LogLevel, string][] = [
  ["error", "error|err|eror|erro|fatal|ftl|critical|crit|panic|dpanic|severe|alert|emerg|emergency|fail|failure"],
  ["warn", "warning|warn|wrn"],
  ["info", "info|inf|information|informational|notice|note|log|system"],
  ["debug", "debug|dbg|dbug|trace|trc|trce|verbose|fine|finer|finest|silly"],
];
const LEVEL = new Map(WORDS.flatMap(([level, words]) => words.split("|").map((word) => [word, level] as const)));
const levelWord = (word: string): LogLevel | null => LEVEL.get(word.toLowerCase().replace(/\d$/, "")) ?? null;
const ANY = WORDS.map(([, words]) => words).join("|");
const JSON_LEVEL = /"(?:level|severity|lvl|loglevel|log\.level|levelname|level_name|severity_text)"\s*:\s*(?:"([A-Za-z]+)\d?"|(\d+))/i;
/** MongoDB's way. */
const JSON_LETTER = /^\{"t":.*?"s":"([EFWID])\d?"/;
const LETTERS: Record<string, LogLevel> = { E: "error", F: "error", W: "warn", I: "info", D: "debug" };
const LOGFMT = /(?:^|[\s,{])(?:level|lvl|severity|loglevel)=["']?([A-Za-z]+)(?![\w-])/i;
/** "[error]", "[ WARN ]", "<info>", "[core:error]". "(error)" is more often a remark than a level. */
const BRACKETS = new RegExp(`[\\[<](?:[\\w.-]+:)?\\s*(${ANY})\\d?\\s*[\\]>]`, "i");
/** Capital letters standing for themselves: "ERROR com.app", "app.ERROR:", "INFO:". */
const CAPITALS = new RegExp(`(?:^|[\\s.|\\[(])(${ANY.toUpperCase()}|DEBUG[1-5])(?=[\\s:|\\]),-]|$)`);
/** Dates, clocks, process numbers and brackets around them, before what the line says. */
const STAMPS = /^(?:[\s[(]*(?:\d{4}[-/.]\d\d?[-/.]\d\d?|\d\d?[-/.](?:\d\d?|\w{3})[-/.]\d{4}|\d{1,2}:\d\d(?::\d\d)?)[\dTZ:.,+ -]*(?:UTC|GMT|AM|PM)?[\s\])|-]*|\[\d+\]:?\s*)+/;
const FIRST = new RegExp(`^(${ANY})(?=\\s*(?:[:|\\]\\t]|\\s-|\\s{2}))`, "i");
const THROWN = /^(?:Uncaught |Unhandled |Caused by: )?(?:[\w$]+\.)*[A-Z]?[\w$]*(?:Error|Exception)(?: \[\w+\])?(?::|$)|^Traceback \(most recent call last\)|^panic: |^Exception in thread |^Unhandled(?:PromiseRejection| exception)|^Segmentation fault|^Failed to |^Error (?:while|when|in|on|at|from|response|(?!report|handl|track|logg)\w+ing) /;

/**
 * How serious a line is, read from its text; null when it does not say. Only a word in the place of a
 * level counts: "Found 0 errors" and "error_log=/var/log/x" say nothing of the kind.
 */
export function levelOf(given: string): LogLevel | null {
  const text = (given.includes("\x1b") ? plain(given) : given).slice(0, 4000).trim();
  if (!text) return null;
  if (text[0] === "{") {
    const found = JSON_LEVEL.exec(text);
    if (found?.[1]) return levelWord(found[1]);
    if (found?.[2]) {
      const level = Number(found[2]);
      // pino and bunyan count up from 10; below that it is syslog's scale, which counts down to 0.
      return level >= 50 ? "error" : level >= 40 ? "warn" : level >= 30 ? "info" : level >= 10 ? "debug" : level <= 3 ? "error" : level === 4 ? "warn" : level <= 6 ? "info" : "debug";
    }
    return LETTERS[JSON_LETTER.exec(text)?.[1] ?? ""] ?? null;
  }
  const glog = /^([EWIF])\d{4} \d\d:\d\d:\d\d/.exec(text);
  if (glog) return LETTERS[glog[1]!]!;
  const npm = /^npm (ERR!|error|WARN|warn|notice|info|verb)/.exec(text);
  if (npm) return /^e/i.test(npm[1]!) ? "error" : /^w/i.test(npm[1]!) ? "warn" : npm[1] === "verb" ? "debug" : "info";
  if (/^\(node:\d+\) (?:\[\w+\] )?\w*Warning: /.test(text)) return "warn";
  const redis = /^\d+:[XCSM] \d\d \w{3} \d{4} [\d:.]+ ([.*#-]) /.exec(text);
  if (redis) return ({ "#": "warn", "*": "info", "-": "info", ".": "debug" } as Record<string, LogLevel>)[redis[1]!]!;
  const logfmt = LOGFMT.exec(text);
  if (logfmt) return levelWord(logfmt[1]!);
  const head = text.slice(0, 200);
  const stamps = STAMPS.exec(head)?.[0] ?? "";
  const said = head.slice(stamps.length);
  const first = FIRST.exec(said);
  if (first) return levelWord(first[1]!);
  // A level comes before the message: after a few words it is one of them.
  const near = (match: RegExpExecArray | null) => (match && (head.slice(0, match.index).match(/[A-Za-z]{2,}/g)?.length ?? 0) <= 5 ? match : null);
  const brackets = near(BRACKETS.exec(head));
  if (brackets) return levelWord(brackets[1]!);
  const capitals = near(CAPITALS.exec(head));
  if (capitals) {
    const before = head.slice(0, capitals.index);
    // "Found 1 ERROR" counts, "2024-01-01 12:00:00 1 ERROR" is a process number.
    if (!(/(?:\bno|\bwithout|(?:^|\s)\d+)$/i.test(before) && !stamps)) return levelWord(capitals[1]!);
  }
  return THROWN.test(said) ? "error" : null;
}

// ---------------- from bytes to lines ----------------

interface Printed { /** The engine's own time, to the billionth: what lines are put in order by. */ stamp: string; at: number; err: boolean; text: string }

const STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{9}(?:Z|[+-]\d\d:\d\d) /;
/** Moving the cursor, clearing the line, a title: nothing that can be shown in a list of lines. Colours (…m) stay. */
const NOT_COLOURS = /\x1b\[[0-?]*[ -/]*[@-ln-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>78cM]/g;

/** Puts one stream's pieces together into lines. */
export class Joiner {
  private parts: Buffer[] = [];
  private size = 0;
  private last = "";
  constructor(private readonly err: boolean, private readonly found: (line: Printed) => void) {}

  push(data: Buffer): void {
    for (let at = 0; at < data.length;) {
      const end = data.indexOf(10, at);
      this.keep(data.subarray(at, end < 0 ? data.length : end));
      if (end < 0) return;
      this.line();
      at = end + 1;
    }
  }
  /** What stands there without an end of line, once no more comes. */
  end(): void { if (this.size) this.line(); }

  /** A line that never ends is read on and not kept. */
  private keep(part: Buffer): void {
    const room = MAX_LINE + 200 - this.size;
    if (room > 0 && part.length) this.parts.push(Buffer.from(part.subarray(0, room)));
    this.size += part.length;
  }
  private line(): void {
    let text = Buffer.concat(this.parts).toString("utf8");
    const whole = this.size <= MAX_LINE + 200;
    this.parts = [];
    this.size = 0;
    const stamp = STAMP.exec(text)?.[0];
    if (stamp) {
      // Docker keeps a long line in pieces of 16 KB and puts the time, the same one, before each.
      text = text.split(stamp).join("");
      this.last = stamp.trimEnd();
    }
    text = text.replace(/\r+$/, "");
    // Drawn over itself, as a progress bar is: what stood there last.
    text = text.slice(text.lastIndexOf("\r") + 1);
    if (text.includes("\x1b")) text = text.replace(NOT_COLOURS, "");
    if (!whole || text.length > MAX_LINE) text = `${text.slice(0, MAX_LINE).replace(/\ufffd+$/, "")}…`;
    this.found({ stamp: this.last, at: Date.parse(this.last) || Date.now(), err: this.err, text });
  }
}

/** The time right after a stamp, as the engine takes it: seconds, a point, nine digits. */
export function after(stamp: string): string {
  const seconds = Math.floor(Date.parse(stamp) / 1000);
  const billionths = Number(/\.(\d{9})/.exec(stamp)?.[1] ?? 0) + 1;
  return billionths >= 1e9 ? `${seconds + 1}.000000000` : `${seconds}.${String(billionths).padStart(9, "0")}`;
}
/** Milliseconds, the same way. */
const secondsOf = (ms: number): string => `${Math.floor(ms / 1000)}.${String(Math.floor(ms % 1000)).padStart(3, "0")}000000`;

interface Source { id: string; name: string; tty: boolean }
type LogQuery = { follow?: boolean; tail?: number | "all"; since?: string; until?: string };

/** The lines of one container, a few at a time as they arrive. */
async function* printed(docker: DockerService, source: Source, query: LogQuery, signal: AbortSignal): AsyncGenerator<Printed[]> {
  const stream = await docker.engine().stream("GET", `/containers/${source.id}/logs`, { query: { stdout: true, stderr: true, timestamps: true, ...query }, signal });
  try {
    let found: Printed[] = [];
    const lines = [false, true].map((err) => new Joiner(err, (line) => found.push(line)));
    const pieces = source.tty ? (async function* () { for await (const data of stream.chunks) yield { err: false, data }; })() : demux(stream.chunks);
    let rested = performance.now();
    for await (const { err, data } of pieces) {
      lines[err ? 1 : 0]!.push(data);
      if (found.length) { yield found; found = []; }
      // Megabytes that are here already would be gone through in one go, and the daemon would answer nobody meanwhile.
      if (performance.now() - rested > 12) { await new Promise((resolve) => setImmediate(resolve)); rested = performance.now(); }
    }
    for (const one of lines) one.end();
    if (found.length) yield found;
  } finally {
    stream.close();
  }
}

const sorted = <T extends { stamp: string }>(lines: T[]): T[] => lines.sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0));

/** Whose logs are asked for, and how each is read. */
async function sources(docker: DockerService, given: unknown): Promise<Source[]> {
  await docker.now();
  const ids = Array.isArray(given) ? given : [];
  if (!ids.length) throw new DockerError("Name a container.");
  const known = new Map<string, ContainerRow>();
  let missing: unknown;
  // One of a stack may have been replaced a moment ago: the others' logs are still wanted.
  for (const id of ids) try { const row = docker.container(id); known.set(row.id, row); } catch (err) { missing ??= err; }
  const rows = [...known.values()];
  if (!rows.length) throw missing;
  if (rows.length > MAX_CONTAINERS) throw new DockerError(`The logs of ${MAX_CONTAINERS} containers at most can be read together.`);
  const found = new Map<string, Source>();
  let silent: ContainerRow | undefined;
  await each(rows, 12, async (row) => {
    const raw = await docker.engine().get<{ Config?: { Tty?: boolean }; HostConfig?: { LogConfig?: { Type?: string } } }>(`/containers/${row.id}/json`).catch((err) => { missing ??= err; });
    if (!raw) return;
    if (raw.HostConfig?.LogConfig?.Type === "none") silent = row;
    else found.set(row.id, { id: row.id, name: row.name, tty: raw.Config?.Tty === true });
  });
  if (!found.size && silent) throw new DockerError(`${silent.name} was made with its logs switched off, so there are none to read.`);
  if (!found.size) throw missing;
  return rows.flatMap((row) => found.get(row.id) ?? []);
}

// ---------------- following ----------------

const whole = (value: unknown, otherwise: number, least: number, most: number): number => {
  const number = Math.floor(Number(value ?? otherwise));
  return Number.isFinite(number) ? Math.min(most, Math.max(least, number)) : otherwise;
};

class Session {
  readonly id = randomUUID();
  private ring: LogLine[] = [];
  private chars = 0;
  private seq = 0;
  private stop = new AbortController();
  private bell = new Bell();
  private ended = new Set<string>();
  /** The ended ones as the last answer had them: a reader is told of a change without a line, and that there is nothing at all. */
  private told: string | undefined;
  /** Lines of the time before, while they are still being collected: they are put in order first. */
  private early: { c: string; stamp: string; line: Printed }[] | undefined = [];
  private readAt = Date.now();
  private timer = setInterval(() => { if (Date.now() - this.readAt > UNREAD_MS) this.close(); }, 5000);

  constructor(private readonly docker: DockerService, private readonly from: Source[], private readonly options: { tail: number; since?: number }, private readonly gone: () => void) { void this.begin(); }

  close(): void {
    if (this.stop.signal.aborted) return;
    clearInterval(this.timer);
    this.stop.abort();
    this.gone();
    this.bell.ring();
  }

  private add(c: string, lines: Printed[]): void {
    if (this.early) { for (const line of lines) this.early.push({ c, stamp: line.stamp, line }); return; }
    for (const { at, err, text } of lines) { this.ring.push({ seq: ++this.seq, c, at, err, level: levelOf(text), text }); this.chars += text.length; }
    // Taken out many at a time: moving the whole ring for each line would be most of the work.
    if (this.ring.length > RING + 1000 || this.chars > RING_CHARS) {
      let out = Math.max(0, this.ring.length - RING);
      let chars = this.chars - this.ring.slice(0, out).reduce((all, line) => all + line.text.length, 0);
      while (chars > RING_CHARS * 0.9) chars -= this.ring[out++]!.text.length;
      this.ring.splice(0, out);
      this.chars = chars;
    }
    this.bell.ring();
  }

  /** What they printed before, merged by time; then each on its own. */
  private async begin(): Promise<void> {
    const signal = this.stop.signal;
    const since = this.options.since === undefined ? undefined : secondsOf(this.options.since);
    // Many containers share the ring: each gets a part of it, so none pushes the others out.
    const tail = Math.min(this.options.tail, Math.max(20, Math.floor(RING / this.from.length)));
    const late = Bun.sleep(BACKLOG_MS);
    const reading = each(this.from, 16, async (source) => {
      let last: string | undefined;
      try {
        if (tail > 0) for await (const lines of printed(this.docker, source, { tail, since }, signal)) {
          last = lines.at(-1)!.stamp || last;
          this.add(source.id, lines);
        }
      } catch (err) {
        // It was removed, or its logs go somewhere Docker cannot read them from. Said once, in its place.
        if (!signal.aborted) this.add(source.id, [{ stamp: new Date().toISOString(), at: Date.now(), err: true, text: `The logs of ${source.name} could not be read: ${(err as Error).message}` }]);
        if (err instanceof DockerError && err.status !== 503) { this.end(source.id); return; }
      }
      void this.follow(source, last, tail > 0 ? { since } : { tail: 0 });
    });
    await Promise.race([reading, late]);
    const merged = sorted(this.early!);
    this.early = undefined;
    for (const { c, line } of merged) this.add(c, [line]);
    this.bell.ring();
    await reading;
  }

  private end(c: string): void { if (!this.ended.has(c)) { this.ended.add(c); this.bell.ring(); } }

  /** From here on, over every stop and start. `last` is the time of the last line that was read. */
  private async follow(source: Source, last: string | undefined, first: LogQuery): Promise<void> {
    const signal = this.stop.signal;
    // Nothing has come yet: what comes later is what is newer than now.
    const later: LogQuery = first.tail === 0 ? { since: secondsOf(Date.now()), tail: 5000 } : first;
    let query = first;
    while (!signal.aborted) {
      try {
        // With only a time the engine reads its whole file to find it; the end of the file is where it is.
        for await (const lines of printed(this.docker, source, { follow: true, ...(last ? { since: after(last), tail: 5000 } : query) }, signal)) {
          last = lines.at(-1)!.stamp || last;
          this.add(source.id, lines);
        }
      } catch (err) {
        if (signal.aborted) return;
        // The engine is there and says no: it would again.
        if (err instanceof DockerError && ![499, 502, 503, 504].includes(err.status)) return this.end(source.id);
      }
      if (signal.aborted) return;
      query = later;
      // A restart is over before the list of containers says anything, so the engine itself is asked.
      for (let turn = 0; !signal.aborted; turn++) {
        const state = await this.docker.engine().get<{ State?: { Running?: boolean } }>(`/containers/${source.id}/json`, {}, { signal }).then((raw) => (raw.State?.Running ? "running" : "ended"), (err) => (err instanceof DockerError && err.status === 404 ? "gone" : "ended"));
        if (state === "running") { if (this.ended.delete(source.id)) this.bell.ring(); await pause(turn ? 0 : 250, signal); break; }
        this.end(source.id);
        if (state === "gone") return;
        await this.started(source.id, signal);
      }
    }
  }

  /** Waits until the list says it runs, looking anew now and then: events may be missed while the engine restarts. */
  private async started(id: string, signal: AbortSignal): Promise<void> {
    const until = Date.now() + 15_000;
    while (!signal.aborted && Date.now() < until && this.docker.containers().find((row) => row.id === id)?.state !== "running") await Promise.race([this.docker.news(until - Date.now()), pause(until - Date.now(), signal)]);
    // Right after it stopped the list may still say it runs.
    await pause(200, signal);
  }

  async read(from: number, waitMs: number): Promise<LogRead> {
    this.readAt = Date.now();
    const until = Date.now() + waitMs;
    const ended = () => [...this.ended].sort();
    const news = () => this.seq > from || (!this.early && ended().join() !== this.told) || this.stop.signal.aborted;
    let waited = false;
    while (!news() && Date.now() < until) { waited = true; await this.bell.heard(until - Date.now()); }
    if (waited && this.seq > from) await pause(GATHER_MS, this.stop.signal);
    if (this.stop.signal.aborted) throw closed();
    this.readAt = Date.now();
    this.told = ended().join();
    const start = this.seq - this.ring.length + 1;
    const lines: LogLine[] = [];
    let chars = 0;
    for (let at = Math.max(0, from + 1 - start); at < this.ring.length && lines.length < READ_LINES && chars < READ_CHARS; at++) { lines.push(this.ring[at]!); chars += this.ring[at]!.text.length; }
    // The number of the last line that was given: the next question goes on right after it.
    return { seq: lines.at(-1)?.seq ?? Math.max(from, start - 1), lines, dropped: Math.max(0, start - 1 - from), ended: ended() };
  }
}
const closed = () => new DockerError("These logs were closed. Open them again.", 404);

const kept = new WeakMap<DockerService, Map<string, Session>>();
function sessions(docker: DockerService): Map<string, Session> {
  let all = kept.get(docker);
  if (!all) {
    const mine = (all = new Map<string, Session>());
    kept.set(docker, mine);
    docker.onIdle.add(() => { for (const session of [...mine.values()]) session.close(); });
  }
  return all;
}
function session(docker: DockerService, id: unknown): Session {
  const found = sessions(docker).get(String(id ?? ""));
  if (!found) throw closed();
  return found;
}

async function open(docker: DockerService, body: { ids?: unknown; tail?: unknown; since?: unknown }): Promise<{ id: string }> {
  const from = await sources(docker, body.ids);
  const since = Number(body.since);
  const all = sessions(docker);
  // A page that is loaded again and again leaves its old ones behind until their minute is over.
  if (all.size >= 24) all.values().next().value?.close();
  const made: Session = new Session(docker, from, { tail: whole(body.tail, 500, 0, 5000), since: Number.isFinite(since) && since > 0 ? since : undefined }, () => all.delete(made.id));
  all.set(made.id, made);
  return { id: made.id };
}

// ---------------- further back ----------------

/** Lines from before a session are numbered below zero, each older part below the one before it, so numbers stay in the order of time. */
let below = 0;

/**
 * Lines from before a time. The engine counts "the last so many" before it looks at the time, so more
 * and more of the end is asked for until enough of it is old enough.
 */
async function older(docker: DockerService, ids: string[], before: number[], count: number): Promise<LogOlder> {
  const from = await sources(docker, ids);
  const stop = new AbortController();
  const late = setTimeout(() => stop.abort(), MAX_WAIT_MS - 4000);
  const found: { c: string; stamp: string; line: Printed }[] = [];
  let more = false;
  try {
    await each(from, 8, async (source) => {
      const until = secondsOf(before[ids.findIndex((id) => id === source.name || source.id.startsWith(id))] ?? before[0]!);
      for (const tail of [Math.max(2000, count * 4), 20_000, 200_000, "all" as const]) {
        let lines: Printed[] = [];
        let total = 0;
        for await (const part of printed(docker, source, { tail, until }, stop.signal)) {
          total += part.length;
          lines.push(...part);
          if (lines.length > count * 2 + 2000) lines = lines.slice(-count);
        }
        if (total < count && tail !== "all") continue;
        if (total > count) more = true;
        for (const line of lines.slice(-count)) found.push({ c: source.id, stamp: line.stamp, line });
        break;
      }
    });
  } catch (err) {
    if (!stop.signal.aborted) throw err;
    if (!found.length) throw new DockerError("These logs are too long to look that far back in. Save them to a file and look there.", 504);
    more = true;
  } finally {
    clearTimeout(late);
  }
  below -= found.length;
  const first = below;
  return { lines: sorted(found).map(({ c, line }, index) => ({ seq: first + index, c, at: line.at, err: line.err, level: levelOf(line.text), text: line.text })), more };
}

// ---------------- into a file ----------------

/** Everything they printed, in the order of time, written as it is read. */
async function save(docker: DockerService, from: Source[], path: string, job: JobHandle): Promise<string> {
  const stop = new AbortController();
  const cancel = () => stop.abort();
  job.signal.addEventListener("abort", cancel, { once: true });
  const file = await openFile(path, "wx").catch((err) => { throw hostProblem(err); });
  let count = 0;
  try {
    // Each container's lines are in order already: the oldest of the first ones is always the next.
    const heads = await Promise.all(from.map(async (source) => { const parts = printed(docker, source, { tail: "all" }, stop.signal); return { source, parts, lines: (await parts.next()).value as Printed[] | undefined, at: 0 }; }));
    const width = Math.max(...from.map((source) => source.name.length));
    let text = "";
    let toldAt = Date.now();
    for (;;) {
      let next: (typeof heads)[number] | undefined;
      for (const head of heads) if (head.lines && (!next || head.lines[head.at]!.stamp < next.lines![next.at]!.stamp)) next = head;
      if (!next) break;
      const line = next.lines![next.at++]!;
      text += `${new Date(line.at).toISOString()} ${from.length > 1 ? `${next.source.name.padEnd(width)} ` : ""}${plain(line.text)}\n`;
      count++;
      if (next.at >= next.lines!.length) { next.at = 0; next.lines = (await next.parts.next()).value as Printed[] | undefined; }
      if (text.length > 256 * 1024) { await file.appendFile(text); text = ""; if (Date.now() - toldAt > 500) { toldAt = Date.now(); job.say(`${count.toLocaleString("en")} lines`); } }
    }
    if (!count) throw new DockerError("There is nothing in these logs yet.");
    await file.appendFile(text);
    await file.close();
    return `${count.toLocaleString("en")} lines in ${path}`;
  } catch (err) {
    await file.close().catch(() => {});
    await rm(path, { force: true }).catch(() => {});
    throw hostProblem(err);
  } finally {
    stop.abort();
    job.signal.removeEventListener("abort", cancel);
  }
}

export const routes: Routes = {
  "POST /logs/open": (docker, { body }) => open(docker, body),
  "GET /logs/read": (docker, { query }) => session(docker, query.get("id")).read(Number(query.get("after")) || 0, query.has("wait") ? MAX_WAIT_MS : 0),
  "POST /logs/close": (docker, { body }) => { sessions(docker).get(String(body.id ?? ""))?.close(); },
  /** before: one time for all, or one for each container ("a,b" and "1000,2000"), as each has its own oldest line. */
  "GET /logs/older": (docker, { query }) => {
    const before = (query.get("before") ?? "").split(",").map(Number).filter((at) => Number.isFinite(at) && at > 0);
    if (!before.length) throw new DockerError("Say before which time.");
    return older(docker, (query.get("ids") ?? "").split(",").filter(Boolean), before, whole(query.get("lines") ?? undefined, 500, 1, 5000));
  },
  /** Mostly done at once. Logs of many gigabytes go on as a job, which the answer names. */
  "POST /logs/save": async (docker, { body }) => {
    const folder = targetFolder(body.folder);
    const from = await sources(docker, body.ids);
    const stamp = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16).replace(/[T:]/g, "-");
    const path = freshPath(join(folder, `${from.length === 1 ? from[0]!.name : `${from.length}-containers`}-${stamp}.log`));
    const job = docker.jobs.start({ kind: "copy", title: `Save the logs of ${from.length === 1 ? from[0]!.name : `${from.length} containers`}`, target: from.length === 1 ? { type: "container", id: from[0]!.id } : null }, (handle) => save(docker, from, path, handle));
    const row = await docker.jobs.ended(job.id, MAX_WAIT_MS - 2000);
    if (row.state === "failed") throw new DockerError(row.error);
    return { path, job: job.id, done: row.state === "done" };
  },
};
