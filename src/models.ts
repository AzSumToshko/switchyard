// Which models each agent offers, asked of the adapter itself.
//
// Until an agent had run a task, Switchyard only knew the options it remembered from earlier
// tasks, so a model that arrived with a new adapter stayed invisible. The probe starts the adapter,
// opens a session in an empty temporary folder and reads the options the session reports: the
// model list, effort, mode. It sends no prompt, so no tokens are spent. The answer is kept in
// ~/.switchyard/models.json and offered wherever models are chosen.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { switchyardHome } from "./adapters";
import type { Launch } from "./config";
import { guard, release } from "./procguard";
import { writeJson } from "./store";
import type { OptionChoice } from "./types";
import { existsSync, rmSync } from "./files";

const PROBE_TIMEOUT_MS = 90_000;
/** A model first seen this recently is marked new where models are chosen. */
const NEW_FOR_MS = 3 * 86_400_000;

export interface ProbeResult {
  models: { value: string; name: string; description?: string }[];
  currentModel?: string;
  /** Every choice the session offered (model, effort, mode...), as the app shows choices. */
  options: OptionChoice[];
}

/** Reads the models and the other choices out of a session/new answer. Both the stable configOptions and the older `models` field are understood. */
export function readSessionChoices(res: any): ProbeResult {
  const flatten = (values: any[]) => values.flatMap((v) => (Array.isArray(v?.options) ? v.options : [v]));
  const options: OptionChoice[] = (Array.isArray(res?.configOptions) ? res.configOptions : [])
    .filter((o: any) => o?.type === "select" && Array.isArray(o.options))
    .map((o: any) => ({ id: String(o.id), name: String(o.name ?? o.id), values: flatten(o.options).map((v: any) => ({ value: String(v.value), name: String(v.name ?? v.value) })) }));
  const modelOption = (Array.isArray(res?.configOptions) ? res.configOptions : []).find((o: any) => o?.type === "select" && (o.category === "model" || o.id === "model"));
  const models: ProbeResult["models"] = [];
  const add = (value: unknown, name: unknown, description?: unknown) => {
    if (typeof value !== "string" || !value || models.some((m) => m.value === value)) return;
    models.push({ value, name: typeof name === "string" && name ? name : value, ...(typeof description === "string" && description ? { description } : {}) });
  };
  if (modelOption) for (const v of flatten(modelOption.options)) add(v.value, v.name, v.description);
  for (const m of Array.isArray(res?.models?.availableModels) ? res.models.availableModels : []) add(m.modelId, m.name, m.description);
  // An adapter that only reports the older field still gets a model choice.
  if (!modelOption && models.length) options.unshift({ id: "model", name: "Model", values: models.map((m) => ({ value: m.value, name: m.name })) });
  const currentModel = modelOption ? String(modelOption.currentValue ?? "") || undefined : res?.models?.currentModelId;
  return { models, currentModel, options };
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} did not answer within ${Math.round(ms / 1000)} seconds`)), ms)));
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer)) as Promise<T>;
}

/**
 * Starts the adapter, opens one session in an empty folder, reads its choices and ends it. No
 * prompt is sent. The adapter's process tree is ended however this goes.
 */
export async function probeModels(launch: Launch, timeoutMs = PROBE_TIMEOUT_MS): Promise<ProbeResult> {
  const cwd = mkdtempSync(join(tmpdir(), "switchyard-probe-"));
  const child = spawn(launch.cmd, launch.args, { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, windowsVerbatimArguments: launch.verbatim });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-2000)));
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    guard(child.pid, `${launch.cmd} (model probe)`);
    const conn = acp.client({ name: "switchyard" })
      // A probe never asks for anything, but an adapter that does gets a refusal instead of silence.
      .onRequest(acp.methods.client.session.requestPermission, () => ({ outcome: { outcome: "cancelled" } }))
      .onNotification(acp.methods.client.session.update, () => {})
      .connect(acp.ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>));
    const exitedEarly = (code: number | null) => new Error(`The adapter exited (code ${code})${stderr.trim() ? `: ${stderr.trim().split(/\r?\n/).slice(-2).join(" | ")}` : ""}`);
    const died = exited.then((code) => {
      throw exitedEarly(code);
    });
    try {
      const run = (async () => {
        await conn.agent.request(acp.methods.agent.initialize, { protocolVersion: acp.PROTOCOL_VERSION, clientInfo: { name: "switchyard", version: "0.1.0" }, clientCapabilities: {} });
        return conn.agent.request(acp.methods.agent.session.new, { cwd, mcpServers: [] });
      })();
      const res = await withTimeout(Promise.race([run, died]), timeoutMs, "The adapter");
      return readSessionChoices(res);
    } catch (err) {
      // The connection notices a dead adapter first ("connection closed"); the exit code says more.
      if (child.exitCode !== null || (await Promise.race([exited.then(() => true), Bun.sleep(500).then(() => false)]))) throw exitedEarly(child.exitCode);
      throw err;
    } finally {
      conn.close();
    }
  } finally {
    const pid = child.pid;
    if (pid && process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
    else child.kill();
    if (pid) release(pid);
    // The adapter may still hold the folder for a moment after it was ended.
    for (let attempt = 0; attempt < 5 && existsSync(cwd); attempt++) {
      try {
        rmSync(cwd, { recursive: true, force: true });
      } catch {
        await Bun.sleep(300);
      }
    }
  }
}

// ---------------- the catalog ----------------

export interface AgentModels {
  /** Which adapter answered: "claude-agent-acp 0.119.0 (Switchyard)". */
  adapter?: string;
  probedAt?: number;
  error?: string;
  models: ProbeResult["models"];
  currentModel?: string;
  options: OptionChoice[];
  /**
   * When each model was first seen, by its name; 0 for the ones there at the first probe. By name,
   * because adapters move aliases: "opus" was Opus 5.5 in one version and Opus 5.6 in the next.
   */
  firstSeen: Record<string, number>;
}

export const MODELS_PATH = () => join(switchyardHome(), "models.json");

/** The model lists as last probed, per agent. One per daemon; the roster reads it on every answer. */
export class ModelCatalog {
  private data: Record<string, AgentModels> | undefined;

  constructor(private path = MODELS_PATH()) {}

  all(): Record<string, AgentModels> {
    if (!this.data) {
      try {
        this.data = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : {};
      } catch {
        this.data = {};
      }
    }
    return this.data!;
  }

  get(agent: string): AgentModels | undefined {
    return this.all()[agent];
  }

  /**
   * Stores what a probe found and returns the models that are new since the last one. The first
   * probe of an agent only sets the baseline: everything it lists was there before Switchyard looked.
   */
  record(agent: string, result: ProbeResult | { error: string }, adapter?: string, now = Date.now()): ProbeResult["models"] {
    const all = this.all();
    const before = all[agent];
    if ("error" in result) {
      // A failed probe keeps the last good list; only the reason is new.
      all[agent] = { ...(before ?? { models: [], options: [], firstSeen: {} }), error: result.error, probedAt: now, adapter };
      this.save();
      return [];
    }
    const firstSeen = { ...(before?.firstSeen ?? {}) };
    const baseline = !before || !Object.keys(firstSeen).length;
    const fresh: ProbeResult["models"] = [];
    for (const model of result.models) {
      if (model.name in firstSeen) continue;
      firstSeen[model.name] = baseline ? 0 : now;
      if (!baseline) fresh.push(model);
    }
    all[agent] = { adapter, probedAt: now, models: result.models, currentModel: result.currentModel, options: result.options, firstSeen };
    this.save();
    return fresh;
  }

  /** True when the model (by its id, as offered now) appeared recently enough to be pointed out. */
  isNew(agent: string, value: string, now = Date.now()): boolean {
    const known = this.get(agent);
    const name = known?.models.find((model) => model.value === value)?.name;
    const seen = name === undefined ? undefined : known!.firstSeen[name];
    return Boolean(seen) && now - seen! < NEW_FOR_MS;
  }

  /**
   * The choices to offer for an agent: what its last task reported, completed with what the probe
   * found. Probed models come first (the adapter's own order), remembered ones it no longer lists
   * stay at the end, and models that just appeared are marked "(new)".
   */
  merge(agent: string, remembered: OptionChoice[], now = Date.now()): OptionChoice[] {
    const probed = this.get(agent)?.options ?? [];
    if (!probed.length) return remembered;
    const out: OptionChoice[] = [];
    for (const option of probed) {
      const known = remembered.find((r) => r.id === option.id);
      const values = [...option.values, ...(known?.values ?? []).filter((v) => !option.values.some((p) => p.value === v.value))];
      out.push({ ...option, values: values.map((v) => (option.id === "model" && this.isNew(agent, v.value, now) ? { ...v, name: `${v.name} (new)` } : v)) });
    }
    for (const option of remembered) if (!out.some((o) => o.id === option.id)) out.push(option);
    return out;
  }

  private save(): void {
    try {
      writeJson(this.path, this.data ?? {}, { pretty: true });
    } catch (err) {
      console.error(`models.json could not be written: ${(err as Error).message}`);
    }
  }
}

/** The daemon's catalog. Hub.agents() completes each agent's choices from it. */
export const catalog = new ModelCatalog();
