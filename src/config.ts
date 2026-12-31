import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { writeText } from "./store";
import { compareVersions, currentAdapter, parseVersion } from "./adapters";
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdirSync, whichSoon } from "./files";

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
  /** Set on an agent made from a custom model endpoint (`[custom_models.<id>]`): that endpoint's id. Never written under [agents]. */
  custom?: string;
}

/** What the app is sent in place of a saved notification token, and sends back to keep it. */
export const NOTIFY_TOKEN_STORED = "[stored]";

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
  /** Install a newer version without asking, when no task is running and the window is closed. Off (the default), the app asks first. */
  auto_update: boolean;
  /** Continue a task by itself once the limit that stopped it has reset. */
  auto_resume: boolean;
  /** Agent used for small helper jobs such as writing a commit message. */
  utility_agent: string;
  budget: BudgetConfig;
  remote: RemoteConfig;
  /** ntfy-compatible URL that receives a push when a task finishes or needs approval. Empty = off. */
  notify_url: string;
  /**
   * Access token for the ntfy server, when it does not accept anonymous posts. The app is sent
   * NOTIFY_TOKEN_STORED in its place, and sending that back keeps the saved one.
   */
  notify_token: string;
  /** In what the app is sent: whether a notification token is saved (its value never is). */
  notify_token_stored?: boolean;
  /** The ssh name of the user's homelab, if any (src/toolbox/system/homelab.ts). */
  homelab_host?: string;
  /** The Wi-Fi network on which the homelab is found without Tailscale; "" when not set. */
  homelab_wifi?: string;
  agents: Record<string, AgentConfig>;
  /** Jarvis, the voice assistant (src/jarvis.ts). Always filled in by loadConfig. */
  voice?: VoiceConfig;
  /** Updates of the agent CLIs and adapters (src/toolchain.ts). Always filled in by loadConfig. */
  updates?: UpdatesConfig;
  /** The memory bank (src/memoryagent.ts). Always filled in by loadConfig. */
  memory?: MemoryConfig;
  /** Model servers of the user's own (src/custom.ts), by id. Each enabled one is also in `agents`. Always filled in by loadConfig. */
  custom_models?: Record<string, CustomModelConfig>;
  /** Which desktop agents work on, and what their own one gets (src/toolbox/desktop/). Always filled in by loadConfig. */
  desktop?: DesktopConfig;
  /** What is worth a notification, where it is shown, and when it is not. Always filled in by loadConfig. */
  notifications?: NotificationsConfig;
  /** What a new task starts with, and how much is kept. Always filled in by loadConfig. */
  tasks?: TasksConfig;
  /** The reports of finished work (src/report.ts). Always filled in by loadConfig. */
  reports?: ReportsConfig;
}

// ---- notifications, tasks and reports ----
/** The things there are notifications about, as the settings group them (src/notify-rules.ts says which event is which). */
export const NOTIFY_TOPICS = ["approval", "finished", "failed", "plans", "limits", "stuck", "conflicts", "outside", "updates"] as const;
export type NotifyTopic = (typeof NOTIFY_TOPICS)[number];
export const NOTIFY_PLACES = ["both", "desktop", "phone", "off"] as const;
export type NotifyPlace = (typeof NOTIFY_PLACES)[number];

export interface NotificationsConfig {
  /** The two main switches: Windows notifications, and the phone (its app or ntfy). */
  desktop: boolean;
  phone: boolean;
  /** Where each kind is shown. */
  topics: Record<NotifyTopic, NotifyPlace>;
  /** Between these two times ("22:00", "08:00") nothing is shown; either one empty = always shown. */
  quiet_from: string;
  quiet_to: string;
  /** A request for permission is shown in the quiet hours too: an agent stands still until it is answered. */
  quiet_urgent: boolean;
  /**
   * Leaves out titles and what was done: only in what goes through ntfy (the default, since an ntfy
   * server reads every message), nowhere, on the phone (its app and ntfy), or everywhere.
   */
  hide_details: "show" | "ntfy" | "phone" | "all";
  /** How full a limit is, in percent, when it is told about, and told about again. The bars change colour at the same marks. */
  warn_percent: number;
  alarm_percent: number;
}

export interface TasksConfig {
  /** Whether a new task works in an isolated copy: as the last one did, always, or never unless switched on. */
  isolate: "last" | "on" | "off";
  /** A new task starts with the review loop on. */
  review: boolean;
  /** How many rounds of fixes a review loop may take. */
  rounds: number;
  /** A new task photographs the project's page before and after. */
  capture: boolean;
  /** How often a task is continued by itself after its limit has reset. */
  auto_resumes: number;
  /** This much of an agent's limit is left alone, in percent: work goes elsewhere, or waits, once only that is left. */
  reserve_percent: number;
  /** Finished tasks kept on disk. The oldest beyond it are removed when the service starts. */
  history: number;
}

