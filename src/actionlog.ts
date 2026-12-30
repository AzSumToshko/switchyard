// What agents did on this computer, one line per action: every call of a Switchyard tool, every
// permission that was given or refused, and every tool a hook stopped. Kept a month, one file a day,
// in ~/.switchyard/actions/<yyyy-mm-dd>.jsonl.
//
// The log is for looking back, so it says what was done and to what, and leaves out what must not be
// written down: passwords and keys, and text an agent typed or copied, of which only the length is kept.
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { HOME } from "./config";
import { redact } from "./reportkit";
import { existsSync, mkdirSync, rmSync } from "./files";

export interface Action {
  at: number;
  /**
   * call: a Switchyard tool ran. refused: a tool call the permissions stopped. permission: an agent
   * asked before acting, and this was the answer. hook: a session outside Switchyard was stopped by
   * its hook. stop: the user stopped all agents, or let them go on.
   */
  kind: "call" | "refused" | "permission" | "hook" | "stop";
  /** The tool's name, or the capability's id (src/policy.ts). */
  tool: string;
  risk?: string;
  /** "task-<id>" or "session-<id>" for a tool call, an agent's id ("claude:<session>") for a hook, or "you". */
  caller: string;
  /** The caller in words. */
  who?: string;
  taskId?: string;
  args?: unknown;
  ok: boolean;
  /** What came of it: the start of the answer, or why it was refused. */
  outcome?: string;
  ms?: number;
  images?: string[];
}

const DAY = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const KEEP_DAYS = 30;
const FLUSH_MS = 300;
const MAX_ANSWER = 5000;
const SECRET_KEY = /pass(?:word|wd|phrase)?$|token|secret|api[-_]?key|authorization|cookie|credential|private[-_]?key/i;
/** Tools that are handed text to type, send or copy: what it says is nobody's business, how long it is will do. */
const TYPES = /(?:_type|_fill|_send|_press|_paste|_write)$|^clipboard$/;
const TYPED_KEY = /^(?:text|value|values|input|data|content)$/i;
/** Tools whose answer is what the user copied, stored or keeps secret. */
const PRIVATE_ANSWER = /^clipboard$|^secret|^browser_storage$/;

/** Arguments as the log keeps them: secrets out, long values cut, typed text as its length. */
export function safeArgs(tool: string, args: unknown, extra: (text: string) => string = (text) => text): unknown {
  const typed = TYPES.test(tool);
  const walk = (value: unknown, key: string, depth: number): unknown => {
    if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") return value;
    if (SECRET_KEY.test(key)) return "[redacted]";
    if (typeof value === "string") {
      if (typed && TYPED_KEY.test(key)) return `(${value.length} characters)`;
      const clean = redact(extra(value));
      return clean.length > 400 ? `${clean.slice(0, 400)}… (${value.length} characters)` : clean;
    }
    if (depth > 5) return "…";
    if (Array.isArray(value)) return value.slice(0, 30).map((one) => walk(one, key, depth + 1));
    if (typeof value === "object") return Object.fromEntries(Object.entries(value).slice(0, 40).map(([name, one]) => [name, walk(one, name, depth + 1)]));
    return String(value);
  };
  return walk(args ?? {}, "", 0);
}

/** Keys that hold the name of a stored secret, never its value: a question shows them, so the user knows which. */
const SECRET_NAME_KEY = /^(?:secret|secret_env)$/;

/**
 * Arguments as the user sees them when asked to allow a call: all of them and in full, typed text
 * included, since what is allowed is what was shown. Only values under keys that hold a password, a
 * token or a key are hidden. How long the whole may be is the question's to decide (policygate.ts).
 */
export function askArgs(args: unknown, extra: (text: string) => string = (text) => text): unknown {
  const walk = (value: unknown, key: string, depth: number): unknown => {
    if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") return value;
    if (SECRET_NAME_KEY.test(key)) return typeof value === "string" ? value : JSON.parse(JSON.stringify(value) ?? "null");
    if (SECRET_KEY.test(key)) return "[hidden]";
    if (typeof value === "string") return redact(extra(value));
    if (depth > 8) return redact(extra(JSON.stringify(value) ?? ""));
    if (Array.isArray(value)) return value.map((one) => walk(one, key, depth + 1));
    if (typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, one]) => [name, walk(one, name, depth + 1)]));
    return String(value);
  };
  return walk(args ?? {}, "", 0);
}

