// The terminals and background processes agents keep open, each seen and touched only by the
// caller it belongs to (and by the user, from the app), and ended with its task.
import { join } from "node:path";
import { classifyCommand, type Wait } from "../../waits";
import { redact } from "../../reportkit";
import { ToolError, callerDir, slug, type Caller, type ToolResult } from "../outputs";
import { cancelled, childEnv, folderFor, launch, looseRegex, pickLines, pickMatching, splitEnvPrefix, type Launched } from "../serve";
import { MAX_SUBJECT } from "../saferegex";
import type { Toolbox } from "../service";
import { Pty } from "./conpty";
import { keyCode, keyNames } from "./keys";
import { Redactor } from "./redactor";
import { Screen, type Mark, type Since } from "./screen";
import { commandLineFor, withWslEnv, type Shell } from "./shells";
import { programLine } from "../scopes";
import { judged, type CallFacts } from "../tooldef";

const MAX_LIVE = 8;
/** Ended ones are kept to be read, up to this many a caller. */
const MAX_ENDED = 8;
/** Ended ones are taken off the lists after this long, whoever they belong to. */
const KEEP_ENDED_MS = 3_600_000;
const MAX_CHARS = 8000;
const MAX_TEXT = 100_000;

/** For a terminal that runs one program: pagers and editors that would offer a shell print or fail instead. */
const NO_SHELL_WAY = { GIT_PAGER: "cat", PAGER: "cat", MANPAGER: "cat", GIT_EDITOR: "false", GIT_SEQUENCE_EDITOR: "false", EDITOR: "false", VISUAL: "false", LESSSECURE: "1" };

const clamp = (value: number | undefined, fallback: number, low: number, high: number) => Math.min(Math.max(Math.round(Number(value ?? fallback)) || fallback, low), high);
const ago = (since: number) => {
  const seconds = Math.max(0, Math.round((Date.now() - since) / 1000));
  return seconds < 120 ? `${seconds}s` : seconds < 7200 ? `${Math.round(seconds / 60)}m` : `${Math.round(seconds / 3600)}h`;
};
/** Ctrl+C and a closed window show as odd numbers; the usual ones are said in words. */
const codeText = (code: number | null | undefined) => (code === undefined || code === null ? "ended" : code === -1073741510 ? "ended by Ctrl+C or by its window closing" : `ended with code ${code}`);

/** Text cut to a budget, the end kept: that is where a terminal says what happened. */
export function cutStart(text: string, max = MAX_CHARS): string {
  if (text.length <= max) return text;
  const from = text.indexOf("\n", text.length - max);
  const kept = text.slice(from < 0 || from > text.length - max / 2 ? text.length - max : from + 1);
  return `[${text.length - kept.length} characters before this left out; term_read with what=scrollback shows more]\n${kept}`;
}

/** A short name from a command: "C:\\x\\bun.exe" run dev becomes "bun-run-dev". */
export function nameFrom(command: string): string {
  const [, quoted, plain, rest] = /^\s*(?:"([^"]+)"|(\S+))\s*([\s\S]*)$/.exec(command) ?? [];
  const program = (quoted ?? plain ?? "").split(/[\\/]/).at(-1)!.replace(/\.(exe|cmd|bat)$/i, "");
  return slug([program, ...(rest ?? "").split(/\s+/).slice(0, 2)].join(" "), 24);
}

interface Common {
  id: string;
  name: string;
  owner: string;
  ownerLabel: string;
  taskId?: string;
  command: string;
  cwd: string;
  startedAt: number;
  state: "running" | "exited" | "closed";
  exitCode?: number | null;
  endedAt?: number;
  /** The user opened it, for this agent to share. */
  byUser?: boolean;
}

interface Term extends Common {
  pty: Pty;
  screen: Screen;
  /** Where the agent's last read ended. */
  readMark?: Mark;
  /** Where what term_wait looks at begins: before the last thing that was typed. */
  waitMark?: Mark;
  /** The last line of the last text typed, whose echo is not an answer. */
  typed?: string;
  sentAt: number;
  userTypedAt?: number;
  remote?: boolean;
  /**
   * Opened to run one program, as an answer for that program's commands allowed (ProgramRun), not
   * as a shell: what is typed into it later is asked about (sendFacts).
   */
  narrow?: boolean;
  /** The terminal understands Windows' own key records. */
  win32Keys: boolean;
}

interface Proc extends Common {
  out: Launched;
  logPath: string;
  /** The number of the last line the agent has read. */
  read: number;
}

/** What the secrets part (src/toolbox/secrets/) offers here. */
interface SecretsService {
  /** The value, once the user allows it; `purpose` is what they are told it is for. Throws a ToolError in plain words otherwise. */
  resolveForEnv(caller: Caller, name: string, purpose?: string): Promise<string>;
  /** Hides every stored secret in a text, also encoded or cut in pieces. */
  redactor?(): (text: string) => string;
}