export interface ReportsConfig {
  /** A report is made by itself when a task ends. */
  auto: boolean;
  /** And when a session started outside Switchyard ends a turn that changed something. */
  sessions: boolean;
  /** Switchyard takes screenshots of a visible result when the agent took none. */
  screenshots: boolean;
  /** An agent writes the summary; off, it is put together from the facts, which costs nothing. */
  written: boolean;
  /** Reports kept on disk. */
  keep: number;
}

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(value as T) ? (value as T) : fallback);
const within = (value: unknown, low: number, high: number, fallback: number): number => (typeof value === "number" && Number.isFinite(value) ? Math.max(low, Math.min(high, Math.round(value))) : fallback);
const clockTime = (value: unknown): string => (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(value ?? "")) ? String(value) : "");

export function readNotifications(raw: any): NotificationsConfig {
  const warn = within(raw?.warn_percent, 10, 99, 80);
  return {
    desktop: raw?.desktop !== false,
    phone: raw?.phone !== false,
    topics: Object.fromEntries(NOTIFY_TOPICS.map((topic) => [topic, oneOf(raw?.topics?.[topic], NOTIFY_PLACES, "both")])) as NotificationsConfig["topics"],
    quiet_from: clockTime(raw?.quiet_from),
    quiet_to: clockTime(raw?.quiet_to),
    quiet_urgent: raw?.quiet_urgent !== false,
    // "off" is what showing everything was called before ntfy was told less by default; it now means the default too.
    hide_details: oneOf(raw?.hide_details, ["show", "ntfy", "phone", "all"] as const, "ntfy"),
    warn_percent: warn,
    // The second mark is never below the first.
    alarm_percent: Math.max(warn, within(raw?.alarm_percent, 10, 100, 95)),
  };
}

export function readTasks(raw: any): TasksConfig {
  return {
    isolate: oneOf(raw?.isolate, ["last", "on", "off"] as const, "last"),
    review: raw?.review === true,
    rounds: within(raw?.rounds, 1, 5, 2),
    capture: raw?.capture === true,
    auto_resumes: within(raw?.auto_resumes, 0, 20, 3),
    reserve_percent: within(raw?.reserve_percent, 0, 50, 0),
    history: within(raw?.history, 60, 5000, 300),
  };
}

export function readReports(raw: any): ReportsConfig {
  return { auto: raw?.auto !== false, sessions: raw?.sessions !== false, screenshots: raw?.screenshots !== false, written: raw?.written !== false, keep: within(raw?.keep, 20, 5000, 400) };
}

/** A table of plain values as TOML. Only for what the functions above returned. */
const table = (name: string, values: object): string => `[${name}]\n${Object.entries(values).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join("\n")}\n`;

function writeWorkSettings(input: Pick<Config, "notifications" | "tasks" | "reports">): string {
  const { topics, ...notifications } = readNotifications(input.notifications);
  return `\n${table("notifications", notifications)}${table("notifications.topics", topics)}${table("tasks", readTasks(input.tasks))}${table("reports", readReports(input.reports))}`;
}
// ---- end notifications, tasks and reports ----

// ---- agents' desktops (src/toolbox/desktop/) ----
export interface DesktopConfig {
  /** Where an agent's desktop tools work unless it or the user chooses: the user's desktop, or a sandbox of its own. */
  mode: "shared" | "own";
  /** The same for one agent ("codex" = "own"), before `mode`. */
  agents: Record<string, "shared" | "own">;
  /** Memory of an agent's own desktop, in MB. Windows gives it at least 2048. */
  memory_mb: number;
  /** Give it the graphics card. Faster drawing, and a wider way out of the sandbox. */
  vgpu: boolean;
}

export function readDesktop(raw: any): DesktopConfig {
  const agents: DesktopConfig["agents"] = {};
  if (raw?.agents && typeof raw.agents === "object") for (const [id, mode] of Object.entries(raw.agents)) if (/^[a-z0-9_-]+$/.test(id) && (mode === "own" || mode === "shared")) agents[id] = mode;
  const memory = Number(raw?.memory_mb);
  return { mode: raw?.mode === "own" ? "own" : "shared", agents, memory_mb: Number.isFinite(memory) && memory >= 2048 ? Math.min(65_536, Math.round(memory)) : 4096, vgpu: raw?.vgpu === true };
}

function writeDesktop(desktop: DesktopConfig | undefined): string {
  const value = readDesktop(desktop);
  return `
[desktop]
mode = "${value.mode}"
memory_mb = ${value.memory_mb}
vgpu = ${value.vgpu}
[desktop.agents]
${Object.entries(value.agents).map(([id, mode]) => `${id} = "${mode}"`).join("\n")}
`;
}
// ---- end agents' desktops ----

