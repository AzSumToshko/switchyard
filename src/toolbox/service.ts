// The toolbox as the daemon holds it: the browser, the servers agents start, the questions they
// ask the user, and the small tools. Everything an agent's call needs lives here, in the daemon,
// so it survives the MCP process that carried the call.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { HOME } from "../config";
import type { Hub } from "../hub";
import { readJson, writeJson } from "../store";
import { MemoryError } from "../memory";
import type { MemoryAgent } from "../memoryagent";
import type { Wait } from "../waits";
import { BrowserService, type BrowserView } from "./browser";
import { CdpError } from "./cdp";
import { Asks, clipboard, httpRequest, openForUser, screenCapture, type Ask } from "./misc";
import { shortLabel } from "../phone-marks";
import { PathError, ToolError, pruneOutputs, safeKey, type Caller, type ToolResult } from "./outputs";
import { ServeService, freePort, type Served } from "./serve";
import type { DockerService } from "../docker/service";
import { AREAS } from "./areas";
import { JUDGED, allowedWhileFrozen, riskOf, type AreaRequest, type Bind, type CallFacts, type ToolDef } from "./tooldef";
import { originOf, toolByName } from "./tools";

export interface ToolboxHooks {
  /** Shows a notification on the computer and sends it to the phone. */
  notify(title: string, body: string): void;
  log(message: string): void;
  /**
   * Shows a file in Switchyard's own editor, at a line or as its changes. Answers false when the
   * editor is not open or the file is not in a folder open in it.
   */
  showInEditor?(request: { path: string; line?: number; changes?: boolean; from: string; key: string; taskId?: string }): boolean;
}

/**
 * Whether a caller may use a tool right now. Set by the tool permissions (src/policy.ts); until
 * then everything is allowed. "ask" is answered by the gate itself (it asks the user and waits).
 */
export type ToolGate = (tool: ToolDef, caller: Caller, args: Record<string, unknown>, facts?: CallFacts) => Promise<{ allow: true; asked?: boolean; secrets?: string[] } | { allow: false; reason: string }>;

/** One finished tool call, as the action log (and a task's report) keeps it. */
export interface ToolCallRecord {
  tool: string;
  risk: string;
  caller: string;
  taskId?: string;
  args: Record<string, unknown>;
  ok: boolean;
  text: string;
  images: string[];
  startedAt: number;
  ms: number;
}

/** What the caller's MCP process says about itself, when it is not a worker with a token of its own. */
export interface CallerClaim {
  id?: string;
  /**
   * A secret the session's tools server sends with every call, kept per session (proofs.ts) so a
   * server started again for the same session sends the same one. The first proof shown for a name
   * keeps it: a caller naming itself the same with another proof, or with none, gets a key of its
   * own, so it can never reach that session's browser, terminals or servers.
   */
  proof?: string;
  /** The tools server's process: once it has ended and the session is quiet, what it left running is ended. */
  pid?: number;
  cwd?: string;
  client?: string;
  roots?: string[];
}

const FINISHED = new Set(["done", "failed", "cancelled", "interrupted"]);
/** Which tools server proved each session name, as a hash of its proof: kept over a restart, when the daemon reopens their browsers. */
const PROOFS_PATH = join(HOME, "tool-callers.json");
const PROOF_DAYS = 30;
const MAX_PROOFS = 5000;
/** Whether a caller showed a session proof at all (src/toolbox/proofs.ts makes them 48 characters long). */
const hasProof = (proof: unknown): proof is string => typeof proof === "string" && proof.length >= 16;
/** A session whose tools server has ended is taken for gone after this long without a call. */
const GONE_MS = 10 * 60_000;
/** A session that has said nothing for this long, and whose tools server is not known to run, is gone. */
const SILENT_MS = 12 * 3_600_000;
const SWEEP_MS = 5 * 60_000;

/** Whether a process still runs. */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // Not allowed to signal it means it is there.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

