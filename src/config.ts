import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { writeText } from "./store";
import { compareVersions, currentAdapter, parseVersion } from "./adapters";
import { homedir } from "node:os";
import { join } from "node:path";

export const HOME = process.env.SWITCHYARD_HOME ?? join(homedir(), ".switchyard");
export const CONFIG_PATH = join(HOME, "config.toml");
export const DAEMON_INFO_PATH = join(HOME, "daemon.json");
export const DAEMON_LOG_PATH = join(HOME, "daemon.log");
export const TASK_DIR = join(HOME, "tasks");

export interface AgentConfig {
  enabled: boolean;
  label: string;
  description: string;
  /** Kinds of work this agent is the preferred pick for, in priority order. */
  kinds: string[];
  /** Kinds of work that must never be routed to this agent. */
  never: string[];
  /** Explicit launch command; when absent the agent is discovered automatically. */
  command?: string[];
  /** ACP session config options applied to every worker session (mode, model, effort...). */
  options: Record<string, string | boolean>;
  /** "allow" answers the worker's permission prompts automatically; "ask" parks them for the dashboard. */
  permissions: "allow" | "ask";
}

export interface Config {
  port: number;
  default_agent: string;
  /** How deep delegation may nest: 1 = workers cannot delegate further. */
  max_depth: number;
  max_concurrent: number;
  /** Minutes an idle worker process is kept alive for follow-up messages. */
  idle_minutes: number;
  /** How often the subscription limits are read again, in seconds. */
  usage_refresh_seconds: number;
  /**
   * Read the Claude, Codex and Cursor subscription limits with the sign-ins those tools store.
   * Off until the user turns it on: it sends their tokens to the vendors' own (undocumented) endpoints.
   */
  read_usage: boolean;
  /** A turn that runs longer than this is stopped. 0 = no limit. */
  turn_timeout_minutes: number;
  /** A working task with no activity for this long is reported as possibly stuck. 0 = never. */
  stuck_minutes: number;
  /** Hold a task until the limit resets when its agent has none left, instead of letting it fail. */
  wait_for_reset: boolean;
  /** Raise a notification when an agent started outside Switchyard finishes, or seems stuck. */
  notify_outside: boolean;
  /**
   * What an agent's hook does when it is about to edit a file another agent claimed or just edited:
   * "warn" tells it who and why and lets it go on; "ask" asks the user (Claude Code only); "block" refuses the edit.
   * Always filled in by loadConfig.
   */
  coordination_mode?: "warn" | "ask" | "block";
  /** Install a newer version by itself, when no task is running and the window is closed. */
  auto_update: boolean;
  /** Continue a task by itself once the limit that stopped it has reset. */
  auto_resume: boolean;
  /** Agent used for small helper jobs such as writing a commit message. */
  utility_agent: string;
  budget: BudgetConfig;
  remote: RemoteConfig;
  /** ntfy-compatible URL that receives a push when a task finishes or needs approval. Empty = off. */
  notify_url: string;
  /** Access token for the ntfy server, when it does not accept anonymous posts. */
  notify_token: string;
  agents: Record<string, AgentConfig>;
  /** Jarvis, the voice assistant (src/jarvis.ts). Always filled in by loadConfig. */
  voice?: VoiceConfig;
  /** Updates of the agent CLIs and adapters (src/toolchain.ts). Always filled in by loadConfig. */
  updates?: UpdatesConfig;
}

