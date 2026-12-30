// Every MCP server the user has, in one list, and handed to every worker.
//
// The servers come from the settings of the programs the user already set them up in: Claude Code
// (~/.claude.json, ~/.claude/settings.json, a project's .mcp.json), Codex (config.toml), Cursor
// (mcp.json) and Zed (context_servers), and from Switchyard's own list, ~/.switchyard/mcp.json. Those
// programs' files are only ever read. Switchyard's file also holds what the user decided about each
// server: whether it is on, for which agents and for which projects.
//
// A worker is given the servers its agent does not load by itself, so Codex, Cursor and a custom
// model work with the same ones as Claude. Keys and tokens in a server's settings go to the agent
// that starts it, as they would from its own settings; a window only ever sees that they are there.
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { HOME } from "./config";
import { projectKey } from "./coord";
import { hookFile } from "./hooksetup";
import { guardTree, type ProcessTree } from "./procguard";
import { redact } from "./reportkit";
import { projectRoot } from "./roots";
import { stripJsonc } from "./setup";
import { readJson, writeJson } from "./store";
import { defaultPaths } from "./toolbox/install";
import type { Risk } from "./toolbox/tooldef";
import { existsSync, which } from "./files";

export type McpClient = "claude" | "codex" | "cursor" | "zed" | "switchyard";

/** How a server is started or reached. Values are as the user wrote them, `${VAR}` included. */
export interface ServerDef {
  transport: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
}

/** One place a server is set up in. */
export interface ServerSource {
  client: McpClient;
  file: string;
  /** The name it has there. */
  name: string;
  /** Set when it belongs to one project only. */
  project?: string;
  /** False when that program has it switched off, or has not been told to trust it yet. */
  enabled: boolean;
  why?: string;
}

export interface HubServer {
  name: string;
  def: ServerDef;
  /** Other names the same server goes by. */
  aliases: string[];
  sources: ServerSource[];
  /** Another server has this name in one of the programs' settings; that one is not in the list. */
  conflicts: string[];
}

/** What the user decided about a server, in ~/.switchyard/mcp.json. */
export interface ServerChoice {
  enabled?: boolean;
  /** Only these agents; absent for all. */
  agents?: string[];
  /** Only these projects (folders); absent for all. */
  projects?: string[];
}

export interface HubTool {
  name: string;
  title?: string;
  description: string;
  risk: Risk;
}

export interface ToolListing {
  state: "ok" | "failed" | "sign-in";
  at: number;
  tools: HubTool[];
  error?: string;
}

export interface McpPaths {
  claude: string;
  claudeSettings: string;
  codex: string;
  cursor: string;
  zed: string;
  /** Switchyard's own list and the user's choices. */
  own: string;
  /** What each server's tools were when last asked. */
  cache: string;
}

export const mcpPaths = (): McpPaths => ({ ...defaultPaths(), claudeSettings: hookFile("claude"), own: join(HOME, "mcp.json"), cache: join(HOME, "mcp-tools.json") });

/** Who a worker is, as far as its servers go. */
export interface WorkerPlace {
  /** The agent's id in the roster (a custom model's own id). */
  agent: string;
  /** The program that runs it. */
  harness: string;
  /** A custom model: its agent runs with settings of Switchyard's, not the user's. */
  custom: boolean;
  cwd: string;
  project: string;
}

export class McpHubError extends Error {}

const LIST_TIMEOUT_MS = 25_000;
/** Servers asked for their tools at the same time. Each may be an npx starting up. */
const LIST_AT_ONCE = 3;
const MAX_TOOLS = 400;

/** A server's name as it appears inside a tool's name (mcp__<server>__<tool>): agents replace everything else with "_". */
export const wireName = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, "_").toLowerCase();

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
const record = (value: unknown): Record<string, string> | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value).filter(([, v]) => ["string", "number", "boolean"].includes(typeof v)).map(([k, v]) => [k, String(v)] as const);
  return entries.length ? Object.fromEntries(entries) : undefined;
};