export class Toolbox {
  readonly browser: BrowserService;
  readonly serve = new ServeService();
  readonly asks = new Asks();
  /** The memory bank as agents use it (src/memoryagent.ts). Set by the daemon. */
  memory: MemoryAgent | undefined;
  /** Docker as the app's Docker page has it (src/docker). Set by the daemon. */
  docker: DockerService | undefined;
  /** Decides whether a call may run. Replaced by the tool permissions when the daemon starts. */
  gate: ToolGate = async () => ({ allow: true });
  /** Every finished call goes here too (the action log); empty until someone listens. */
  onCall: (record: ToolCallRecord) => void = () => {};
  /** Hides the values of secrets in use in what leaves the daemon. Set by the secrets area. */
  redact: (text: string) => string = (text) => text;
  private services = new Map<string, unknown>();
  private taskEnders: Array<(key: string, taskId: string) => void> = [];
  private stoppers: Array<() => void> = [];
  private waiters: Array<(taskId: string) => Wait[]> = [];
  private freezers: Array<(frozen: boolean, reason: string) => void> = [];
  private proofs: Map<string, { hash: string; at: number }> | undefined;
  /** Sessions outside Switchyard: when each last called, and its servers (tools and coordination). */
  private sessions = new Map<string, { at: number; pids: number[] }>();
  private running = new Map<string, Set<AbortController>>();
  private sweeper: ReturnType<typeof setInterval> | undefined;
  /**
   * Refuses a picture of the screen, or of a window by its title, where a window no agent may see is
   * showing (a password manager). Set by the desktop area; until then nothing is refused.
   */
  screenGuard: (title?: string) => Promise<void> = async () => {};
  /** Set by the kill switch: nothing but looking is allowed until the user lets agents go on. */
  frozen: { since: number; reason: string } | undefined;

  constructor(readonly hub: Hub, readonly hooks: ToolboxHooks) {
    this.browser = new BrowserService({ attach: (taskId, path, caption, folder) => this.attach(taskId, path, caption, folder), log: hooks.log, asks: this.asks, redact: (text) => this.redact(text) });
    this.onFreeze((frozen) => (this.browser.frozen = frozen)); // browser: nothing is clicked or typed while the kill switch is on
    this.asks.onAsk = (ask) => hooks.notify(`${ask.from} asks: ${ask.question.slice(0, 120)}`, ask.options.length ? `Answer in Switchyard: ${ask.options.join(" / ")}` : "Answer in Switchyard.");
    // When a task ends, what it started ends with it: its servers at once, its browser a little
    // later (a follow-up to the task finds its pages still open). Chained onto whoever listens already.
    const earlier = hub.onSettled;
    hub.onSettled = (task) => {
      earlier(task);
      if (!FINISHED.has(task.status)) return;
      const key = `task-${task.id}`;
      this.cancel(key, "the task ended");
      void this.serve.stopFor(key).then((stopped) => stopped && hooks.log(`stopped ${stopped} server${stopped === 1 ? "" : "s"} of task ${task.id}`)).catch(() => {});
      this.browser.closeSoon(key);
      for (const ender of this.taskEnders) {
        try {
          ender(key, task.id);
        } catch (err) {
          hooks.log(`ending task ${task.id}'s tools: ${(err as Error).message}`);
        }
      }
    };
    try {
      pruneOutputs();
    } catch {
      // nothing to remove
    }
    this.sweeper = setInterval(() => this.sweep(), SWEEP_MS);
    (this.sweeper as { unref?: () => void }).unref?.();
    for (const area of AREAS) {
      try {
        area.init?.(this);
      } catch (err) {
        hooks.log(`toolbox area ${area.name} did not start: ${(err as Error).stack ?? err}`);
      }
    }
  }

  // ---- for the areas (src/toolbox/<area>/) ----

  /** One shared instance per name, made on first use: an area's service lives as long as the daemon. */
  service<T>(name: string, make: () => T): T {
    if (!this.services.has(name)) this.services.set(name, make());
    return this.services.get(name) as T;
  }

  /** How many of each kind of thing the toolbox keeps, for the hourly memory line: numbers only. */
  counts(): Record<string, number> {
    const out: Record<string, number> = { toolSessions: this.sessions.size, ...this.browser.counts(), ...this.serve.counts() };
    for (const service of this.services.values()) {
      const counts = (service as { counts?: () => Record<string, number> } | undefined)?.counts;
      if (typeof counts === "function") Object.assign(out, counts.call(service));
    }
    return out;
  }

  /** Runs when a task ends (done, failed, cancelled): `key` is its caller key, "task-<id>". */
  onTaskEnd(fn: (key: string, taskId: string) => void): void {
    this.taskEnders.push(fn);
  }

  /** Runs when the daemon stops. */
  onShutdown(fn: () => void): void {
    this.stoppers.push(fn);
  }

  /** What an area has running for a task, shown on the map as things the task waits on. */
  onWaits(fn: (taskId: string) => Wait[]): void {
    this.waiters.push(fn);
  }

