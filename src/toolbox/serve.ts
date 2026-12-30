// Dev servers and other long-running commands an agent starts: each on a port that is free, waited
// for until it answers, with its output kept to read back, and stopped when asked or when the
// task that started it ends. Agents used to pick ports by hand and collide on them.
import { appendFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { detach } from "../memuse";
import { guardTree, type ProcessTree } from "../procguard";
import type { Wait } from "../waits";
import { ToolError, callerDir, slug, type Caller, type ToolResult } from "./outputs";
import { MAX_LINE, MAX_SUBJECT, agentPattern, type AgentPattern } from "./saferegex";
import { programLine } from "./scopes";
import { judged } from "./tooldef";
import { existsSync, searchPathFits, spawn } from "../files";
import { localPath } from "../ide/netlink";

const MAX_LINES = 2000;
const MAX_PER_CALLER = 8;
/** How long one that ended stays on its caller's list, to read its output back. */
const KEEP_ENDED_MS = 3_600_000;

/** Thrown into a wait whose call was given up: its tools server went away, or its task ended. */
export function cancelled(caller: Pick<Caller, "signal">): void {
  if (caller.signal?.aborted) throw new ToolError("Stopped: the call was cancelled.");
}

/** A port nothing is listening on right now, on this computer's own address. */
export function freePort(preferred?: number): Promise<number> {
  const attempt = (port: number) => new Promise<number>((done, fail) => {
    const server = createServer();
    server.unref();
    server.once("error", fail);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      const found = typeof address === "object" && address ? address.port : 0;
      server.close(() => (found ? done(found) : fail(new Error("no port"))));
    });
  });
  return preferred ? attempt(preferred).catch(() => attempt(0)) : attempt(0);
}

export interface Served {
  id: string;
  name: string;
  owner: string;
  taskId?: string;
  command: string;
  cwd: string;
  port: number;
  url: string;
  pid: number;
  startedAt: number;
  /** "starting" until it answers; "running"; "exited" with its code; "stopped" by a call or by the task ending. */
  state: "starting" | "running" | "exited" | "stopped";
  exitCode?: number | null;
  /** Stays up after the task that started it ends. */
  keep?: boolean;
  logPath: string;
  /** When it exited or was stopped. */
  endedAt?: number;
}

interface Entry extends Served {
  out: Launched;
  tree: ProcessTree;
  readyAt?: number;
  ended: Promise<void>;
}

/** `KEY=value KEY2=value command ...` as people write it in a POSIX shell: the settings, and the command without them. */
export function splitEnvPrefix(command: string): { env: Record<string, string>; command: string } {
  const env: Record<string, string> = {};
  let rest = command.trim();
  for (;;) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=("([^"]*)"|'([^']*)'|(\S*))\s+(?=\S)/.exec(rest);
    if (!match) break;
    env[match[1]!] = match[3] ?? match[4] ?? match[5] ?? "";
    rest = rest.slice(match[0].length);
  }
  return { env, command: rest };
}

/** The first address of this computer a server printed, such as "Local: http://localhost:5173/". */
export function printedUrl(text: string): string | undefined {
  const match = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::(\d{2,5}))?[^\s"'<>)]*/i.exec(text.replace(/\x1b\[[0-9;]*m/g, ""));
  return match ? match[0].replace("0.0.0.0", "127.0.0.1").replace(/[.,;]+$/, "") : undefined;
}

const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

/** The folder a caller's command runs in: what it asked for, read from where it works. */
export function folderFor(caller: Caller, given?: string): string {
  const base = caller.cwd ?? caller.roots[0];
  if (!base && !(given && isAbsolute(given))) throw new ToolError("Say which folder to run it in (cwd, an absolute path): Switchyard does not know which project you are in.");
  const cwd = given ? resolve(isAbsolute(given) ? given : join(base!, given)) : resolve(base!);
  // A folder on another computer is refused before it is looked at: looking makes Windows sign in
  // there, and nothing runs in such a folder anyway (localPath).
  if (!localPath(cwd)) throw new ToolError(`${cwd.slice(0, 300)} is not a folder on this computer's drives.`);
  if (!existsSync(cwd)) throw new ToolError(`There is no folder ${cwd}.`);
  return cwd;
}

/**
 * A regular expression as an agent wrote it, or its text as it is when it is not a valid one. One
 * that could search for ever is refused, and searches run with a time limit (saferegex.ts).
 */
export function looseRegex(text: string, flags = "i", lane?: string): AgentPattern {
  return agentPattern(text, flags, { loose: true, lane });
}

