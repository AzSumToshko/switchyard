// The agents' own software: Claude Code, Codex and the Cursor agent, and the ACP adapters
// Switchyard starts workers with. What is installed where, what the newest version is, and
// keeping both current.
//
// The adapters are installed side by side under ~/.switchyard/adapters/<name>/<version>, so an
// update never touches a copy a worker is running from: new workers start the new copy, running
// ones keep theirs, and the previous copy stays for a rollback. The CLIs are updated in place, the
// way each one updates itself, and only when nothing is running from them: Windows does not let a
// running program's files be replaced, and a half-replaced CLI is worse than an old one.
import { spawn, spawnSync } from "node:child_process";
import { readdirSync, readFileSync, renameSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { ADAPTERS, LEAN_LAUNCHER, adapterCopies, compareVersions, currentAdapter, forgetAdapterChoice, managedRoot, newestFirst, packageIn, parseVersion, readAdapterPrefs, switchyardHome, zedRegistry, type AdapterPrefs, type AdapterSpec } from "./adapters";
import { newestSubdir, viaShell, type Launch, type UpdatesConfig } from "./config";
import { catalog as defaultCatalog, probeModels, type ModelCatalog } from "./models";
import { KeptWorker, WorkerStopped } from "./memuse";
import { writeJson } from "./store";
import { existsSync, mkdirSync, rmSync, which } from "./files";

// ---------------- the tools ----------------

export type ToolId = "claude-code" | "codex-cli" | "cursor-cli" | "claude-agent-acp" | "codex-acp" | "cursor-acp";

export interface ToolDef {
  id: ToolId;
  label: string;
  kind: "cli" | "adapter";
  /** The agent in the roster that depends on it. */
  agent: string;
  /** Where its newest version is read. */
  pkg?: string;
  notes: string;
}

export const TOOLS: ToolDef[] = [
  { id: "claude-code", label: "Claude Code", kind: "cli", agent: "claude", pkg: "@anthropic-ai/claude-code", notes: "https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md" },
  { id: "codex-cli", label: "Codex CLI", kind: "cli", agent: "codex", pkg: "@openai/codex", notes: "https://github.com/openai/codex/releases" },
  { id: "cursor-cli", label: "Cursor agent", kind: "cli", agent: "cursor", notes: "https://cursor.com/changelog" },
  { id: "claude-agent-acp", label: "Claude adapter", kind: "adapter", agent: "claude", pkg: ADAPTERS.claude!.pkg, notes: "https://github.com/agentclientprotocol/claude-agent-acp/releases" },
  { id: "codex-acp", label: "Codex adapter", kind: "adapter", agent: "codex", pkg: ADAPTERS.codex!.pkg, notes: "https://github.com/agentclientprotocol/codex-acp/releases" },
  { id: "cursor-acp", label: "Cursor adapter", kind: "adapter", agent: "cursor", notes: "https://cursor.com/changelog" },
];

const specFor = (id: string): AdapterSpec | undefined => Object.values(ADAPTERS).find((spec) => spec.name === id);

/** The official installer for the Cursor agent on Windows (cursor.com/docs/cli/installation). Run only when asked. */
export const CURSOR_INSTALL = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm 'https://cursor.com/install?win32=true' | iex"];

export type InstallMethod = "native" | "npm" | "zed" | "zed-npx" | "switchyard" | "installer";

export interface Install {
  path: string;
  version?: string;
  method: InstallMethod;
  /** The copy that is used: first on PATH for a CLI, the one new workers start for an adapter. */
  active: boolean;
  /** For an npm install, the global prefix it lives in. */
  prefix?: string;
  note?: string;
}

export type ToolState = "up-to-date" | "update-available" | "updating" | "waiting" | "failed" | "not-installed" | "unknown";

export interface ToolStatus {
  id: ToolId;
  label: string;
  kind: "cli" | "adapter";
  agent: string;
  installed: Install[];
  /** The version in use. */
  current?: string;
  latest?: string;
  latestError?: string;
  state: ToolState;
  /** One line on what the state means here. */
  detail?: string;
  notes: string;
  checkedAt?: number;
  /** In automatic updates (the global switch aside). */
  auto: boolean;
  /** What Update runs, as it would be typed. */
  command?: string;
  canUpdate: boolean;
  /** The version Rollback goes back to. */
  rollbackTo?: string;
}

// ---------------- reading what is installed ----------------

/** Every match for a command on PATH, in PATH order (the first is what a terminal runs). Only real programs and .cmd shims count. */
export function whichAll(name: string, path = process.env.PATH ?? "", exts = [".exe", ".cmd", ".bat"]): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const dir of path.split(delimiter).map((d) => d.trim().replace(/^"|"$/g, "")).filter(Boolean)) {
    const key = dir.replace(/[\\/]+$/, "").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    for (const ext of exts) {
      const file = join(dir, `${name}${ext}`);
      if (existsSync(file)) {
        found.push(file);
        break;
      }
    }
  }
  return found;
}

/** How a CLI found at `path` was installed: an npm global (its package sits in the prefix beside the shim) or a native build. */
export function classifyInstall(path: string, pkg: string | undefined): { method: InstallMethod; prefix?: string; version?: string } {
  const prefix = dirname(path);
  const inPrefix = pkg ? packageVersion(prefix, pkg) : undefined;
  if (inPrefix) return { method: "npm", prefix, version: inPrefix };
  return { method: "native" };
}

/** The version of an npm package installed in a prefix (whatever its bin looks like). */
function packageVersion(prefix: string, pkg: string): string | undefined {
  try {
    return JSON.parse(readFileSync(join(prefix, "node_modules", ...pkg.split("/"), "package.json"), "utf8")).version;
  } catch {
    return undefined;
  }
}

export interface RunResult {
  code: number | null;
  output: string;
  timedOut: boolean;
}

/** Runs a program to the end and hands each line of its output to `onLine`. A .cmd goes through cmd.exe. */
/** `maxOutput` is how much of the output is kept (the end of it); 20 kB unless asked otherwise. */
export function run(command: string[], options: { cwd?: string; timeoutMs?: number; onLine?: (line: string) => void; maxOutput?: number } = {}): Promise<RunResult> {
  const [cmd, ...args] = command as [string, ...string[]];
  const launch = viaShell(cmd, args);
  return new Promise((resolve) => {
    let output = "";
    let timedOut = false;
    let partial = "";
    const take = (chunk: Buffer) => {
      const text = chunk.toString();
      output = (output + text).slice(-(options.maxOutput ?? 20_000));
      partial += text;
      const lines = partial.split(/\r?\n/);
      partial = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) options.onLine?.(line);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(launch.cmd, launch.args, { cwd: options.cwd, windowsHide: true, windowsVerbatimArguments: launch.verbatim, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" } });
    } catch (err) {
      return resolve({ code: null, output: (err as Error).message, timedOut: false });
    }
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          if (child.pid && process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
          else child.kill();
        }, options.timeoutMs)
      : undefined;
    child.once("error", (err) => {
      clearTimeout(timer);
      resolve({ code: null, output: `${output}${err.message}`, timedOut });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (partial.trim()) options.onLine?.(partial);
      resolve({ code, output, timedOut });
    });
  });
}

