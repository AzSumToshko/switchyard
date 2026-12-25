// How much Claude this computer has used since Switchyard started, read from Claude Code's own
// session logs as they grow.
//
// Claude's limits are read from Anthropic's usage endpoint, which answers "too many requests" when
// it is asked often, and then for minutes at a time. Between two answers the limit still moves,
// because agents keep working. This counter lets the usage service follow it: every answer from
// the endpoint is tied to the counter's value at that moment, the service learns how much of a
// limit a unit of use costs, and in between it adds what was used since. Nothing is written and
// nothing leaves the machine.
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

/** At most this much of one log is read per look; a log that grew more is caught up over the next looks. */
const READ_BUDGET = 8 * 1024 * 1024;
/** A session log untouched for this long is not looked into for sub-agents. */
const SESSION_SCAN_MS = 24 * 60 * 60_000;
/** Looks closer together than this answer from the last one. */
const MIN_LOOK_MS = 4000;
/** A log untouched for this long is quiet: it is looked at only every QUIET_LOOK_MS, not on every look. */
const QUIET_MS = 30 * 60_000;
const QUIET_LOOK_MS = 60_000;

/**
 * One answer's use, weighted roughly by what it costs: the limits are metered by cost, so an Opus
 * answer counts for more than a Haiku one, and output for more than input. The service learns the
 * exchange rate to percent, so only the proportions matter.
 */
export function weighOf(usage: any, model: unknown): number {
  if (!usage || typeof usage !== "object") return 0;
  const n = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
  const tokens = n(usage.input_tokens) + 1.25 * n(usage.cache_creation_input_tokens) + 0.1 * n(usage.cache_read_input_tokens) + 5 * n(usage.output_tokens);
  const name = String(model ?? "");
  const factor = /opus/i.test(name) ? 5 / 3 : /haiku/i.test(name) ? 1 / 3 : 1;
  return tokens * factor;
}

interface Followed {
  offset: number;
  rest: string;
  decoder: StringDecoder;
  /** The largest use seen per answer: one answer is written as several lines that repeat or extend it. */
  answers: Map<string, number>;
  /** The log's time of change at the last look, and when that look was. */
  mtimeMs: number;
  checkedAt: number;
}

/** A folder's log names, read again only when the folder itself changed (a log was added or removed). */
interface Listing {
  mtimeMs: number;
  names: string[];
}

export class ClaudeActivity {
  private files = new Map<string, Followed>();
  private listings = new Map<string, Listing>();
  private total = 0;
  private lastLook = 0;
  private looking?: Promise<number>;
  private readonly startedAt: number;

  constructor(private root = join(homedir(), ".claude", "projects"), now = Date.now()) {
    this.startedAt = now;
  }

  /** Use counted so far. Only ever grows. */
  async counter(): Promise<number> {
    if (Date.now() - this.lastLook < MIN_LOOK_MS) return this.total;
    this.looking ??= this.look()
      .catch(() => this.total)
      .finally(() => {
        this.lastLook = Date.now();
        this.looking = undefined;
      });
    return this.looking;
  }

  // Claude Code keeps every session it ever had, so the folders hold thousands of logs. A look
  // lists a folder again only when it changed, and stats a quiet log only once a minute.
  private async look(): Promise<number> {
    const now = Date.now();
    const logs: string[] = [];
    const projects = await readdir(this.root, { withFileTypes: true }).catch(() => []);
    const folders = new Set<string>();
    await Promise.all(projects.filter((dir) => dir.isDirectory()).map(async (dir) => {
      const folder = join(this.root, dir.name);
      folders.add(folder);
      await Promise.all((await this.listed(folder)).map(async (name) => {
        const path = join(folder, name);
        logs.push(path);
        // Sub-agents write their own logs, beside the session's, while the session's own log can stay quiet.
        const known = this.files.get(path);
        if (known && now - known.mtimeMs > SESSION_SCAN_MS) return;
        const subDir = join(folder, name.replace(/\.jsonl$/, ""), "subagents");
        folders.add(subDir);
        for (const sub of await this.listed(subDir)) logs.push(join(subDir, sub));
      }));
    }));
    await Promise.all(logs.map((path) => this.follow(path, now).catch(() => {})));
    // Logs and folders that are gone are forgotten, so the lists do not grow without end.
    if (this.files.size > logs.length + 200) {
      const live = new Set(logs);
      for (const path of this.files.keys()) if (!live.has(path)) this.files.delete(path);
    }
    for (const folder of this.listings.keys()) if (!folders.has(folder)) this.listings.delete(folder);
    return this.total;
  }

  /** The .jsonl files in a folder, from the last listing while the folder has not changed. */
  private async listed(folder: string): Promise<string[]> {
    const info = await stat(folder).catch(() => undefined);
    if (!info?.isDirectory()) {
      this.listings.delete(folder);
      return [];
    }
    const known = this.listings.get(folder);
    if (known && known.mtimeMs === info.mtimeMs) return known.names;
    const names = (await readdir(folder).catch(() => [] as string[])).filter((name) => name.endsWith(".jsonl"));
    this.listings.set(folder, { mtimeMs: info.mtimeMs, names });
    return names;
  }

  private async follow(path: string, now = Date.now()): Promise<void> {
    let log = this.files.get(path);
    if (log && now - log.mtimeMs > QUIET_MS && now - log.checkedAt < QUIET_LOOK_MS) return;
    const info = await stat(path).catch(() => undefined);
    if (!info) return;
    if (!log) {
      // What was written before Switchyard started was already in the limits it reads first.
      // A log begun since then is counted from its start.
      const fresh = (info.birthtimeMs || info.mtimeMs) >= this.startedAt;
      log = { offset: fresh ? 0 : info.size, rest: "", decoder: new StringDecoder("utf8"), answers: new Map(), mtimeMs: info.mtimeMs, checkedAt: now };
      this.files.set(path, log);
    }
    log.mtimeMs = info.mtimeMs;
    log.checkedAt = now;
    // A log that shrank was replaced; only what is added from now on counts.
    if (info.size < log.offset) Object.assign(log, { offset: info.size, rest: "", decoder: new StringDecoder("utf8") });
    if (info.size <= log.offset) return;
    const handle = await open(path, "r");
    try {
      const length = Math.min(info.size - log.offset, READ_BUDGET);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, log.offset);
      log.offset += bytesRead;
      const lines = (log.rest + log.decoder.write(buffer.subarray(0, bytesRead))).split("\n");
      // The last piece is a line still being written.
      log.rest = lines.pop() ?? "";
      for (const line of lines) this.count(log, line);
    } finally {
      await handle.close();
    }
  }

  private count(log: Followed, line: string): void {
    if (!line.includes('"usage"') || !line.includes('"type":"assistant"')) return;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    const message = entry?.message;
    const weight = weighOf(message?.usage, message?.model);
    if (!weight) return;
    const id = String(message?.id ?? entry?.uuid ?? "");
    const before = log.answers.get(id) ?? 0;
    if (weight <= before) return;
    this.total += weight - before;
    log.answers.set(id, weight);
    // Repeats of an answer are next to each other, so only the latest few need remembering.
    if (log.answers.size > 400) log.answers = new Map([...log.answers].slice(-100));
  }
}
