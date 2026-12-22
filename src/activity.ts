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
}

export class ClaudeActivity {
  private files = new Map<string, Followed>();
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

  private async look(): Promise<number> {
    const now = Date.now();
    const logs: string[] = [];
    const projects = await readdir(this.root, { withFileTypes: true }).catch(() => []);
    await Promise.all(projects.filter((dir) => dir.isDirectory()).map(async (dir) => {
      const folder = join(this.root, dir.name);
      const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
      await Promise.all(entries.filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl")).map(async (entry) => {
        const path = join(folder, entry.name);
        logs.push(path);
        // Sub-agents write their own logs, beside the session's, while the session's own log can stay quiet.
        const info = await stat(path).catch(() => undefined);
        if (!info || now - info.mtimeMs > SESSION_SCAN_MS) return;
        const subDir = join(folder, entry.name.replace(/\.jsonl$/, ""), "subagents");
        for (const name of await readdir(subDir).catch(() => [] as string[])) if (name.endsWith(".jsonl")) logs.push(join(subDir, name));
      }));
    }));
    await Promise.all(logs.map((path) => this.follow(path).catch(() => {})));
    // Logs that are gone are forgotten, so the list does not grow without end.
    if (this.files.size > logs.length + 200) {
      const live = new Set(logs);
      for (const path of this.files.keys()) if (!live.has(path)) this.files.delete(path);
    }
    return this.total;
  }

  private async follow(path: string): Promise<void> {
    const info = await stat(path).catch(() => undefined);
    if (!info) return;
    let log = this.files.get(path);
    if (!log) {
      // What was written before Switchyard started was already in the limits it reads first.
      // A log begun since then is counted from its start.
      const fresh = (info.birthtimeMs || info.mtimeMs) >= this.startedAt;
      log = { offset: fresh ? 0 : info.size, rest: "", decoder: new StringDecoder("utf8"), answers: new Map() };
      this.files.set(path, log);
    }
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