/** Reads one program's way of writing a server down. Undefined for one that cannot be started from here. */
export function readDef(raw: any): ServerDef | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const url = [raw.url, raw.serverUrl, raw.httpUrl].find((value) => typeof value === "string" && value.trim()) as string | undefined;
  if (url) {
    const headers: Record<string, string> = { ...record(raw.headers), ...record(raw.http_headers) };
    // Codex names the variables its keys are in instead of writing them down.
    for (const [name, variable] of Object.entries(record(raw.env_http_headers) ?? {})) headers[name] = `\${${variable}}`;
    if (typeof raw.bearer_token_env_var === "string") headers.Authorization = `Bearer \${${raw.bearer_token_env_var}}`;
    return { transport: raw.type === "sse" || raw.transport === "sse" ? "sse" : "http", url: url.trim(), ...(Object.keys(headers).length ? { headers } : {}) };
  }
  // Older Zed settings nest the command: { command: { path, args, env } }.
  const nested = raw.command && typeof raw.command === "object" ? raw.command : undefined;
  const command = nested ? nested.path : raw.command;
  if (typeof command !== "string" || !command.trim()) return undefined;
  const env: Record<string, string> = { ...record(nested?.env), ...record(raw.env) };
  for (const variable of strings(raw.env_vars)) env[variable] ??= `\${${variable}}`;
  return {
    transport: "stdio", command: command.trim(), args: strings(nested ? nested.args : raw.args),
    ...(Object.keys(env).length ? { env } : {}),
    ...(typeof raw.cwd === "string" && raw.cwd.trim() ? { cwd: raw.cwd.trim() } : {}),
  };
}

/** `${VAR}`, `${VAR:-default}` and Cursor's `${env:VAR}` replaced by what they stand for. */
export function expand(text: string, env: Record<string, string | undefined> = process.env, folder?: string): string {
  return text.replace(/\$\{(?:env:)?([A-Za-z_][\w]*)(?::-([^}]*))?\}/g, (whole, name: string, fallback?: string) => {
    if (name === "workspaceFolder" && folder) return folder;
    if (name === "userHome") return homedir();
    return env[name] ?? fallback ?? (whole.startsWith("${env:") ? "" : whole);
  });
}

const expandAll = (values: Record<string, string> | undefined, folder?: string) => Object.fromEntries(Object.entries(values ?? {}).map(([k, v]) => [k, expand(v, process.env, folder)]));

/** Two entries with the same signature are the same server, whatever it is called. */
const signature = (def: ServerDef) => (def.transport === "stdio" ? JSON.stringify(["stdio", def.command!.replace(/\\/g, "/").replace(/\.(cmd|exe|bat)$/i, "").toLowerCase(), def.args ?? [], def.cwd ?? ""]) : JSON.stringify(["url", def.url!.replace(/\/+$/, "")]));

/** Switchyard's own two servers, which every worker is given anyway. */
const isOwn = (name: string, def: ServerDef) => name === "switchyard" || name === "switchyard-tools" || (def.transport === "stdio" && def.args?.at(-1) === "mcp" && /switchyard/i.test([def.command, ...(def.args ?? [])].join(" ")));

/** A server that signs in through a browser window when it starts: never started just to be looked at. */
const opensBrowser = (def: ServerDef) => /\bmcp-remote\b/.test([def.command, ...(def.args ?? [])].join(" "));

/** The program a command means, as a full path, or undefined when it is not on this computer. */
function findCommand(command: string): string | undefined {
  if (isAbsolute(command)) return existsSync(command) ? command : undefined;
  return which(command) ?? undefined;
}

/**
 * A command the way every agent can start it: by its full path (Codex refuses a session that names
 * a server any other way), and a .cmd such as npx through cmd.exe, since not every agent can run one.
 */
export function launchOf(def: ServerDef, folder?: string): { command: string; args: string[]; env: Record<string, string> } | undefined {
  const found = findCommand(expand(def.command ?? "", process.env, folder));
  if (!found) return undefined;
  const args = (def.args ?? []).map((arg) => expand(arg, process.env, folder));
  const env = expandAll(def.env, folder) as Record<string, string>;
  if (process.platform !== "win32" || !/\.(cmd|bat)$/i.test(found)) return { command: found, args, env };
  const shell = process.env.ComSpec && isAbsolute(process.env.ComSpec) ? process.env.ComSpec : join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
  // "call" keeps cmd.exe from taking the quotes off a path with a space in it.
  return { command: shell, args: ["/d", "/c", "call", found, ...args], env };
}