// ---- Jarvis (voice) settings ----
/** How she talks: warm (friendly, a little personal), brief (the answer and nothing else), playful or formal. */
export const VOICE_STYLES = ["warm", "brief", "playful", "formal"] as const;
export type VoiceStyle = (typeof VOICE_STYLES)[number];
/** The programs that can speak. "off" belongs to `tts` alone: it silences every language. */
export const VOICE_ENGINES = ["piper", "edge", "windows"] as const;
export type VoiceEngine = (typeof VOICE_ENGINES)[number];
/** The name the assistant had before 0.17; settings that still hold it are moved to the new one. */
export const OLD_VOICE_NAME = "jarvis";

/**
 * The voice assistant (Catalina unless renamed): a speech service on this computer that listens
 * for her name, and a brain that acts on what it hears. The code calls her Jarvis, her first name.
 */
export interface VoiceConfig {
  enabled: boolean;
  /** What she is called in everything the user reads and hears. Letters, digits, spaces, "-" and "'" only. */
  name: string;
  /** What she calls the user ("" = nothing). Same characters as the name. */
  call_me?: string;
  /** How she talks. */
  style: VoiceStyle;
  /** Opens the first exchange of a day with a greeting and what is waiting. */
  greet?: boolean;
  /** The words she answers to; several may be given, separated by commas. "catalina" also matches "Каталина". */
  wake_word: string;
  /** What turns speech into text: govorbg (made for Bulgarian), or a Whisper model: large-v3-turbo, large-v3, medium or small. */
  model: string;
  /** Where the model runs: auto (the GPU when it works), cuda or cpu. */
  device: "auto" | "cuda" | "cpu";
  /** Input device: "default", its number, or part of its name. */
  mic: string;
  /** Languages it listens for; the first is used when it cannot tell. */
  languages: string[];
  /** The language she always answers in; "" = the one she was spoken to in. */
  answer_in?: "" | "bg" | "en";
  /** Answers with more to them than a sentence or two are shown on her display, a window of its own. */
  display?: boolean;
  /** Spoken replies: piper (offline), edge (online, better), windows, or off (shown only). */
  tts: "piper" | "edge" | "windows" | "off";
  /** The engine for one language, when it differs from `tts`; "" = the same. Ignored when tts = "off". */
  tts_bg?: "" | VoiceEngine;
  tts_en?: "" | VoiceEngine;
  /** Edge voices, used where the engine is "edge". What she says in that language goes to Microsoft to be spoken. */
  voice_bg: string;
  voice_en: string;
  /** The voices used where the engine is "piper": Piper's own, or one of voice/packs.json. They run on this computer. */
  piper_bg: string;
  piper_en: string;
  /** How fast she speaks, in percent of the voice's own speed: -50 to 100, 0 = as the voice is. */
  rate: number;
  /** How high she speaks, in Hz above or below the voice's own: -50 to 50. Edge voices only. */
  pitch: number;
  /** How loud she speaks, in percent: 0 to 100. */
  volume: number;
  /** Claude model that answers and decides what to do. */
  brain_model: string;
  /** A custom model ("<endpoint id>" or "<endpoint id>/<model>") to use as the brain instead. "" = Claude. */
  brain_custom?: string;
  /** When that custom model does not answer, Claude answers in its place (and is sent what the custom model would have been). Left out = no. */
  brain_fallback?: boolean;
  /** Seconds after a reply in which a follow-up needs no wake word. 0 = always say the name. */
  followup_seconds: number;
  /** "Stop" or "спри" said while Jarvis speaks ends it. Left out = yes. */
  interrupt?: boolean;
  /** A short sound when it heard its name and waits for a command, and when it stops listening. Left out = yes. */
  chimes?: boolean;
  /** "Remember that …" keeps a fact (src/jarvis-memory.ts), and the facts that fit go to the brain with each command. */
  memory?: boolean;
  /** "Remind me at 7 to …" is said at that time (src/jarvis-reminders.ts). */
  reminders?: boolean;
  /** Says it when a task finishes, fails or needs approval. */
  announce?: boolean;
  /** A spoken yes counts only in the owner's voice (voice/speaker_id.py); otherwise the Yes on the screen is needed. */
  owner_check?: boolean;
  /**
   * "Allow it" and "deny it" answer an agent's permission request by voice, after a yes to the
   * question that names what is asked. Off unless turned on: an allowed request lets an agent run
   * what it asked to run, and a microphone hears more than its owner.
   */
  approve?: boolean;
  /** Between these two times ("22:00", "08:00") nothing is announced; both empty = always. Reminders keep to the time they were given. */
  quiet_from?: string;
  quiet_to?: string;
  /**
   * Ask "shall I?" before a spoken command starts a task or sends one a message. On unless turned
   * off here: whatever the microphone hears (a video, a call, someone else in the room) would
   * otherwise be enough to set an agent to work on this computer.
   */
  confirm_tasks: boolean;
}
// ---- end Jarvis (voice) settings ----