// ---- Jarvis (voice) settings ----
/** Jarvis: a speech service on this computer that listens for its name, and a brain that acts on what it hears. */
export interface VoiceConfig {
  enabled: boolean;
  /** The name it answers to; several may be given, separated by commas. "jarvis" also matches "Джарвис". */
  wake_word: string;
  /** Whisper model: large-v3-turbo, large-v3, medium or small. */
  model: string;
  /** Where the model runs: auto (the GPU when it works), cuda or cpu. */
  device: "auto" | "cuda" | "cpu";
  /** Input device: "default", its number, or part of its name. */
  mic: string;
  /** Languages it listens for; the first is used when it cannot tell. */
  languages: string[];
  /** Spoken replies: piper (offline), edge (online, better), windows, or off (shown only). */
  tts: "piper" | "edge" | "windows" | "off";
  /** Edge voices, used when tts = "edge". */
  voice_bg: string;
  voice_en: string;
  /** Claude model that answers and decides what to do. */
  brain_model: string;
  /** Seconds after a reply in which a follow-up needs no wake word. 0 = always say the name. */
  followup_seconds: number;
  /**
   * Ask "shall I?" before a spoken command starts a task or sends one a message. On unless turned
   * off here: whatever the microphone hears (a video, a call, someone else in the room) would
   * otherwise be enough to set an agent to work on this computer.
   */
  confirm_tasks: boolean;
}
// ---- end Jarvis (voice) settings ----

// ---- toolchain updates (src/toolchain.ts) ----
/** Keeping the agents' CLIs and ACP adapters current. */
export interface UpdatesConfig {
  /** Install updates by themselves, when nothing is using the tool. */
  auto: boolean;
  /** How often to look for newer versions, in hours. */
  check_hours: number;
  /** Per tool (claude-code, codex-cli, cursor-cli, claude-agent-acp, codex-acp): false keeps it out of automatic updates. */
  tools: Record<string, boolean>;
}

function readUpdates(raw: any): UpdatesConfig {
  const tools: Record<string, boolean> = {};
  if (raw?.tools && typeof raw.tools === "object") for (const [id, on] of Object.entries(raw.tools)) if (typeof on === "boolean") tools[id] = on;
  const hours = Number(raw?.check_hours);
  return { auto: raw?.auto !== false, check_hours: Number.isFinite(hours) && hours >= 1 ? Math.round(hours) : 6, tools };
}

function writeUpdates(updates: UpdatesConfig | undefined): string {
  const value = readUpdates(updates);
  const ids = Object.keys(value.tools).filter((id) => /^[a-z0-9_-]+$/.test(id));
  return `
[updates]
auto = ${value.auto}
check_hours = ${value.check_hours}
[updates.tools]
${ids.map((id) => `${id} = ${value.tools[id]}`).join("\n")}
`;
}
// ---- end toolchain updates ----

/** Budget mode keeps one agent's subscription limit for the work only it should do. */
export interface BudgetConfig {
  enabled: boolean;
  /** The agent whose limit is being saved. */
  protect: string;
  /** Kinds of work the protected agent still receives when routing automatically. */
  keep_kinds: string[];
  /** Effort the protected agent runs at while budget mode is on. Empty = unchanged. */
  effort: string;
}

/** A small page for a phone on the same private network: watch tasks, answer permission requests, stop a task. */
export interface RemoteConfig {
  enabled: boolean;
  port: number;
  /** Paired phones may ask for a picture of this computer's screen. */
  screen: boolean;
  /** Folders (with everything below them) a phone may start work in, besides the projects already known. */
  roots: string[];
  /** A phone that has not been used for this many days has to be paired again. */
  device_days: number;
}