/** A value a window may see: that there is one, never what it is. */
const MASK = "••••••";

export class McpHub {
  private servers: HubServer[] = [];
  private problems: { file: string; error: string }[] = [];
  private own: { servers: Record<string, any>; choices: Record<string, ServerChoice> } = { servers: {}, choices: {} };
  private listings: Record<string, ToolListing & { of: string }> = {};
  /** Servers and tools agents were seen using that no settings file names: plugins, claude.ai's connectors. */
  private seen = new Map<string, { client: string; tools: Set<string> }>();
  private stamp = "";
  private running = new Map<string, Promise<ToolListing>>();

  constructor(readonly paths: McpPaths = mcpPaths(), private folders: () => string[] = () => []) {
    this.listings = readJson(this.paths.cache, {}, () => {});
    this.load();
  }

  // ---------------- reading the settings files ----------------

  /** Reads every file again when one of them has changed. Cheap when none has. */
  load(extra: string[] = []): void {
    const projects = [...new Map([...this.folders(), ...extra].filter(Boolean).map((folder) => [projectKey(projectRoot(folder)), projectRoot(folder)])).values()];
    const { own, claude, claudeSettings, codex, cursor, zed } = this.paths;
    const files = [own, claude, claudeSettings, codex, cursor, zed, ...projects.map((root) => join(root, ".mcp.json"))];
    const stamp = files.map((file) => {
      try {
        const stat = statSync(file);
        return `${file}|${stat.mtimeMs}|${stat.size}`;
      } catch {
        return file;
      }
    }).join("\n");
    if (stamp === this.stamp) return;
    this.stamp = stamp;
    this.problems = [];
    const read = (file: string, parse: (text: string) => any): any => {
      if (!existsSync(file)) return {};
      try {
        return parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) ?? {};
      } catch (err) {
        this.problems.push({ file, error: `could not be read: ${(err as Error).message}` });
        return {};
      }
    };
    const json = (text: string) => (text.trim() ? JSON.parse(text) : {});
    const mine = read(own, json);
    this.own = { servers: mine.servers && typeof mine.servers === "object" ? mine.servers : {}, choices: mine.choices && typeof mine.choices === "object" ? mine.choices : {} };

    const found: { def: ServerDef; source: ServerSource }[] = [];
    const add = (client: McpClient, file: string, list: unknown, more: (name: string, raw: any) => Partial<ServerSource> = () => ({})) => {
      if (!list || typeof list !== "object") return;
      for (const [name, raw] of Object.entries(list as Record<string, any>)) {
        const def = readDef(raw);
        if (!def || isOwn(name, def)) continue;
        found.push({ def, source: { client, file, name, enabled: true, ...more(name, raw) } });
      }
    };
    add("switchyard", own, this.own.servers);
    const claudeJson = read(claude, json);
    const settings = read(claudeSettings, json);
    add("claude", claude, claudeJson.mcpServers);
    add("claude", claudeSettings, settings.mcpServers);
    const known = Object.entries((claudeJson.projects ?? {}) as Record<string, any>);
    for (const [folder, entry] of known) add("claude", claude, entry?.mcpServers, () => ({ project: resolve(folder) }));
    for (const root of projects) {
      const file = join(root, ".mcp.json");
      // A repository can bring servers of its own, and starting one runs whatever it says. Claude Code
      // asks before it does; until the user said yes there (or here), such a server stays off.
      const entry = known.find(([folder]) => projectKey(resolve(folder)) === projectKey(root))?.[1] ?? {};
      const yes = [...strings(entry.enabledMcpjsonServers), ...strings(settings.enabledMcpjsonServers)];
      const no = [...strings(entry.disabledMcpjsonServers), ...strings(settings.disabledMcpjsonServers)];
      const all = settings.enableAllProjectMcpServers === true || entry.enableAllProjectMcpServers === true;
      add("claude", file, read(file, json).mcpServers, (name) => {
        const enabled = !no.includes(name) && (all || yes.includes(name));
        return { project: root, enabled, ...(enabled ? {} : { why: no.includes(name) ? "turned off in Claude Code" : "comes with the project and has not been approved yet" }) };
      });
    }
    add("codex", codex, read(codex, (text) => Bun.TOML.parse(text)).mcp_servers, (_name, raw) => (raw.enabled === false ? { enabled: false, why: "turned off in Codex" } : {}));
    add("cursor", cursor, read(cursor, json).mcpServers, (_name, raw) => (raw.disabled === true || raw.enabled === false ? { enabled: false, why: "turned off in Cursor" } : {}));
    add("zed", zed, read(zed, (text) => JSON.parse(stripJsonc(text))).context_servers, (_name, raw) => (raw.enabled === false ? { enabled: false, why: "turned off in Zed" } : {}));