// ---- memory bank (src/memory.ts, src/memoryagent.ts) ----
/** What agents are told of the memory, and what is written to it without their asking. */
export interface MemoryConfig {
  enabled: boolean;
  /** Most characters of notes in a task's brief. */
  brief_chars: number;
  /** Ask a task that did real work and saved nothing what is worth keeping, before it ends. */
  wrap_up: boolean;
  /** Tell sessions started outside Switchyard too, through the hooks. */
  outside: boolean;
  /** Keep a journal per project: one line for each task that ends. */
  journal: boolean;
}

export function readMemory(raw: any): MemoryConfig {
  const chars = Number(raw?.brief_chars);
  return {
    enabled: raw?.enabled !== false,
    brief_chars: Number.isFinite(chars) && chars > 0 ? Math.min(Math.max(Math.round(chars), 1000), 30_000) : 6000,
    wrap_up: raw?.wrap_up !== false, outside: raw?.outside !== false, journal: raw?.journal !== false,
  };
}

function writeMemory(memory: MemoryConfig | undefined): string {
  const value = readMemory(memory);
  return `
[memory]
enabled = ${value.enabled}
brief_chars = ${value.brief_chars}
wrap_up = ${value.wrap_up}
outside = ${value.outside}
journal = ${value.journal}
`;
}
// ---- end memory bank ----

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

/**
 * Whether Switchyard keeps Claude Code up to date itself (automatic updates on, Claude Code not left
 * out of them). Then the Claude Code it starts is told not to update itself: its own updater takes
 * the newest release at once, past the wait Switchyard's updates keep (src/toolchain.ts).
 */
export function managesClaudeUpdates(updates: UpdatesConfig | undefined): boolean {
  const value = readUpdates(updates);
  return value.auto && value.tools["claude-code"] !== false;
}

/**
 * What every Claude Code that Switchyard starts is told about updating itself: where Switchyard
 * keeps it current, not to (its updater would install a release out for an hour, past the wait in
 * src/toolchain.ts). Tasks, helper jobs, custom models and Catalina's brain all start it with this.
 */