const DEFAULT_TOML = `# Switchyard configuration. Restart the daemon after editing: switchyard stop
port = 47615
default_agent = "claude"
max_depth = 2
max_concurrent = 4
idle_minutes = 3
usage_refresh_seconds = 30
# Reads the Claude, Codex and Cursor limits with the sign-ins those tools store. Off until you turn it on.
read_usage = false
turn_timeout_minutes = 0
stuck_minutes = 15
wait_for_reset = true
notify_outside = true
# When an agent is about to edit a file another agent claimed or just edited: warn, ask or block.
coordination_mode = "warn"
auto_update = true
auto_resume = true
utility_agent = "codex"
notify_url = ""

[budget]
enabled = false
protect = "claude"
keep_kinds = ["review", "architecture", "planning"]
effort = "medium"

[remote]
enabled = false
port = 47617
screen = false
roots = []
device_days = 30

# Jarvis, the voice assistant. Install it in Settings > Voice before turning it on.
[voice]
enabled = false
wake_word = "jarvis"
model = "large-v3-turbo"
device = "auto"
mic = "default"
languages = ["bg", "en"]
tts = "piper"
voice_bg = "bg-BG-BorislavNeural"
voice_en = "en-GB-RyanNeural"
brain_model = "haiku"
followup_seconds = 6
# Ask "shall I?" before a spoken command starts a task or messages one.
confirm_tasks = true
# Keeps Claude Code, Codex, the Cursor agent and their ACP adapters current (the Versions page).
[updates]
auto = true
check_hours = 6

# kinds: work this agent is preferred for.   never: work it must not receive.
# options: ACP session options applied to its worker sessions.
# permissions: "allow" auto-approves the worker's prompts, "ask" parks them for you (in the app and on the phone).
# New installs ask: an agent edits files on its own but asks before running commands.

[agents.claude]
enabled = true
label = "Claude"
description = "Architecture, backend logic, refactors, debugging, code review, planning and docs. Cannot generate images."
kinds = ["architecture", "backend", "refactor", "debugging", "review", "planning", "docs", "general"]
never = ["image"]
permissions = "ask"
[agents.claude.options]
mode = "acceptEdits"
effort = "high"

[agents.codex]
enabled = true
label = "Codex"
description = "UI and frontend implementation, visual design polish, and image generation."
kinds = ["ui", "frontend", "design", "image"]
never = []
permissions = "ask"
[agents.codex.options]
reasoning_effort = "high"

[agents.cursor]
enabled = true
label = "Cursor"
description = "General coding agent. Used only when installed."
kinds = ["general"]
never = []
permissions = "ask"
[agents.cursor.options]
`;

export function ensureHome(): void {
  for (const dir of [HOME, TASK_DIR]) if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  if (!existsSync(CONFIG_PATH)) writeFileSync(CONFIG_PATH, DEFAULT_TOML);
}

/** Why the last loadConfig() fell back to defaults, if it did. Shown in the app. */
export let configError: string | undefined;

/**
 * Loads the config. A file that cannot be parsed never stops the daemon:
 * the built-in defaults are used and `configError` says why.
 */