    const servers: HubServer[] = [];
    for (const { def, source } of found) {
      const same = servers.find((server) => signature(server.def) === signature(def));
      if (same) {
        same.sources.push(source);
        if (source.name !== same.name && !same.aliases.includes(source.name)) same.aliases.push(source.name);
        continue;
      }
      // Two different servers under one name cannot both be given to an agent. The first is kept:
      // Switchyard's own list, then Claude Code's, Codex's, Cursor's and Zed's.
      const taken = servers.find((server) => wireName(server.name) === wireName(source.name));
      if (taken) taken.conflicts.push(`${source.file} has a different server called "${source.name}"`);
      else servers.push({ name: source.name.replaceAll(":", "_") /* ids are split at ":" */, def, aliases: [], sources: [source], conflicts: [] });
    }
    this.servers = servers;
  }

  list(): HubServer[] {
    return this.servers;
  }

  /** The server a name means: as it is set up, by another of its names, or as it appears inside a tool's name. */
  find(name: string): HubServer | undefined {
    const wire = wireName(name);
    return this.servers.find((server) => server.name === name) ?? this.servers.find((server) => wireName(server.name) === wire || server.aliases.some((alias) => wireName(alias) === wire));
  }

  /** Splits mcp__<server>__<tool>. A known server's name is tried first, since a name may hold "__" itself. */
  parseTool(full: string): { server: string; tool: string } | undefined {
    if (!full.startsWith("mcp__")) return undefined;
    const rest = full.slice(5);
    const names = [["switchyard-tools", "switchyard-tools"], ["switchyard", "switchyard"], ...this.servers.flatMap((server) => [server.name, ...server.aliases].map((alias) => [alias, server.name]))] as [string, string][];
    // The longest name first: "git__hub" before "git".
    for (const [alias, server] of names.sort((a, b) => b[0].length - a[0].length)) {
      const start = `${wireName(alias)}__`;
      if (rest.toLowerCase().startsWith(start) && rest.length > start.length) return { server, tool: rest.slice(start.length) };
    }
    const at = rest.indexOf("__");
    return at > 0 && at + 2 < rest.length ? { server: rest.slice(0, at), tool: rest.slice(at + 2) } : undefined;
  }

  /** The server that has a tool of this name, for programs that do not say which one they mean. Undefined when none or several do. */
  serverOfTool(tool: string): string | undefined {
    const having = this.servers.filter((server) => this.listing(server)?.tools.some((one) => one.name === tool));
    return having.length === 1 ? having[0]!.name : undefined;
  }

  /** The server set up with this command line or address (what Cursor's hook says about a call). */
  serverBy(how: { url?: unknown; command?: unknown }): string | undefined {
    const url = typeof how.url === "string" ? how.url.replace(/\/+$/, "") : "";
    const command = typeof how.command === "string" ? how.command.trim() : "";
    return this.servers.find((server) => (url ? server.def.url?.replace(/\/+$/, "") === url : command ? [server.def.command, ...(server.def.args ?? [])].join(" ") === command : false))?.name;
  }

  /** Remembers a server or tool an agent used that is in no settings file, so the user can find it in the list. */
  sawTool(client: string, server: string, tool: string): void {
    if (server === "switchyard" || server === "switchyard-tools") return;
    const known = this.find(server);
    if (known && this.listing(known)?.state === "ok") return;
    const name = known?.name ?? server;
    const entry = this.seen.get(name) ?? { client, tools: new Set<string>() };
    if (entry.tools.size < MAX_TOOLS) entry.tools.add(tool);
    if (this.seen.size < 200 || this.seen.has(name)) this.seen.set(name, entry);
  }

  seenServers(): { name: string; client: string; tools: string[] }[] {
    return [...this.seen].map(([name, entry]) => ({ name, client: entry.client, tools: [...entry.tools] }));
  }

  // ---------------- which agent gets which ----------------

  choice(name: string): ServerChoice {
    return this.own.choices[name] ?? {};
  }

  /** On unless the user turned it off here, or every program that has it does not run it. */
  enabled(server: HubServer): boolean {
    return this.choice(server.name).enabled ?? server.sources.some((source) => source.enabled);
  }

  /** The sources that count in a project: those for everywhere, and that project's own. */
  private sourcesIn(server: HubServer, project: string): ServerSource[] {
    const key = projectKey(project);
    return server.sources.filter((source) => !source.project || projectKey(projectRoot(source.project)) === key);
  }

  /**
   * True when the agent loads the server from its own settings, so being given it as well would
   * start it twice. A custom model's agent runs with settings of Switchyard's and loads none.
   */
  loadsItself(server: HubServer, place: WorkerPlace): boolean {
    if (place.custom) return false;
    return this.sourcesIn(server, place.project).some((source) => {
      if (source.client !== place.harness || !source.enabled) return false;
      if (!source.project) return true;
      // Claude Code finds a project's servers by the folder it runs in, which for an isolated copy is another one.
      return source.file.endsWith(".mcp.json") ? existsSync(join(place.cwd, ".mcp.json")) : projectKey(source.project) === projectKey(place.cwd);
    });
  }

  /** Whether the user's own choice for a server (not what its program says of it) keeps it from an agent in a project. */
  chosenOff(name: string, agent: string, project: string | undefined): boolean {
    const choice = this.choice(this.find(name)?.name ?? name);
    if (choice.enabled === false) return true;
    if (choice.agents && !choice.agents.includes(agent)) return true;
    return Boolean(choice.projects && project && !choice.projects.some((folder) => projectKey(projectRoot(folder)) === projectKey(projectRoot(project))));
  }

  /** Whether a server may be used by an agent in a project at all, by the user's choices for it. */
  allows(server: HubServer, agent: string, project: string): string | undefined {
    const choice = this.choice(server.name);
    if (!this.enabled(server)) return choice.enabled === false ? "turned off" : server.sources.find((source) => source.why)?.why ?? "turned off";
    if (choice.agents && !choice.agents.includes(agent)) return "not for this agent";
    if (choice.projects && !choice.projects.some((folder) => projectKey(projectRoot(folder)) === projectKey(project))) return "not for this project";
    if (!this.sourcesIn(server, project).length) return "belongs to another project";
    return undefined;
  }

  /**
   * The servers a worker is handed, in the protocol's form, and why each other one is not.
   * `off` says whether the tool permissions turn the server off for this worker.
   */
  forWorker(place: WorkerPlace, off: (server: string) => boolean = () => false): { servers: acp.McpServer[]; skipped: { name: string; reason: string }[] } {
    this.load([place.project, place.cwd]);
    const servers: acp.McpServer[] = [];
    const skipped: { name: string; reason: string }[] = [];
    for (const server of this.servers) {
      const skip = (reason: string) => void skipped.push({ name: server.name, reason });
      const refused = this.allows(server, place.agent, place.project);
      if (refused) skip(refused);
      else if (off(server.name)) skip("turned off in the tool permissions");
      else if (this.loadsItself(server, place)) skip("the agent loads it from its own settings");
      else if (server.def.transport === "stdio") {
        if (server.def.cwd) {
          skip("it runs in a folder of its own, which an agent cannot be told");
          continue;
        }
        const launch = launchOf(server.def, place.cwd);
        if (!launch) skip(`its command (${server.def.command}) was not found on this computer`);
        else servers.push({ name: server.name, command: launch.command, args: launch.args, env: Object.entries(launch.env).map(([name, value]) => ({ name, value })) });
      } else if (this.listing(server)?.state === "sign-in") skip("it needs signing in, which only the program it was set up in can do");
      else servers.push({ type: server.def.transport, name: server.name, url: expand(server.def.url!, process.env, place.cwd), headers: Object.entries(expandAll(server.def.headers, place.cwd)).map(([name, value]) => ({ name, value })) });
    }
    return { servers, skipped };
  }

  // ---------------- a server's tools ----------------

  /** What a server's tools were when last asked, unless its settings changed since. */
  listing(server: HubServer): ToolListing | undefined {
    const kept = this.listings[server.name];
    return kept && kept.of === signature(server.def) ? kept : undefined;
  }

  /**
   * Starts or reaches a server just long enough to ask for its tools. What goes wrong is part of the
   * answer, never an error: the list shows it beside the server.
   */
  async listTools(name: string, timeoutMs = LIST_TIMEOUT_MS): Promise<ToolListing> {
    this.load();
    const server = this.find(name);
    if (!server) throw new McpHubError(`There is no MCP server called "${name}".`);
    const already = this.running.get(server.name);
    if (already) return already;
    const run = this.ask(server, timeoutMs).then((listing) => {
      this.listings[server.name] = { ...listing, of: signature(server.def) };
      try {
        writeJson(this.paths.cache, this.listings);
      } catch {
        // asked again next time
      }
      return listing;
    }).finally(() => this.running.delete(server.name));
    this.running.set(server.name, run);
    return run;
  }

  /** Asks every server that is on (or the ones named), a few at a time. */
  async listAll(names?: string[]): Promise<void> {
    this.load();
    const waiting = names?.length ? [...names] : this.servers.filter((server) => this.enabled(server)).map((server) => server.name);
    await Promise.all(Array.from({ length: LIST_AT_ONCE }, async () => {
      for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) await this.listTools(next);
    }));
  }

  private async ask(server: HubServer, timeoutMs: number): Promise<ToolListing> {
    // A server may repeat what it was started with (a key in its environment, say) in what it says: that is taken out too.
    const secrets = [...Object.values(server.def.env ?? {}), ...Object.values(server.def.headers ?? {})].map((value) => expand(value)).flatMap((value) => [value, value.replace(/^\S+\s+/, "")]).filter((value) => value.length >= 6);
    const hide = <T extends string | undefined>(text: T): T => (text === undefined ? text : (secrets.reduce((out, secret) => out.split(secret).join("•••"), redact(text)) as T));
    const failed = (error: string, state: ToolListing["state"] = "failed"): ToolListing => ({ state, at: Date.now(), tools: [], error: hide(error).slice(0, 500) });
    // A server that nobody approved runs a command from a repository; looking at its tools would run it too.
    if (!this.enabled(server)) return failed(`It is off (${server.sources.find((source) => source.why)?.why ?? "turned off"}), so it was not started. Turn it on to see its tools.`);
    if (opensBrowser(server.def)) return failed("It signs in through a browser window when it starts, so it is not started just to be looked at.", "sign-in");
    let tree: ProcessTree | undefined;
    const client = new Client({ name: "switchyard", version: "1" });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`It did not answer within ${Math.round(timeoutMs / 1000)} seconds.`)), timeoutMs)));
      const work = async (): Promise<ToolListing> => {
        if (server.def.transport === "stdio") {
          const launch = launchOf(server.def);
          if (!launch) return failed(`Its command (${server.def.command}) was not found on this computer.`);
          const transport = new StdioClientTransport({ command: launch.command, args: launch.args, env: { ...getDefaultEnvironment(), PATH: process.env.PATH ?? process.env.Path ?? "", ...launch.env }, cwd: server.def.cwd ? expand(server.def.cwd) : undefined, stderr: "ignore" });
          const connecting = client.connect(transport, { timeout: timeoutMs });
          // An npx starts a node that outlives it: the whole tree is ended with the question.
          if (transport.pid) tree = guardTree(transport.pid, `MCP server ${server.name}`);
          await connecting;
        } else {
          const url = new URL(expand(server.def.url!));
          const requestInit = { headers: expandAll(server.def.headers) as Record<string, string> };
          // No sign-in provider is given, so a server that wants one answers with a refusal, not a browser window.
          await client.connect(server.def.transport === "sse" ? new SSEClientTransport(url, { requestInit }) : new StreamableHTTPClientTransport(url, { requestInit }), { timeout: timeoutMs });
        }
        const tools: HubTool[] = [];
        let cursor: string | undefined;
        do {
          const page = await client.listTools(cursor ? { cursor } : {}, { timeout: timeoutMs });
          for (const tool of page.tools) tools.push({ name: tool.name, title: hide(tool.title ?? tool.annotations?.title), description: hide(String(tool.description ?? "").replace(/\s+/g, " ").trim()).slice(0, 400), risk: riskFrom(tool.annotations) });
          cursor = page.nextCursor;
        } while (cursor && tools.length < MAX_TOOLS);
        return { state: "ok", at: Date.now(), tools: tools.slice(0, MAX_TOOLS) };
      };
      const working = work();
      working.catch(() => {}); // when it ran out of time, nobody waits for how it ends
      return await Promise.race([working, late]);
    } catch (err) {
      const message = String((err as Error)?.message ?? err);
      if ((err as { code?: unknown })?.code === 401 || /unauthori[sz]ed|\b401\b/i.test(message)) return failed("It needs signing in. Sign in to it in the program it was set up in.", "sign-in");
      return failed(message);
    } finally {
      clearTimeout(timer);
      tree?.kill();
      void client.close().catch(() => {});
    }
  }

  // ---------------- changing Switchyard's own list ----------------

  private save(): void {
    // Servers added here may hold keys, like the programs' own files; the file is the user's alone.
    writeJson(this.paths.own, { servers: this.own.servers, choices: this.own.choices }, { pretty: true, mode: 0o600 });
    this.stamp = "";
    this.load();
  }

  /** Turns a server on or off, or limits it to some agents or projects. null takes a limit away again. */
  choose(name: string, change: { enabled?: unknown; agents?: unknown; projects?: unknown }): void {
    this.load();
    const server = this.find(name);
    if (!server) throw new McpHubError(`There is no MCP server called "${name}".`);
    const next: ServerChoice = { ...this.choice(server.name) };
    if (typeof change.enabled === "boolean") next.enabled = change.enabled;
    else if (change.enabled === null) delete next.enabled;
    for (const key of ["agents", "projects"] as const) {
      if (change[key] === null) delete next[key];
      else if (Array.isArray(change[key])) next[key] = [...new Set(strings(change[key]).map((value) => value.trim()).filter(Boolean))];
    }
    if (Object.keys(next).length) this.own.choices[server.name] = next;
    else delete this.own.choices[server.name];
    this.save();
  }

  /** Adds a server to Switchyard's own list, or changes one there. A masked value keeps what was stored. */
  saveServer(name: string, raw: any): void {
    this.load();
    const clean = String(name ?? "").trim();
    if (!/^[\w .-]{1,60}$/.test(clean)) throw new McpHubError("Give the server a name of letters, digits, spaces, dots, dashes or underscores.");
    const def = readDef(raw);
    if (!def) throw new McpHubError("Give the command that starts the server, or its address.");
    if (def.url && !/^https?:\/\/\S+$/.test(def.url)) throw new McpHubError("The address must start with http:// or https://.");
    if (isOwn(clean, def)) throw new McpHubError("That is one of Switchyard's own servers; every worker has it already.");
    const before = readDef(this.own.servers[clean]);
    const other = this.find(clean);
    if (other && !this.own.servers[clean]) throw new McpHubError(`There already is a server called "${other.name}" (${other.sources[0]!.file}). Choose another name.`);
    for (const key of ["env", "headers"] as const) for (const [entry, value] of Object.entries(def[key] ?? {})) if (value === MASK) def[key]![entry] = before?.[key]?.[entry] ?? "";
    // The same for a key among the arguments or in the address, which a window is shown masked too.
    if (def.args && before?.args) {
      const real = before.args;
      const shown = maskArgs(real);
      const args = def.args;
      def.args = args.map((arg, index) => {
        const hidden = shown.flatMap((other, at) => (other === arg && other !== real[at] ? [at] : []));
        if (hidden.length < 2) return hidden.length ? real[hidden[0]!]! : arg;
        // Several look the same: the option before it tells which one is meant, then its place.
        const after = hidden.filter((at) => shown[at - 1] === args[index - 1]);
        const at = after.length === 1 ? after[0]! : after.find((one) => one === index);
        if (at === undefined) throw new McpHubError("It is not clear which hidden argument is which any more. Write the keys among the arguments again.");
        return real[at]!;
      });
    }
    if (def.url && before?.url && def.url === maskUrl(before.url)) def.url = before.url;
    const { transport, ...rest } = def;
    this.own.servers[clean] = { type: transport, ...rest };
    this.save();
  }

  removeServer(name: string): void {
    this.load();
    if (!this.own.servers[name]) throw new McpHubError(this.find(name) ? `"${name}" is set up in ${this.find(name)!.sources[0]!.file}, not in Switchyard. Turn it off here, or remove it there.` : `There is no MCP server called "${name}".`);
    delete this.own.servers[name];
    delete this.own.choices[name];
    this.save();
  }

  // ---------------- what a window sees ----------------

  /** Every server, with where it comes from and what it can do. Keys, tokens and anything that looks like one are masked. */
  view() {
    this.load();
    const hidden = (values?: Record<string, string>) => (values ? Object.fromEntries(Object.keys(values).map((key) => [key, MASK])) : undefined);
    return {
      servers: this.servers.map((server) => {
        const listing = this.listing(server);
        const { def } = server;
        return {
          name: server.name, aliases: server.aliases, transport: def.transport,
          command: def.command, args: def.args ? maskArgs(def.args) : undefined, url: def.url ? maskUrl(def.url) : undefined, cwd: def.cwd, env: hidden(def.env), headers: hidden(def.headers),
          sources: server.sources, conflicts: server.conflicts,
          enabled: this.enabled(server), choice: this.choice(server.name), removable: Boolean(this.own.servers[server.name]),
          tools: listing ? { state: listing.state, at: listing.at, count: listing.tools.length, error: listing.error } : { state: "unknown" as const },
        };
      }),
      seen: this.seenServers(),
      problems: this.problems,
    };
  }
}

