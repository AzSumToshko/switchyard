// A terminal inside a container, over the engine's own connection, and single commands run there.
//
// The engine leaves a shell running when the connection to it closes: every terminal that was ever
// closed would stay behind as a process in the container. So each terminal gets a second, tiny
// command beside it that waits on a connection of its own. When that one ends, for whatever
// reason (the terminal is closed, the daemon stops or is killed), it ends the shell.
import { randomUUID } from "node:crypto";
import { demux, DockerError, sentence, type Engine, type Raw } from "./engine";
import { Bell } from "./logs";
import { MAX_WAIT_MS, pause, type DockerService, type Routes } from "./service";
import type { ExecOpened, ExecRead, ExecRow } from "./types";

// ---------------- one command and its answer ----------------

export interface Ran { code: number | null; out: Buffer; err: string; /** More came than was kept. */ cut: boolean }
export interface ExecOptions { user?: string; env?: string[]; /** Written to the command, which must know how much it is: its input cannot be ended without losing its answer. */ input?: Uint8Array; signal?: AbortSignal; timeoutMs?: number; /** Bytes of output that are kept. Default 4 MB. */ most?: number }

/** What the engine says, in the command's own output, when it could not even start it. */
const NOT_STARTED = /^OCI runtime exec failed: (?:exec failed: )?(?:unable to start container process: )?([\s\S]*)/;

/** Runs a command in a container without a terminal. A program that is not there is an answer (code 127), not an error. */
export async function execOnce(engine: Engine, container: string, command: string[], options: ExecOptions = {}): Promise<Ran> {
  const made = await engine.post<{ Id: string }>(`/containers/${container}/exec`, { Cmd: command, AttachStdin: options.input !== undefined, AttachStdout: true, AttachStderr: true, User: options.user, Env: options.env });
  const raw = await engine.hijack(`/exec/${made.Id}/start`, { body: { Detach: false, Tty: false }, signal: options.signal });
  let late = false;
  const timer = setTimeout(() => { late = true; raw.close(); }, options.timeoutMs ?? 15_000);
  const most = options.most ?? 4 * 1024 * 1024;
  const out: Buffer[] = [];
  let size = 0;
  let err = "";
  try {
    if (options.input) raw.write(options.input);
    for await (const part of demux(raw.chunks)) {
      if (part.err) { if (err.length < 16_000) err += part.data.toString("utf8"); continue; }
      if (size < most) out.push(part.data.subarray(0, most - size));
      size += part.data.length;
    }
  } finally {
    clearTimeout(timer);
    raw.close();
  }
  if (late) throw new DockerError("The container did not answer in time.", 504);
  const told = await engine.get<{ ExitCode: number | null; Running: boolean }>(`/exec/${made.Id}/json`);
  const all = Buffer.concat(out);
  const failed = told.ExitCode ? NOT_STARTED.exec(all.toString("utf8", 0, 4000)) : null;
  return failed ? { code: told.ExitCode, out: Buffer.alloc(0), err: failed[1]!.trim(), cut: false } : { code: told.ExitCode, out: all, err, cut: size > most };
}

// ---------------- which shell ----------------

/** `best` is for a person, `sh` runs our own few lines: the plain one, wherever it is. */
export interface Shell { best: string; sh: string }
const shells = new Map<string, Promise<Shell | null>>();

/** The shells a running container has; null when it has none. Asked once for each container. */
export function shellOf(engine: Engine, container: string): Promise<Shell | null> {
  let known = shells.get(container);
  if (!known) {
    known = (async () => {
      const found = await execOnce(engine, container, ["sh", "-c", "for s in bash ash sh; do command -v $s && exit; done"]);
      if (found.code === 0) return { best: found.out.toString("utf8").trim() || "sh", sh: "sh" };
      // No sh where programs are looked for. Images made for debugging bring theirs elsewhere.
      for (const shell of ["bash", "/busybox/sh"]) if ((await execOnce(engine, container, [shell, "-c", ":"])).code === 0) return { best: shell, sh: shell };
      return null;
    })();
    shells.set(container, known);
    known.catch(() => shells.delete(container));
    if (shells.size > 500) shells.delete(shells.keys().next().value!);
  }
  return known;
}