export function loadConfig(): Config {
  ensureHome();
  const defaults = Bun.TOML.parse(DEFAULT_TOML) as unknown as Config;
  let user: Partial<Config> = {};
  configError = undefined;
  try {
    user = Bun.TOML.parse(readFileSync(CONFIG_PATH, "utf8")) as Partial<Config>;
  } catch (err) {
    configError = `config.toml could not be read (${(err as Error).message}). Built-in defaults are in use until it is fixed.`;
  }
  const agents: Record<string, AgentConfig> = {};
  const rawAgents = user.agents && typeof user.agents === "object" ? user.agents : defaults.agents;
  for (const [id, raw] of Object.entries(rawAgents)) {
    const base: AgentConfig = defaults.agents[id] ?? {
      enabled: true, label: id, description: "", kinds: [], never: [], options: {}, permissions: "ask",
    };
    const list = (value: unknown, fallback: string[]) => (Array.isArray(value) ? value.map(String) : fallback);
    agents[id] = {
      ...base,
      ...raw,
      kinds: list(raw?.kinds, base.kinds),
      never: list(raw?.never, base.never),
      options: raw?.options && typeof raw.options === "object" ? raw.options : base.options ?? {},
    };
  }
  const number = (value: unknown, fallback: number, min: number) => (typeof value === "number" && Number.isFinite(value) && value >= min ? Math.round(value) : fallback);
  return {
    port: number(user.port, defaults.port, 1024),
    default_agent: [user.default_agent, defaults.default_agent, Object.keys(agents)[0]].find((id): id is string => typeof id === "string" && id in agents) ?? defaults.default_agent,
    max_depth: number(user.max_depth, defaults.max_depth, 1),
    max_concurrent: number(user.max_concurrent, defaults.max_concurrent, 1),
    idle_minutes: number(user.idle_minutes, defaults.idle_minutes, 1),
    usage_refresh_seconds: number(user.usage_refresh_seconds, defaults.usage_refresh_seconds ?? 30, 15),
    read_usage: user.read_usage === true,
    turn_timeout_minutes: number(user.turn_timeout_minutes, 0, 0),
    stuck_minutes: number(user.stuck_minutes, 15, 0),
    wait_for_reset: typeof user.wait_for_reset === "boolean" ? user.wait_for_reset : defaults.wait_for_reset,
    notify_outside: typeof user.notify_outside === "boolean" ? user.notify_outside : true,
    coordination_mode: user.coordination_mode === "ask" || user.coordination_mode === "block" ? user.coordination_mode : "warn",
    auto_update: typeof user.auto_update === "boolean" ? user.auto_update : true,
    auto_resume: typeof user.auto_resume === "boolean" ? user.auto_resume : true,
    utility_agent: typeof user.utility_agent === "string" && user.utility_agent in agents ? user.utility_agent : defaults.utility_agent in agents ? defaults.utility_agent : Object.keys(agents)[0]!,
    notify_url: typeof user.notify_url === "string" && notifyAddressOk(user.notify_url) ? user.notify_url : "",
    notify_token: typeof user.notify_token === "string" ? user.notify_token : "",
    budget: {
      enabled: user.budget?.enabled === true,
      protect: typeof user.budget?.protect === "string" && user.budget.protect in agents ? user.budget.protect : defaults.budget.protect,
      keep_kinds: Array.isArray(user.budget?.keep_kinds) ? user.budget.keep_kinds.map(String) : defaults.budget.keep_kinds,
      effort: typeof user.budget?.effort === "string" ? user.budget.effort : defaults.budget.effort,
    },
    remote: {
      enabled: user.remote?.enabled === true,
      port: number(user.remote?.port, defaults.remote.port, 1024),
      screen: user.remote?.screen === true,
      roots: Array.isArray(user.remote?.roots) ? user.remote.roots.map(String).map((r) => r.trim()).filter(Boolean) : [],
      device_days: number(user.remote?.device_days, 30, 1),
    },
    agents,
    voice: voiceConfig(user.voice, defaults.voice!),
    updates: readUpdates((user as { updates?: unknown }).updates),
  };
}

// ---- Jarvis (voice) settings ----
const VOICE_MODELS = ["large-v3-turbo", "large-v3", "medium", "small"];
const VOICE_LANGUAGES = ["bg", "en"];

/** The voice settings with anything missing or unknown replaced by its default. */
export function voiceConfig(raw: Partial<VoiceConfig> | undefined, defaults: VoiceConfig): VoiceConfig {
  const text = (value: unknown, fallback: string) => (typeof value === "string" && value.trim() ? value.trim() : fallback);
  const one = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(value as T) ? (value as T) : fallback);
  const languages = Array.isArray(raw?.languages) ? raw.languages.map((l) => String(l).trim().toLowerCase()).filter((l) => VOICE_LANGUAGES.includes(l)) : [];
  const followup = Number(raw?.followup_seconds);
  return {
    enabled: raw?.enabled === true,
    wake_word: text(raw?.wake_word, defaults.wake_word).slice(0, 80),
    model: one(raw?.model, VOICE_MODELS, defaults.model),
    device: one(raw?.device, ["auto", "cuda", "cpu"] as const, defaults.device),
    mic: text(raw?.mic, defaults.mic).slice(0, 200),
    languages: languages.length ? [...new Set(languages)] : defaults.languages,
    tts: one(raw?.tts, ["piper", "edge", "windows", "off"] as const, defaults.tts),
    voice_bg: /^[\w-]+$/.test(String(raw?.voice_bg ?? "")) ? String(raw!.voice_bg) : defaults.voice_bg,
    voice_en: /^[\w-]+$/.test(String(raw?.voice_en ?? "")) ? String(raw!.voice_en) : defaults.voice_en,
    brain_model: /^[\w.\[\]-]+$/.test(String(raw?.brain_model ?? "")) ? String(raw!.brain_model) : defaults.brain_model,
    followup_seconds: Number.isFinite(followup) && followup >= 0 ? Math.min(60, Math.round(followup)) : defaults.followup_seconds,
    confirm_tasks: raw?.confirm_tasks !== false,
  };
}