/** The daemon's environment with a caller's own settings on top. */
export function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env = { ...process.env } as Record<string, string>;
  // A token for the daemon has no business in the environment of what an agent starts.
  for (const key of ["SWITCHYARD_TOKEN", "SWITCHYARD_SCOPE", "SWITCHYARD_PORT"]) delete env[key];
  for (const [key, value] of Object.entries(extra)) {
    // Windows does not tell Path from PATH: the caller's replaces it, however it is written.
    if (process.platform === "win32") for (const same of Object.keys(env)) if (same !== key && same.toUpperCase() === key.toUpperCase()) delete env[same];
    env[key] = String(value);
  }
  // Bun ends the daemon when it looks a program up in a PATH with a folder longer than any can be
  // (src/files.ts). Such a PATH finds nothing anyway, so it is refused, without its text.
  for (const [key, value] of Object.entries(env)) if (key.toUpperCase() === "PATH" && !searchPathFits(value)) throw new ToolError(`${key} holds a folder longer than any folder can have. Nothing was started.`);
  return env;
}

/** A command that was started, with its output as it comes. */
export interface Launched {
  pid: number;
  /** The last lines it printed, without colours; `dropped` counts those before them. */
  lines: string[];
  dropped: number;
  tree: ProcessTree;
  /** Its exit code, once the last of its output has arrived. */
  ended: Promise<number | null>;
}

/**
 * Starts a command through the system's shell, as the agent would have typed it ("npm run dev",
 * pipes and all), keeps its last lines and writes them to a log file. `clean` goes over every line
 * before it is kept anywhere.
 */
export async function launch(options: { command: string; cwd: string; env: Record<string, string>; what: string; logPath: string; clean?: (line: string) => string; onLine?: (line: string) => void }): Promise<Launched> {
  const { command, cwd, env, logPath } = options;
  const clean = options.clean ?? ((line: string) => line);
  writeFileSync(logPath, `$ ${clean(command)}\n`);
  const child = spawn(command, { cwd, env, shell: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const failed = await new Promise<Error | undefined>((done) => {
    child.once("spawn", () => done(undefined));
    child.once("error", (err) => done(err));
  });
  if (failed || !child.pid) throw new ToolError(`Could not start "${clean(command)}": ${failed?.message ?? "no process was made"}`);
  const out: Launched = { pid: child.pid, lines: [], dropped: 0, tree: guardTree(child.pid, options.what), ended: Promise.resolve(null) };
  const take = (raw: string) => {
    const text = clean(stripAnsi(raw));
    if (!text.trim()) return;
    // A copy: a line, cut or split from a chunk of output, would keep the whole chunk alive (src/memuse.ts).
    out.lines.push(detach(text.slice(0, 2000)));
    if (out.lines.length > MAX_LINES) {
      out.lines.shift();
      out.dropped++;
    }
    options.onLine?.(text);
    try {
      appendFileSync(logPath, `${text}\n`);
    } catch {
      // the log file is a convenience
    }
  };
  for (const stream of [child.stdout!, child.stderr!]) {
    let rest = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      const lines = (rest + chunk).split(/\r?\n|\r/);
      rest = lines.pop() ?? "";
      for (const raw of lines) take(raw);
    });
    stream.on("end", () => take(rest));
  }
  // Give the last of its output a moment to arrive before saying it ended.
  out.ended = new Promise((done) => child.once("exit", (code) => setTimeout(() => done(code), 150)));
  return out;
}

/** The kept lines after `since` that match, numbered from the first line ever printed, and no more than `count`. */
export function pickLines(out: Launched, options: { since?: number; count?: number }): { n: number; text: string }[] {
  let numbered = out.lines.map((text, index) => ({ n: out.dropped + index + 1, text }));
  if (options.since) numbered = numbered.filter((row) => row.n > options.since!);
  return numbered.slice(-Math.min(Math.max(options.count ?? 40, 1), 400));
}

