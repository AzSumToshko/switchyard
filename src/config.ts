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
  /** Updates of the agent CLIs and adapters (src/toolchain.ts). Always filled in by loadConfig. */
  updates?: UpdatesConfig;
}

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
usage_refresh_seconds = 60
# Reads the Claude, Codex and Cursor limits with the sign-ins those tools store. Off until you turn it on.
read_usage = false
turn_timeout_minutes = 0
stuck_minutes = 15
wait_for_reset = true
notify_outside = true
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
      enabled: true, label: id, description: "", kinds: [], never: [], options: {}, permissions: "allow",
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
    usage_refresh_seconds: number(user.usage_refresh_seconds, defaults.usage_refresh_seconds ?? 60, 30),
    read_usage: user.read_usage === true,
    turn_timeout_minutes: number(user.turn_timeout_minutes, 0, 0),
    stuck_minutes: number(user.stuck_minutes, 15, 0),
    wait_for_reset: typeof user.wait_for_reset === "boolean" ? user.wait_for_reset : defaults.wait_for_reset,
    notify_outside: typeof user.notify_outside === "boolean" ? user.notify_outside : true,
    auto_update: typeof user.auto_update === "boolean" ? user.auto_update : true,
    auto_resume: typeof user.auto_resume === "boolean" ? user.auto_resume : true,
    utility_agent: typeof user.utility_agent === "string" && user.utility_agent in agents ? user.utility_agent : defaults.utility_agent in agents ? defaults.utility_agent : Object.keys(agents)[0]!,
    notify_url: typeof user.notify_url === "string" && /^https?:\/\//.test(user.notify_url) ? user.notify_url : "",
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
    updates: readUpdates((user as { updates?: unknown }).updates),
  };
}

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
  if (notifyUrl && !/^https?:\/\/\S+$/.test(notifyUrl)) throw new Error("The notification address must start with http:// or https://.");

  const notifyToken = String(input.notify_token ?? "").trim();
  if (/\s/.test(notifyToken)) throw new Error("The notification token must not contain spaces.");

  let toml = `# Switchyard configuration. Edited by the app; hand edits are kept on the next save except comments.
port = ${int(input.port, 1024, "port")}
default_agent = ${str(input.default_agent)}
max_depth = ${int(input.max_depth, 1, "max_depth")}
max_concurrent = ${int(input.max_concurrent, 1, "max_concurrent")}
idle_minutes = ${int(input.idle_minutes, 1, "idle_minutes")}
usage_refresh_seconds = ${int(input.usage_refresh_seconds ?? 60, 30, "usage_refresh_seconds")}
read_usage = ${input.read_usage === true}
turn_timeout_minutes = ${int(input.turn_timeout_minutes ?? 0, 0, "turn_timeout_minutes")}
stuck_minutes = ${int(input.stuck_minutes ?? 15, 0, "stuck_minutes")}
wait_for_reset = ${input.wait_for_reset !== false}
notify_outside = ${input.notify_outside !== false}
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
permissions = ${str(agent.permissions === "ask" ? "ask" : "allow")}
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
 * so 0.108 beats 0.99; folders without a version fall back to the most recently changed.
 */
export function newestSubdir(dir: string): string | undefined {
  if (!existsSync(dir)) return undefined;
  return readdirSync(dir)
    .map((name) => ({ name, path: join(dir, name), version: parseVersion(name) }))
    .filter((entry) => statSync(entry.path).isDirectory())
    .sort((a, b) => (a.version && b.version ? compareVersions(b.version, a.version) : 0) || (a.version ? -1 : 0) || (b.version ? 1 : 0) || statSync(b.path).mtimeMs - statSync(a.path).mtimeMs)[0]?.path;
}

/** Windows cannot exec .cmd shims directly; route them through cmd.exe. */
export function viaShell(cmd: string, args: string[]): Launch {
  if (!/\.(cmd|bat)$/i.test(cmd)) return { cmd, args };
  // cmd.exe strips one pair of outer quotes, so the whole command line gets an extra pair
  // and is passed through untouched. Without this a path with a space cannot be launched.
  const quote = (part: string) => (/[\s"&|<>^()]/.test(part) ? `"${part.replace(/"/g, '""')}"` : part);
  return { cmd: "cmd.exe", args: ["/d", "/s", "/c", `""${cmd}" ${args.map(quote).join(" ")}"`], verbatim: true };
}

/** Without Zed's copy of an adapter, npx fetches and runs the published one (slower on its first start). */
function viaNpx(pkg: string): Launch | undefined {
  const npx = Bun.which("npx");
  return npx ? viaShell(npx, ["-y", pkg]) : undefined;
}

/**
 * Finds how to start an agent's ACP adapter. Prefers the copies Zed already
 * manages, so workers run the same versions and logins as the agent panel.
 */
export function resolveLaunch(id: string, agent: AgentConfig): Launch | { error: string } {
  if (agent.command?.length) return viaShell(agent.command[0]!, agent.command.slice(1));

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
    return viaNpx("@agentclientprotocol/claude-agent-acp") ?? { error: "The Claude adapter was not found. Install it on the Versions page or in Zed (Agent panel > External Agents > Install from Registry), or install Node.js so it can be fetched with npx." };
  }
  if (id === "codex") {
    return viaNpx("@agentclientprotocol/codex-acp") ?? { error: "The Codex adapter needs Node.js, which was not found on PATH. Install Node.js, then try again." };
  }
  if (id === "cursor") {
    const dir = newestSubdir(join(registry, "cursor"));
    const shim = dir && join(dir, "dist-package", "cursor-agent.cmd");
    if (shim && existsSync(shim)) return viaShell(shim, ["acp"]);
    const onPath = Bun.which("cursor-agent");
    if (onPath) return viaShell(onPath, ["acp"]);
    return { error: "cursor-agent is not installed" };
  }
  return { error: `no launch command configured for "${id}" (set agents.${id}.command in ${CONFIG_PATH})` };
}