// ---------------- terminals ----------------

const KEEP = 512 * 1024;
const UNREAD_MS = 10 * 60_000;
/** An answer waits this long for what is still being drawn, so a screen comes in one piece. */
const GATHER_MS = 8;
const MAX_TERMINALS = 40;
/** The first thing in a terminal, for us alone: the shell's number inside the container. */
const NUMBER = /\x1b\]7771;(\d+)\x07/;
const SAY_NUMBER = `printf '\\033]7771;%s\\007' $$; exec "$0"`;
/** A line on its input says the shell has ended by itself. The end of its input says nobody is there any more. */
const WATCH = `read -r _ && exit; kill -HUP "$0"; sleep 1; kill -KILL "$0"`;

const size = (value: unknown, otherwise: number, most: number): number => { const number = Math.floor(Number(value)); return Number.isFinite(number) && number > 0 ? Math.min(most, number) : otherwise; };

class Terminal {
  readonly id = randomUUID();
  readonly startedAt = Date.now();
  alive = true;
  exitCode: number | null = null;
  /** What was printed, and the place of its first letter in all that ever was. Numbers count letters, so `after` says exactly where a reader is. */
  private kept = "";
  private from = 0;
  private given = 0;
  private readAt = Date.now();
  private bell = new Bell();
  private readers = new Bell();
  private pid: string | undefined;
  private watch: Raw | undefined;
  private closing = false;
  private timer = setInterval(() => { if (Date.now() - this.readAt > UNREAD_MS) this.close(); }, 15_000);

  constructor(private readonly engine: Engine, readonly container: string, readonly shell: string, readonly user: string, private readonly exec: string, private readonly raw: Raw, /** Our own shell in front of the one that was asked for, which says its number first; null when the container has none. */ private readonly sh: string | null, private readonly gone: () => void) { void this.pump(); }

  get row(): ExecRow { return { id: this.id, container: this.container, shell: this.shell, user: this.user, startedAt: this.startedAt, alive: this.alive, exitCode: this.exitCode }; }
  private get seq(): number { return this.from + this.kept.length; }
  get idleSince(): number { return this.readAt; }

  private async pump(): Promise<void> {
    // A letter split over two pieces is held back until it is whole.
    const decoder = new TextDecoder();
    let first: string | undefined = "";
    try {
      for await (const data of this.raw.chunks) {
        let text = decoder.decode(data, { stream: true });
        if (first !== undefined) {
          first += text;
          const number = NUMBER.exec(first);
          if (!number && this.sh && first.length < 4096 && /\x1b|^$/.test(first)) continue;
          text = number ? first.slice(0, number.index) + first.slice(number.index + number[0].length) : first;
          first = undefined;
          if (number) { this.pid = number[1]; void this.guard(); }
          this.bell.ring();
        }
        this.add(text);
        // Something prints without end and nobody keeps up: it is made to wait, as a real terminal would.
        if (this.seq - this.given > KEEP) await this.readers.heard(50);
      }
    } catch {
      // the connection broke: the engine stopped
    }
    if (first) this.add(first);
    const told = await this.engine.get<{ ExitCode: number | null; Running: boolean }>(`/exec/${this.exec}/json`).catch(() => undefined);
    this.exitCode = told && !told.Running ? told.ExitCode : null;
    this.alive = false;
    if (!this.closing) { this.watch?.write("\n"); this.watch?.close(); }
    this.bell.ring();
  }

  private add(text: string): void {
    if (!text) return;
    this.kept += text;
    if (this.kept.length > KEEP * 1.25) {
      // From the start of a line, so nothing begins in the middle of a colour.
      const cut = this.kept.length - KEEP;
      const line = this.kept.indexOf("\n", cut);
      const at = line >= 0 && line - cut < 8192 ? line + 1 : cut;
      this.kept = this.kept.slice(at);
      this.from += at;
    }
    this.bell.ring();
  }