/** The same, only the lines that match `contains`: searched in a worker, newest first, as many as are wanted. */
export async function pickMatching(out: Launched, options: { since?: number; contains: string; count?: number; lane?: string }): Promise<{ n: number; text: string }[]> {
  const rule = looseRegex(options.contains, "i", options.lane);
  const want = Math.min(Math.max(options.count ?? 40, 1), 400);
  let rows = pickLines(out, { since: options.since, count: MAX_LINES });
  const found: { n: number; text: string }[] = [];
  // One search finds the newest line that matches; the next goes on before it. Each reads only as
  // many of the newest lines as one search may (MAX_SUBJECT), so none of them is left out.
  while (rows.length && found.length < want) {
    let take = 0;
    for (let size = 0; take < rows.length && (take === 0 || size + Math.min(rows[rows.length - 1 - take]!.text.length, MAX_LINE) < MAX_SUBJECT); take++) size += Math.min(rows[rows.length - 1 - take]!.text.length, MAX_LINE) + 1;
    const hit = await rule.find(rows.slice(-take).map((row) => row.text).reverse());
    if (!hit) {
      rows = rows.slice(0, rows.length - take);
      continue;
    }
    const at = rows.length - 1 - hit.index;
    found.unshift(rows[at]!);
    rows = rows.slice(0, at);
  }
  return found;
}

export class ServeService {
  private entries = new Map<string, Entry>();
  private seq = 0;

  /** How many servers are kept, for the hourly memory line. */
  counts(): Record<string, number> {
    return { servers: this.entries.size };
  }

  private mine(caller: Caller): Entry[] {
    return [...this.entries.values()].filter((entry) => entry.owner === caller.key);
  }

  private find(caller: Caller, name?: string): Entry {
    const mine = this.mine(caller);
    if (!name) {
      const live = mine.filter((entry) => entry.state === "starting" || entry.state === "running");
      if (live.length === 1) return live[0]!;
      if (mine.length === 1) return mine[0]!;
      throw new ToolError(mine.length ? `Say which one (name): ${mine.map((entry) => `${entry.name} (${entry.state})`).join(", ")}.` : "You have started nothing with serve_start.");
    }
    const found = mine.find((entry) => entry.name === name || entry.id === name);
    if (!found) throw new ToolError(`You have nothing called "${name}".${mine.length ? ` Yours: ${mine.map((entry) => entry.name).join(", ")}.` : " serve_start starts something."}`);
    return found;
  }