  /** Runs when the kill switch is pressed (true) or released (false): stop moving, typing, running. */
  onFreeze(fn: (frozen: boolean, reason: string) => void): void {
    this.freezers.push(fn);
  }

  /** The kill switch. Every area stops what it is doing; calls that change anything are refused until unfreeze(). */
  freeze(reason: string): void {
    this.frozen = { since: Date.now(), reason };
    this.hooks.log(`agents frozen: ${reason}`);
    for (const fn of this.freezers) {
      try {
        fn(true, reason);
      } catch (err) {
        this.hooks.log(`freezing: ${(err as Error).message}`);
      }
    }
  }

  unfreeze(): void {
    if (!this.frozen) return;
    this.frozen = undefined;
    this.hooks.log("agents may go on");
    for (const fn of this.freezers) {
      try {
        fn(false, "");
      } catch {
        // an area that cannot resume says so on its next call
      }
    }
  }

  /** A request from the app to one area: `/tools/area/<name>/<rest>`. Undefined when nobody answers it. */
  async route(name: string, req: AreaRequest): Promise<unknown> {
    const area = AREAS.find((entry) => entry.name === name);
    return area?.route ? await area.route(this, req) : undefined;
  }

  /** Adds a picture to a task's report. Says so in a few words, or why not; never throws. */
  private attach(taskId: string, path: string, caption: string, folder?: string): string | undefined {
    try {
      this.hub.attachImage(taskId, path, caption, "page", folder ? [folder] : []);
      return "Added to your task's report.";
    } catch (err) {
      return `Not added to the task's report: ${(err as Error).message}`;
    }
  }

  /**
   * Who is calling. A worker is known by its token, which names its task: nothing it says can make
   * it someone else. Any other caller holds the daemon's own token and names itself, proven by its
   * tools server's secret (see bind); its key is what keeps its browser apart from the others'.
   */
  caller(who: "full" | { scope: string }, claim: CallerClaim = {}, owner = false): Caller {
    if (who !== "full") {
      const task = this.hub.get(who.scope);
      const roots = [task?.cwd, task?.worktree?.path, task?.worktree?.repo, task?.projectRoot].filter((folder): folder is string => Boolean(folder));
      // Short and on one line: it is put in the requests the user is asked to allow (LABEL_MAX).
      return { key: `task-${who.scope}`, label: shortLabel(task?.title ?? `Task ${who.scope}`), taskId: who.scope, cwd: task?.cwd, roots: [...new Set(roots)], client: task?.agent };
    }
    const id = this.bind(safeKey(String(claim.id ?? "").trim() || "shared"), claim.proof);
    const unproven = !hasProof(claim.proof);
    const pid = Number(claim.pid);
    const known = this.sessions.get(`session-${id}`)?.pids ?? [];
    this.sessions.set(`session-${id}`, { at: Date.now(), pids: Number.isInteger(pid) && pid > 0 && !known.includes(pid) ? [...known, pid].slice(-8) : known });
    const cwd = typeof claim.cwd === "string" && claim.cwd ? claim.cwd : undefined;
    const roots = [...new Set([...(Array.isArray(claim.roots) ? claim.roots.filter((root) => typeof root === "string") : []), ...(cwd ? [cwd] : [])])];
    const where = cwd ? cwd.split(/[\\/]/).filter(Boolean).at(-1) : undefined;
    // The name and the folder are what it says of itself: kept short, so neither can fill a request to act.
    return { key: `session-${id}`, label: shortLabel(`${shortLabel(claim.client || "An agent", 40)}${where ? ` in ${shortLabel(where, 45)}` : ""}`), cwd, roots, client: claim.client, ...(owner ? { owner: true } : {}), ...(unproven ? { unproven: true } : {}) };
  }