function voiceToml(input: Partial<VoiceConfig> | undefined): string {
  const defaults = (Bun.TOML.parse(DEFAULT_TOML) as unknown as Config).voice!;
  const v = voiceConfig(input, defaults);
  const str = JSON.stringify;
  return `
[voice]
enabled = ${v.enabled}
wake_word = ${str(v.wake_word)}
model = ${str(v.model)}
device = ${str(v.device)}
mic = ${str(v.mic)}
languages = [${v.languages.map((l) => str(l)).join(", ")}]
tts = ${str(v.tts)}
voice_bg = ${str(v.voice_bg)}
voice_en = ${str(v.voice_en)}
brain_model = ${str(v.brain_model)}
followup_seconds = ${v.followup_seconds}
confirm_tasks = ${v.confirm_tasks}
`;
}
// ---- end Jarvis (voice) settings ----

/** Checks a config edited in the app and writes it back as TOML. Throws on invalid input. */
export function saveConfig(input: Config): Config {
  const ids = Object.keys(input.agents ?? {});
  if (!ids.length) throw new Error("The config needs at least one agent.");
  if (!ids.includes(input.default_agent)) throw new Error(`default_agent "${input.default_agent}" is not in the roster.`);
  const str = JSON.stringify;
  const list = (values: unknown) => `[${(Array.isArray(values) ? values : []).map((v) => str(String(v).trim().toLowerCase())).filter((v) => v !== '""').join(", ")}]`;
  const int = (value: unknown, min: number, name: string) => {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n) || n < min) throw new Error(`${name} must be a number of at least ${min}.`);
    return n;
  };

  const notifyUrl = String(input.notify_url ?? "").trim();
  if (notifyUrl && !notifyAddressOk(notifyUrl)) throw new Error("The notification address must start with https://. Plain http:// is taken only for a server on your own network or tailnet.");

  const notifyToken = String(input.notify_token ?? "").trim();
  if (/\s/.test(notifyToken)) throw new Error("The notification token must not contain spaces.");

  let toml = `# Switchyard configuration. Edited by the app; hand edits are kept on the next save except comments.
port = ${int(input.port, 1024, "port")}
default_agent = ${str(input.default_agent)}
max_depth = ${int(input.max_depth, 1, "max_depth")}
max_concurrent = ${int(input.max_concurrent, 1, "max_concurrent")}
idle_minutes = ${int(input.idle_minutes, 1, "idle_minutes")}
usage_refresh_seconds = ${int(input.usage_refresh_seconds ?? 30, 15, "usage_refresh_seconds")}
read_usage = ${input.read_usage === true}
turn_timeout_minutes = ${int(input.turn_timeout_minutes ?? 0, 0, "turn_timeout_minutes")}
stuck_minutes = ${int(input.stuck_minutes ?? 15, 0, "stuck_minutes")}
wait_for_reset = ${input.wait_for_reset !== false}
notify_outside = ${input.notify_outside !== false}
coordination_mode = ${str(input.coordination_mode === "ask" || input.coordination_mode === "block" ? input.coordination_mode : "warn")}
auto_update = ${input.auto_update !== false}
auto_resume = ${input.auto_resume !== false}
utility_agent = ${str(ids.includes(input.utility_agent) ? input.utility_agent : ids[0])}
notify_url = ${str(notifyUrl)}
notify_token = ${str(notifyToken)}

[budget]
enabled = ${input.budget?.enabled === true}
protect = ${str(ids.includes(input.budget?.protect) ? input.budget.protect : input.default_agent)}
keep_kinds = ${list(input.budget?.keep_kinds)}
effort = ${str(String(input.budget?.effort ?? ""))}

[remote]
enabled = ${input.remote?.enabled === true}
port = ${int(input.remote?.port ?? 47617, 1024, "remote.port")}
screen = ${input.remote?.screen === true}
roots = [${(Array.isArray(input.remote?.roots) ? input.remote.roots : []).map((root) => String(root).trim()).filter(Boolean).map((root) => str(root)).join(", ")}]
device_days = ${int(input.remote?.device_days ?? 30, 1, "remote.device_days")}
${voiceToml(input.voice)}
${writeUpdates(input.updates)}`;
  for (const id of ids) {
    if (!/^[a-z0-9_-]+$/.test(id)) throw new Error(`Agent id "${id}" may only contain lowercase letters, digits, - and _.`);
    const agent = input.agents[id]!;
    toml += `
[agents.${id}]
enabled = ${agent.enabled !== false}
label = ${str(agent.label || id)}
description = ${str(agent.description ?? "")}
kinds = ${list(agent.kinds)}
never = ${list(agent.never)}
permissions = ${str(agent.permissions === "allow" ? "allow" : "ask")}
${agent.command?.length ? `command = [${agent.command.map((part) => str(part)).join(", ")}]\n` : ""}[agents.${id}.options]
${Object.entries(agent.options ?? {}).map(([key, value]) => `${key} = ${typeof value === "boolean" ? value : str(String(value))}`).join("\n")}
`;
  }
  Bun.TOML.parse(toml); // never write a file we could not read back
  writeText(CONFIG_PATH, toml);
  return loadConfig();
}