  async start(caller: Caller, args: { command: string; name?: string; cwd?: string; port?: number; env?: Record<string, string>; ready_path?: string; ready_log?: string; timeout_seconds?: number; keep?: boolean }): Promise<ToolResult> {
    if (!args.command?.trim()) throw new ToolError("Give the command that starts the server, for example \"bun run dev\".");
    this.prune();
    const cwd = folderFor(caller, args.cwd);
    // A mistake in the pattern is told before anything starts, not after the server already runs.
    let readyLog: AgentPattern | undefined;
    try {
      readyLog = args.ready_log ? agentPattern(args.ready_log, "i", { what: "ready_log", lane: caller.key }) : undefined;
    } catch (err) {
      throw new ToolError(`${(err as Error).message} Nothing was started.`);
    }
    const split = splitEnvPrefix(args.command);
    const name = slug(args.name ?? split.command.split(/\s+/).slice(0, 3).join(" "), 24);
    const same = this.mine(caller).find((entry) => entry.name === name);
    if (same && (same.state === "running" || same.state === "starting")) {
      return { text: `"${name}" is already running at ${same.url} (started ${Math.round((Date.now() - same.startedAt) / 1000)}s ago). Use it, or stop it first with serve_stop.` };
    }
    if (same) this.entries.delete(same.id);
    if (this.mine(caller).filter((entry) => entry.state === "running" || entry.state === "starting").length >= MAX_PER_CALLER) throw new ToolError(`You already have ${MAX_PER_CALLER} things running. Stop one with serve_stop first.`);
    const port = await freePort(args.port);
    const moved = args.port && port !== args.port ? ` Port ${args.port} was taken, so it got ${port}.` : "";
    const fill = (text: string) => text.replace(/\{port\}|\$PORT\b|%PORT%/g, String(port));
    // A command judged as a program's everyday one starts that program's file, not whatever its name finds now.
    const bound = judged(args)?.program;
    const command = fill(bound ? programLine(bound, "cmd") : split.command);
    const env = childEnv({ PORT: String(port), ...Object.fromEntries(Object.entries({ ...split.env, ...args.env }).map(([key, value]) => [key, fill(String(value))])) });
    const logPath = join(callerDir(caller), `serve-${name}.log`);
    let printed: string | undefined;
    const out = await launch({ command, cwd, env, what: `serve ${name}`, logPath, onLine: (line) => void (printed ??= printedUrl(line)) });
    const entry: Entry = {
      id: `s${++this.seq}`, name, owner: caller.key, taskId: caller.taskId, command, cwd, port, url: `http://127.0.0.1:${port}`, pid: out.pid, startedAt: Date.now(), state: "starting",
      keep: args.keep, logPath, out, tree: out.tree, ended: Promise.resolve(),
    };
    this.entries.set(entry.id, entry);
    entry.ended = out.ended.then((code) => {
      if (entry.state === "stopped") return;
      entry.state = "exited";
      entry.exitCode = code;
      entry.endedAt = Date.now();
    });

    // Ready when it answers on its port (any answer, an error page included), or prints what the caller said to wait for.
    const timeoutMs = Math.min(Math.max(args.timeout_seconds ?? 40, 1), 300) * 1000;
    const path = args.ready_path ? (args.ready_path.startsWith("/") ? args.ready_path : `/${args.ready_path}`) : "/";
    const deadline = Date.now() + timeoutMs;
    let answered = false;
    // Only lines that are new since the last look are searched again.
    let looked = out.dropped;
    while (Date.now() < deadline && entry.state === "starting") {
      if (caller.signal?.aborted) {
        // Given up on: what was started for it goes too, unless it is meant to stay.
        if (!args.keep) await this.end(entry);
        cancelled(caller);
      }
      if (readyLog) {
        const fresh = out.lines.slice(Math.max(0, looked - out.dropped));
        looked = out.dropped + out.lines.length;
        const hit = await readyLog.find(fresh).catch(async (err) => {
          await this.end(entry);
          throw err;
        });
        if (hit) {
          answered = true;
          break;
        }
      }
      if (!readyLog) {
        // A server that chose its own port says so; that is where it is asked.
        const target = printed && !printed.includes(`:${port}`) ? new URL(path, printed).href : `http://127.0.0.1:${port}${path}`;
        const ok = await fetch(target, { signal: AbortSignal.timeout(1500), redirect: "manual" }).then(() => true, () => false);
        if (ok) {
          answered = true;
          if (printed && !printed.includes(`:${port}`)) {
            entry.url = new URL(printed).origin;
            entry.port = Number(new URL(printed).port) || entry.port;
          }
          break;
        }
      }
      await Bun.sleep(200);
    }
    const tail = out.lines.slice(-12).join("\n");
    if ((entry.state as Entry["state"]) === "exited") {
      this.entries.delete(entry.id);
      throw new ToolError(`"${command}" ended right away with code ${entry.exitCode}.${tail ? ` Its output:\n${tail}` : " It printed nothing."}`);
    }
    if (answered) {
      entry.state = "running";
      entry.readyAt = Date.now();
      const ignored = printed && !printed.includes(`:${entry.port}`) ? ` Its own output names ${printed}; the command may not read PORT, so put {port} where the port goes.` : "";
      return { text: `"${name}" is up at ${entry.url} after ${((entry.readyAt - entry.startedAt) / 1000).toFixed(1)}s (pid ${entry.pid}).${moved}${ignored} It ${args.keep ? "keeps running after your task ends" : caller.taskId ? "is stopped when your task ends" : "runs until you stop it with serve_stop"}.\n${tail ? `Last output:\n${out.lines.slice(-6).join("\n")}` : "It has printed nothing yet."}` };
    }
    return { text: `"${name}" was started (pid ${entry.pid}) but ${readyLog ? `has not printed /${args.ready_log}/` : `does not answer at ${entry.url}${path}`} after ${Math.round(timeoutMs / 1000)}s. It is still running; serve_logs shows what it says, serve_stop ends it.${moved}${printed && !printed.includes(`:${port}`) ? ` Its output names ${printed}: the command may ignore PORT; put {port} in the command where the port goes.` : ""}\n${tail ? `Output so far:\n${tail}` : "It has printed nothing yet."}` };
  }

  /** Without `contains` it answers at once; a search with it runs in a worker, so it is a promise then. */
  logs(caller: Caller, args: { name?: string; lines?: number; contains?: undefined; since_line?: number }): ToolResult;
  logs(caller: Caller, args: { name?: string; lines?: number; contains?: string; since_line?: number }): ToolResult | Promise<ToolResult>;
  logs(caller: Caller, args: { name?: string; lines?: number; contains?: string; since_line?: number }): ToolResult | Promise<ToolResult> {
    this.prune();
    const mine = this.mine(caller);
    if (!args.name && mine.length !== 1) {
      if (!mine.length) return { text: "You have started nothing with serve_start." };
      return { text: [`You have ${mine.length}:`, ...mine.map((entry) => `${entry.name}  ${this.status(entry)}  ${entry.url}  ${entry.command.slice(0, 80)}`), "serve_logs with a name shows one's output."].join("\n") };
    }
    const entry = this.find(caller, args.name);
    if (args.contains) return pickMatching(entry.out, { since: args.since_line, contains: args.contains, count: args.lines, lane: caller.key }).then((shown) => this.logText(entry, args, shown));
    return this.logText(entry, args, pickLines(entry.out, { since: args.since_line, count: args.lines }));
  }

