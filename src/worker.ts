import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import type { Launch } from "./config";
import { spawn } from "./files";
import { guardTree, type ProcessTree } from "./procguard";

export interface WorkerHandlers {
  onUpdate(update: acp.SessionUpdate): void;
  onPermission(request: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse>;
  onInfo(line: string): void;
  onExit(code: number | null): void;
}

const STARTUP_TIMEOUT_MS = 90_000;
/** Setting a session option is a quick exchange; an agent that does not answer it is not going to work. */
const OPTION_TIMEOUT_MS = 20_000;
const STDERR_TAIL_CHARS = 2000;

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} did not answer within ${Math.round(ms / 1000)} seconds`)), ms)));
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer)) as Promise<T>;
}

/** Thrown when a worker is stopped while its agent is still starting. */
export class StartAborted extends Error {
  constructor() {
    super("Stopped while the agent was starting.");
  }
}

export interface WorkerStart {
  launch: Launch;
  cwd: string;
  mcpServers: acp.McpServer[];
  options: Record<string, string | boolean>;
  handlers: WorkerHandlers;
  /** Reattach to an earlier session instead of creating a new one. */
  resumeSessionId?: string;
  /** Stops the start: the agent's processes are ended and start() rejects with StartAborted. */
  signal?: AbortSignal;
}

/** One agent process speaking ACP, holding one session. */
export class Worker {
  sessionId = "";
  /** The session's options as the agent last reported them. */
  configOptions: acp.SessionConfigOption[] = [];
  /** Last lines the agent process wrote to stderr. */
  stderrTail: () => string = () => "";
  private closed = false;
  /** Rejects once the agent process has exited, so nothing waits on an agent that is gone. */
  private gone: Promise<never>;

  private constructor(
    private child: ChildProcessWithoutNullStreams,
    private conn: acp.ClientConnection,
    private tree: ProcessTree,
    exited: Promise<number | null>,
  ) {
    this.gone = exited.then((code) => {
      throw new Error(`The agent process exited (code ${code})${this.stderrTail() ? `: ${this.stderrTail()}` : ""}`);
    });
    this.gone.catch(() => {});
  }

  /** The process id of the agent's adapter, for diagnostics and tests. */
  get pid(): number | undefined {
    return this.child.pid;
  }

  static async start(start: WorkerStart): Promise<Worker> {
    const { launch, cwd, handlers } = start;
    if (start.signal?.aborted) throw new StartAborted();
    // Elsewhere than Windows the agent gets a process group of its own, so that it can be ended with everything it started.
    const child = spawn(launch.cmd, launch.args, { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, windowsVerbatimArguments: launch.verbatim, detached: process.platform !== "win32", ...(launch.env ? { env: { ...process.env, ...launch.env } } : {}) });
    const spawned = new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    // An error after the start (a write to an agent that has just died) must not become an uncaught exception.
    child.on("error", () => {});
    child.stdin.on("error", () => {});
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    // Adapters log per-phase timings here. Keep the end of it: when a worker dies, this is the only explanation.
    let stderrTail = "";
    child.stderr.on("data", (chunk: Buffer) => (stderrTail = (stderrTail + chunk.toString()).slice(-STDERR_TAIL_CHARS)));
    await spawned;
    // From here the agent and whatever it starts end when the daemon does, even if it crashes, and
    // closing the worker ends all of them, also those whose parent has already exited.
    const tree = guardTree(child.pid, `${launch.cmd} (agent)`);

    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
    );
    const conn = acp
      .client({ name: "switchyard" })
      .onRequest(acp.methods.client.session.requestPermission, ({ params }) => handlers.onPermission(params))
      .onNotification(acp.methods.client.session.update, ({ params }) => handlers.onUpdate(params.update))
      .connect(stream);

    const worker = new Worker(child, conn, tree, exited);
    worker.stderrTail = () => stderrTail.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(" | ");
    void exited.then((code) => {
      worker.closed = true;
      // Closing the connection rejects a prompt that is still waiting, even if a
      // grandchild process keeps the pipe open; otherwise the task would hang forever.
      conn.close();
      // What the agent started and left behind goes with it.
      tree.kill();
      handlers.onExit(code);
    });

    // Stopping the task while the agent starts ends the agent now, instead of once it has started.
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => {
        reject(new StartAborted());
        worker.close();
      };
      start.signal?.addEventListener("abort", onAbort, { once: true });
    });
    aborted.catch(() => {});
    /** One step of the start: it fails as soon as the agent exits or the start is stopped. */
    const step = <T>(promise: Promise<T>, ms: number, what: string) => Promise.race([withTimeout(promise, ms, what), worker.gone, aborted]);

    try {
      const ready = await step(conn.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientInfo: { name: "switchyard", version: "0.1.0" },
        clientCapabilities: {},
      }), STARTUP_TIMEOUT_MS, "The agent");
      // ---- policy: an agent that cannot reach a server over HTTP refuses the whole session when given one ----
      const reach = ready.agentCapabilities?.mcpCapabilities;
      const mcpServers = start.mcpServers.filter((server) => {
        if (!("type" in server) || (server.type === "http" ? reach?.http : server.type === "sse" ? reach?.sse : true)) return true;
        handlers.onInfo(`The MCP server ${server.name} was left out: this agent cannot use servers reached over ${server.type.toUpperCase()}.`);
        return false;
      });
      // ---- end policy ----

      let configOptions: acp.SessionConfigOption[] = [];
      const meta = launch.sessionMeta ? { _meta: launch.sessionMeta } : {};
      if (start.resumeSessionId) {
        const res = await step(conn.agent.request(acp.methods.agent.session.resume, {
          sessionId: start.resumeSessionId, cwd, mcpServers, ...meta,
        }), STARTUP_TIMEOUT_MS, "Resuming the session");
        worker.sessionId = start.resumeSessionId;
        configOptions = res.configOptions ?? [];
      } else {
        const res = await step(conn.agent.request(acp.methods.agent.session.new, { cwd, mcpServers, ...meta }), STARTUP_TIMEOUT_MS, "Starting the session");
        worker.sessionId = res.sessionId;
        configOptions = res.configOptions ?? [];
      }
      worker.configOptions = configOptions;
      await worker.applyOptions(configOptions, start.options, handlers, step);
      // The agent may have exited while its options were being set; a dead worker is no worker.
      if (worker.closed) await worker.gone;
    } catch (err) {
      worker.close();
      throw err;
    } finally {
      if (onAbort) start.signal?.removeEventListener("abort", onAbort);
    }
    return worker;
  }

  private async applyOptions(
    available: acp.SessionConfigOption[],
    wanted: Record<string, string | boolean>,
    handlers: WorkerHandlers,
    step: <T>(promise: Promise<T>, ms: number, what: string) => Promise<T>,
  ): Promise<void> {
    for (const [configId, value] of Object.entries(wanted)) {
      const option = available.find((o) => o.id === configId);
      if (!option) {
        handlers.onInfo(`option "${configId}" is not offered by this agent; skipped`);
        continue;
      }
      if (option.currentValue === value) continue;
      if (option.type === "select") {
        const values = (option.options as any[]).flatMap((o) => (Array.isArray(o.options) ? o.options : [o])).map((o) => o.value);
        if (!values.includes(value)) {
          handlers.onInfo(`option ${configId}="${value}" is not valid (choices: ${values.join(", ")}); skipped`);
          continue;
        }
      }
      try {
        const params = typeof value === "boolean"
          ? { sessionId: this.sessionId, configId, type: "boolean" as const, value }
          : { sessionId: this.sessionId, configId, value };
        const res = await step(this.conn.agent.request(acp.methods.agent.session.setConfigOption, params), OPTION_TIMEOUT_MS, `Setting ${configId}`);
        const updated = (res as { configOptions?: acp.SessionConfigOption[] } | undefined)?.configOptions;
        if (updated) this.configOptions = updated;
      } catch (err) {
        // Stopped, or the agent is gone: there is no point setting the rest.
        if (err instanceof StartAborted || this.closed) throw err;
        handlers.onInfo(`could not set ${configId}=${value}: ${(err as Error).message}`);
      }
    }
  }

  get alive(): boolean {
    return !this.closed;
  }

  /** Sets one of the session's options now, between turns. False when the agent does not offer that value, or refused it. */
  async setOption(configId: string, value: string): Promise<boolean> {
    const option = this.configOptions.find((o) => o.id === configId);
    if (!option || this.closed) return false;
    if (option.currentValue === value) return true;
    const values = option.type === "select" ? (option.options as any[]).flatMap((o) => (Array.isArray(o.options) ? o.options : [o])).map((o) => o.value) : [];
    if (!values.includes(value)) return false;
    try {
      const res = await Promise.race([withTimeout(this.conn.agent.request(acp.methods.agent.session.setConfigOption, { sessionId: this.sessionId, configId, value }), OPTION_TIMEOUT_MS, `Setting ${configId}`), this.gone]);
      const updated = (res as { configOptions?: acp.SessionConfigOption[] } | undefined)?.configOptions;
      if (updated) this.configOptions = updated;
      return true;
    } catch {
      return false;
    }
  }

  /** Sends a turn. Fails at once when the agent process is gone, rather than waiting for an answer that cannot come. */
  prompt(text: string): Promise<acp.PromptResponse> {
    if (this.closed) return Promise.race([this.gone, Promise.reject(new Error("The agent process has already ended."))]);
    return Promise.race([
      this.conn.agent.request(acp.methods.agent.session.prompt, {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text }],
      }),
      this.gone,
    ]);
  }

  async cancel(): Promise<void> {
    if (this.closed) return;
    await this.conn.agent.notify(acp.methods.agent.session.cancel, { sessionId: this.sessionId }).catch(() => {});
  }

  /** True once close() was called: its process ending is expected, not a failure. */
  get closedOnPurpose(): boolean {
    return this.purposely;
  }
  private purposely = false;

  /** Kills the whole process tree: adapters spawn the real CLI as a child, and that CLI starts tools of its own. */
  close(): void {
    this.purposely = true;
    if (this.closed) return;
    this.closed = true;
    this.conn.close();
    this.tree.kill();
  }
}