export interface Launch {
  cmd: string;
  args: string[];
  /** Pass the arguments to the process exactly as written (needed for cmd.exe). */
  verbatim?: boolean;
}

/**
 * The subfolder with the highest version in its name (v_0.108.1_..., 1.2.3). Compared as numbers,
 * so 0.108 beats 0.99; folders without a version fall back to the most recently changed. A folder
 * that cannot be read (a half-finished install, no permission) is no install: it must not break the roster.
 */
export function newestSubdir(dir: string): string | undefined {
  try {
    if (!existsSync(dir)) return undefined;
    const time = (p: string) => {
      try {
        return statSync(p).mtimeMs;
      } catch {
        return -1;
      }
    };
    return readdirSync(dir)
      .map((name) => ({ name, path: join(dir, name), version: parseVersion(name) }))
      .filter((entry) => time(entry.path) >= 0 && statSync(entry.path).isDirectory())
      .sort((a, b) => (a.version && b.version ? compareVersions(b.version, a.version) : 0) || (a.version ? -1 : 0) || (b.version ? 1 : 0) || time(b.path) - time(a.path))[0]?.path;
  } catch {
    return undefined;
  }
}

/**
 * Where notifications may be sent. The request carries the topic and often a token, so it goes
 * over https; plain http only to a server on the user's own network or tailnet (a home ntfy).
 */
export function notifyAddressOk(address: string): boolean {
  let url: URL;
  try {
    url = new URL(address.trim());
  } catch {
    return false;
  }
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".ts.net") || host.endsWith(".local") || !host.includes(".")) return true;
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return false;
  const [a, b] = parts as [number, number];
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
}