  /** The command that ends the shell when this daemon no longer holds its connection. */
  private async guard(): Promise<void> {
    try {
      const made = await this.engine.post<{ Id: string }>(`/containers/${this.container}/exec`, { Cmd: [this.sh, "-c", WATCH, this.pid], AttachStdin: true, AttachStdout: true, User: this.user || undefined });
      const watch = await this.engine.hijack(`/exec/${made.Id}/start`, { body: { Detach: false, Tty: false } });
      this.watch = watch;
      if (this.closing) watch.close();
      else if (!this.alive) { watch.write("\n"); watch.close(); }
      else for await (const _ of watch.chunks) { /* it says nothing; reading tells when it ends */ }
    } catch {
      // Without it the shell is ended when the terminal is closed, only not when the daemon is killed.
    }
  }

  /** Resolves when the shell said its number or the terminal ended. */
  async begun(): Promise<void> {
    const until = Date.now() + 5000;
    while (this.alive && !this.pid && !this.kept && Date.now() < until) await this.bell.heard(until - Date.now());
  }
  get text(): string { return this.kept; }

  async read(from: number, waitMs: number): Promise<ExecRead> {
    this.readAt = Date.now();
    this.given = Math.max(this.given, Math.min(from, this.seq));
    this.readers.ring();
    const until = Date.now() + waitMs;
    let waited = false;
    while (this.seq <= from && this.alive && Date.now() < until) { waited = true; await this.bell.heard(until - Date.now()); }
    if (waited && this.alive) await pause(GATHER_MS);
    this.readAt = Date.now();
    const seq = this.seq;
    this.given = seq;
    this.readers.ring();
    return { seq, data: this.kept.slice(Math.max(0, from - this.from)), alive: this.alive, exitCode: this.exitCode };
  }

  write(data: string): void {
    if (!this.alive) throw new DockerError("That terminal has ended.", 409);
    this.raw.write(data);
  }
  async resize(cols: number, rows: number): Promise<void> {
    if (this.alive) await this.engine.post(`/exec/${this.exec}/resize`, undefined, { w: cols, h: rows }).catch(async (err) => { await pause(100); if (this.alive) throw err; });
  }

  /** Ends the shell and what runs in it. */
  close(): void {
    if (this.closing) return;
    this.closing = true;
    clearInterval(this.timer);
    this.gone();
    if (!this.alive) return;
    // A program that is not a shell has nobody beside it: Ctrl+C and Ctrl+D are what a person would press.
    if (!this.pid) this.raw.write("\x03\x04");
    this.watch?.close();
    void this.ended().finally(() => this.raw.close());
  }
  /** Looks whether it is gone, and ends it by force when it is not. */
  private async ended(): Promise<void> {
    for (let turn = 0; turn < 12 && this.alive; turn++) await pause(200);
    if (!this.alive || !this.pid) return;
    await execOnce(this.engine, this.container, [this.sh ?? "sh", "-c", `kill -KILL "$0"`, this.pid], { user: "0", timeoutMs: 5000 }).catch(() => {});
  }
  /** The daemon ends now: closing the connections is all there is time for, and enough. */
  drop(): void { this.closing = true; clearInterval(this.timer); this.watch?.close(); this.raw.close(); this.gone(); }
}

const kept = new WeakMap<DockerService, Map<string, Terminal>>();
function terminals(docker: DockerService): Map<string, Terminal> {
  let all = kept.get(docker);
  if (!all) {
    const mine = (all = new Map<string, Terminal>());
    kept.set(docker, mine);
    // A terminal outlives the page for ten minutes, which it counts itself; the end of the daemon it does not.
    docker.onIdle.add(() => { if (docker.stopped) for (const terminal of [...mine.values()]) terminal.drop(); });
  }
  return all;
}
function terminal(docker: DockerService, id: unknown): Terminal {
  const found = terminals(docker).get(String(id ?? ""));
  if (!found) throw new DockerError("That terminal is closed.", 404);
  return found;
}