export function claudeUpdateEnv(updates: UpdatesConfig | undefined): Record<string, string> {
  return managesClaudeUpdates(updates) ? { DISABLE_AUTOUPDATER: "1" } : {};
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

// ---- custom models (src/custom.ts) ----
/**
 * A model server of the user's own (Ollama, LM Studio, llama.cpp, vLLM, on this computer or another
 * one). Its tasks run through an existing agent (Claude Code or Codex) pointed at the server. The
 * API key is not kept here but in model-keys.json beside this file.
 */
export interface CustomModelConfig {
  enabled: boolean;
  label: string;
  description: string;
  /** The API the server speaks: "openai" (/v1/chat/completions), "anthropic" (/v1/messages) or "ollama" (Ollama, which speaks both). */
  api: "openai" | "anthropic" | "ollama";
  /** Where the server listens, as given (http://localhost:11434, http://home:1234/v1). */
  base_url: string;
  /** The model a task uses unless another is chosen. */
  model: string;
  /** The models offered for tasks, the default among them. */
  models: string[];
  /** Tokens the model can take in; 0 when unknown. Tells the agent when to compact its conversation. */
  context_window: number;
  /** Which agent runs its tasks: "auto" picks by the API, or "claude" (Claude Code) or "codex". */
  harness: "auto" | "claude" | "codex";
  kinds: string[];
  never: string[];
  permissions: "allow" | "ask";
  options: Record<string, string | boolean>;
}

export const CUSTOM_APIS = ["openai", "anthropic", "ollama"] as const;
/** Names a custom model may not take: the agents' own, and words the routing gives a meaning. */
export const RESERVED_IDS = ["claude", "codex", "cursor", "auto", "you", "schedule", "all"];

/** The custom models with anything missing or unknown replaced by a default; entries that cannot work are left out. */
export function readCustomModels(raw: unknown): Record<string, CustomModelConfig> {
  const out: Record<string, CustomModelConfig> = {};
  if (!raw || typeof raw !== "object") return out;
  const strings = (value: unknown, lower: boolean) => (Array.isArray(value) ? [...new Set(value.map((v) => String(v).trim()).map((v) => (lower ? v.toLowerCase() : v)).filter(Boolean))] : []);
  for (const [id, entry] of Object.entries(raw as Record<string, any>)) {
    if (!/^[a-z0-9_-]+$/.test(id) || RESERVED_IDS.includes(id) || !entry || typeof entry !== "object") continue;
    const base = String(entry.base_url ?? "").trim().replace(/\/+$/, "");
    if (!/^https?:\/\/[^\s/]+/.test(base)) continue;
    const model = String(entry.model ?? "").trim();
    const models = strings(entry.models, false);
    if (model && !models.includes(model)) models.unshift(model);
    const window = Number(entry.context_window);
    out[id] = {
      enabled: entry.enabled !== false,
      label: String(entry.label ?? "").trim().slice(0, 60) || id,
      description: String(entry.description ?? "").trim().slice(0, 400),
      api: CUSTOM_APIS.includes(entry.api) ? entry.api : "openai",
      base_url: base,
      model: model || models[0] || "",
      models,
      context_window: Number.isFinite(window) && window > 0 ? Math.round(window) : 0,
      harness: entry.harness === "claude" || entry.harness === "codex" ? entry.harness : "auto",
      kinds: strings(entry.kinds, true),
      never: strings(entry.never, true),
      permissions: entry.permissions === "allow" ? "allow" : "ask",
      options: entry.options && typeof entry.options === "object" ? entry.options : {},
    };
  }
  return out;
}

/** Which agent runs a custom model's tasks: Claude Code for a server with Anthropic's API, Codex for one with OpenAI's. */
export function harnessOf(model: Pick<CustomModelConfig, "api" | "harness">): "claude" | "codex" {
  if (model.harness !== "auto") return model.harness;
  return model.api === "openai" ? "codex" : "claude";
}

/** The roster entry a custom model appears as, so routing, the task dialogs and delegation treat it like any agent. */
export function customAgent(id: string, model: CustomModelConfig): AgentConfig {
  let host = model.base_url;
  try {
    host = new URL(model.base_url).host;
  } catch {
    // shown as given
  }
  const harness = harnessOf(model) === "claude" ? "Claude Code" : "Codex";
  return {
    enabled: model.enabled,
    label: model.label,
    description: model.description || `${model.model || "A model"} on your own server (${host}), run through ${harness}. Does not use your Claude or Codex plan.`,
    kinds: [...model.kinds],
    never: [...model.never],
    // Claude Code asks before every edit unless told otherwise; Switchyard's own Claude agent is set the same way.
    options: { ...(harnessOf(model) === "claude" ? { mode: "acceptEdits" } : {}), ...model.options },
    permissions: model.permissions,
    custom: id,
  };
}

/** The config with each custom model also in the roster. Running it again changes nothing. */
export function withCustomModels(config: Config): Config {
  const agents: Record<string, AgentConfig> = {};
  for (const [id, agent] of Object.entries(config.agents)) if (!agent.custom) agents[id] = agent;
  for (const [id, model] of Object.entries(config.custom_models ?? {})) {
    // A name the roster already uses stays the roster's.
    if (!(id in agents)) agents[id] = customAgent(id, model);
  }
  return { ...config, agents };
}

function customModelsToml(models: Record<string, CustomModelConfig> | undefined, agents: Record<string, AgentConfig>): string {
  const str = JSON.stringify;
  let toml = "";
  for (const [id, raw] of Object.entries(readCustomModels(models ?? {}))) {
    // The Agents settings edit a custom model's roster entry like any other; what was changed there is kept.
    const agent = agents[id]?.custom === id ? agents[id] : undefined;
    const model = agent ? { ...raw, enabled: agent.enabled, kinds: agent.kinds, never: agent.never, permissions: agent.permissions, options: agent.options ?? {} } : raw;
    const list = (values: string[]) => `[${values.map((v) => str(v)).join(", ")}]`;
    toml += `
[custom_models.${id}]
enabled = ${model.enabled !== false}
label = ${str(model.label)}
description = ${str(model.description)}
api = ${str(model.api)}
base_url = ${str(model.base_url)}
model = ${str(model.model)}
models = ${list(model.models)}
context_window = ${model.context_window}
harness = ${str(model.harness)}
kinds = ${list(model.kinds.map((k) => String(k).trim().toLowerCase()).filter(Boolean))}
never = ${list(model.never.map((k) => String(k).trim().toLowerCase()).filter(Boolean))}
permissions = ${str(model.permissions === "allow" ? "allow" : "ask")}
[custom_models.${id}.options]
${Object.entries(model.options ?? {}).filter(([key]) => /^[\w-]+$/.test(key)).map(([key, value]) => `${key} = ${typeof value === "boolean" ? value : str(String(value))}`).join("\n")}
`;
  }
  return toml;
}
// ---- end custom models ----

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
  /**
   * A paired phone may change the settings listed in src/settings.ts. It can never change what
   * guards this computer (pairing, folders, addresses, keys, programs), and what gives agents more
   * freedom it can only take back. Left out = yes.
   */
  settings?: boolean;
}