async function versionOf(path: string): Promise<string | undefined> {
  const result = await run([path, "--version"], { timeoutMs: 15_000 });
  return result.code === 0 ? parseVersion(result.output) : undefined;
}

const LOCAL = () => join(homedir(), ".local");

/** Claude Code: native builds keep their downloads in ~/.local/share/claude/versions. */
async function detectClaudeCode(): Promise<Install[]> {
  const installs: Install[] = [];
  for (const [index, path] of whichAll("claude").entries()) {
    const kind = classifyInstall(path, "@anthropic-ai/claude-code");
    const version = kind.version ?? (await versionOf(path));
    let note: string | undefined;
    if (kind.method === "native") {
      const staged = readdirSafe(join(LOCAL(), "share", "claude", "versions"))
        .filter((name) => parseVersion(name) === name && sizeOf(join(LOCAL(), "share", "claude", "versions", name)) > 0)
        .sort(newestFirst)[0];
      if (staged && version && compareVersions(staged, version) > 0) note = `${staged} is downloaded and takes over once every Claude Code window has been closed.`;
    }
    installs.push({ path, version, method: kind.method, prefix: kind.prefix, active: index === 0, note });
  }
  return installs;
}

async function detectCodex(): Promise<Install[]> {
  const installs: Install[] = [];
  for (const [index, path] of whichAll("codex").entries()) {
    const kind = classifyInstall(path, "@openai/codex");
    installs.push({ path, version: kind.version ?? (await versionOf(path)), method: kind.method, prefix: kind.prefix, active: index === 0, note: index > 0 ? "Not first on PATH, so it is not the one that runs. Left as it is." : undefined });
  }
  return installs;
}

/** Zed's copy of the Cursor agent, for its agent panel: registry/cursor/v_<version>_<hash>/dist-package. */
export function zedCursorAgent(registry = zedRegistry()): { path: string; version?: string } | undefined {
  const dir = newestSubdir(join(registry, "cursor"));
  const path = dir && [join(dir, "dist-package", "cursor-agent.cmd"), join(dir, "dist-package", "cursor-agent")].find((p) => existsSync(p));
  // The folder carries the version (v_2026.12.15_...), so the agent need not be started to ask it.
  return path ? { path, version: parseVersion(dir!.split(/[\\/]/).pop()!.replace(/^v_/, "").replace(/_/g, " ")) } : undefined;
}

/**
 * Cursor's agent comes from Zed (Agent panel > External Agents > Cursor) or from Cursor's own
 * installer, which puts `cursor-agent` (and newer ones `agent`) in a folder of its own. Zed's copy
 * is the one tasks start when both are there (src/config.ts resolveLaunch), so it is the one in use.
 */
async function detectCursor(registry = zedRegistry()): Promise<Install[]> {
  const local = process.env.LOCALAPPDATA ?? "";
  const installs: Install[] = [];
  const zed = zedCursorAgent(registry);
  if (zed) installs.push({ path: zed.path, version: zed.version ?? (await versionOf(zed.path)), method: "zed", active: true, note: "Zed's copy for its agent panel; Zed keeps it up to date." });
  const paths = [...whichAll("cursor-agent"), ...whichAll("agent").filter((p) => /cursor/i.test(p))];
  for (const candidate of [join(local, "cursor-agent", "cursor-agent.cmd"), join(local, "cursor-agent", "agent.cmd")]) if (existsSync(candidate)) paths.push(candidate);
  const unique = [...new Map(paths.map((p) => [dirname(p).toLowerCase(), p])).values()];
  for (const path of unique) installs.push({ path, version: await versionOf(path), method: "installer", active: installs.length === 0 });
  return installs;
}

function detectAdapter(spec: AdapterSpec): Install[] {
  const used = currentAdapter(spec.agent);
  return adapterCopies(spec)
    .sort((a, b) => compareVersions(b.version, a.version))
    .map((copy) => ({
      path: copy.dir,
      version: copy.version,
      method: copy.source,
      active: Boolean(used && used.dir === copy.dir),
      note: copy.source === "zed" ? "Zed's copy for its agent panel" : copy.source === "zed-npx" ? "Zed's npm copy" : copy.entry.endsWith(LEAN_LAUNCHER) ? "Installed without its own Claude Code (the disk was nearly full); it runs the one on this computer." : undefined,
    }));
}

const readdirSafe = (dir: string) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};
const sizeOf = (path: string) => {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
};

/** Running processes with their program and command line, to tell whether a tool is in use. */
export interface Proc {
  pid: number;
  path: string;
  command: string;
}

export async function listProcesses(): Promise<Proc[]> {
  if (process.platform !== "win32") return [];
  const script = "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ p = $_.ProcessId; e = $_.ExecutablePath; c = $_.CommandLine } } | ConvertTo-Json -Compress";
  // Every process with its command line runs to a few hundred kilobytes.
  const result = await run(["powershell", "-NoProfile", "-NonInteractive", "-Command", script], { timeoutMs: 30_000, maxOutput: 20_000_000 });
  try {
    const parsed = JSON.parse(result.output.trim() || "[]");
    return (Array.isArray(parsed) ? parsed : [parsed]).map((row: any) => ({ pid: Number(row.p), path: String(row.e ?? ""), command: String(row.c ?? "") }));
  } catch {
    return [];
  }
}

const norm = (path: string) => path.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();

/** The processes running a program from one of `places` (a file or a folder), by program path or command line. */
export function processesUnder(procs: Proc[], places: string[]): Proc[] {
  const keys = places.filter(Boolean).map(norm);
  return procs.filter((proc) => proc.pid !== process.pid && keys.some((key) => norm(proc.path).startsWith(key) || norm(proc.command).includes(key)));
}

/** Where a CLI's running copies would be found. */
function placesOf(tool: ToolStatus): string[] {
  const active = tool.installed.find((install) => install.active);
  if (!active) return [];
  if (active.method === "npm" && active.prefix) return [join(active.prefix, "node_modules", ...(TOOLS.find((t) => t.id === tool.id)?.pkg ?? "").split("/"))];
  if (tool.id === "claude-code") return [active.path, join(LOCAL(), "share", "claude", "versions")];
  return [dirname(active.path)];
}

// ---------------- the newest versions ----------------

/** The newest version of a package, and when each of its recent plain releases was published. */
export interface NpmReleases {
  latest: string;
  /** Plain releases up to the newest, newest first: [version, published at (ms)]. Deprecated ones are left out. */
  recent: [string, number][];
}