export interface OpenArgs {
  command?: string;
  cwd?: string;
  name?: string;
  shell?: Shell;
  env?: Record<string, string>;
  secret_env?: Record<string, string>;
  cols?: number;
  rows?: number;
  host?: string;
}

export class TerminalService {
  private terms = new Map<string, Term>();
  private procs = new Map<string, Proc>();
  private redactors = new Map<string, Redactor>();
  /** How often a caller's things were ended. A follow-up to a task starts anew under the same key. */
  private endings = new Map<string, number>();
  private termSeq = 0;
  private procSeq = 0;

  /** How many terminals and processes are kept, for the hourly memory line. */
  counts(): Record<string, number> {
    return { terminals: this.terms.size, processes: this.procs.size };
  }

  constructor(private readonly box: Pick<Toolbox, "service" | "frozen">) {}

  // ---- finding ----

  private redactor(owner: string): Redactor {
    let found = this.redactors.get(owner);
    if (!found) this.redactors.set(owner, (found = new Redactor()));
    return found;
  }

  private find<T extends Common>(all: Map<string, T>, caller: Caller, id: string | undefined, what: string, opener: string): T {
    const mine = [...all.values()].filter((entry) => entry.owner === caller.key);
    const wanted = String(id ?? "").trim();
    if (!wanted) {
      const live = mine.filter((entry) => entry.state === "running");
      if (live.length === 1) return live[0]!;
      if (mine.length === 1) return mine[0]!;
    }
    const found = mine.find((entry) => entry.id === wanted) ?? mine.findLast((entry) => entry.name === wanted);
    if (found) return found;
    const yours = mine.length ? ` Yours: ${mine.map((entry) => `${entry.id} (${entry.name}, ${entry.state})`).join(", ")}.` : ` ${opener} starts one.`;
    throw new ToolError(`${wanted ? `You have no ${what} "${wanted}".` : `Say which ${what} (id).`}${yours}`);
  }

  private term = (caller: Caller, id?: string) => this.find(this.terms, caller, id, "terminal", "term_open");
  private proc = (caller: Caller, id?: string) => this.find(this.procs, caller, id, "process", "proc_start");

  private checkRoom(all: Map<string, Common>, caller: Caller, what: string, closer: string): void {
    const mine = [...all.values()].filter((entry) => entry.owner === caller.key);
    if (mine.filter((entry) => entry.state === "running").length >= MAX_LIVE) throw new ToolError(`You already have ${MAX_LIVE} ${what} running. End one with ${closer} first.`);
    for (const old of mine.filter((entry) => entry.state !== "running").slice(0, -(MAX_ENDED - 1))) this.forget(old.id);
    this.prune();
  }

  /** What ended an hour ago or more goes, also for callers that never came back to read it. */
  private prune(): void {
    const old = Date.now() - KEEP_ENDED_MS;
    for (const entry of [...this.terms.values(), ...this.procs.values()]) if (entry.state !== "running" && (entry.endedAt ?? entry.startedAt) < old) this.forget(entry.id);
  }

  private forget(id: string): void {
    this.terms.get(id)?.screen.dispose();
    this.terms.delete(id);
    this.procs.get(id)?.out.tree.kill();
    this.procs.delete(id);
  }

  /** The secrets part, when this Switchyard has one. */
  private secretsService(): SecretsService | undefined {
    try {
      // Asked with a maker that fails, so that asking never puts a stand-in where the real service goes.
      return this.box.service<SecretsService>("secrets", () => {
        throw new Error("none");
      });
    } catch {
      return undefined;
    }
  }

  /** The values of the secrets a caller named, for the environment of what it starts, and nowhere else. */
  private async secrets(caller: Caller, wanted: Record<string, string> | undefined, purpose: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    if (!wanted || !Object.keys(wanted).length) return out;
    const service = this.secretsService();
    if (typeof service?.resolveForEnv !== "function") throw new ToolError("Secrets are not set up in this Switchyard, so secret_env cannot be used. Nothing was started.");
    for (const [name, secret] of Object.entries(wanted)) {
      const value = String(await service.resolveForEnv(caller, String(secret), `${purpose} (${name})`));
      this.redactor(caller.key).add(value);
      out[name] = value;
    }
    return out;
  }

  private ending = (owner: string) => this.endings.get(owner) ?? 0;

  /** After anything that took time: the user may have stopped all agents, or the task may be over. */
  private stillWanted(caller: Caller, ending: number): void {
    if (this.box.frozen) throw new ToolError(`The user stopped all agents (${this.box.frozen.reason}). Nothing was started.`);
    if (this.ending(caller.key) !== ending) throw new ToolError("Your task has ended. Nothing was started.");
  }