export const DEFAULT_TOML = `# Switchyard configuration. Restart the daemon after editing: switchyard stop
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
# Install a newer Switchyard without asking. Off, the app asks first when one is ready.
auto_update = false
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
settings = true

# Catalina, the voice assistant. Install her in Settings > Catalina before turning her on.
[voice]
enabled = false
name = "Catalina"
call_me = ""
# How she talks: "warm", "brief", "playful" or "formal".
style = "warm"
greet = false
wake_word = "catalina"
model = "large-v3-turbo"
device = "auto"
mic = "default"
languages = ["bg", "en"]
# The language she always answers in, "bg" or "en"; "" is the one she was spoken to in.
answer_in = ""
# Answers with more to them than a sentence or two are shown on her display, a window of its own.
display = true
# The engine that speaks: "piper" (on this computer), "edge" (online), "windows" or "off".
# tts_bg and tts_en choose another engine for one language. The women's voices for Bulgarian that run on
# this computer are downloaded in Settings; until one is, Bulgarian uses Edge: what she says in Bulgarian
# is sent to Microsoft to be spoken. tts_bg = "" keeps it here.
tts = "piper"
tts_bg = "edge"
tts_en = ""
voice_bg = "bg-BG-KalinaNeural"
voice_en = "en-US-AvaNeural"
piper_bg = "bg_BG-dimitar-medium"
piper_en = "en_US-amy-medium"
rate = 0
pitch = 0
volume = 100
brain_model = "haiku"
followup_seconds = 6
interrupt = true
chimes = true
memory = false
reminders = false
announce = false
owner_check = false
# "Allow it" and "deny it" answer an agent's permission request by voice, after a yes.
approve = false
quiet_from = "22:00"
quiet_to = "08:00"
# Ask "shall I?" before a spoken command starts a task or messages one.
confirm_tasks = true
# Which desktop agents work on: "shared" (yours, beside you) or "own" (a Windows Sandbox of their own).
# For one kind of agent, under [desktop.agents]: codex = "own"
[desktop]
mode = "shared"
memory_mb = 4096
vgpu = false
# Keeps Claude Code, Codex, the Cursor agent and their ACP adapters current (the Versions page).
[updates]
auto = true
check_hours = 6

# The memory bank: notes agents keep for the agents after them (~/.switchyard/memory, the Memory page).
[memory]
enabled = true
brief_chars = 6000
wrap_up = true
outside = true
journal = true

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
  let user: Partial<Config> = {};
  configError = undefined;
  try {
    user = Bun.TOML.parse(readFileSync(CONFIG_PATH, "utf8")) as Partial<Config>;
  } catch (err) {
    configError = `config.toml could not be read (${(err as Error).message}). Built-in defaults are in use until it is fixed.`;
  }
  return readConfig(user);
}

/** The settings a new installation starts with. */
export const defaultConfig = (): Config => readConfig(Bun.TOML.parse(DEFAULT_TOML) as unknown as Partial<Config>);

/** What a config file says, with anything missing or wrong replaced by its default. */
function readConfig(user: Partial<Config>): Config {
  const defaults = Bun.TOML.parse(DEFAULT_TOML) as unknown as Config;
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
    delete agents[id]!.custom; // only custom_models makes one
  }
  // custom models: each one joins the roster under its own id
  const customModels = readCustomModels((user as { custom_models?: unknown }).custom_models);
  for (const [id, model] of Object.entries(customModels)) if (!(id in agents)) agents[id] = customAgent(id, model);
  const number =(value: unknown, fallback: number, min: number) => (typeof value === "number" && Number.isFinite(value) && value >= min ? Math.round(value) : fallback);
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
    auto_update: user.auto_update === true,
    auto_resume: typeof user.auto_resume === "boolean" ? user.auto_resume : true,
    utility_agent: typeof user.utility_agent === "string" && user.utility_agent in agents ? user.utility_agent : defaults.utility_agent in agents ? defaults.utility_agent : Object.keys(agents)[0]!,
    notify_url: typeof user.notify_url === "string" && notifyAddressOk(user.notify_url) ? user.notify_url : "",
    notify_token: typeof user.notify_token === "string" ? user.notify_token : "",
    homelab_host: typeof user.homelab_host === "string" && homelabHostOk(user.homelab_host.trim()) ? user.homelab_host.trim() : "home",
    homelab_wifi: typeof user.homelab_wifi === "string" ? user.homelab_wifi.trim().slice(0, 64) : "",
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
      settings: user.remote?.settings !== false,
    },
    agents,
    voice: voiceConfig(user.voice, defaults.voice!),
    updates: readUpdates((user as { updates?: unknown }).updates),
    desktop: readDesktop((user as { desktop?: unknown }).desktop),
    notifications: readNotifications((user as { notifications?: unknown }).notifications),
    tasks: readTasks((user as { tasks?: unknown }).tasks),
    reports: readReports((user as { reports?: unknown }).reports),
    memory: readMemory((user as { memory?: unknown }).memory),
    custom_models: customModels,
  };
}

// ---- Jarvis (voice) settings ----
const VOICE_MODELS = ["large-v3-turbo", "large-v3", "medium", "small", "govorbg"];
const VOICE_LANGUAGES = ["bg", "en"];

/** The voice settings with anything missing or unknown replaced by its default. */
export function voiceConfig(raw: Partial<VoiceConfig> | undefined, defaults: VoiceConfig): VoiceConfig {
  const text = (value: unknown, fallback: string) => (typeof value === "string" && value.trim() ? value.trim() : fallback);
  const one = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(value as T) ? (value as T) : fallback);
  const languages = Array.isArray(raw?.languages) ? raw.languages.map((l) => String(l).trim().toLowerCase()).filter((l) => VOICE_LANGUAGES.includes(l)) : [];
  const followup = Number(raw?.followup_seconds);
  const clock = (value: unknown, fallback: string) => (value === "" || /^([01]\d|2[0-3]):[0-5]\d$/.test(String(value ?? "x")) ? String(value) : fallback);
  const between = (value: unknown, low: number, high: number, fallback: number) => (typeof value === "number" && Number.isFinite(value) ? Math.max(low, Math.min(high, Math.round(value))) : fallback);
  // A name is spoken, shown, and put into the brain's instructions: letters, digits, spaces, "-" and "'" and nothing else.
  const named = (value: unknown, fallback: string) => {
    const clean = typeof value === "string" ? value.replace(/[^\p{L}\p{N} '-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 40) : "";
    return clean || fallback;
  };
  const engine = (value: unknown, fallback: "" | VoiceEngine): "" | VoiceEngine => (value === "" || VOICE_ENGINES.includes(value as VoiceEngine) ? (value as "" | VoiceEngine) : fallback);
  const voice = (value: unknown, fallback: string) => (/^[\w-]{1,80}$/.test(String(value ?? "")) ? String(value) : fallback);
  // Settings written before she had a name of her own still say "jarvis" and hold the two men's
  // voices that were the defaults then. Those are moved to hers once; a choice made since is kept.
  const old = raw !== undefined && typeof raw.name !== "string";
  const moved = (value: unknown, was: string) => (old && value === was ? undefined : value);
  return {
    enabled: raw?.enabled === true,
    name: named(raw?.name, defaults.name),
    call_me: named(raw?.call_me, ""),
    style: one(raw?.style, VOICE_STYLES, defaults.style),
    greet: raw?.greet === true,
    wake_word: text(moved(raw?.wake_word, OLD_VOICE_NAME), defaults.wake_word).slice(0, 80),
    model: one(raw?.model, VOICE_MODELS, defaults.model),
    device: one(raw?.device, ["auto", "cuda", "cpu"] as const, defaults.device),
    mic: text(raw?.mic, defaults.mic).slice(0, 200),
    languages: languages.length ? [...new Set(languages)] : defaults.languages,
    answer_in: one(raw?.answer_in, ["", "bg", "en"] as const, ""),
    display: raw?.display !== false,
    tts: one(raw?.tts, ["piper", "edge", "windows", "off"] as const, defaults.tts),
    tts_bg: engine(raw?.tts_bg, defaults.tts_bg ?? ""),
    tts_en: engine(raw?.tts_en, defaults.tts_en ?? ""),
    voice_bg: voice(moved(raw?.voice_bg, "bg-BG-BorislavNeural"), defaults.voice_bg),
    voice_en: voice(moved(raw?.voice_en, "en-GB-RyanNeural"), defaults.voice_en),
    piper_bg: voice(raw?.piper_bg, defaults.piper_bg),
    piper_en: voice(raw?.piper_en, defaults.piper_en),
    rate: between(raw?.rate, -50, 100, defaults.rate),
    pitch: between(raw?.pitch, -50, 50, defaults.pitch),
    volume: between(raw?.volume, 0, 100, defaults.volume),
    brain_model: /^[\w.\[\]-]+$/.test(String(raw?.brain_model ?? "")) ? String(raw!.brain_model) : defaults.brain_model,
    // A model's name may hold ":" and "/" (qwen3-coder:30b, org/model), but nothing that needs quoting.
    brain_custom: /^[a-z0-9_-]+(\/[\w.:\/@+-]+)?$/.test(String(raw?.brain_custom ?? "")) ? String(raw!.brain_custom) : "",
    brain_fallback: raw?.brain_fallback === true,
    followup_seconds: Number.isFinite(followup) && followup >= 0 ? Math.min(60, Math.round(followup)) : defaults.followup_seconds,
    interrupt: raw?.interrupt !== false,
    chimes: raw?.chimes !== false,
    memory: raw?.memory === true,
    reminders: raw?.reminders === true,
    announce: raw?.announce === true,
    owner_check: raw?.owner_check === true,
    approve: raw?.approve === true,
    quiet_from: clock(raw?.quiet_from, defaults.quiet_from ?? ""),
    quiet_to: clock(raw?.quiet_to, defaults.quiet_to ?? ""),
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
name = ${str(v.name)}
call_me = ${str(v.call_me ?? "")}
style = ${str(v.style)}
greet = ${v.greet === true}
wake_word = ${str(v.wake_word)}
model = ${str(v.model)}
device = ${str(v.device)}
mic = ${str(v.mic)}
languages = [${v.languages.map((l) => str(l)).join(", ")}]
answer_in = ${str(v.answer_in ?? "")}
display = ${v.display !== false}
tts = ${str(v.tts)}
tts_bg = ${str(v.tts_bg ?? "")}
tts_en = ${str(v.tts_en ?? "")}
voice_bg = ${str(v.voice_bg)}
voice_en = ${str(v.voice_en)}
piper_bg = ${str(v.piper_bg)}
piper_en = ${str(v.piper_en)}
rate = ${v.rate}
pitch = ${v.pitch}
volume = ${v.volume}
brain_model = ${str(v.brain_model)}
brain_custom = ${str(v.brain_custom ?? "")}
brain_fallback = ${v.brain_fallback === true}
followup_seconds = ${v.followup_seconds}
interrupt = ${v.interrupt !== false}
chimes = ${v.chimes !== false}
memory = ${v.memory === true}
reminders = ${v.reminders === true}
announce = ${v.announce === true}
owner_check = ${v.owner_check === true}
approve = ${v.approve === true}
quiet_from = ${str(v.quiet_from ?? "")}
quiet_to = ${str(v.quiet_to ?? "")}
confirm_tasks = ${v.confirm_tasks}
`;
}
// ---- end Jarvis (voice) settings ----