/** How many recent releases are remembered: more than any tool publishes within the wait. */
const RECENT_RELEASES = 30;

/**
 * Reads a package's document from the npm registry: its newest version and the publish time of each
 * release (the `time` field), which the automatic update's wait is counted from.
 */
export function readReleases(doc: { "dist-tags"?: { latest?: unknown }; time?: Record<string, unknown>; versions?: Record<string, { deprecated?: unknown } | undefined> }): NpmReleases {
  const latest = doc?.["dist-tags"]?.latest;
  // The answer ends up in a command line and a folder name: only a plain version is taken.
  if (typeof latest !== "string" || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(latest)) throw new Error("The npm registry did not name a version.");
  const recent = Object.entries(doc.versions ?? {})
    // Only releases (no "-beta.1"), none newer than the one npm calls the newest, none the publisher withdrew.
    .filter(([version, manifest]) => /^\d+\.\d+\.\d+$/.test(version) && compareVersions(version, latest) <= 0 && !manifest?.deprecated)
    .map(([version]): [string, number] => [version, Date.parse(String(doc.time?.[version] ?? ""))])
    .filter(([, at]) => Number.isFinite(at))
    .sort((a, b) => compareVersions(b[0], a[0]))
    .slice(0, RECENT_RELEASES);
  return { latest, recent };
}

/**
 * Fetches and reads a registry document in a thread of its own: Codex's is over 20 MB, and parsing
 * it on the daemon's own thread would hold up every request meanwhile. Only what readReleases needs
 * comes back: the newest version, and each plain release's time and whether it was withdrawn.
 * The thread is kept for the daemon's life (src/memuse.ts says why) and answers each look by its id;
 * after a big document it asks for a collection, so the parsed text does not wait in its heap.
 */
const REGISTRY_WORKER = `self.onmessage = async (event) => {
  const { id, url, etag, modified, timeoutMs } = event.data;
  try {
    const headers = { accept: "application/json" };
    if (etag) headers["if-none-match"] = etag;
    if (modified) headers["if-modified-since"] = modified;
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (response.status === 304) return postMessage({ id, unchanged: true });
    if (!response.ok) return postMessage({ id, error: "The npm registry answered " + response.status + "." });
    let doc = await response.json();
    const versions = {};
    const time = {};
    for (const [version, manifest] of Object.entries((doc && doc.versions) || {})) {
      if (!/^\\d+\\.\\d+\\.\\d+$/.test(version)) continue;
      versions[version] = manifest && manifest.deprecated ? { deprecated: true } : {};
      if (doc.time && doc.time[version] !== undefined) time[version] = doc.time[version];
    }
    const latest = doc && doc["dist-tags"] ? doc["dist-tags"].latest : undefined;
    doc = undefined;
    postMessage({ id, doc: { "dist-tags": { latest }, time, versions }, etag: response.headers.get("etag"), modified: response.headers.get("last-modified") });
    if (typeof Bun !== "undefined") Bun.gc(false);
  } catch (err) {
    postMessage({ id, error: String((err && err.message) || err) });
  }
};
postMessage({ ready: true });`;
let registryWorkerUrl: string | undefined;
const registryWorker = new KeptWorker(() => (registryWorkerUrl ??= URL.createObjectURL(new Blob([REGISTRY_WORKER], { type: "application/javascript" }))));

/** The last answer for each registry document, with what the registry needs to say it has not changed. */
const registryCache = new Map<string, { etag?: string; modified?: string; releases: NpmReleases }>();

type RegistryAnswer = { unchanged?: true; error?: string; doc?: Parameters<typeof readReleases>[0]; etag?: string | null; modified?: string | null };

async function fetchRegistry(url: string, etag: string | undefined, modified: string | undefined, timeoutMs: number): Promise<RegistryAnswer> {
  try {
    // The thread's own fetch has the time limit; this stops a thread that never answers at all.
    return await registryWorker.send<RegistryAnswer>({ url, etag, modified, timeoutMs }, timeoutMs + 10_000);
  } catch (error) {
    if (error instanceof WorkerStopped && error.why === "timeout") throw new Error("The npm registry timed out.");
    throw new Error((error as Error)?.message || "The registry could not be read.");
  }
}

/**
 * The newest version of an npm package and when its recent releases were published. The whole
 * document, as only it has the publish times (the short one npm installs read has none); asked for
 * again with its ETag and date, so an unchanged one is neither downloaded nor read a second time.
 */
export async function npmReleases(pkg: string, timeoutMs = 30_000, registry = "https://registry.npmjs.org"): Promise<NpmReleases> {
  const url = `${registry}/${pkg}`;
  const cached = registryCache.get(url);
  const answer = await fetchRegistry(url, cached?.etag, cached?.modified, timeoutMs);
  if (answer.error) throw new Error(answer.error);
  if (answer.unchanged) {
    if (cached) return cached.releases;
    throw new Error("The npm registry answered 304 to a first request.");
  }
  const releases = readReleases(answer.doc!);
  registryCache.set(url, { etag: answer.etag ?? undefined, modified: answer.modified ?? undefined, releases });
  return releases;
}

/** The newest version of an npm package. */
export async function npmLatest(pkg: string, timeoutMs = 30_000): Promise<string> {
  return (await npmReleases(pkg, timeoutMs)).latest;
}

// ---------------- rules ----------------

/** Why a tool cannot be updated right now, or undefined when it can. */
export function updateBlocker(tool: { kind: "cli" | "adapter"; label: string }, use: { tasks: number; processes: number }, manual = false): string | undefined {
  // A new adapter goes into a folder of its own; running workers keep the copy they started with.
  if (tool.kind === "adapter" && manual) return undefined;
  if (use.tasks > 0) return `${use.tasks} Switchyard ${use.tasks === 1 ? "task is" : "tasks are"} using it`;
  if (tool.kind === "cli" && use.processes > 0) return `${tool.label} is running (${use.processes} ${use.processes === 1 ? "process" : "processes"}); Windows cannot replace a program while it runs`;
  return undefined;
}

/** The state shown for a tool. */
export function stateOf(input: { installed: Install[]; current?: string; latest?: string; updating?: boolean; waiting?: string; failed?: boolean }): ToolState {
  if (input.updating) return "updating";
  if (!input.installed.length) return "not-installed";
  if (input.waiting) return "waiting";
  const behind = Boolean(input.latest && input.current && compareVersions(input.current, input.latest) < 0);
  if (input.failed && behind) return "failed";
  if (behind) return "update-available";
  return input.latest && input.current ? "up-to-date" : "unknown";
}

/** Whether a release has been out for the whole wait. A time not known is not long enough. */
export function settledLongEnough(publishedAt: number | undefined, now = Date.now(), wait = SETTLE_MS): boolean {
  return publishedAt !== undefined && Number.isFinite(publishedAt) && now - publishedAt >= wait;
}

