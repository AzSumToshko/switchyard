// The lines of one or several containers as they come (src/docker/logs.ts): what they printed
// before, then each new line, over every stop, start and lost connection. It keeps the newest
// 20,000 and knows nothing of how they are shown.
import type { ContainerRow, LogLevel, LogLine, LogOlder, LogOpened, LogRead } from "../../../../../src/docker/types";
import { bridge } from "../../../lib/bridge";
import { windowHidden } from "../../../lib/visible";
import { entryOf, merge, number, type Entry, type Note } from "./lay";
import { continues, plainOf } from "./text";

/** So many lines are kept in the page, the newest. */
export const MOST = 20_000;
/** How much of the past comes along when a log is opened, for each container. */
const TAIL_ONE = 2000;
const TAIL_MANY = 500;
const OLDER = 1000;
/** The daemon gives at most so many lines in one answer. */
const PART = 2000;
/** A session that is opened again asks for a little more than it lacks: containers do not print in perfect order. */
const OVERLAP_MS = 3000;
/** Hidden for longer than this, it stops reading, and takes up where it was when it is shown again. */
const HIDDEN_MS = 5 * 60_000;
/** The lines of one error come at once: later, it is something else that begins with a space. */
const TOGETHER_MS = 1000;

export type StreamState = "opening" | "live" | "again" | "failed";
/** Whether there is more before the oldest line. full: no more lines fit beside the ones that are kept. */
export type Past = "more" | "loading" | "start" | "full";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const mark = (line: Pick<LogLine, "c" | "at" | "text">): string => `${line.c} ${line.at} ${line.text}`;

/** Lines as they are kept: an error's further lines take its level with them. */
export class Reader {
  private last = new Map<string, { at: number; deep: LogLevel | null; /** In Python's list of places, whose last line says what went wrong and is not set in. */ trace: boolean }>();
  take(line: LogLine): Entry {
    const plain = plainOf(line.text);
    const before = this.last.get(line.c);
    const together = before !== undefined && line.at - before.at < TOGETHER_MS;
    const ends = together && before.trace && /^[\w$.]+(?::|$)/.test(plain);
    const starts = plain.startsWith("Traceback ");
    const deep = line.level ?? (together && (ends || continues(plain)) ? before.deep : starts ? "error" : null);
    this.last.set(line.c, { at: line.at, deep, trace: starts || (together && before.trace && /^\s/.test(plain)) });
    return entryOf(line, deep, null, plain);
  }
}

/** What is new: so many lines at the end, and those that were dropped at the front. Nothing said means that anything may have changed. */
export interface News { added: number; dropped: Entry[] }

type Row = Pick<ContainerRow, "id" | "state" | "startedAt" | "finishedAt" | "exitCode" | "oom">;

export class LogStream {
  entries: Entry[] = [];
  state: StreamState = "opening";
  /** Why it cannot be read, in the daemon's words. */
  problem = "";
  past: Past = "more";
  pastProblem = "";
  /** Containers that do not print any more. */
  ended: string[] = [];
  private over = false;
  private session = "";
  private reader = new Reader();
  private was = new Map<string, Row>();
  private waiting: Entry[] = [];
  /** The past it was opened with is all here: it comes in parts of 2000 lines. */
  caught = false;
  private hiddenAt = 0;

  constructor(readonly ids: string[], private readonly changed: (news?: News) => void, private readonly ask: Pick<typeof bridge, "get" | "post"> = bridge) { void this.follow(); }

  close(): void {
    this.over = true;
    this.leave();
  }
  private leave(): void {
    if (this.session) void this.ask.post("/docker/logs/close", { id: this.session }).catch(() => {});
    this.session = "";
  }

  private async follow(): Promise<void> {
    let failures = 0;
    while (!this.over) {
      const newest = this.entries.reduce((most, entry) => (entry.note ? most : Math.max(most, entry.at)), 0);
      // What it reads again has been read before: each known line is passed over once.
      const known = new Map<string, number>();
      if (newest) for (const entry of this.entries) if (!entry.note && entry.at >= newest - OVERLAP_MS) known.set(mark(entry), (known.get(mark(entry)) ?? 0) + 1);
      try {
        const { id } = await this.ask.post<LogOpened>("/docker/logs/open", { ids: this.ids, tail: newest ? 5000 : this.ids.length === 1 ? TAIL_ONE : TAIL_MANY, ...(newest ? { since: newest - OVERLAP_MS } : {}) });
        this.session = id;
        if (this.over) return this.leave();
        let after = 0;
        while (!this.over) {
          const read = await this.ask.get<LogRead>(`/docker/logs/read?id=${encodeURIComponent(id)}&after=${after}&wait=1`);
          if (this.over) return;
          failures = 0;
          this.take(read, known, after > 0);
          after = read.seq;
          if (await this.rested()) break;
        }
      } catch (err) {
        if (this.over) return;
        this.session = "";
        // The daemon forgets a session nobody read for a minute (this computer slept): that is no failure yet.
        if (failures++ > 0) {
          this.state = this.entries.length ? "again" : "failed";
          this.problem = String((err as Error)?.message ?? err);
          this.changed();
          await pause(Math.min(8000, 700 * failures));
        }
      }
    }
  }