/** Checks a config edited in the app and writes it back as TOML. Throws on invalid input. */
/**
 * Whether a name may be given to ssh as the homelab's host. It is passed as an argument, so one
 * that starts with "-" would be read as an option (-oProxyCommand=... runs a command).
 */
export function homelabHostOk(host: string): boolean {
  return /^[\w.@][\w.@-]{0,99}$/.test(host);
}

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

  const homelab = String(input.homelab_host ?? "").trim();
  if (homelab && !homelabHostOk(homelab)) throw new Error("The homelab's ssh name is one name from ~/.ssh/config, such as home: letters, digits, dots, @, _ and -, not starting with -.");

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
auto_update = ${input.auto_update === true}
auto_resume = ${input.auto_resume !== false}
utility_agent = ${str(ids.includes(input.utility_agent) ? input.utility_agent : ids[0])}
notify_url = ${str(notifyUrl)}
notify_token = ${str(notifyToken)}
homelab_host = ${str(String(input.homelab_host ?? "home").trim() || "home")}
homelab_wifi = ${str(String(input.homelab_wifi ?? "").trim().slice(0, 64))}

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
settings = ${input.remote?.settings !== false}
${voiceToml(input.voice)}
${writeWorkSettings(input)}${writeUpdates(input.updates)}${writeMemory(input.memory)}${writeDesktop(input.desktop)}${customModelsToml(input.custom_models, input.agents)}`;
  for (const id of ids) {
    if (!/^[a-z0-9_-]+$/.test(id)) throw new Error(`Agent id "${id}" may only contain lowercase letters, digits, - and _.`);
    const agent = input.agents[id]!;
    if (agent.custom) continue; // written with its custom model above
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
  /** Added to the daemon's environment for this process only (a custom model's address and key). Never logged. */
  env?: Record<string, string>;
  /** Sent as `_meta` with the ACP session it opens (a custom model's settings for Claude Code). */
  sessionMeta?: Record<string, unknown>;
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

/** A program of Windows itself by its full path, so that no other file of that name on the PATH is run in its place. */
export const system32 = (name: string): string => join(process.env.SystemRoot ?? "C:\\Windows", "System32", name);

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
    const node = copy.needsNode ? whichSoon("node") : undefined;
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
    const agent = whichSoon("agent");
    const onPath = whichSoon("cursor-agent") ?? own ?? (agent && /cursor/i.test(agent) ? agent : null);
    if (onPath) return viaShell(onPath, ["acp"]);
    return { error: "Cursor's agent CLI (cursor-agent) was not found. Install Cursor in Zed (Agent panel > External Agents > Cursor) or install the Cursor CLI from cursor.com/cli and sign in with \"cursor-agent login\"; then it is found by itself. Until then tasks are not routed to Cursor." };
  }
  return { error: `no launch command configured for "${id}" (set agents.${id}.command in ${CONFIG_PATH})` };
}
