import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import type { Launch } from "./config";
import { guard, release } from "./procguard";

export interface WorkerHandlers {
  onUpdate(update: acp.SessionUpdate): void;
  onPermission(request: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse>;
  onInfo(line: string): void;
  onExit(code: number | null): void;
}

const STARTUP_TIMEOUT_MS = 90_000;
const STDERR_TAIL_CHARS = 2000;

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} did not answer within ${Math.round(ms / 1000)} seconds`)), ms)));
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer)) as Promise<T>;
}

export interface WorkerStart {
  launch: Launch;
  cwd: string;
  mcpServers: acp.McpServer[];
  options: Record<string, string | boolean>;
  handlers: WorkerHandlers;
  /** Reattach to an earlier session instead of creating a new one. */
  resumeSessionId?: string;
}

/** One agent process speaking ACP, holding one session. */
export class Worker {
  sessionId = "";
  /** The session's options as the agent last reported them. */
  configOptions: acp.SessionConfigOption[] = [];
  /** Last lines the agent process wrote to stderr. */
  stderrTail: () => string = () => "";
  private closed = false;

  private constructor(
    private child: ChildProcessWithoutNullStreams,
    private conn: acp.ClientConnection,
  ) {}

  static async start(start: WorkerStart): Promise<Worker> {
    const { launch, cwd, handlers } = start;
    const child = spawn(launch.cmd, launch.args, { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, windowsVerbatimArguments: launch.verbatim });
    const spawned = new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    // Adapters log per-phase timings here. Keep the end of it: when a worker dies, this is the only explanation.
    let stderrTail = "";
    child.stderr.on("data", (chunk: Buffer) => (stderrTail = (stderrTail + chunk.toString()).slice(-STDERR_TAIL_CHARS)));
    await spawned;
    // From here the agent and whatever it starts end when the daemon does, even if it crashes.
    guard(child.pid, `${launch.cmd} (agent)`);
    child.once("exit", () => release(child.pid));

    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );
    const conn = acp
      .client({ name: "switchyard" })
      .onRequest(acp.methods.client.session.requestPermission, ({ params }) => handlers.onPermission(params))
      .onNotification(acp.methods.client.session.update, ({ params }) => handlers.onUpdate(params.update))
      .connect(stream);

    const worker = new Worker(child, conn);
    worker.stderrTail = () => stderrTail.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(" | ");
    child.once("exit", (code) => {
      worker.closed = true;
      // Closing the connection rejects a prompt that is still waiting, even if a
      // grandchild process keeps the pipe open; otherwise the task would hang forever.
      conn.close();
      handlers.onExit(code);
    });

    try {
      await withTimeout(conn.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientInfo: { name: "switchyard", version: "0.1.0" },
        clientCapabilities: {},
      }), STARTUP_TIMEOUT_MS, "The agent");

      let configOptions: acp.SessionConfigOption[] = [];
      if (start.resumeSessionId) {
        const res = await withTimeout(conn.agent.request(acp.methods.agent.session.resume, {
          sessionId: start.resumeSessionId, cwd, mcpServers: start.mcpServers,
        }), STARTUP_TIMEOUT_MS, "Resuming the session");
        worker.sessionId = start.resumeSessionId;
        configOptions = res.configOptions ?? [];
      } else {
        const res = await withTimeout(conn.agent.request(acp.methods.agent.session.new, { cwd, mcpServers: start.mcpServers }), STARTUP_TIMEOUT_MS, "Starting the session");
        worker.sessionId = res.sessionId;
        configOptions = res.configOptions ?? [];
      }
      worker.configOptions = configOptions;
      await worker.applyOptions(configOptions, start.options, handlers);
    } catch (err) {
      worker.close();
      throw err;
    }
    return worker;
  }

  private async applyOptions(
    available: acp.SessionConfigOption[],
    wanted: Record<string, string | boolean>,
    handlers: WorkerHandlers,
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
        const res = await this.conn.agent.request(acp.methods.agent.session.setConfigOption, params);
        const updated = (res as { configOptions?: acp.SessionConfigOption[] } | undefined)?.configOptions;
        if (updated) this.configOptions = updated;
      } catch (err) {
        handlers.onInfo(`could not set ${configId}=${value}: ${(err as Error).message}`);
      }
    }
  }

  get alive(): boolean {
    return !this.closed;
  }

  prompt(text: string): Promise<acp.PromptResponse> {
    return this.conn.agent.request(acp.methods.agent.session.prompt, {
      sessionId: this.sessionId,
      prompt: [{ type: "text", text }],
    });
  }

  async cancel(): Promise<void> {
    if (this.closed) return;
    await this.conn.agent.notify(acp.methods.agent.session.cancel, { sessionId: this.sessionId }).catch(() => {});
  }

  /** Kills the whole process tree: adapters spawn the real CLI as a child. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.conn.close();
    const pid = this.child.pid;
    if (pid && process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
    else this.child.kill();
  }
}