  private logText(entry: Entry, args: { contains?: string; since_line?: number }, shown: { n: number; text: string }[]): ToolResult {
    const total = entry.out.lines.length + entry.out.dropped;
    return { text: [`${entry.name}: ${this.status(entry)}, ${entry.url}, ${total} lines so far${shown.length ? ` (showing ${shown[0]!.n} to ${shown.at(-1)!.n}${args.contains ? `, matching /${args.contains}/` : ""})` : ""}. Whole log: ${entry.logPath}`, ...shown.map((row) => row.text.slice(0, 500)), shown.length ? `For only what comes next, pass since_line=${total}.` : args.contains || args.since_line ? "Nothing new matches." : "It has printed nothing."].join("\n") };
  }

  private status(entry: Entry): string {
    const age = Math.round((Date.now() - entry.startedAt) / 1000);
    if (entry.state === "running") return `running for ${age < 120 ? `${age}s` : `${Math.round(age / 60)}m`}`;
    if (entry.state === "starting") return `starting (${age}s, not answering yet)`;
    return entry.state === "stopped" ? "stopped" : `ended with code ${entry.exitCode}`;
  }

  async stop(caller: Caller, args: { name?: string; all?: boolean }): Promise<ToolResult> {
    const targets = args.all ? this.mine(caller).filter((entry) => entry.state === "running" || entry.state === "starting") : [this.find(caller, args.name)];
    if (!targets.length) return { text: "Nothing of yours is running." };
    const out: string[] = [];
    for (const entry of targets) {
      const was = entry.state;
      await this.end(entry);
      out.push(was === "running" || was === "starting" ? `Stopped "${entry.name}" (port ${entry.port} is free again).` : `"${entry.name}" had already ${was === "stopped" ? "been stopped" : `ended with code ${entry.exitCode}`}.`);
      if (was !== "running" && was !== "starting") this.entries.delete(entry.id);
    }
    return { text: out.join("\n") };
  }

  private async end(entry: Entry): Promise<void> {
    if (entry.state !== "running" && entry.state !== "starting") return;
    entry.state = "stopped";
    entry.endedAt = Date.now();
    entry.tree.kill();
    await Promise.race([entry.ended, Bun.sleep(3000)]);
  }

  /** Stops what a caller started, except what it asked to keep. Called when its task ends. */
  async stopFor(owner: string, includeKept = false): Promise<number> {
    let stopped = 0;
    for (const entry of [...this.entries.values()]) {
      if (entry.owner !== owner || (entry.keep && !includeKept)) continue;
      if (entry.state === "running" || entry.state === "starting") stopped++;
      await this.end(entry);
      this.entries.delete(entry.id);
    }
    return stopped;
  }

  /** Stops one by its id, whoever started it. For the Stop button in the app. */
  async stopById(id: string): Promise<boolean> {
    const entry = this.entries.get(id);
    if (!entry) return false;
    await this.end(entry);
    return true;
  }

  /** Those that ended an hour ago or more are taken off the lists; their log files stay. */
  private prune(): void {
    const old = Date.now() - KEEP_ENDED_MS;
    for (const [id, entry] of this.entries) if ((entry.state === "exited" || entry.state === "stopped") && (entry.endedAt ?? entry.startedAt) < old) this.entries.delete(id);
  }

  list(): Served[] {
    this.prune();
    return [...this.entries.values()].map(({ out: _out, tree: _tree, ended: _ended, readyAt: _readyAt, ...rest }) => rest);
  }

  /** A task's servers as things it has running, for the map. */
  waitsFor(taskId: string): Wait[] {
    return [...this.entries.values()].filter((entry) => entry.taskId === taskId && (entry.state === "running" || entry.state === "starting")).map((entry) => ({
      id: `serve:${entry.id}`, kind: "command" as const, label: `${entry.state === "starting" ? "Starting" : "Serving"} ${entry.name} on :${entry.port}`.slice(0, 60), detail: entry.command, since: entry.startedAt, background: true,
    }));
  }

  shutdown(): void {
    for (const entry of this.entries.values()) {
      if (entry.state === "running" || entry.state === "starting") entry.tree.kill();
      entry.state = "stopped";
    }
    this.entries.clear();
  }
}