  /**
   * The name a caller's key is made from. The first tools server to prove a name keeps it; another
   * that names itself the same with another proof gets a name beside it, and a caller with no proof
   * never gets the name itself, proven by anyone yet or not. So a caller that read another session's
   * name from a log or a file still cannot act on that session's things, nor take a name before it.
   */
  private bind(id: string, proof: unknown): string {
    if (!this.proofs) {
      const saved = readJson<Record<string, { hash?: string; at?: number }>>(PROOFS_PATH, {}, () => {});
      const fresh = Date.now() - PROOF_DAYS * 86_400_000;
      // Oldest first, so the first is the one to let go of when there are too many.
      this.proofs = new Map(Object.entries(saved).filter(([, one]) => typeof one?.hash === "string" && Number(one.at) > fresh).sort((a, b) => Number(a[1].at) - Number(b[1].at)).map(([name, one]) => [name, { hash: one.hash!, at: Number(one.at) }]));
    }
    if (!hasProof(proof)) return `${id}-unproven`;
    const hash = createHash("sha256").update(proof).digest("hex");
    const bound = this.proofs.get(id);
    if (bound && bound.hash !== hash) return `${id}-${hash.slice(0, 8)}`;
    // Written down once a day per name at most, so every call does not write a file.
    if (!bound || Date.now() - bound.at > 86_400_000) {
      // Taken out and put back, so the order is the order of use: a name in use is never the one let go
      // of (which would let another proof take it), the one unused the longest is.
      this.proofs.delete(id);
      this.proofs.set(id, { hash, at: Date.now() });
      if (this.proofs.size > MAX_PROOFS) this.proofs.delete(this.proofs.keys().next().value!);
      try {
        writeJson(PROOFS_PATH, Object.fromEntries(this.proofs), { mode: 0o600 });
      } catch (err) {
        this.hooks.log(`the tools' callers could not be saved: ${(err as Error).message}`);
      }
    }
    return id;
  }

  /**
   * Runs one tool for a caller. Mistakes the caller can fix come back as an answer marked as an error.
   * `signal` is the request's: it fires when the tools server gives the call up. The call is also
   * stopped when its task ends; a tool that waits stops waiting then (Caller.signal).
   */
  async call(name: string, caller: Caller, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const tool = toolByName(name);
    if (!tool) return { text: `There is no tool "${name}".`, isError: true };
    args = args ?? {};
    // Looking at a page or a window elsewhere still sends a request out or takes the focus, and reading
    // the screen goes on watching the user: only what looks at this computer's state goes on.
    if (this.frozen && !allowedWhileFrozen(tool, args)) {
      return { text: `The user stopped all agents (${this.frozen.reason}). Only tools that look at this computer are allowed until they let you go on; ask_user can ask them.`, isError: true };
    }
    const stop = new AbortController();
    const quit = () => stop.abort(new ToolError("Stopped: the call was given up."));
    if (signal?.aborted) quit();
    else signal?.addEventListener("abort", quit, { once: true });
    const mine = this.running.get(caller.key) ?? new Set();
    mine.add(stop);
    this.running.set(caller.key, mine);
    caller = { ...caller, signal: stop.signal };
    try {
      // What the call is about (the site, the program, the folder), for the question and a standing answer.
      const facts = await this.factsOf(tool, caller, args);
      const gate = await this.gate(tool, caller, args, facts).catch((err) => ({ allow: false as const, reason: `The tool permissions could not be read: ${(err as Error).message}` }));
      if (!gate.allow) return { text: gate.reason, isError: true };
      if (stop.signal.aborted) return { text: (stop.signal.reason as Error)?.message ?? "Stopped.", isError: true };
      // The user was asked about exactly this call and allowed it: a tool that would ask about it again takes that answer.
      if (gate.asked) caller = { ...caller, approved: true };
      else if (gate.secrets?.length) caller = { ...caller, approvedSecrets: gate.secrets };
      // The program file and the window the call was judged on are what it acts on, not what its names find now.
      if (facts?.bind) args = { ...args, [JUDGED]: facts.bind };
      const moved = this.tabMoved(caller.key, facts?.bind);
      if (moved) return { text: moved, isError: true };
      return await this.runTool(tool, name, caller, args);
    } finally {
      signal?.removeEventListener("abort", quit);
      mine.delete(stop);
      if (!mine.size && this.running.get(caller.key) === mine) this.running.delete(caller.key);
      const seen = this.sessions.get(caller.key);
      if (seen) seen.at = Date.now();
    }
  }

  /**
   * Whether a call another tool makes for its caller may go ahead (each step of a saved browser
   * script): judged as the caller's own call of that tool would be, the question to the user included.
   */
  async allows(name: string, caller: Caller, args: Record<string, unknown>): Promise<{ allow: true } | { allow: false; reason: string }> {
    const tool = toolByName(name);
    if (!tool) return { allow: false, reason: `There is no tool "${name}".` };
    if (this.frozen && !allowedWhileFrozen(tool, args)) return { allow: false, reason: `The user stopped all agents (${this.frozen.reason}).` };
    const facts = await this.factsOf(tool, caller, args);
    const gate = await this.gate(tool, caller, args, facts).catch((err) => ({ allow: false as const, reason: `The tool permissions could not be read: ${(err as Error).message}` }));
    if (!gate.allow) return gate;
    // The step runs as soon as this answers: the tab must still show what the step was judged on.
    const moved = this.tabMoved(caller.key, facts?.bind);
    return moved ? { allow: false, reason: moved } : { allow: true };
  }