/**
 * The version an automatic update installs: the newest release that has itself been published for
 * the whole wait. A bad publish is usually withdrawn within a day or two, and that holds for each
 * release on its own: how long the tool has been behind says nothing about the newest one, so a
 * version out for an hour is never installed unattended, however long an older one waited.
 */
export function settledVersion(recent: [string, number][] | undefined, now = Date.now(), wait = SETTLE_MS): string | undefined {
  return [...(recent ?? [])].sort((a, b) => compareVersions(b[0], a[0])).find(([, at]) => settledLongEnough(at, now, wait))?.[0];
}

/**
 * npm's --before for installing `version`: the newest moment any package of the install may have been
 * published. The wait holds for what the package pulls in too, which npm resolves afresh without a
 * lock file: nothing newer than 48 hours, unless the release itself is newer (Update asked for by
 * hand), when nothing newer than that release. A version whose time is not known gets the wait alone.
 */
export function npmBefore(recent: [string, number][] | undefined, version: string, now = Date.now(), wait = SETTLE_MS): string {
  const published = recent?.find(([known]) => known === version)?.[1];
  // A second past the release, so npm still counts the release itself as before it.
  const cutoff = Math.max(now - wait, published !== undefined && Number.isFinite(published) ? published + 1000 : -Infinity);
  return `--before=${new Date(cutoff).toISOString()}`;
}

/**
 * Each tool's target for an automatic update: the settled version, when it is newer than the one in
 * use. A tool with none is left out; it is not behind as far as unattended updates go.
 */
export function automaticTargets(tools: Pick<ToolStatus, "id" | "current">[], recentOf: (id: ToolId) => [string, number][] | undefined, now = Date.now()): Partial<Record<ToolId, string>> {
  const targets: Partial<Record<ToolId, string>> = {};
  for (const tool of tools) {
    const target = settledVersion(recentOf(tool.id), now);
    if (target && tool.current && compareVersions(tool.current, target) < 0) targets[tool.id] = target;
  }
  return targets;
}

/**
 * What the automatic updater does now: tools with an update, in automatic updates, not rolled back
 * from that very version, are applied when nothing uses them and wait otherwise. Nothing is ever
 * installed that was not there before.
 */
export function planAutomatic(tools: ToolStatus[], updates: UpdatesConfig, blockers: Record<string, string | undefined>, skipped: Record<string, string | undefined> = {}): { apply: ToolId[]; wait: { id: ToolId; reason: string }[] } {
  const apply: ToolId[] = [];
  const wait: { id: ToolId; reason: string }[] = [];
  if (!updates.auto) return { apply, wait };
  for (const tool of tools) {
    if (!tool.canUpdate || !tool.auto || !tool.installed.length || !tool.latest || !tool.current) continue;
    if (compareVersions(tool.current, tool.latest) >= 0 || skipped[tool.id] === tool.latest) continue;
    const reason = blockers[tool.id];
    if (reason) wait.push({ id: tool.id, reason });
    else apply.push(tool.id);
  }
  return { apply, wait };
}

// ---------------- the service ----------------

export interface LogEntry {
  at: number;
  tool: string;
  level: "info" | "ok" | "error" | "out";
  text: string;
}

interface ToolMemory {
  /** The version before Switchyard's last update of it, for a rollback of a CLI. */
  previous?: string;
  /** Rolled back from this version: automatic updates leave it out. */
  skip?: string;
  last?: { at: number; ok: boolean; text: string };
  waiting?: string;
  /** The version a waiting automatic update installs; a waiting update asked for by hand takes the newest. */
  waitingFor?: string;
}

interface Stored {
  checkedAt?: number;
  latest: Record<string, { version?: string; error?: string; at: number; recent?: [string, number][] }>;
  tools: Record<string, ToolMemory>;
  log: LogEntry[];
  modelsAt?: number;
}

export interface ToolchainDeps {
  updates: () => UpdatesConfig;
  /** The roster as the daemon has it: each agent and how it would be started now. */
  agents: () => { id: string; label: string; enabled: boolean; launch: Launch | { error: string } }[];
  /** Switchyard tasks working with an agent right now. */
  activeTasks: (agent: string) => number;
  /** Tells the user (the app's notifications and the phone). */
  alert: (title: string, body: string) => void;
  catalog?: ModelCatalog;
  processes?: () => Promise<Proc[]>;
  releases?: (pkg: string) => Promise<NpmReleases>;
}

const STATE_PATH = () => join(switchyardHome(), "toolchain.json");
const LATEST_CACHE_MS = 60 * 60_000;
const RETRY_MS = 10 * 60_000;
/** How long a release has to have been published before an automatic update installs it. */
const SETTLE_MS = 48 * 3_600_000;
const MODELS_EVERY_MS = 24 * 3_600_000;
const FIRST_CHECK_MS = 45_000;
const MAX_LOG = 400;
/** The Claude adapter carries a whole Claude Code build (over 200 MB); on a slow line or under a virus scanner that takes a while. */
const INSTALL_TIMEOUT_MS = 30 * 60_000;

export class ToolchainService {
  private stored: Stored;
  private tools = new Map<ToolId, ToolStatus>();
  private updating = new Set<ToolId>();
  private checking: Promise<void> | undefined;
  private probing: Promise<void> | undefined;
  /** One change to the machine at a time: two npm installs into one prefix would trip over each other. */
  private queue: Promise<unknown> = Promise.resolve();
  private timers: ReturnType<typeof setTimeout>[] = [];
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private catalog: ModelCatalog;
  onChange: () => void = () => {};

  constructor(private deps: ToolchainDeps, private path = STATE_PATH()) {
    this.catalog = deps.catalog ?? defaultCatalog;
    let stored: Partial<Stored> = {};
    try {
      stored = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
    } catch {
      stored = {};
    }
    this.stored = { latest: stored.latest ?? {}, tools: stored.tools ?? {}, log: stored.log ?? [], checkedAt: stored.checkedAt, modelsAt: stored.modelsAt };
  }