  /** While nobody sees the window it reads now and then, and after a while not at all: true when it did not, so that it is opened again. */
  private async rested(): Promise<boolean> {
    if (!windowHidden() || !this.caught) { this.hiddenAt = 0; return false; }
    this.hiddenAt ||= Date.now();
    if (Date.now() - this.hiddenAt < HIDDEN_MS) { await pause(2000); return false; }
    this.leave();
    while (!this.over && windowHidden()) await pause(1000);
    this.hiddenAt = 0;
    return true;
  }

  private take(read: LogRead, known: Map<string, number>, going: boolean): void {
    if (going && read.dropped > 0) this.entries.push(this.note("lost", "", Date.now(), `${read.dropped.toLocaleString("en")} lines came too fast to be shown`));
    const fresh = going && read.lines.length <= 3;
    const before = this.entries.length;
    // Each container has a stream of its own, and one may be a moment behind another.
    for (const line of [...read.lines].sort((a, b) => a.at - b.at)) {
      const twice = known.size ? known.get(mark(line)) : undefined;
      if (twice) { if (twice === 1) known.delete(mark(line)); else known.set(mark(line), twice - 1); continue; }
      const entry = this.reader.take(line);
      entry.fresh = fresh;
      this.entries.push(entry);
    }
    const added = this.entries.length - before;
    for (let at = before; at < this.entries.length; at++) this.entries[at]!.i = at ? this.entries[at - 1]!.i + 1 : 0;
    const dropped = this.trim();
    this.ended = read.ended;
    this.state = "live";
    this.problem = "";
    this.caught ||= read.lines.length < PART;
    // What happened to the containers is put between the lines once they are all there.
    if (this.caught && this.waiting.length) { for (const entry of this.waiting.splice(0)) this.place(entry); this.changed(); } else this.changed({ added, dropped });
  }
  private trim(): Entry[] {
    const over = this.entries.length - MOST;
    if (over <= 0) return [];
    this.past = "full";
    return this.entries.splice(0, over);
  }

  private note(kind: Note["kind"], c: string, at: number, text: string): Entry {
    return entryOf({ seq: 0, c, at, err: false, level: null, text: "" }, null, { kind, text });
  }
  /** Among the lines by its time. It is mostly of just now, so it is looked for from the end. */
  private place(entry: Entry): void {
    let at = this.entries.length;
    // Times are to the thousandth: what was printed in the one it started in came after the start.
    const until = entry.note?.kind === "started" ? entry.at - 1 : entry.at;
    while (at > 0 && this.entries[at - 1]!.at > until) at--;
    this.entries.splice(at, 0, entry);
    number(this.entries, this.entries[at ? 0 : 1]?.i ?? 0);
  }

  /** What the list of containers says of them now: a stop and a start become dividers between the lines. */
  watch(rows: Row[]): void {
    const found: Entry[] = [];
    for (const id of this.ids) {
      const now = rows.find((row) => row.id === id);
      const before = this.was.get(id);
      if (!now) {
        if (before) { found.push(this.note("gone", id, Date.now(), "was removed")); this.was.delete(id); }
        continue;
      }
      const ended = now.state === "exited" || now.state === "dead";
      if (ended && now.finishedAt && now.finishedAt !== before?.finishedAt) found.push(this.note("stopped", id, now.finishedAt, `stopped${now.oom ? ": out of memory" : ""}${now.exitCode === null ? "" : ` (code ${now.exitCode})`}`));
      if (before && now.state === "running" && now.startedAt && now.startedAt !== before.startedAt) found.push(this.note("started", id, now.startedAt, before.state === "running" || before.state === "restarting" ? "was restarted" : "started again"));
      // The time of a start may be known a moment after the state: the next look finds the difference then.
      this.was.set(id, { ...now, startedAt: now.startedAt ?? before?.startedAt ?? null, finishedAt: now.finishedAt ?? before?.finishedAt ?? null });
    }
    if (!found.length) return;
    if (!this.caught) { this.waiting.push(...found); return; }
    for (const entry of found) this.place(entry);
    this.changed();
  }

  /** Lines from before the oldest ones. */
  async older(): Promise<void> {
    if (this.past !== "more" || this.state === "opening") return;
    const room = MOST - this.entries.length;
    if (room < 100) { this.past = "full"; this.changed(); return; }
    this.past = "loading";
    this.pastProblem = "";
    this.changed();
    // Each container has an oldest line of its own: the past of one begins where another's is long over.
    const oldest = new Map<string, number>();
    for (const entry of this.entries) if (!entry.note && !(oldest.get(entry.c)! <= entry.at)) oldest.set(entry.c, entry.at);
    const each = Math.max(20, Math.floor(Math.min(OLDER * 2, room) / this.ids.length));
    try {
      const got = await this.ask.get<LogOlder>(`/docker/logs/older?ids=${this.ids.map(encodeURIComponent).join(",")}&before=${this.ids.map((id) => oldest.get(id) ?? Date.now()).join(",")}&lines=${Math.min(OLDER, each)}`);
      if (this.over) return;
      const reader = new Reader();
      this.entries = number(merge(got.lines.map((line) => reader.take(line)), this.entries), (this.entries[0]?.i ?? 0) - got.lines.length);
      this.past = got.more && got.lines.length ? "more" : "start";
      this.trim();
    } catch (err) {
      if (this.over) return;
      this.past = "more";
      this.pastProblem = String((err as Error)?.message ?? err);
    }
    this.changed();
  }
}