  /**
   * What the tool permissions learn about a call. When working it out fails, the call is not judged
   * as if there were nothing to learn: it is asked about on its own, never covered by a standing
   * answer, and counts as a command, since what it acts on is not known.
   */
  private async factsOf(tool: ToolDef, caller: Caller, args: Record<string, unknown>): Promise<CallFacts | undefined> {
    if (!tool.facts) return undefined;
    try {
      return await tool.facts(this, caller, args);
    } catch (err) {
      this.hooks.log(this.redact(`facts of ${tool.name} for ${caller.key} could not be worked out: ${(err as Error).message}`));
      return { always: true, shellLike: true, target: "unknown", about: "What this call acts on could not be worked out, so it is asked about on its own." };
    }
  }

  /**
   * Why a call judged on a tab of the user's browser may not run now, or undefined when it may: the
   * tab is gone, shows another site than the one the user answered for, or (for a call that acts in
   * the tab in front) another tab is in front. The question may have stayed open a while.
   */
  tabMoved(key: string, bind: Bind | undefined): string | undefined {
    if (!bind?.tab) return undefined;
    const session = this.browser.current(key);
    const tab = session?.tabs.find((one) => one.id === bind.tab!.id);
    if (!session || session.mode !== "user" || !tab) return `Not done: tab ${bind.tab.id} of the user's browser, which this was asked about, is no longer there.`;
    if (bind.tab.active && session.active?.id !== tab.id) return `Not done: the user's browser now has tab ${session.active?.id ?? "none"} in front, not tab ${tab.id}, which this was asked about. Look again and name the tab.`;
    const now = originOf(tab.url);
    if (now !== bind.tab.origin) return `Not done: tab ${tab.id} now shows ${now}, not ${bind.tab.origin}, which this was asked about. Look at the page again before you act on it.`;
    return undefined;
  }

  /** Stops every call a caller has under way. */
  cancel(key: string, why: string): void {
    for (const one of this.running.get(key) ?? []) one.abort(new ToolError(`Stopped: ${why}.`));
  }

  /**
   * Sessions outside Switchyard have no end of their own: one whose tools server has ended and that
   * has been quiet a while, or that has said nothing for half a day and whose server is not known, is
   * gone. One whose server still runs is never taken for gone. What it left running
   * (servers, terminals, its browser, its cursor) ends as a task's does, and so do its answers.
   */
  sweep(now = Date.now()): string[] {
    const gone: string[] = [];
    for (const [key, seen] of this.sessions) {
      if (this.running.has(key)) continue;
      const quiet = now - seen.at;
      // A session whose tools server still runs is there, however long it has been quiet: the user may
      // come back to it after a night, and find its terminals and browser as they were.
      const living = seen.pids.some(alive);
      if (living) continue;
      // Gone once every server it called from has ended (an agent restarts them), or after half a day
      // of silence when it is not known which server it called from.
      if (quiet < SILENT_MS && !(seen.pids.length && quiet >= GONE_MS)) continue;
      this.sessions.delete(key);
      gone.push(key);
      void this.serve.stopFor(key).catch(() => {});
      this.browser.closeSoon(key);
      for (const ender of this.taskEnders) {
        try {
          ender(key, "");
        } catch (err) {
          this.hooks.log(`ending the tools of ${key}: ${(err as Error).message}`);
        }
      }
    }
    if (gone.length) this.hooks.log(`ended what ${gone.length === 1 ? "a session" : `${gone.length} sessions`} outside Switchyard left running: ${gone.join(", ")}`);
    return gone;
  }