  /** Looks soon after the daemon starts and then every few hours; waiting updates are tried again every few minutes. */
  start(): void {
    this.timers.push(setTimeout(() => void this.cycle(), FIRST_CHECK_MS));
    const every = Math.max(1, this.deps.updates().check_hours) * 3_600_000;
    this.timers.push(setInterval(() => void this.cycle(), every));
    this.timers.push(setInterval(() => void this.retryWaiting(), RETRY_MS));
  }

  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.save();
    }
  }

  /** What the Versions page shows. */
  snapshot() {
    const updates = this.deps.updates();
    const models = this.catalog.all();
    return {
      auto: updates.auto,
      checkHours: updates.check_hours,
      checkedAt: this.stored.checkedAt,
      checking: Boolean(this.checking),
      probing: Boolean(this.probing),
      tools: TOOLS.map((def) => this.tools.get(def.id)).filter((tool): tool is ToolStatus => Boolean(tool)).map((tool) => ({ ...tool, auto: updates.tools[tool.id] !== false })),
      log: this.stored.log.slice(-200),
      models: this.deps.agents().map((agent) => {
        const known = models[agent.id];
        return {
          agent: agent.id,
          label: agent.label,
          adapter: known?.adapter,
          probedAt: known?.probedAt,
          error: known?.error,
          current: known?.currentModel,
          models: (known?.models ?? []).map((model) => ({ ...model, isNew: this.catalog.isNew(agent.id, model.value) })),
        };
      }),
    };
  }

  /** The probed model lists (GET /models). */
  models() {
    return this.catalog.all();
  }

  private log(tool: string, level: LogEntry["level"], text: string): void {
    this.stored.log.push({ at: Date.now(), tool, level, text: text.slice(0, 600) });
    if (this.stored.log.length > MAX_LOG) this.stored.log = this.stored.log.slice(-MAX_LOG);
    this.saveSoon();
    this.onChange();
  }

  private memory(id: string): ToolMemory {
    return (this.stored.tools[id] ??= {});
  }

  private saveSoon(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      this.save();
    }, 1000);
  }

  private save(): void {
    try {
      writeJson(this.path, this.stored);
    } catch (err) {
      console.error(`toolchain.json could not be written: ${(err as Error).message}`);
    }
  }

  // ---- checking ----

  /** Reads what is installed and the newest versions. `force` asks the registry again even if it was asked within the hour. */
  check(force = false): Promise<void> {
    this.checking ??= this.doCheck(force).finally(() => {
      this.checking = undefined;
      this.onChange();
    });
    return this.checking;
  }

  private async doCheck(force: boolean): Promise<void> {
    await Promise.all(TOOLS.map(async (def) => {
      try {
        await this.refresh(def, force);
      } catch (err) {
        this.log(def.id, "error", `Could not read ${def.label}: ${(err as Error).message}`);
      }
    }));
    this.stored.checkedAt = Date.now();
    this.saveSoon();
  }

  private async latestOf(pkg: string, force: boolean): Promise<{ version?: string; error?: string }> {
    const cached = this.stored.latest[pkg];
    if (!force && cached?.version && Date.now() - cached.at < LATEST_CACHE_MS) return cached;
    try {
      const releases = await (this.deps.releases ?? npmReleases)(pkg);
      // The publish times are kept: automatic updates install only a release that has been out long enough.
      this.stored.latest[pkg] = { version: releases.latest, at: Date.now(), recent: releases.recent };
    } catch (err) {
      const offline = /fetch|network|timed? ?out|abort|ENOTFOUND|ECONN/i.test(String((err as Error).message ?? err));
      // The last answer still counts for a while when the network is away.
      this.stored.latest[pkg] = { version: cached?.version, recent: cached?.recent, error: offline ? "Could not reach the npm registry (offline?)." : (err as Error).message, at: cached?.at ?? Date.now() };
    }
    return this.stored.latest[pkg]!;
  }

  /** Reads one tool again. */
  private async refresh(def: ToolDef, force = false): Promise<ToolStatus> {
    let installed: Install[];
    if (def.id === "claude-code") installed = await detectClaudeCode();
    else if (def.id === "codex-cli") installed = await detectCodex();
    else if (def.id === "cursor-cli" || def.id === "cursor-acp") installed = await detectCursor();
    else installed = detectAdapter(specFor(def.id)!);
    const latest = def.pkg ? await this.latestOf(def.pkg, force) : {};
    const status = this.compose(def, installed, latest);
    this.tools.set(def.id, status);
    this.onChange();
    return status;
  }

  private compose(def: ToolDef, installed: Install[], latest: { version?: string; error?: string }): ToolStatus {
    const memory = this.memory(def.id);
    const active = installed.find((install) => install.active);
    const current = active?.version;
    const state = stateOf({ installed, current, latest: latest.version, updating: this.updating.has(def.id), waiting: memory.waiting, failed: memory.last ? !memory.last.ok : false });
    const status: ToolStatus = {
      id: def.id, label: def.label, kind: def.kind, agent: def.agent, installed, current, latest: latest.version, latestError: latest.error,
      state, notes: def.notes, checkedAt: Date.now(), auto: this.deps.updates().tools[def.id] !== false, canUpdate: false,
    };
    const plan = this.plan(status);
    status.canUpdate = Boolean(plan);
    status.command = plan?.command.join(" ");
    status.rollbackTo = this.rollbackTarget(status);
    status.detail = this.describe(status, memory);
    return status;
  }

  private describe(tool: ToolStatus, memory: ToolMemory): string | undefined {
    if (tool.state === "waiting") return `Waiting: ${memory.waiting}. Tried again every few minutes.`;
    if (tool.state === "failed") return memory.last?.text;
    if (tool.id === "cursor-acp") return tool.installed.length ? "Built into the Cursor agent (cursor-agent acp); it updates with it." : "Comes with the Cursor agent.";
    if (tool.id === "cursor-cli" && !tool.installed.length) return "Install runs Cursor's official installer for Windows.";
    if (tool.id === "cursor-cli" && tool.installed.find((install) => install.active)?.method === "zed") return "Zed's copy, which tasks use; Zed keeps it up to date.";
    if (tool.id === "cursor-cli") return "Cursor does not publish its version where Switchyard can read it; Update asks the agent to update itself.";
    if (tool.kind === "adapter" && tool.installed.length) {
      const active = tool.installed.find((install) => install.active);
      const pin = readAdapterPrefs()[tool.id]?.pinned;
      return `New tasks start ${active ? `${active.version} (${active.method === "switchyard" ? "Switchyard's copy" : "Zed's copy"})` : "no copy that can run here"}${pin ? `; rolled back${pin === "zed" ? " to Zed's copies" : ""}` : ""}.`;
    }
    return tool.installed.find((install) => install.active)?.note;
  }

  // ---- updating ----

  /**
   * The command Update runs for a tool, or undefined when it has none. `exact` installs that very
   * version even when it is the newest: Claude Code's own "update" takes whatever is newest when it
   * runs, which may be a release out for an hour.
   */
  plan(tool: ToolStatus, version = tool.latest, exact = false): { command: string[]; cwd?: string } | undefined {
    const active = tool.installed.find((install) => install.active);
    if (tool.kind === "adapter") {
      const spec = specFor(tool.id);
      const npm = which("npm");
      if (!spec || !npm || !version) return undefined;
      return { command: [npm, "install", `${spec.pkg}@${version}`, "--prefix", join(managedRoot(spec.name), version), "--no-audit", "--no-fund", this.before(spec.pkg, version)] };
    }
    // Zed replaces its own copy; updating it from here would fight Zed over the same folder.
    if (tool.id === "cursor-cli") return active?.method === "zed" ? undefined : active ? { command: [active.path, "update"] } : { command: CURSOR_INSTALL };
    if (!active || !version) return undefined;
    if (active.method === "npm" && active.prefix) {
      // The npm that belongs to the prefix, so the update lands where the CLI is (nvm keeps one per Node version).
      const npm = ["npm.cmd", "npm.exe"].map((name) => join(active.prefix!, name)).find(existsSync) ?? which("npm");
      const pkg = TOOLS.find((t) => t.id === tool.id)?.pkg;
      return npm && pkg ? { command: [npm, "install", "-g", `${pkg}@${version}`, "--prefix", active.prefix, "--no-audit", "--no-fund", this.before(pkg, version)] } : undefined;
    }
    if (tool.id === "claude-code") return version === tool.latest && !exact ? { command: [active.path, "update"] } : { command: [active.path, "install", version] };
    return undefined;
  }

  /** npm's --before for installing this version of the package (npmBefore), from the publish times last read. */
  private before(pkg: string, version: string): string {
    return npmBefore(this.stored.latest[pkg]?.recent, version);
  }

  private rollbackTarget(tool: ToolStatus): string | undefined {
    if (tool.kind === "adapter") {
      const spec = specFor(tool.id);
      if (!spec) return undefined;
      const active = tool.installed.find((install) => install.active);
      if (active?.method !== "switchyard") return undefined;
      const older = tool.installed.filter((install) => install.method === "switchyard" && compareVersions(install.version!, active.version!) < 0)[0];
      if (older) return older.version;
      const zed = tool.installed.find((install) => install.method !== "switchyard");
      return zed ? `${zed.version} (Zed)` : undefined;
    }
    const previous = this.memory(tool.id).previous;
    return previous && tool.current && previous !== tool.current ? previous : undefined;
  }

  /** What stands in the way of changing a tool now. */
  private async blocker(tool: ToolStatus, manual: boolean, procs?: Proc[]): Promise<string | undefined> {
    const tasks = this.deps.activeTasks(tool.agent);
    const running = tool.kind === "cli" ? processesUnder(procs ?? (await (this.deps.processes ?? listProcesses)()), placesOf(tool)).length : 0;
    return updateBlocker(tool, { tasks, processes: running }, manual);
  }

  /** Update now: one tool or all of them. A CLI in use waits and is tried again by itself. */
  async update(target: ToolId | "all", manual = true): Promise<{ started: ToolId[]; waiting: { id: ToolId; reason: string }[] }> {
    if (!this.tools.size) await this.check();
    const chosen = target === "all"
      ? [...this.tools.values()].filter((tool) => tool.canUpdate && tool.installed.length && tool.state !== "up-to-date" && tool.state !== "unknown" && tool.latest)
      : [this.tools.get(target)].filter((tool): tool is ToolStatus => Boolean(tool));
    if (target !== "all" && !chosen.length) throw new ToolchainError(`Unknown tool "${target}".`);
    const procs = chosen.some((tool) => tool.kind === "cli") ? await (this.deps.processes ?? listProcesses)() : [];
    const started: ToolId[] = [];
    const waiting: { id: ToolId; reason: string }[] = [];
    for (const tool of chosen) {
      if (!tool.canUpdate) throw new ToolchainError(tool.id === "cursor-acp" ? "The Cursor adapter is part of the Cursor agent; update that instead." : `${tool.label} cannot be updated from here${tool.kind === "adapter" ? " (installing an adapter needs Node.js and npm)" : ""}.`);
      if (manual) {
        // Asking for an update undoes a rollback: the newest is wanted again.
        delete this.memory(tool.id).skip;
        if (tool.kind === "adapter") this.setPrefs(tool.id, { pinned: undefined });
      }
      const reason = await this.blocker(tool, manual, procs);
      if (reason) {
        this.wait(tool, reason);
        waiting.push({ id: tool.id, reason });
        continue;
      }
      started.push(tool.id);
      void this.enqueue(() => this.apply(tool.id));
    }
    return { started, waiting };
  }

  private wait(tool: ToolStatus, reason: string, target?: string): void {
    const memory = this.memory(tool.id);
    if (memory.waiting !== reason) this.log(tool.id, "info", `${tool.label} ${target ?? tool.latest ?? ""}: waiting, ${reason}.`);
    memory.waiting = reason;
    if (target) memory.waitingFor = target;
    else delete memory.waitingFor;
    this.tools.set(tool.id, { ...tool, state: "waiting", detail: `Waiting: ${reason}. Tried again every few minutes.` });
    this.saveSoon();
    this.onChange();
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const next = this.queue.then(job, job);
    this.queue = next.catch(() => {});
    return next;
  }

  /** Runs the update of one tool, with its output in the log, and says how it went. */
  private async apply(id: ToolId, version?: string, rollback = false): Promise<boolean> {
    const before = this.tools.get(id) ?? (await this.refresh(TOOLS.find((t) => t.id === id)!));
    const target = version ?? before.latest;
    // A version named (an automatic update's settled one, a rollback) is installed exactly.
    const plan = this.plan(before, target, version !== undefined);
    if (!plan) return false;
    this.updating.add(id);
    delete this.memory(id).waiting;
    this.tools.set(id, { ...before, state: "updating" });
    const what = rollback ? `Rolling ${before.label} back to ${target}` : before.installed.length ? `Updating ${before.label}${before.current ? ` from ${before.current}` : ""} to ${target ?? "the newest version"}` : `Installing ${before.label}`;
    this.log(id, "info", `${what}: ${plan.command.join(" ")}`);
    let ok = false;
    let text = "";
    try {
      if (before.kind === "adapter") {
        await this.installAdapter(specFor(id)!, target!);
        ok = true;
      } else {
        const result = await run(plan.command, { cwd: plan.cwd, timeoutMs: INSTALL_TIMEOUT_MS, onLine: (line) => this.log(id, "out", line) });
        if (result.timedOut) throw new Error("It did not finish within half an hour and was stopped.");
        if (/EBUSY|EPERM|being used by another process|resource busy/i.test(result.output) && result.code !== 0) throw new InUse("a file of it is in use");
        if (result.code !== 0) throw new Error(`It ended with code ${result.code}. ${lastLines(result.output)}`);
        ok = true;
      }
    } catch (err) {
      if (err instanceof InUse) {
        this.updating.delete(id);
        this.wait({ ...before, state: "waiting" }, err.message, rollback ? undefined : version);
        return false;
      }
      text = (err as Error).message;
    } finally {
      this.updating.delete(id);
    }
    const after = await this.refresh(TOOLS.find((t) => t.id === id)!);
    if (ok && !rollback && after.kind === "cli" && target && after.current && compareVersions(after.current, target) < 0 && id !== "cursor-cli") {
      ok = false;
      text = `It finished, but ${after.label} still reports ${after.current}.${after.installed.find((i) => i.active)?.note ? ` ${after.installed.find((i) => i.active)!.note}` : ""}`;
    }
    const memory = this.memory(id);
    if (ok && before.current && before.current !== after.current && !rollback) memory.previous = before.current;
    memory.last = { at: Date.now(), ok, text: ok ? `${rollback ? "Rolled back to" : before.installed.length ? "Updated to" : "Installed"} ${after.current ?? target ?? ""}.` : text };
    this.log(id, ok ? "ok" : "error", ok ? `${before.label}: ${memory.last.text}` : `${before.label} could not be ${rollback ? "rolled back" : "updated"}: ${text}`);
    const fresh = this.compose(TOOLS.find((t) => t.id === id)!, after.installed, { version: after.latest, error: after.latestError });
    this.tools.set(id, fresh);
    this.deps.alert(ok ? `${before.label} ${rollback ? "rolled back to" : "updated to"} ${after.current ?? target}` : `${before.label} could not be ${rollback ? "rolled back" : "updated"}`, ok ? (before.kind === "adapter" ? "New tasks use it; tasks already running keep the version they started with." : "The new version is used from the next start.") : text);
    this.saveSoon();
    this.onChange();
    // A new adapter may bring new models: ask it.
    if (ok && before.kind === "adapter") void this.probe(before.agent);
    return ok;
  }

  /** Installs an adapter version beside the others. A half-finished install never looks like a finished one. */
  private async installAdapter(spec: AdapterSpec, version: string): Promise<void> {
    const root = managedRoot(spec.name);
    const target = join(root, version);
    if (packageIn(target, spec.pkg)?.version === version) {
      this.log(spec.name, "info", `${version} is already installed.`);
      forgetAdapterChoice();
      return;
    }
    const npm = which("npm");
    if (!npm) throw new Error("Installing an adapter needs Node.js and npm, which were not found on PATH.");
    mkdirSync(root, { recursive: true });
    const lean = await this.leanPlan(spec, root);
    const partial = join(root, `${version}.partial-${Date.now()}`);
    mkdirSync(partial, { recursive: true });
    writeFileSync(join(partial, "package.json"), JSON.stringify({ private: true, description: `${spec.pkg} for Switchyard's workers` }, null, 2));
    try {
      const args = [npm, "install", `${spec.pkg}@${version}`, "--prefix", partial, "--no-audit", "--no-fund", this.before(spec.pkg, version), ...(lean ? ["--omit=optional"] : [])];
      const result = await run(args, { cwd: partial, timeoutMs: INSTALL_TIMEOUT_MS, onLine: (line) => this.log(spec.name, "out", line) });
      if (result.timedOut) throw new Error("npm did not finish within half an hour and was stopped.");
      // npm reports files it could not write as warnings and still ends with 0.
      if (/ENOSPC|no space left/i.test(result.output)) throw new Error("The disk is full; npm could not write every file. Free some space and try again.");
      if (/TAR_ENTRY_ERROR/.test(result.output)) throw new Error(`npm could not unpack every file. ${lastLines(result.output)}`);
      if (result.code !== 0) throw new Error(`npm ended with code ${result.code}. ${lastLines(result.output)}`);
      if (packageIn(partial, spec.pkg)?.version !== version) throw new Error(`npm finished, but ${spec.pkg} ${version} is not where it should be.`);
      if (lean) {
        const entry = packageIn(partial, spec.pkg)!.entry;
        writeFileSync(join(partial, LEAN_LAUNCHER), [
          "// Written by Switchyard. This copy was installed without its own Claude Code build, to save disk",
          "// space, and runs the Claude Code installed on this computer (the adapter's CLAUDE_CODE_EXECUTABLE).",
          `process.env.CLAUDE_CODE_EXECUTABLE ??= ${JSON.stringify(lean.cli)};`,
          // Relative, because the folder is renamed once the install is complete.
          `await import(${JSON.stringify(`./${relative(partial, entry).replace(/\\/g, "/")}`)});`,
          "",
        ].join("\n"));
        this.log(spec.name, "info", `Installed without its own Claude Code (only ${Math.round(lean.free / 1e6)} MB free on the disk); it uses ${lean.cli}.`);
      }
      for (let attempt = 0; ; attempt++) {
        try {
          renameSync(partial, target);
          break;
        } catch (err) {
          // A virus scanner may hold a freshly written file for a moment.
          if (attempt >= 8) throw err;
          await Bun.sleep(500 * (attempt + 1));
        }
      }
    } finally {
      if (existsSync(partial)) rmSync(partial, { recursive: true, force: true });
    }
    // Rollback marks are about older copies; a fresh install starts clean.
    this.setPrefs(spec.name, { broken: (readAdapterPrefs()[spec.name]?.broken ?? []).filter((key) => key !== `switchyard@${version}`) });
    forgetAdapterChoice();
    await this.prune(spec);
  }

  /**
   * The Claude adapter brings its own Claude Code build (over 300 MB unpacked). When the disk cannot
   * take that, it is installed without it and runs the Claude Code on this computer instead, which the
   * adapter supports (CLAUDE_CODE_EXECUTABLE, Claude Code 2.1.327 or newer). Otherwise, with too little
   * space, the install is refused before it starts rather than failing half way.
   */
  private async leanPlan(spec: AdapterSpec, root: string): Promise<{ cli: string; free: number } | undefined> {
    const free = freeBytes(root);
    if (free === undefined) return undefined;
    const needs = spec.agent === "claude" ? 1_000_000_000 : 500_000_000;
    if (free >= needs) return undefined;
    if (spec.agent === "claude" && free >= 150_000_000) {
      const cli = whichAll("claude").find((path) => path.toLowerCase().endsWith(".exe"));
      const version = cli ? await versionOf(cli) : undefined;
      if (cli && version && compareVersions(version, "2.1.327") >= 0) return { cli, free };
    }
    throw new Error(`Only ${Math.round(free / 1e6)} MB is free on the disk; ${spec.name} needs about ${Math.round(needs / 1e6)} MB. Free some space and try again.`);
  }

  /** Keeps the newest two Switchyard copies (and a pinned one); older ones go when no process runs from them. */
  private async prune(spec: AdapterSpec): Promise<void> {
    const root = managedRoot(spec.name);
    const pinned = readAdapterPrefs()[spec.name]?.pinned;
    const versions = readdirSafe(root).filter((name) => /^\d+(\.\d+)+(-[\w.-]+)?$/.test(name)).sort(newestFirst);
    const old = versions.slice(2).filter((version) => version !== pinned);
    const stale = readdirSafe(root).filter((name) => /\.partial-(\d+)$/.test(name) && Date.now() - Number(name.split("-").pop()) > 3_600_000);
    if (!old.length && !stale.length) return;
    const procs = await (this.deps.processes ?? listProcesses)();
    for (const name of [...old, ...stale]) {
      const dir = join(root, name);
      if (processesUnder(procs, [dir]).length) continue;
      try {
        rmSync(dir, { recursive: true, force: true });
        this.log(spec.name, "info", `Removed the old copy ${name}.`);
      } catch {
        // in use after all; the next update tries again
      }
    }
  }

  private setPrefs(name: string, change: Partial<AdapterPrefs>): void {
    const all = readAdapterPrefs();
    const next = { ...(all[name] ?? {}), ...change };
    for (const key of Object.keys(next) as (keyof AdapterPrefs)[]) if (next[key] === undefined) delete next[key];
    all[name] = next;
    mkdirSync(join(switchyardHome(), "adapters"), { recursive: true });
    writeJson(join(switchyardHome(), "adapters", "state.json"), all, { pretty: true });
    forgetAdapterChoice();
  }

  /** Goes back to the version before. An adapter switches at once (for new tasks); a CLI is reinstalled at that version. */
  async rollback(id: ToolId): Promise<ToolStatus> {
    if (!this.tools.size) await this.check();
    const tool = this.tools.get(id);
    if (!tool) throw new ToolchainError(`Unknown tool "${id}".`);
    const to = tool.rollbackTo;
    if (!to) throw new ToolchainError(`There is no earlier version of ${tool.label} to go back to.`);
    this.memory(id).skip = tool.current;
    if (tool.kind === "adapter") {
      const version = parseVersion(to)!;
      this.setPrefs(id, { pinned: to.includes("(Zed)") ? "zed" : version });
      this.log(id, "ok", `${tool.label}: new tasks use ${to} again. ${tool.current} is kept, and left out of automatic updates.`);
      const fresh = await this.refresh(TOOLS.find((t) => t.id === id)!);
      void this.probe(tool.agent);
      return fresh;
    }
    const reason = await this.blocker(tool, true);
    if (reason) throw new ToolchainError(`${tool.label} cannot be rolled back now: ${reason}.`);
    void this.enqueue(() => this.apply(id, to, true));
    return tool;
  }

  // ---- the automatic part ----

  private async cycle(): Promise<void> {
    try {
      await this.check(true);
      await this.automatic();
      if (!this.stored.modelsAt || Date.now() - this.stored.modelsAt > MODELS_EVERY_MS) await this.probe();
    } catch (err) {
      console.error(`[${new Date().toISOString()}] the toolchain check failed:`, err);
    }
  }

  private async automatic(): Promise<void> {
    const updates = this.deps.updates();
    const tools = [...this.tools.values()].filter((tool) => tool.id !== "cursor-cli" && !this.updating.has(tool.id));
    const procs = tools.some((tool) => tool.kind === "cli") ? await (this.deps.processes ?? listProcesses)() : [];
    const blockers: Record<string, string | undefined> = {};
    for (const tool of tools) blockers[tool.id] = await this.blocker(tool, false, procs);
    const skipped = Object.fromEntries(Object.entries(this.stored.tools).map(([id, memory]) => [id, memory.skip]));
    // A release nobody has had time to look at is not installed unattended: a bad publish to npm is
    // usually withdrawn within a day or two. Each tool's target is the newest release that has itself
    // been out for 48 hours, never the newest one however new. Update on the Versions page installs
    // the newest at once.
    const targets = automaticTargets(tools, (id) => {
      const pkg = TOOLS.find((tool) => tool.id === id)?.pkg;
      return pkg ? this.stored.latest[pkg]?.recent : undefined;
    });
    const settled = tools.filter((tool) => targets[tool.id]).map((tool) => ({ ...tool, latest: targets[tool.id], auto: updates.tools[tool.id] !== false }));
    const { apply, wait } = planAutomatic(settled, updates, blockers, skipped);
    for (const { id, reason } of wait) this.wait(this.tools.get(id)!, reason, targets[id]);
    for (const id of apply) void this.enqueue(() => this.apply(id, targets[id]));
  }

  private async retryWaiting(): Promise<void> {
    const waiting = [...this.tools.values()].filter((tool) => this.memory(tool.id).waiting);
    if (!waiting.length) return;
    const procs = await (this.deps.processes ?? listProcesses)();
    for (const waited of waiting) {
      // It may have been updated some other way meanwhile.
      const memory = this.memory(waited.id);
      // An automatic update waits to install its settled version, not whatever is newest by now.
      const target = memory.waitingFor;
      delete memory.waiting;
      delete memory.waitingFor;
      const tool = await this.refresh(TOOLS.find((t) => t.id === waited.id)!);
      if (tool.state !== "update-available" && tool.state !== "failed") continue;
      if (target && tool.current && compareVersions(tool.current, target) >= 0) continue;
      const reason = await this.blocker(tool, false, procs);
      if (reason) {
        this.wait(tool, reason, target);
        continue;
      }
      void this.enqueue(() => this.apply(tool.id, target));
    }
  }

  // ---- models ----

  /** Asks each agent's adapter (or one agent's) which models it offers. */
  probe(agent?: string): Promise<void> {
    const run = async () => {
      for (const entry of this.deps.agents()) {
        if ((agent && entry.id !== agent) || !entry.enabled || "error" in entry.launch) continue;
        const copy = currentAdapter(entry.id);
        const adapter = copy ? `${ADAPTERS[entry.id]!.name} ${copy.version} (${copy.source === "switchyard" ? "Switchyard's copy" : "Zed's copy"})` : [entry.launch.cmd, ...entry.launch.args].join(" ").slice(-120);
        try {
          const found = await probeModels(entry.launch);
          const fresh = this.catalog.record(entry.id, found, adapter);
          this.log(entry.id, "info", `${entry.label} offers ${found.models.length} ${found.models.length === 1 ? "model" : "models"}${found.models.length ? `: ${found.models.map((m) => m.name).join(", ")}` : ""}.`);
          for (const model of fresh) this.deps.alert(`New: ${model.name}`, `${entry.label} now offers ${model.name}. It can be picked for new tasks.`);
        } catch (err) {
          this.catalog.record(entry.id, { error: (err as Error).message }, adapter);
          this.log(entry.id, "error", `Could not ask ${entry.label} for its models: ${(err as Error).message}`);
        }
      }
      if (!agent) this.stored.modelsAt = Date.now();
      this.saveSoon();
    };
    // Probes run one after another; asking while one runs waits for it and then asks again.
    const next = (this.probing ?? Promise.resolve()).then(run, run).finally(() => {
      if (this.probing === next) this.probing = undefined;
      this.onChange();
    });
    this.probing = next;
    return next;
  }
}

export class ToolchainError extends Error {}
class InUse extends Error {}

/** Bytes free on the disk that holds `path`, when that can be read. */
function freeBytes(path: string): number | undefined {
  try {
    const stats = statfsSync(path);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return undefined;
  }
}

const lastLines = (output: string) => output.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(" | ").slice(0, 400);