  // ---- terminals ----

  async open(caller: Caller, args: OpenArgs, byUser = false): Promise<Term> {
    this.checkRoom(this.terms, caller, "terminals", "term_close");
    // A command judged as a program's everyday one starts that program's file, not whatever its name finds now
    // (a program put in the folder since, or PowerShell's liking for a .ps1 beside the .cmd).
    const bound = args.command && !args.host ? judged(args)?.program : undefined;
    const line = bound ? { ...commandLineFor({ ...args, command: programLine(bound, args.shell ?? "powershell") }), shown: args.command!.trim() } : commandLineFor(args);
    // On another host the folder here means nothing; a terminal still has to start somewhere.
    const cwd = args.host && !args.cwd ? caller.cwd ?? caller.roots[0] ?? process.cwd() : folderFor(caller, args.cwd);
    if (args.host && (Object.keys(args.env ?? {}).length || Object.keys(args.secret_env ?? {}).length)) throw new ToolError("env and secret_env set variables on this computer; ssh does not take them to the host. Leave them out, and set what is needed on the host itself.");
    const ending = this.ending(caller.key);
    const secret = await this.secrets(caller, args.secret_env, `term_open: ${line.shown}`);
    this.stillWanted(caller, ending);
    const extra = { ...args.env, ...secret };
    // A terminal allowed for one program's commands is not a way to a shell: no pager or editor it
    // starts (git log's less, git commit's editor) offers one, as their "!command" would.
    let env = childEnv({ TERM: "xterm-256color", ...extra, ...(bound ? NO_SHELL_WAY : {}) });
    if (args.shell === "wsl") env = withWslEnv(env, Object.keys(extra));
    const [cols, rows] = [clamp(args.cols, 120, 20, 400), clamp(args.rows, 32, 5, 200)];
    const id = `t${++this.termSeq}`;
    let term: Term | undefined;
    const screen = new Screen(cols, rows, this.redactor(caller.key), (reply) => term?.pty.write(reply));
    let pty: Pty;
    try {
      pty = new Pty({
        commandLine: line.commandLine, cwd, env, cols, rows, what: `terminal ${id}`,
        busy: () => screen.behind,
        onData: (bytes) => {
          if (term && !term.win32Keys && Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).includes("\x1b[?9001h")) term.win32Keys = true;
          screen.write(bytes);
        },
        onExit: (code) => {
          if (!term || term.state !== "running") return;
          term.state = "exited";
          term.exitCode = code;
          term.endedAt = Date.now();
        },
      });
    } catch (err) {
      screen.dispose();
      throw err;
    }
    term = {
      id, name: args.name?.trim().slice(0, 40) || nameFrom(line.shown), owner: caller.key, ownerLabel: caller.label, taskId: caller.taskId,
      command: line.shown, cwd, startedAt: Date.now(), state: "running", pty, screen, sentAt: 0, remote: Boolean(args.host), win32Keys: false, ...(byUser ? { byUser: true } : {}), ...(bound && !byUser ? { narrow: true } : {}),
    };
    this.terms.set(id, term);
    return term;
  }

  /** Waits until a terminal has been quiet for a moment, or ended, or the time is up. */
  private async quiet(term: Term, quietMs: number, maxMs: number, from = Date.now()): Promise<void> {
    const until = Date.now() + maxMs;
    while (Date.now() < until && term.state === "running" && !this.box.frozen && Date.now() - Math.max(term.pty.lastData, from) < quietMs) await Bun.sleep(20);
    await term.screen.settled();
  }

  private status(term: Common): string {
    if (term.state === "running") return `running for ${ago(term.startedAt)}${this.box.frozen ? ", paused by the user" : ""}`;
    if (term.state === "closed") return "closed";
    return codeText(term.exitCode);
  }

  private head(term: Term): string {
    const { row, col } = term.screen.cursor();
    const user = term.userTypedAt && Date.now() - term.userTypedAt < 600_000 ? ` The user typed into it ${ago(term.userTypedAt)} ago.` : "";
    return this.clean(term.owner, `${term.id} "${term.name}": ${this.status(term)}, ${term.screen.cols}x${term.screen.rows}, cursor at row ${row} column ${col}${term.screen.fullScreen ? ", a full-screen program has the screen" : ""}.${user}`);
  }

  private clean = (owner: string, text: string) => this.redactor(owner).clean(text);

  /** The whole screen, with what a person would see and plain text does not say. */
  private screenText(term: Term): string {
    const lines = term.screen.screen();
    const lit = term.screen.highlighted();
    return [lines.length ? lines.join("\n") : "(the screen is empty)", ...(lit.length ? [`[highlighted: ${lit.join("; ")}]`] : [])].join("\n");
  }

  /** What is new since the agent last looked, and from here on that counts as read. */
  private news(term: Term): string {
    const since = term.screen.since(term.readMark);
    term.readMark = term.screen.mark(term.readMark);
    return this.newsText(term, since);
  }

  private newsText(term: Term, since: Since): string {
    if (since.whole && since.lines.length) return `The screen now:\n${this.screenText(term)}`;
    if (!since.lines.length) return since.whole ? "The screen was cleared." : "Nothing new.";
    return `${since.missed ? "More was printed than is kept; the last of it:" : "New:"}\n${cutStart(since.lines.join("\n"))}`;
  }

  async termOpen(caller: Caller, args: OpenArgs): Promise<ToolResult> {
    const term = await this.open(caller, args);
    // A shell is ready in well under a second, a profile or an ssh sign-in may take longer.
    const until = Date.now() + 6000;
    while (Date.now() < until && term.state === "running" && !term.screen.screen().length) await Bun.sleep(30);
    await this.quiet(term, 300, 2000);
    const ends = term.taskId ? "It is closed when your task ends." : "It stays open until you close it with term_close.";
    const text = `Opened ${this.head(term)} In ${term.cwd}. ${ends}\n${this.screenText(term)}`;
    term.readMark = term.screen.mark(term.readMark);
    return { text };
  }

  /** What is typed, exactly as the terminal gets it. */
  private typing(term: Term, args: { text?: string; keys?: string | string[]; enter?: boolean }): { data: string; text: string } {
    const text = String(args.text ?? "");
    if (text.length > MAX_TEXT) throw new ToolError(`That is ${text.length} characters; at most ${MAX_TEXT} can be typed at once. Put it in a file instead.`);
    // Every key is read before any is sent, so a mistake in the last one sends nothing.
    const keys = keyNames(args.keys).map((name) => keyCode(name, term.win32Keys));
    // A terminal's Enter is a carriage return; a line feed is Ctrl+J, which few programs take for it.
    const data = text.replace(/\r?\n/g, "\r") + keys.join("") + (args.enter ? "\r" : "");
    if (!data) throw new ToolError("Give text to type, keys to press, or enter: true.");
    return { data, text };
  }

  /**
   * What the tool permissions learn about typing into a terminal: one opened to run a single program
   * was not allowed as a shell, and what is typed into it may run any command, so it is asked about.
   * An answer can be given for that terminal.
   */
  sendFacts(caller: Caller, args: { id?: string }): CallFacts | undefined {
    let term: Term;
    try {
      term = this.term(caller, args.id);
    } catch {
      return undefined; // refused when it runs
    }
    if (!term.narrow) return undefined;
    return {
      asks: true,
      shellLike: true,
      scope: { kind: "program", value: `terminal|${caller.key}|${term.id}`, label: `in the terminal ${term.id}` },
      target: `terminal|${term.id}`,
      about: `The terminal ${term.id} was allowed only to run "${this.clean(term.owner, term.command.slice(0, 120))}", not as a shell. What is typed into it may run any command.`,
    };
  }

  async termSend(caller: Caller, args: { id?: string; text?: string; keys?: string | string[]; enter?: boolean }): Promise<ToolResult> {
    const term = this.term(caller, args.id);
    if (term.state !== "running") throw new ToolError(`${term.id} "${term.name}" is not running (${this.status(term)}). term_open starts a new one.`);
    const { data, text } = this.typing(term, args);
    term.pty.tick();
    await term.screen.settled();
    term.waitMark = term.screen.mark(term.waitMark);
    term.typed = text.split(/\r?\n/).filter((line) => line.trim()).at(-1)?.trimEnd();
    term.sentAt = Date.now();
    const before = term.pty.lastData;
    term.pty.write(data);
    // A busy computer may take a while to react at all; the moment of quiet counts from the first reaction.
    while (term.pty.lastData === before && term.state === "running" && !this.box.frozen && Date.now() - term.sentAt < 1000) await Bun.sleep(20);
    await this.quiet(term, 250, 1500, term.sentAt);
    return { text: `Sent. ${this.head(term)}\n${this.news(term)}${term.state === "running" ? "\nterm_wait waits for what comes next." : ""}` };
  }

  async termRead(caller: Caller, args: { id?: string; what?: "screen" | "new" | "scrollback"; lines?: number }): Promise<ToolResult> {
    const term = this.term(caller, args.id);
    if (term.state === "running") term.pty.tick();
    await term.screen.settled();
    const head = this.head(term);
    if (args.what === "new") return { text: `${head}\n${this.news(term)}` };
    term.readMark = term.screen.mark(term.readMark);
    if (args.what === "scrollback") {
      const { lines, total } = term.screen.scrollback(clamp(args.lines, 200, 1, 5000));
      return { text: `${head}\nThe last ${lines.length} of ${total} lines${term.screen.fullScreen ? " from before the full-screen program" : ""}:\n${cutStart(lines.join("\n"), 40_000)}` };
    }
    return { text: `${head}\n${this.screenText(term)}` };
  }

  /** The text term_wait looks at: what came after the last thing typed, without the echo of the typing itself. */
  private answer(term: Term): string | undefined {
    const text = term.screen.since(term.waitMark).lines.join("\n");
    if (!term.typed || term.screen.fullScreen) return text;
    const echo = text.indexOf(term.typed);
    if (echo >= 0) return text.slice(echo + term.typed.length);
    // Half of the echo may be there, behind a prompt that is no answer. A program that does not
    // echo (a password prompt) is believed after a second.
    return Date.now() - term.sentAt < 1000 ? undefined : text;
  }

  async termWait(caller: Caller, args: { id?: string; for?: string; quiet_ms?: number; exit?: boolean; timeout_seconds?: number }): Promise<ToolResult> {
    const term = this.term(caller, args.id);
    const pattern = args.for ? looseRegex(args.for, "im", caller.key) : undefined;
    const quietMs = args.quiet_ms !== undefined ? clamp(args.quiet_ms, 1000, 50, 600_000) : !pattern && !args.exit ? 1000 : undefined;
    const timeout = clamp(args.timeout_seconds, 60, 1, 840);
    const started = Date.now();
    const took = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
    let looked = -1;
    let outcome = "";
    for (;;) {
      if (term.state === "running") term.pty.tick();
      await term.screen.settled();
      cancelled(caller);
      const ended = term.state !== "running";
      if (pattern && (ended || term.pty.lastData !== looked || Date.now() - term.sentAt < 1200)) {
        looked = term.pty.lastData;
        // The end of a long screen is searched line by line, so a search never reads more than
        // MAX_LINE of a line, in a worker, and a search that takes too long is answered as such.
        const whole = this.answer(term) ?? "";
        const lines = (whole.length > MAX_SUBJECT ? whole.slice(-MAX_SUBJECT) : whole).split("\n");
        const match = await pattern.find(lines);
        if (match) {
          // The whole line, as it may have been shown already and then is not among what is new.
          const line = (lines[match.index] ?? "").trim();
          outcome = `Found /${args.for}/ after ${took()}${line ? `: ${line.slice(0, 300)}` : ""}\n`;
          // The next wait is for something that comes after this.
          term.waitMark = term.screen.mark(term.waitMark);
          term.typed = undefined;
          break;
        }
      }
      if (ended) outcome = `The program ${codeText(term.exitCode)}${pattern ? ` without printing /${args.for}/` : ""} (after ${took()}).`;
      else if (this.box.frozen) outcome = `The user stopped all agents (${this.box.frozen.reason}); this terminal is paused until they let you go on.`;
      else if (quietMs !== undefined && Date.now() - Math.max(term.pty.lastData, started) >= quietMs) outcome = `Quiet for ${quietMs} ms.`;
      else if (Date.now() - started >= timeout * 1000) outcome = `Not yet, after ${timeout}s: ${[pattern && `/${args.for}/ has not appeared`, args.exit && "it is still running", quietMs !== undefined && "it keeps printing"].filter(Boolean).join(" and ")}. Call term_wait again to keep waiting.`;
      if (outcome) break;
      await Bun.sleep(40);
    }
    return { text: `${outcome}${outcome.endsWith("\n") ? "" : " "}${this.head(term)}\n${this.news(term)}` };
  }

  async termResize(caller: Caller, args: { id?: string; cols?: number; rows?: number }): Promise<ToolResult> {
    const term = this.term(caller, args.id);
    if (term.state !== "running") throw new ToolError(`${term.id} is not running (${this.status(term)}).`);
    const [cols, rows] = [clamp(args.cols, term.screen.cols, 20, 400), clamp(args.rows, term.screen.rows, 5, 200)];
    await term.screen.settled();
    term.screen.resize(cols, rows);
    term.pty.resize(cols, rows);
    await this.quiet(term, 200, 1000);
    return { text: `Resized. ${this.head(term)}` };
  }

  termList(caller: Caller): ToolResult {
    this.prune();
    const mine = [...this.terms.values()].filter((term) => term.owner === caller.key);
    if (!mine.length) return { text: "You have no terminals. term_open opens one." };
    return { text: mine.map((term) => this.clean(term.owner, `${term.id}  ${term.name}  ${this.status(term)}  ${term.command.slice(0, 80)}  in ${term.cwd}${term.byUser ? "  (opened by the user for you)" : ""}${this.lastLine(term) ? `\n    ${this.lastLine(term)}` : ""}`)).join("\n") };
  }

  async termClose(caller: Caller, args: { id?: string; force?: boolean }): Promise<ToolResult> {
    const term = this.term(caller, args.id);
    if (term.state !== "running") {
      this.forget(term.id);
      return { text: `${term.id} "${term.name}" had already ${codeText(term.exitCode)}. It is off your list now.` };
    }
    await this.end(term, args.force);
    return { text: `Closed ${term.id} "${this.clean(term.owner, term.name)}" and everything it had started.` };
  }

  private async end(term: Term, force = false): Promise<void> {
    if (term.state !== "running") return;
    // Paused programs cannot say goodbye.
    term.pty.close(force || Boolean(this.box.frozen));
    const until = Date.now() + 4000;
    while (Date.now() < until && term.state === "running") await Bun.sleep(20);
    if (term.state === "running") term.pty.destroy();
    term.state = "closed";
    term.endedAt = Date.now();
  }

  // ---- processes ----

  async procStart(caller: Caller, args: { command: string; cwd?: string; name?: string; env?: Record<string, string>; secret_env?: Record<string, string>; ready_pattern?: string; timeout_seconds?: number }): Promise<ToolResult> {
    if (!args.command?.trim()) throw new ToolError('Give the command to run, for example "bun run build --watch".');
    this.checkRoom(this.procs, caller, "processes", "proc_stop");
    const cwd = folderFor(caller, args.cwd);
    const split = splitEnvPrefix(args.command);
    const ending = this.ending(caller.key);
    const secret = await this.secrets(caller, args.secret_env, `proc_start: ${split.command}`);
    this.stillWanted(caller, ending);
    // What is written to the log file does not pass the toolbox on its way, so every stored secret is taken out here.
    const hideStored = this.secretsService()?.redactor?.() ?? ((line: string) => line);
    const redactor = this.redactor(caller.key);
    const id = `p${++this.procSeq}`;
    const name = args.name?.trim().slice(0, 40) || nameFrom(split.command);
    const logPath = join(callerDir(caller), `proc-${id}-${slug(name, 24)}.log`);
    const bound = judged(args)?.program;
    const out = await launch({ command: bound ? programLine(bound, "cmd") : split.command, cwd, env: childEnv({ ...split.env, ...args.env, ...secret }), what: `process ${name}`, logPath, clean: (line) => hideStored(redactor.clean(line)) });
    const proc: Proc = { id, name, owner: caller.key, ownerLabel: caller.label, taskId: caller.taskId, command: split.command, cwd, startedAt: Date.now(), state: "running", out, logPath, read: 0 };
    this.procs.set(id, proc);
    // The task ended, or the user stopped everything, while it was starting.
    if (this.ending(caller.key) !== ending) out.tree.kill();
    else if (this.box.frozen) out.tree.freeze(true);
    void out.ended.then((code) => {
      if (proc.state !== "running") return;
      proc.state = "exited";
      proc.exitCode = code;
      proc.endedAt = Date.now();
    });
    const ready = args.ready_pattern ? looseRegex(args.ready_pattern, "i", caller.key) : undefined;
    // Without something to wait for, just long enough to see a command that fails at once.
    const timeout = ready ? clamp(args.timeout_seconds, 60, 1, 840) * 1000 : 1500;
    const until = Date.now() + timeout;
    let seen = false;
    // Only the lines that are new since the last look are searched again.
    let looked = out.dropped;
    const fresh = async () => {
      if (!ready) return false;
      const lines = out.lines.slice(Math.max(0, looked - out.dropped));
      looked = out.dropped + out.lines.length;
      return Boolean(await ready.find(lines));
    };
    while (Date.now() < until && proc.state === "running" && !this.box.frozen && !caller.signal?.aborted && !(seen = await fresh())) await Bun.sleep(50);
    seen ||= await fresh();
    cancelled(caller);
    const tail = out.lines.slice(-12).map((line) => line.slice(0, 500)).join("\n");
    proc.read = out.dropped + out.lines.length;
    const output = tail ? `\nOutput so far:\n${tail}` : "\nIt has printed nothing yet.";
    const label = redactor.clean(`${id} "${name}"`);
    if ((proc.state as Proc["state"]) !== "running") return { text: `${label} ${codeText(proc.exitCode)} after ${ago(proc.startedAt)}.${tail ? `\nIts output:\n${tail}` : " It printed nothing."}`, isError: proc.exitCode !== 0 };
    const until_ = caller.taskId ? "It is stopped when your task ends." : "It runs until you stop it with proc_stop.";
    if (ready && !seen) return { text: `Started ${label} (pid ${out.pid}), but it has not printed /${args.ready_pattern}/ after ${Math.round(timeout / 1000)}s. It is still running; proc_logs shows what it says.${output}` };
    return { text: `${ready ? `${label} is ready after ${((Date.now() - proc.startedAt) / 1000).toFixed(1)}s` : `Started ${label}`} (pid ${out.pid}). ${until_}${output}` };
  }

  async procLogs(caller: Caller, args: { id?: string; filter?: string; new?: boolean; lines?: number }): Promise<ToolResult> {
    const proc = this.proc(caller, args.id);
    const total = proc.out.dropped + proc.out.lines.length;
    const since = args.new ? proc.read : undefined;
    const shown = args.filter ? await pickMatching(proc.out, { since, contains: args.filter, count: args.lines, lane: caller.key }) : pickLines(proc.out, { since, count: args.lines });
    const missed = args.new && proc.read < proc.out.dropped ? ` ${proc.out.dropped - proc.read} lines in between are only in the log file.` : "";
    proc.read = total;
    const which = `${args.new ? ", new since you last read" : ""}${args.filter ? `, matching /${args.filter}/` : ""}`;
    return { text: this.clean(proc.owner, [`${proc.id} "${proc.name}": ${this.status(proc)}, ${total} lines so far${shown.length ? ` (showing ${shown[0]!.n} to ${shown.at(-1)!.n}${which})` : ""}.${missed} Whole log: ${proc.logPath}`, cutStart(shown.map((row) => row.text.slice(0, 1000)).join("\n"), 20_000) || (args.new || args.filter ? "Nothing new or matching." : "It has printed nothing.")].join("\n")) };
  }

  async procStop(caller: Caller, args: { id?: string }): Promise<ToolResult> {
    const proc = this.proc(caller, args.id);
    const label = this.clean(proc.owner, `${proc.id} "${proc.name}"`);
    if (proc.state !== "running") {
      const last = this.status(proc);
      this.forget(proc.id);
      return { text: `${label} had already ${last}. It is off your list now, with anything it had left running.` };
    }
    await this.endProc(proc);
    return { text: `Stopped ${label} and everything it had started.` };
  }

  private async endProc(proc: Proc): Promise<void> {
    if (proc.state === "running") {
      proc.state = "closed";
      proc.endedAt = Date.now();
    }
    proc.out.tree.kill();
    await Promise.race([proc.out.ended, Bun.sleep(3000)]);
  }

  procList(caller: Caller): ToolResult {
    this.prune();
    const mine = [...this.procs.values()].filter((proc) => proc.owner === caller.key);
    if (!mine.length) return { text: "You have no background processes. proc_start starts one." };
    return { text: mine.map((proc) => this.clean(proc.owner, `${proc.id}  ${proc.name}  ${this.status(proc)}  ${proc.command.slice(0, 80)}  in ${proc.cwd}${this.lastLine(proc) ? `\n    ${this.lastLine(proc)}` : ""}`)).join("\n") };
  }

  // ---- endings and the kill switch ----

  /** Ends everything a caller has, and forgets it. */
  async endOwner(owner: string): Promise<number> {
    this.endings.set(owner, this.ending(owner) + 1);
    const terms = [...this.terms.values()].filter((term) => term.owner === owner);
    const procs = [...this.procs.values()].filter((proc) => proc.owner === owner);
    const live = [...terms, ...procs].filter((entry) => entry.state === "running").length;
    await Promise.all([...terms.map((term) => this.end(term, true)), ...procs.map((proc) => this.endProc(proc))]);
    for (const entry of [...terms, ...procs]) this.forget(entry.id);
    this.redactors.delete(owner);
    return live;
  }

  /**
   * The kill switch: every program is paused where it stands, with nothing typed into it any more.
   * Paused and not ended, so a database shell or an ssh session is still there when the user lets
   * agents go on. What runs on another host cannot be paused from here, so it gets a Ctrl+C.
   */
  freeze(frozen: boolean): void {
    for (const term of this.terms.values()) {
      if (term.state !== "running") continue;
      term.pty.dropInput();
      if (frozen && term.remote) {
        term.pty.write("\x03");
        setTimeout(() => this.box.frozen && term.state === "running" && term.pty.freeze(true), 200);
      } else term.pty.freeze(frozen);
    }
    for (const proc of this.procs.values()) if (proc.state === "running") proc.out.tree.freeze(frozen);
  }

  shutdown(): void {
    for (const term of this.terms.values()) {
      if (term.state === "running") term.pty.destroy();
      term.state = "closed";
    }
    for (const proc of this.procs.values()) proc.out.tree.kill();
    this.terms.clear();
    this.procs.clear();
  }

  // ---- for the app ----

  /** The last row with text. `hide` is run before it is cut, over the whole line, so a secret the cut or the screen's edge breaks is hidden whole. */
  private lastLine(entry: Term | Proc, hide?: (text: string) => string): string {
    const last = "screen" in entry ? undefined : (entry.out.lines.at(-1) ?? "");
    const line = "screen" in entry ? entry.screen.screen(hide).findLast((row) => row.trim()) : hide ? hide(last!) : last;
    return (line ?? "").trim().slice(0, 200);
  }

  /** Every terminal and process, whoever it belongs to. */
  view() {
    this.prune();
    // This list can be kept and sent to the phone, so what merely looks like a secret goes too.
    const hide = (owner: string, text: string) => redact(this.clean(owner, text));
    const row = (kind: "terminal" | "process", entry: Term | Proc) => ({
      id: entry.id, kind, name: hide(entry.owner, entry.name), owner: entry.owner, ownerLabel: entry.ownerLabel, taskId: entry.taskId, command: hide(entry.owner, entry.command), cwd: entry.cwd,
      state: entry.state, exitCode: entry.exitCode, startedAt: entry.startedAt, endedAt: entry.endedAt, lastLine: this.lastLine(entry, (text) => hide(entry.owner, text)), byUser: entry.byUser ?? false,
      ...("screen" in entry ? { cols: entry.screen.cols, rows: entry.screen.rows, title: hide(entry.owner, entry.screen.title) } : {}),
    });
    return [...[...this.terms.values()].map((term) => row("terminal", term)), ...[...this.procs.values()].map((proc) => row("process", proc))];
  }

  private any(id: string): Term | Proc {
    const found = this.terms.get(id) ?? this.procs.get(id);
    if (!found) throw new ToolError(`There is no terminal or process ${id}.`);
    return found;
  }

  /** One terminal's screen (or a process's last lines) for the app's live view. The agent's own place in it does not move. */
  async screenOf(id: string) {
    const entry = this.any(id);
    // As in view(): what the live view shows may be seen and kept, so what merely looks like a
    // secret goes too, besides the values known exactly.
    const hide = (text: string) => redact(this.clean(entry.owner, text));
    if (!("screen" in entry)) return { id, state: entry.state, exitCode: entry.exitCode, text: hide(entry.out.lines.slice(-200).join("\n")) };
    if (entry.state === "running") entry.pty.tick();
    await entry.screen.settled();
    return { id, state: entry.state, exitCode: entry.exitCode, text: hide(entry.screen.screen(hide).join("\n")), cursor: entry.screen.cursor(), cols: entry.screen.cols, rows: entry.screen.rows, title: hide(entry.screen.title), fullScreen: entry.screen.fullScreen };
  }

  /** The user types into an agent's terminal. The agent is told so when it next looks. */
  userInput(id: string, args: { text?: string; keys?: string | string[]; enter?: boolean }): { ok: true } {
    const entry = this.any(id);
    if (!("screen" in entry)) throw new ToolError(`${id} is a background process; it takes no typing.`);
    if (entry.state !== "running") throw new ToolError(`${id} is not running (${this.status(entry)}).`);
    if (this.box.frozen) throw new ToolError("Agents are stopped and their terminals paused. Let them go on first.");
    entry.pty.write(this.typing(entry, args).data);
    entry.userTypedAt = Date.now();
    return { ok: true };
  }

  async userClose(id: string): Promise<{ closed: true }> {
    const entry = this.any(id);
    if ("screen" in entry) await this.end(entry);
    else await this.endProc(entry);
    return { closed: true };
  }

  async userOpen(owner: Caller, args: OpenArgs): Promise<{ id: string }> {
    return { id: (await this.open(owner, args, true)).id };
  }

  /** The label of a caller that has something here, for a session the daemon knows only from its calls. */
  labelOf(owner: string): string | undefined {
    return [...this.terms.values(), ...this.procs.values()].find((entry) => entry.owner === owner)?.ownerLabel;
  }

  /** A task's open terminals and processes as things it has running, for the map. */
  waitsFor(taskId: string): Wait[] {
    const mine = <T extends Common>(all: Map<string, T>) => [...all.values()].filter((entry) => entry.taskId === taskId && entry.state === "running");
    const text = (entry: Common) => redact(this.clean(entry.owner, entry.command));
    return [
      ...mine(this.terms).map((term): Wait => ({ id: `term:${term.id}`, kind: "command", label: `Terminal: ${redact(this.clean(term.owner, term.name))}`.slice(0, 60), detail: text(term), since: term.startedAt, background: true })),
      ...mine(this.procs).map((proc): Wait => ({ id: `proc:${proc.id}`, kind: classifyCommand(proc.command), label: `Running ${redact(this.clean(proc.owner, proc.name))}`.slice(0, 60), detail: text(proc), since: proc.startedAt, background: true })),
    ];
  }
}
