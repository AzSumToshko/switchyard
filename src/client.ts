import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DAEMON_INFO_PATH, DAEMON_LOG_PATH, ensureHome } from "./config";
import { selfCommand } from "./self";
import type { Config } from "./config";
import type { LiveView } from "./taskview";
import type { AgentInfo, CreateTaskRequest, Task, TaskSummary } from "./types";
import type { UsageSnapshot } from "./usage";
import { existsSync } from "./files";

interface DaemonInfo {
  port: number;
  token: string;
  pid: number;
}

function readInfo(): DaemonInfo | undefined {
  if (!existsSync(DAEMON_INFO_PATH)) return undefined;
  try {
    return JSON.parse(readFileSync(DAEMON_INFO_PATH, "utf8"));
  } catch {
    return undefined;
  }
}

async function healthy(info: DaemonInfo | undefined): Promise<boolean> {
  if (!info) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/health`, { signal: AbortSignal.timeout(1500) });
    return res.ok && ((await res.json()) as any).pid === info.pid;
  } catch {
    return false;
  }
}

export async function daemonRunning(): Promise<boolean> {
  return healthy(readInfo());
}

/**
 * A worker's own MCP server is handed the daemon's address and a token that only reaches that
 * worker's task and the tasks it delegates (see `scopeToken` in the daemon). It never reads the
 * daemon's address file and never starts a daemon.
 */
function scopedInfo(): { info: DaemonInfo; scope: string } | undefined {
  const { SWITCHYARD_SCOPE: scope, SWITCHYARD_TOKEN: token, SWITCHYARD_PORT: port } = process.env;
  return scope && token && Number(port) > 0 ? { info: { port: Number(port), token, pid: 0 }, scope } : undefined;
}

/** True for an error that means nothing reached the daemon, so sending again cannot do anything twice. */
const neverArrived = (err: unknown) => /refused|ECONNREFUSED|ConnectionRefused|Unable to connect|ENOENT|socket connection was closed unexpectedly before/i.test(`${(err as { code?: string })?.code ?? ""} ${(err as Error)?.message ?? err}`);

/** The daemon answered, and refused: `status` is its HTTP status (400 for a request it could not carry out, 404 for an unknown id). */
export class DaemonError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** An older daemon has no way to stop agents it did not start; a newer one does it for the app alone. */
const liveUnsupported = (err: unknown): never => {
  if (err instanceof DaemonError && err.status === 404 && err.message === "not found") throw new Error("This Switchyard daemon cannot stop agents it did not start. Update Switchyard, or stop the agent where it runs.");
  if (err instanceof DaemonError && err.status === 403) throw new Error("An agent you started outside Switchyard can be stopped only in the Switchyard app (or where it runs).");
  throw err;
};

/** What only the app may do (src/peer.ts) is refused here with a plain pointer to the app. */
const appOnly = (what: string) => (err: unknown): never => {
  if (err instanceof DaemonError && err.status === 403) throw new Error(`${what} is done in the Switchyard app.`);
  throw err;
};

/** Returns a client for the daemon, starting the daemon in the background if needed. */
export async function connect(options: { autostart?: boolean } = {}): Promise<Client> {
  const scoped = scopedInfo();
  if (scoped) return new Client(scoped.info, scoped.scope);
  let info = readInfo();
  if (await healthy(info)) return new Client(info!);
  if (options.autostart === false) throw new Error("The Switchyard daemon is not running.");

  ensureHome();
  const log = openSync(DAEMON_LOG_PATH, "a");
  const [exe, ...args] = selfCommand("daemon") as [string, ...string[]];
  spawn(exe, args, {
    detached: true,
    stdio: ["ignore", log, log],
    windowsHide: true,
  }).unref();

  for (let attempt = 0; attempt < 60; attempt++) {
    await Bun.sleep(250);
    info = readInfo();
    if (await healthy(info)) return new Client(info!);
  }
  throw new Error(`The Switchyard daemon did not start. See ${DAEMON_LOG_PATH}`);
}

export class Client {
  constructor(public info: DaemonInfo, private scope?: string) {}

  private send(method: "GET" | "POST", path: string, body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(timeoutMs);
    return fetch(`http://127.0.0.1:${this.info.port}${path}`, {
      method,
      headers: { "x-switchyard-token": this.info.token, "content-type": "application/json", ...(this.scope ? { "x-switchyard-scope": this.scope } : {}) },
      body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      // Bun gives up on any request after five minutes, whatever the signal says; a tool may wait
      // much longer for a render or a terminal. The signal above is the only limit.
      timeout: false,
    } as RequestInit);
  }

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 30_000, signal?: AbortSignal): Promise<T> {
    // Long-lived clients (MCP servers kept open by Zed) outlive daemon restarts:
    // when the daemon is gone or has a new token, reconnect once and retry.
    let failure: unknown;
    let res = await this.send(method, path, body, timeoutMs, signal).catch((err) => {
      failure = err;
      return undefined;
    });
    if (signal?.aborted) throw new Error("Stopped waiting.");
    // A request that was sent and then timed out or broke off may have been carried out. Reading is
    // harmless to repeat; changing something is not (a commit or an apply would happen twice).
    // A new task sent with its key is the exception: the daemon answers a repeat with the task the first one made.
    const keyed = method === "POST" && path === "/tasks" && typeof (body as { key?: unknown } | undefined)?.key === "string";
    const safeToRepeat = method === "GET" || keyed || res?.status === 401 || (!res && neverArrived(failure));
    if ((!res || res.status === 401) && path !== "/shutdown" && safeToRepeat) {
      // A worker's server cannot start a daemon or read its address, but it can try the same one again once.
      if (!this.scope) this.info = (await connect()).info;
      res = await this.send(method, path, body, timeoutMs, signal).catch((err) => {
        failure = err;
        return undefined;
      });
    }
    if (!res) {
      if (safeToRepeat && neverArrived(failure)) throw new Error("The Switchyard daemon is not running.");
      if (safeToRepeat) throw new Error(`The daemon did not answer (${(failure as Error)?.message ?? failure}).`);
      throw new Error(`The request did not finish (${(failure as Error)?.message ?? failure}). It may still have been carried out: check the task list before trying again.`);
    }
    const data = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) throw new DaemonError(res.status, data?.error ?? `daemon returned ${res.status}`);
    return data as T;
  }

  agents = () => this.call<AgentInfo[]>("GET", "/agents");
  tasks = () => this.call<TaskSummary[]>("GET", "/tasks");
  task = (id: string) => this.call<Task>("GET", `/tasks/${encodeURIComponent(id)}`);
  /** Starts a task. It carries a key, so a request that broke off can be sent again without starting the work twice. */
  create = (req: CreateTaskRequest) => this.call<Task>("POST", "/tasks", { ...req, key: req.key ?? `k${Date.now().toString(36)}${randomBytes(6).toString("hex")}` });
  /** Waits for a task to finish or to need someone; `signal` gives up early. */
  wait = (id: string, ms: number, signal?: AbortSignal) => this.call<Task>("GET", `/tasks/${encodeURIComponent(id)}/wait?ms=${Math.max(0, Math.round(ms))}`, undefined, ms + 10_000, signal);
  /** The written report of a task, when the daemon keeps one (undefined otherwise, or for a worker's token). */
  report = (id: string) => this.call<Record<string, unknown>>("GET", `/tasks/${encodeURIComponent(id)}/report`, undefined, 5_000).catch(() => undefined);
  /** Stops an agent Switchyard did not start (an id such as "claude:<session>"), or one thing it waits on. */
  liveStop = (id: string) => this.call<{ stopped: boolean; id: string }>("POST", "/live/stop", { id }).catch(liveUnsupported);
  liveStopWait = (id: string, waitId: string) => this.call<{ stopped: boolean; id: string }>("POST", "/live/stop-wait", { id, waitId }).catch(liveUnsupported);
  message = (id: string, message: string) => this.call<Task>("POST", `/tasks/${id}/message`, { message });
  cancel = (id: string) => this.call<Task>("POST", `/tasks/${id}/cancel`);
  permission = (id: string, optionId: string | null) => this.call<Task>("POST", `/tasks/${id}/permission`, { optionId });
  clear = () => this.call<{ removed: number; kept: number }>("POST", "/clear").catch(appOnly("Clearing finished tasks"));
  apply = (id: string) => this.call<Task>("POST", `/tasks/${id}/apply`).catch(appOnly("Applying a task's work"));
  discard = (id: string) => this.call<Task>("POST", `/tasks/${id}/discard`).catch(appOnly("Throwing a task's work away"));
  diff = (id: string) => this.call<{ diff: string }>("GET", `/tasks/${id}/diff`);
  doctor = () => this.call<Record<string, any>>("GET", "/doctor");
  draft = (prompt: string, cwd: string) => this.call<{ ok: boolean }>("POST", "/draft", { prompt, cwd });
  insights = () => this.call<Record<string, any>>("GET", "/insights");
  projects = () => this.call<any[]>("GET", "/projects");
  saveProjects = (projects: unknown[]) => this.call<any[]>("POST", "/projects", { projects });
  sessions = (query = "") => this.call<{ scanning: boolean; sessions: any[]; projects: string[] }>("GET", `/sessions?q=${encodeURIComponent(query)}`);
  live = () => this.call<{ agents: LiveView[] }>("GET", "/live");
  stats = () => this.call<Record<string, any>>("GET", "/stats");
  schedules = () => this.call<any[]>("GET", "/schedules");
  saveSchedules = (schedules: unknown[]) => this.call<any[]>("POST", "/schedules", { schedules });
  runSchedule = (id: string) => this.call<Task>("POST", `/schedules/${id}/run`);
  plans = () => this.call<any[]>("GET", "/plans");
  draftPlan = (goal: string, cwd: string, agent?: string) => this.call<{ steps: any[] }>("POST", "/plans/draft", { goal, cwd, agent }, 400_000);
  startPlan = (plan: { goal: string; cwd: string; steps: unknown[] }) => this.call<any>("POST", "/plans", plan);
  planAction = (id: string, action: "apply" | "discard" | "stop" | "retry", step?: string) => this.call<any>("POST", `/plans/${id}/${action}`, { step }, 60_000).catch(appOnly(action === "apply" ? "Applying a plan's work" : action === "retry" ? "Retrying a plan's step" : "Throwing a plan's work away"));
  saveConfig = (config: Config) => this.call<Config>("POST", "/config", config);
  setBudget = (enabled: boolean) => this.call<{ enabled: boolean }>("POST", "/budget", { enabled });
  startNow = (id: string) => this.call<Task>("POST", `/tasks/${id}/start`);
  stopLoop = (id: string) => this.call<Task>("POST", `/tasks/${id}/stop-loop`);
  commitInfo = (id: string) => this.call<Record<string, any>>("GET", `/tasks/${id}/commit`);
  commitMessage = (id: string) => this.call<{ message: string }>("POST", `/tasks/${id}/commit-message`, undefined, 150_000);
  commit = (id: string, request: { message: string; newBranch?: string; push?: boolean; pullRequest?: boolean }) => this.call<Task>("POST", `/tasks/${id}/commit`, request, 120_000);
  state = () => this.call<{ agents: AgentInfo[]; tasks: TaskSummary[]; usage: UsageSnapshot[]; notice: string | null }>("GET", "/state");
  usage = () => this.call<UsageSnapshot[]>("GET", "/usage");
  refreshUsage = () => this.call<UsageSnapshot[]>("POST", "/usage/refresh");
  config = () => this.call<Config>("GET", "/config");
  stopAll = () => this.call<{ cancelled: number }>("POST", "/stop-all");
  shutdown = () => this.call<{ ok: boolean }>("POST", "/shutdown");
  pause = (id: string) => this.call<Task>("POST", `/tasks/${id}/pause`);
  unpause = (id: string, message?: string) => this.call<Task>("POST", `/tasks/${id}/unpause`, { message });
  kill = (id: string) => this.call<Task>("POST", `/tasks/${id}/kill`);
  interrupt = (id: string, message: string) => this.call<Task>("POST", `/tasks/${id}/interrupt`, { message });
  attach = (id: string, path: string, caption?: string) => this.call<{ file: string }>("POST", `/tasks/${id}/attach`, { path, caption });
  // toolbox: connecting the user's own browser (src/toolbox/browser-routes.ts)
  browserExtension = () => this.call<{ folder: string; code: string | null; connected: { browser: string }[]; browsers: { name: string; steps: string[] }[] }>("GET", "/tools/browser/extension");
  newBrowserCode = () => this.call<{ code: string }>("POST", "/tools/browser/extension", { action: "new_code" });
  openBrowserExtension = (browser: string) => this.call<{ address: string }>("POST", "/tools/browser/extension/open", { browser });
  // toolbox (src/toolbox): one call of a tool; the daemon knows a worker by its token, anyone else by `caller`
  tool = (name: string, args: unknown, caller: unknown, timeoutMs = 120_000) => this.call<{ text: string; images?: { path: string; mime: string; data?: string; caption?: string }[]; isError?: boolean }>("POST", `/tools/call/${name}`, { args, caller }, timeoutMs);
  // ---- policy (src/policygate.ts) ----
  /** Whether a tool of the "switchyard" server may be used; waits for the user a while when they are to be asked. */
  policyCheck = (tool: string, args: unknown, caller: unknown) => this.call<{ allow: boolean; reason: string }>("POST", "/policy/check", { tool, args, caller }, 60_000);
  policyCatalog = () => this.call<{ agents: { id: string; label: string; harness: string }[]; groups: { id: string; title: string; entries: { id: string; title: string; risk: string; agents: string[] }[] }[] }>("GET", "/policy/catalog");
  policyEffective = (agent: string, project: string) => this.call<{ values: Record<string, { value: string }> }>("GET", `/policy/effective?agent=${encodeURIComponent(agent)}&project=${encodeURIComponent(project)}`);
  freeze = (frozen: boolean, reason?: string) => this.call<{ frozen: { since: number; reason: string } | null }>("POST", "/tools/freeze", { frozen, reason });
  // ---- end policy ----
  /** Coordination with the other agents of a project (src/coord.ts): peers, claim, release, send, inbox. Each answers with `text` for the agent. */
  coord = (action: "peers" | "claim" | "release" | "send" | "inbox", body: Record<string, unknown>) => this.call<{ id: string; text: string } & Record<string, unknown>>("POST", `/coord/${action}`, body, 10_000);
  /** One question to a custom model (src/custom.ts); `model` is its id, "<id>/<model>", its name or a model's name. */
  ask = (prompt: string, model?: string, system?: string) => this.call<{ answer: string; id: string; model: string; label: string; ms: number }>("POST", "/custom-models/ask", { prompt, model, system }, 300_000);
  customModels = () => this.call<{ models: any[] }>("GET", "/custom-models");
  capture = (id: string, target?: string, caption?: string) => this.call<{ file: string }>("POST", `/tasks/${id}/capture`, { kind: "page", target, caption }, 90_000);
}