async function open(docker: DockerService, body: { container?: unknown; shell?: unknown; user?: unknown; cols?: unknown; rows?: unknown }): Promise<ExecOpened> {
  await docker.now();
  const row = docker.container(body.container);
  if (row.state !== "running") throw new DockerError(row.state === "paused" ? `${row.name} is paused. Resume it to open a terminal in it.` : `${row.name} is not running. Start it to open a terminal in it.`);
  const asked = String(body.shell ?? "").trim();
  if (asked && !/^[\w./+-]{1,200}$/.test(asked)) throw new DockerError("A shell is the name of one program, for example bash.");
  const user = String(body.user ?? "").trim();
  if (user && !/^[\w.-]+(?::[\w.-]+)?$/.test(user)) throw new DockerError("That is not the name of a user.");
  const all = terminals(docker);
  if (all.size >= MAX_TERMINALS) {
    const oldest = [...all.values()].sort((a, b) => Number(a.alive) - Number(b.alive) || a.idleSince - b.idleSince)[0]!;
    if (oldest.alive) throw new DockerError(`${MAX_TERMINALS} terminals are open already. Close one first.`);
    oldest.close();
  }
  const engine = docker.engine();
  const found = await shellOf(engine, row.id);
  if (!found && !asked) throw new DockerError(`${row.name} has no shell in it, so there is no terminal to open. Its image holds only its own program.`);
  if (asked && found) {
    const { code, err } = await execOnce(engine, row.id, [found.sh, "-c", `command -v "$0"`, asked], { user: user || undefined });
    // With words of its own it failed for another reason (no such user), which opening it tells better.
    if (code && !err) throw new DockerError(`There is no ${asked} in ${row.name}.`);
  }
  const shell = asked || found!.best;
  const cols = size(body.cols, 80, 1000);
  const rows = size(body.rows, 24, 500);
  const { Config } = await engine.get<{ Config?: { Env?: string[] } }>(`/containers/${row.id}/json`);
  // Without a language bash shows what is typed in Cyrillic as numbers.
  const speaks = (Config?.Env ?? []).some((entry) => /^(?:LANG|LC_ALL|LC_CTYPE)=/.test(entry));
  const made = await engine.post<{ Id: string }>(`/containers/${row.id}/exec`, {
    Cmd: found ? [found.sh, "-c", SAY_NUMBER, shell] : [shell], AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: true, User: user || undefined, ConsoleSize: [rows, cols],
    Env: ["TERM=xterm-256color", ...(speaks ? [] : ["LANG=C.UTF-8"])],
    // Docker waits for Ctrl+P Ctrl+Q to let go of a terminal, and holds every Ctrl+P back until the next key. These nobody types.
    DetachKeys: "ctrl-^,ctrl-],ctrl-^,ctrl-]",
  });
  const raw = await engine.hijack(`/exec/${made.Id}/start`, { body: { Detach: false, Tty: true, ConsoleSize: [rows, cols] } });
  const session: Terminal = new Terminal(engine, row.id, shell, user, made.Id, raw, found?.sh ?? null, () => all.delete(session.id));
  all.set(session.id, session);
  await session.begun();
  if (!session.alive) {
    // It ended before it began: the user does not exist, or the program does not.
    const why = NOT_STARTED.exec(session.text)?.[1] ?? session.text;
    if (session.exitCode) { session.close(); throw new DockerError(sentence(why.trim().slice(0, 500)) || `The shell ended at once, with code ${session.exitCode}.`); }
  }
  return { id: session.id, shell };
}

export const routes: Routes = {
  "POST /exec/open": (docker, { body }) => open(docker, body),
  "GET /exec/read": (docker, { query }) => terminal(docker, query.get("id")).read(Math.max(0, Number(query.get("after")) || 0), query.has("wait") ? MAX_WAIT_MS : 0),
  "POST /exec/write": (docker, { body }) => {
    if (typeof body.data !== "string") throw new DockerError("There is nothing to write.");
    if (body.data.length > 1024 * 1024) throw new DockerError("That is too much to paste into a terminal. Copy it as a file.");
    terminal(docker, body.id).write(body.data);
  },
  "POST /exec/resize": (docker, { body }) => terminal(docker, body.id).resize(size(body.cols, 80, 1000), size(body.rows, 24, 500)),
  "POST /exec/close": (docker, { body }) => { terminals(docker).get(String(body.id ?? ""))?.close(); },
  "GET /exec/list": async (docker, { query }) => {
    if (query.get("container")) await docker.now();
    const of = query.get("container") ? docker.container(query.get("container")).id : undefined;
    return { sessions: [...terminals(docker).values()].filter((session) => !of || session.container === of).map((session) => session.row) };
  },
};