/** Windows cannot exec .cmd shims directly; route them through cmd.exe. */
export function viaShell(cmd: string, args: string[]): Launch {
  if (!/\.(cmd|bat)$/i.test(cmd)) return { cmd, args };
  // cmd.exe expands %NAME% even inside quotes and a line break ends the command: nothing can
  // quote those away, so a command line that carries one is refused, not run.
  if ([cmd, ...args].some((part) => /[%\r\n]/.test(part))) throw new Error("A command that runs through cmd.exe cannot contain % or a line break.");
  // cmd.exe strips one pair of outer quotes, so the whole command line gets an extra pair
  // and is passed through untouched. Without this a path with a space cannot be launched.
  const quote = (part: string) => (/[\s"&|<>^()]/.test(part) ? `"${part.replace(/"/g, '""')}"` : part);
  return { cmd: "cmd.exe", args: ["/d", "/s", "/c", `""${cmd}" ${args.map(quote).join(" ")}"`], verbatim: true };
}

/**
 * Finds how to start an agent's ACP adapter. Prefers the copies Zed already
 * manages, so workers run the same versions and logins as the agent panel.
 */
export function resolveLaunch(id: string, agent: AgentConfig): Launch | { error: string } {
  if (agent.command?.length) {
    try {
      return viaShell(agent.command[0]!, agent.command.slice(1));
    } catch (err) {
      return { error: (err as Error).message };
    }
  }

  const registry = join(process.env.LOCALAPPDATA ?? "", "Zed", "external_agents", "registry");
  // ---- toolchain: the newest adapter copy, Zed's or Switchyard's own (src/adapters.ts) ----
  // Zed's copies stay the fallback; a copy Switchyard installed is used when it is newer, so new
  // models arrive without waiting for Zed. A worker that is running keeps the copy it started with.
  const copy = currentAdapter(id);
  if (copy) {
    const node = copy.needsNode ? Bun.which("node") : undefined;
    if (!copy.needsNode) return { cmd: copy.entry, args: [] };
    if (node) return { cmd: node, args: [copy.entry] };
  }
  // ---- end toolchain ----
  if (id === "claude") {
    // Never fetched with npx as a task starts: that would run in the task's project folder, where
    // the project's own .npmrc decides where the code comes from.
    return { error: "The Claude adapter was not found. Install it on the Versions page, or in Zed (Agent panel > External Agents > Install from Registry)." };
  }
  if (id === "codex") {
    return { error: "The Codex adapter was not found. Install it on the Versions page, or in Zed (Agent panel > External Agents > Install from Registry)." };
  }
  if (id === "cursor") {
    // Cursor's agent CLI speaks ACP itself (`cursor-agent acp`). It comes from Zed's registry or
    // from Cursor's own installer, which puts it in its own folder and on PATH, lately also as
    // `agent`. That name is too common to trust unless it is Cursor's.
    const dir = newestSubdir(join(registry, "cursor"));
    const shim = dir && [join(dir, "dist-package", "cursor-agent.cmd"), join(dir, "dist-package", "cursor-agent")].find((path) => existsSync(path));
    if (shim) return viaShell(shim, ["acp"]);
    const installed = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "cursor-agent") : "";
    const own = [installed && join(installed, "cursor-agent.cmd"), installed && join(installed, "agent.cmd"), join(homedir(), ".local", "bin", "cursor-agent")]
      .find((path) => path && existsSync(path));
    const agent = Bun.which("agent");
    const onPath = Bun.which("cursor-agent") ?? own ?? (agent && /cursor/i.test(agent) ? agent : null);
    if (onPath) return viaShell(onPath, ["acp"]);
    return { error: "Cursor's agent CLI (cursor-agent) was not found. Install Cursor in Zed (Agent panel > External Agents > Cursor) or install the Cursor CLI from cursor.com/cli and sign in with \"cursor-agent login\"; then it is found by itself. Until then tasks are not routed to Cursor." };
  }
  return { error: `no launch command configured for "${id}" (set agents.${id}.command in ${CONFIG_PATH})` };
}