  private async runTool(tool: ToolDef, name: string, caller: Caller, args: Record<string, unknown>): Promise<ToolResult> {
    const startedAt = Date.now();
    let result: ToolResult;
    try {
      result = await tool.run(this, caller, args);
    } catch (err) {
      if (err instanceof ToolError || err instanceof PathError || err instanceof CdpError || err instanceof MemoryError) result = { text: err.message, isError: true };
      else {
        this.hooks.log(this.redact(`tool ${name} failed for ${caller.key}: ${(err as Error).stack ?? err}`));
        result = { text: `${name} failed: ${(err as Error).message}`, isError: true };
      }
    }
    result = { ...result, text: this.redact(result.text), ...(result.images ? { images: result.images.map((image) => (image.caption ? { ...image, caption: this.redact(image.caption) } : image)) } : {}) };
    try {
      args = this.redactArgs(args);
      this.onCall({ tool: name, risk: riskOf(tool, args), caller: caller.key, taskId: caller.taskId, args, ok: !result.isError, text: result.text.slice(0, 2000), images: (result.images ?? []).map((image) => image.path), startedAt, ms: Date.now() - startedAt });
    } catch {
      // the log is never in the way of the answer
    }
    return result;
  }

  /** What a call was given, for the log: an agent may pass on a value it got from elsewhere. */
  private redactArgs(args: Record<string, unknown>): Record<string, unknown> {
    const walk = (part: unknown): unknown =>
      typeof part === "string" ? this.redact(part)
        : Array.isArray(part) ? part.map(walk)
        : part && typeof part === "object" ? Object.fromEntries(Object.entries(part).map(([key, value]) => [key, walk(value)]))
        : part;
    return walk(args) as Record<string, unknown>;
  }

  port = (preferred?: number) => freePort(preferred);
  http = (caller: Caller, args: any) => httpRequest(caller, args, this.redact);
  screen = async (caller: Caller, args: any) => {
    // The guard that keeps password windows out of pictures comes with the desktop service, which is
    // otherwise made only when a desktop tool is first used. Loaded here, not imported: the desktop
    // area imports this file.
    const { desktopService } = await import("./desktop");
    desktopService(this);
    await this.screenGuard(typeof args?.window === "string" && args.window ? args.window : undefined);
    return screenCapture(caller, args, (taskId, path, caption) => this.attach(taskId, path, caption, undefined));
  };
  clip = (args: any) => clipboard(args);
  openFor = (caller: Caller, args: any) => openForUser(caller, args, this.hooks.showInEditor);

  notify(caller: Caller, args: { title: string; message?: string }): ToolResult {
    const title = String(args.title ?? "").trim().slice(0, 140);
    if (!title) throw new ToolError("Give the notification a title.");
    this.hooks.notify(`${caller.label}: ${title}`, String(args.message ?? "").trim().slice(0, 600));
    return { text: "The user was notified on the computer, and on the phone when one is paired." };
  }

  async ask(caller: Caller, args: { question?: string; options?: string[]; detail?: string; free_text?: boolean; id?: string; wait_seconds?: number }): Promise<ToolResult> {
    let ask = args.id ? this.asks.get(args.id) : undefined;
    if (args.id && (!ask || ask.owner !== caller.key)) throw new ToolError(`You have no question with the id ${args.id}.`);
    if (!ask) ask = this.asks.create(caller, { question: args.question ?? "", options: args.options, detail: args.detail, free_text: args.free_text });
    const waited = await this.asks.wait(ask.id, Math.min(Math.max(args.wait_seconds ?? 50, 0), 840) * 1000, caller.signal);
    if (waited?.answer !== undefined) return { text: `The user answered: ${waited.answer}` };
    return { text: `No answer yet. The question is waiting for the user in the Switchyard app (id ${ask.id}). Carry on with what does not depend on it, or call ask_user with id "${ask.id}" to keep waiting.` };
  }

  // ---- for the app ----

  view(): { browsers: BrowserView[]; browserExtras: ReturnType<BrowserService["extras"]>; servers: Served[]; asks: Ask[]; frozen?: { since: number; reason: string }; areas: Record<string, unknown> } {
    const areas: Record<string, unknown> = {};
    for (const area of AREAS) {
      try {
        if (area.view) areas[area.name] = area.view(this);
      } catch (err) {
        areas[area.name] = { error: (err as Error).message };
      }
    }
    return { browsers: this.browser.views(), browserExtras: this.browser.extras(), servers: this.serve.list().filter((entry) => entry.state === "running" || entry.state === "starting"), asks: this.asks.open(), frozen: this.frozen, areas };
  }

  waitsFor(taskId: string): Wait[] {
    return [...this.serve.waitsFor(taskId), ...this.waiters.flatMap((fn) => fn(taskId))];
  }

  shutdown(): void {
    clearInterval(this.sweeper);
    this.serve.shutdown();
    this.browser.shutdown();
    for (const fn of this.stoppers) {
      try {
        fn();
      } catch {
        // the daemon is going away regardless
      }
    }
  }
}