/** A tool's risk from what its server says about it. A server that says nothing gets "act". */
function riskFrom(hints: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean } | undefined): Risk {
  if (hints?.readOnlyHint) return "observe";
  return hints?.openWorldHint === true ? "outward" : hints?.destructiveHint === true ? "system" : "act";
}

const SECRET_NAME = /(token|key|secret|password|passwd|auth|credential|pat)\b/i;

/** Arguments with keys taken out: "--api-key x", "--token=x", "API_KEY=x", and anything shaped like a key. */
export function maskArgs(args: string[]): string[] {
  return args.map((arg, index) => {
    const pair = arg.match(/^(--?[\w-]+|[A-Za-z_]\w*)=(.+)$/);
    if (pair && SECRET_NAME.test(pair[1]!)) return `${pair[1]}=${MASK}`;
    const before = args[index - 1];
    if (before && /^--?[\w-]+$/.test(before) && SECRET_NAME.test(before) && !arg.startsWith("-")) return MASK;
    if (/^https?:\/\//.test(arg)) return maskUrl(arg);
    return redact(arg);
  });
}

/** An address without the password, and without the values of its query, where keys are often put. */
export function maskUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.password) parsed.password = "hidden";
    for (const key of [...parsed.searchParams.keys()]) parsed.searchParams.set(key, "hidden");
    return redact(parsed.href);
  } catch {
    return redact(url);
  }
}