/** The start of a tool's answer, or nothing for a tool whose answer is private. */
export function safeOutcome(tool: string, text: string, extra: (text: string) => string = (one) => one): string {
  if (PRIVATE_ANSWER.test(tool)) return "(not kept)";
  const clean = redact(extra(text)).trim();
  return clean.length > 300 ? `${clean.slice(0, 300)}…` : clean;
}

const dayOf = (at: number) => {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export class ActionLog {
  private waiting: { file: string; line: string }[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private writing: Promise<void> = Promise.resolve();

  constructor(private dir = join(HOME, "actions")) {
    try {
      mkdirSync(dir, { recursive: true });
      const oldest = `${dayOf(Date.now() - KEEP_DAYS * 86_400_000)}.jsonl`;
      for (const name of readdirSync(dir)) if (DAY.test(name) && name < oldest) rmSync(join(dir, name), { force: true });
    } catch {
      // the folder is made again on the first line
    }
  }

  /** Writes an action down, a moment later and never in anyone's way. */
  add(action: Omit<Action, "at"> & { at?: number }): void {
    const full: Action = { at: Date.now(), ...action };
    this.waiting.push({ file: join(this.dir, `${dayOf(full.at)}.jsonl`), line: `${JSON.stringify(full)}\n` });
    this.timer ??= setTimeout(() => void this.flush(), FLUSH_MS);
  }

  private take(): Map<string, string> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const files = new Map<string, string>();
    for (const { file, line } of this.waiting.splice(0)) files.set(file, (files.get(file) ?? "") + line);
    return files;
  }

  flush(): Promise<void> {
    const files = this.take();
    return (this.writing = this.writing.then(async () => {
      for (const [file, text] of files) {
        try {
          if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true });
          await appendFile(file, text, { mode: 0o600 });
        } catch (err) {
          console.error(`the action log could not be written: ${(err as Error).message}`);
        }
      }
    }));
  }

  /** The daemon is ending: what is waiting is written now. */
  close(): void {
    for (const [file, text] of this.take()) {
      try {
        appendFileSync(file, text, { mode: 0o600 });
      } catch {
        // nothing more can be done
      }
    }
  }

  /** Actions since a moment (default the last day) and before another, newest first; of one task or one caller when asked. */
  async read(want: { since?: number; until?: number; task?: string; caller?: string; limit?: number } = {}): Promise<Action[]> {
    await this.flush();
    const since = want.since ?? Date.now() - 86_400_000;
    const limit = Math.min(Math.max(Math.round(want.limit ?? 1000), 1), MAX_ANSWER);
    const out: Action[] = [];
    let files: string[] = [];
    try {
      files = readdirSync(this.dir).filter((name) => DAY.test(name) && name >= `${dayOf(since)}.jsonl` && (want.until === undefined || name <= `${dayOf(want.until)}.jsonl`)).sort().reverse();
    } catch {
      return [];
    }
    for (const name of files) {
      const lines = readFileSync(join(this.dir, name), "utf8").split("\n");
      for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
        if (!lines[i]) continue;
        try {
          const action = JSON.parse(lines[i]!) as Action;
          if (action.at < since || (want.until !== undefined && action.at >= want.until) || (want.task && action.taskId !== want.task) || (want.caller && action.caller !== want.caller)) continue;
          out.push(action);
        } catch {
          // a line cut off by a power cut
        }
      }
      if (out.length >= limit) break;
    }
    return out;
  }
}

/** One action in a few words, for a report: the tool and what it was used on. */
export function actionLine(action: Action): string {
  const args = action.args && typeof action.args === "object" ? (action.args as Record<string, unknown>) : {};
  const said = ["url", "command", "target", "path", "window", "name", "title", "question", "query", "selector", "app", "id", "text"].map((key) => args[key]).find((value) => typeof value === "string" && value) as string | undefined;
  const what = said ?? Object.entries(args).filter(([, value]) => typeof value !== "object").slice(0, 3).map(([key, value]) => `${key}: ${value}`).join(", ");
  // Switchyard's own tools by their name alone, as their calls are logged; other servers' and programs' tools with their owner.
  const tool = action.tool.replace(/^mcp:switchyard(?:-tools)?:/, "").replace(/^builtin:(\w+):(.+)$/, "$2 ($1)").replace(/^mcp:([^:]+):(.+)$/, "$2 ($1)");
  const line = `${tool}${what ? ` ${what}` : ""}`.replace(/\s+/g, " ");
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}
