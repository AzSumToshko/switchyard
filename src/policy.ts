// The tool permissions: every tool, MCP server and built-in ability an agent can have, and whether
// the user lets it be used.
//
// Most things are on until the user turns them off, or sets them to "ask". Switchyard's own tools that
// change the computer, reach outside, use a secret, run programs like a shell or work on the user's
// own screen or browser ask first until the user allows them (src/policygate.ts, byDefault); a rule
// the user saved always wins over that. A rule covers one capability
// (or a pattern of them) for everyone, for one agent, for one project, or for one agent in one
// project. This file holds the rules and the list; src/policygate.ts carries them out.
//
// Capabilities are named so:
//   builtin:claude:Bash                 a tool built into an agent's program (claude, codex, cursor)
//   mcp:switchyard-tools:desktop_click  a tool of an MCP server
//   mcp:github:*                        every tool of a server
import { join } from "node:path";
import { HOME } from "./config";
import { projectKey } from "./coord";
import type { HubServer, McpHub } from "./mcphub";
import { projectRoot } from "./roots";
import { readJson, writeJson } from "./store";
import type { Risk, ToolDef, ToolGroup } from "./toolbox/tooldef";
import { riskOf } from "./toolbox/tooldef";

export type PolicyValue = "on" | "ask" | "off";
export interface PolicyScope {
  /** An agent's id in the roster: claude, codex, cursor, zed, or a custom model's own. */
  agent?: string;
  /** A project's root folder. */
  project?: string;
}
export interface PolicyRule {
  /** A capability's id, or a pattern with "*" in it. */
  capability: string;
  scope: PolicyScope;
  value: PolicyValue;
  at: number;
}

/** A request the caller got wrong; answered with the reason. */
export class PolicyError extends Error {}

export const POLICY_PATH = join(HOME, "policy.json");
const VALUES: PolicyValue[] = ["on", "ask", "off"];
const MAX_RULES = 2000;
/** Switchyard's own tools: some of them ask unless a rule allows them, so "on" is kept for them. */
const OWN_TOOLS = "mcp:switchyard-tools:";

interface Compiled extends PolicyRule {
  projectKey?: string;
  /** Letters that are not a wildcard: the more, the more specific. A whole id counts above any pattern. */
  weight: number;
  test: (id: string) => boolean;
}

function compile(rule: PolicyRule): Compiled {
  const pattern = rule.capability.toLowerCase();
  const glob = pattern.includes("*");
  const regex = glob ? new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`) : undefined;
  return {
    ...rule,
    projectKey: rule.scope.project ? projectKey(rule.scope.project) : undefined,
    weight: glob ? pattern.replace(/\*/g, "").length : Infinity,
    test: regex ? (id) => regex.test(id) : (id) => id === pattern,
  };
}

const level = (scope: PolicyScope) => (scope.project ? 2 : 0) + (scope.agent ? 1 : 0);

/** The rules, in memory; the file is read once and written on each change. */
export class PolicyRules {
  private rules: Compiled[] = [];

  constructor(private path: string | null = POLICY_PATH) {
    if (!path) return;
    const saved = readJson<{ rules?: unknown }>(path, {});
    // One rule that makes no sense (edited by hand) is left out; the others count.
    for (const raw of Array.isArray(saved.rules) ? saved.rules : []) {
      try {
        this.rules.push(compile(this.read(raw)));
      } catch {
        // left out
      }
    }
  }

  private read(raw: any): PolicyRule {
    const capability = String(raw?.capability ?? "").trim();
    if (!/^(?:\*|(?:builtin|mcp):.{1,300})$/i.test(capability)) throw new PolicyError(`"${capability}" is not a capability. They look like builtin:claude:Bash or mcp:<server>:<tool>, and may hold "*".`);
    if (!VALUES.includes(raw?.value)) throw new PolicyError('The value is "on", "ask" or "off".');
    const agent = typeof raw.scope?.agent === "string" && raw.scope.agent.trim() ? raw.scope.agent.trim().toLowerCase() : undefined;
    const project = typeof raw.scope?.project === "string" && raw.scope.project.trim() ? projectRoot(raw.scope.project.trim()) : undefined;
    return { capability, scope: { ...(agent ? { agent } : {}), ...(project ? { project } : {}) }, value: raw.value, at: Number(raw.at) || Date.now() };
  }

  list(): PolicyRule[] {
    return this.rules.map(({ capability, scope, value, at }) => ({ capability, scope, value, at }));
  }

  /** True when some rule is about a project, so that telling the project is worth the look. */
  get perProject(): boolean {
    return this.rules.some((rule) => rule.projectKey);
  }

  /**
   * The rule that decides about a capability, or undefined when none does (then the default holds). The scope
   * counts first: agent and project together, then the project, then the agent, then everyone.
   * Within a scope a whole name beats a pattern, a longer pattern a shorter one, and the later the earlier.
   */
  decide(capability: string, agent?: string, project?: string): PolicyRule | undefined {
    if (!this.rules.length) return undefined;
    const id = capability.toLowerCase();
    const who = agent?.toLowerCase();
    let key: string | undefined;
    let best: Compiled | undefined;
    for (const rule of this.rules) {
      if (rule.scope.agent && rule.scope.agent !== who) continue;
      if (rule.projectKey) {
        if (!project) continue;
        key ??= projectKey(projectRoot(project));
        if (rule.projectKey !== key) continue;
      }
      if (!rule.test(id)) continue;
      if (!best || level(rule.scope) > level(best.scope) || (level(rule.scope) === level(best.scope) && (rule.weight > best.weight || (rule.weight === best.weight && rule.at >= best.at)))) best = rule;
    }
    return best;
  }

  value(capability: string, agent?: string, project?: string): PolicyValue {
    return this.decide(capability, agent, project)?.value ?? "on";
  }

  set(input: any): void {
    const list = (Array.isArray(input) ? input : [input]).map((raw) => this.read({ ...raw, at: Date.now() }));
    if (!list.length) throw new PolicyError("Nothing to set.");
    let next = [...this.rules];
    for (const rule of list) {
      const made = compile(rule);
      const id = rule.capability.toLowerCase();
      next = next.filter((old) => !(old.capability.toLowerCase() === id && old.scope.agent === rule.scope.agent && old.projectKey === made.projectKey));
      // On is what most things are anyway: kept only where another rule says otherwise about the same
      // thing, or where it may cover one of Switchyard's own tools, some of which ask unless allowed.
      const head = id.split("*")[0]!;
      const coversOwn = OWN_TOOLS.startsWith(head) || head.startsWith(OWN_TOOLS);
      if (rule.value === "on" && !coversOwn && !next.some((old) => old.value !== "on" && (old.test(id) || made.test(old.capability.toLowerCase())))) continue;
      next.push(made);
    }
    if (next.length > MAX_RULES) throw new PolicyError(`There are too many rules (the most is ${MAX_RULES}). Use a pattern such as mcp:<server>:* instead.`);
    this.save(next);
  }

  /** Takes rules away: those for a capability (and what a pattern covers), those of a scope, or all of them. Returns how many went. */
  reset(input: { capability?: unknown; scope?: PolicyScope } = {}): number {
    const wanted = typeof input.capability === "string" && input.capability.trim() ? compile({ capability: input.capability.trim(), scope: {}, value: "on", at: 0 }) : undefined;
    const scope = input.scope && typeof input.scope === "object" ? input.scope : undefined;
    const agent = scope?.agent?.toLowerCase() || undefined;
    const project = scope?.project ? projectKey(projectRoot(scope.project)) : undefined;
    const kept = this.rules.filter((rule) => {
      const id = rule.capability.toLowerCase();
      if (wanted && !(id === wanted.capability.toLowerCase() || wanted.test(id))) return true;
      return scope ? rule.scope.agent !== agent || rule.projectKey !== project : false;
    });
    const removed = this.rules.length - kept.length;
    if (removed) this.save(kept);
    return removed;
  }

  private save(rules: Compiled[]): void {
    const before = this.rules;
    this.rules = rules;
    try {
      if (this.path) writeJson(this.path, { rules: this.list() }, { pretty: true });
    } catch (err) {
      // What is in force and what is on disk must not differ after a restart.
      this.rules = before;
      throw err;
    }
  }
}

// ---------------- the list ----------------

export interface Capability {
  id: string;
  title: string;
  description: string;
  group: string;
  risk: Risk;
  /** The agents that can have it. */
  agents: string[];
  /** Something to know about it, e.g. why a server's tools are not listed. */
  note?: string;
}

export interface CapabilityGroup {
  id: string;
  title: string;
  description: string;
  kind: "switchyard" | "toolbox" | "builtin" | "server";
  entries: Capability[];
}

export type Harness = "claude" | "codex" | "cursor";
interface Builtin {
  name: string;
  title: string;
  description: string;
  risk: Risk;
  /** Other names the same tool goes by, in other versions or in a hook. */
  also?: string[];
}

/** The tools built into each agent's program. One that is not here and is seen in use joins the list by itself. */
export const BUILTINS: Record<Harness, Builtin[]> = {
  claude: [
    { name: "Bash", title: "Run commands", description: "Runs a command in a shell, with everything the user's account may do.", risk: "system" },
    { name: "PowerShell", title: "Run PowerShell", description: "Runs a PowerShell command.", risk: "system" },
    { name: "Monitor", title: "Watch a command", description: "Runs a command in the background and is told about its output.", risk: "system" },
    { name: "Edit", title: "Edit files", description: "Changes part of a file.", risk: "act", also: ["MultiEdit"] },
    { name: "Write", title: "Write files", description: "Creates a file or replaces what is in one.", risk: "act" },
    { name: "NotebookEdit", title: "Edit notebooks", description: "Changes a cell of a Jupyter notebook.", risk: "act" },
    { name: "Read", title: "Read files", description: "Reads a file, a picture or a PDF.", risk: "observe" },
    { name: "Glob", title: "Find files", description: "Finds files by name.", risk: "observe", also: ["LS"] },
    { name: "Grep", title: "Search in files", description: "Searches the text of files.", risk: "observe" },
    { name: "LSP", title: "Ask the language server", description: "Finds definitions, uses and errors in code.", risk: "observe" },
    { name: "WebFetch", title: "Fetch a web page", description: "Opens an address on the web and reads it.", risk: "outward" },
    { name: "WebSearch", title: "Search the web", description: "Sends a search to a search engine.", risk: "outward" },
    { name: "Agent", title: "Start sub-agents", description: "Hands part of the work to another Claude working under it.", risk: "act", also: ["Task"] },
    { name: "Skill", title: "Use skills", description: "Loads one of the installed skills and follows it.", risk: "act", also: ["SlashCommand"] },
    { name: "TaskOutput", title: "Read a background command", description: "Reads what a background command or sub-agent has written.", risk: "observe", also: ["BashOutput", "AgentOutputTool"] },
    { name: "TaskStop", title: "Stop a background command", description: "Ends a background command or sub-agent it started.", risk: "act", also: ["KillShell", "KillBash"] },
    { name: "TodoWrite", title: "Keep a to-do list", description: "Keeps the list of steps shown while it works.", risk: "observe", also: ["TaskCreate", "TaskUpdate", "TaskList", "TaskGet"] },
    { name: "AskUserQuestion", title: "Ask you a question", description: "Puts a question with choices to the user.", risk: "observe" },
    { name: "ExitPlanMode", title: "Present a plan", description: "Shows its plan and asks to go ahead.", risk: "observe", also: ["EnterPlanMode"] },
    { name: "ToolSearch", title: "Look up tools", description: "Loads the description of a tool it has but has not used yet.", risk: "observe" },
    { name: "ReadMcpResourceTool", title: "Read MCP resources", description: "Lists and reads what MCP servers offer to read.", risk: "observe", also: ["ListMcpResourcesTool", "ReadMcpResource", "ListMcpResources"] },
  ],
  codex: [
    { name: "shell", title: "Run commands", description: "Runs a command in a shell. Codex also reads and searches files this way.", risk: "system", also: ["Bash", "exec_command", "write_stdin", "shell_command", "local_shell", "unified_exec"] },
    { name: "apply_patch", title: "Edit files", description: "Creates, changes and deletes files.", risk: "act", also: ["Edit", "Write"] },
    { name: "web_search", title: "Search the web", description: "Sends a search to a search engine and reads pages.", risk: "outward" },
    { name: "view_image", title: "Look at pictures", description: "Opens a picture on this computer.", risk: "observe" },
    { name: "update_plan", title: "Keep a plan", description: "Keeps the list of steps shown while it works.", risk: "observe" },
    { name: "spawn_agent", title: "Start sub-agents", description: "Hands part of the work to another Codex working under it.", risk: "act", also: ["send_input", "wait_agent", "resume_agent", "close_agent"] },
  ],
  cursor: [
    { name: "Shell", title: "Run commands", description: "Runs a command in a terminal.", risk: "system" },
    { name: "Write", title: "Edit files", description: "Creates and changes files.", risk: "act", also: ["Edit", "StrReplace", "MultiEdit", "EditNotebook"] },
    { name: "Delete", title: "Delete files", description: "Deletes a file.", risk: "act" },
    { name: "Read", title: "Read files", description: "Reads a file.", risk: "observe" },
    { name: "Grep", title: "Search in files", description: "Searches the names and the text of files.", risk: "observe", also: ["Glob", "LS", "SemanticSearch"] },
    { name: "Task", title: "Start sub-agents", description: "Hands part of the work to another agent working under it.", risk: "act" },
    { name: "WebSearch", title: "Search the web", description: "Sends a search to a search engine.", risk: "outward" },
    { name: "WebFetch", title: "Fetch a web page", description: "Opens an address on the web and reads it.", risk: "outward" },
  ],
};
export const HARNESSES = Object.keys(BUILTINS) as Harness[];
const PROGRAMS: Record<Harness, string> = { claude: "Claude Code", codex: "Codex", cursor: "Cursor" };
export const programName = (harness: string) => PROGRAMS[harness as Harness] ?? harness;

const byName = new Map<string, Builtin>();
for (const harness of HARNESSES) for (const tool of BUILTINS[harness]) for (const name of [tool.name, ...(tool.also ?? [])]) byName.set(`${harness}:${name.toLowerCase()}`, tool);
/** A built-in tool by any of its names. */
export const builtin = (harness: string, name: string): Builtin | undefined => byName.get(`${harness}:${name.toLowerCase()}`);
export const builtinId = (harness: string, name: string) => `builtin:${harness}:${builtin(harness, name)?.name ?? name}`;

/** The tools of the "switchyard" MCP server (src/mcp.ts). A test keeps this list and that file the same. */
export const COORDINATION: { name: string; title: string; description: string; risk: Risk }[] = [
  { name: "delegate", title: "Hand work to another agent", description: "Starts a task on Claude, Codex, Cursor or one of your own models.", risk: "act" },
  { name: "task_wait", title: "Wait for a task", description: "Waits for tasks it handed out and reads their reports.", risk: "observe" },
  { name: "task_status", title: "See what a task does", description: "Says what a task it handed out is doing now.", risk: "observe" },
  { name: "task_message", title: "Follow up on a task", description: "Sends more instructions to a task it handed out.", risk: "act" },
  { name: "task_cancel", title: "Stop a task it handed out", description: "Ends a task with everything the task started.", risk: "act" },
  { name: "stop", title: "Stop any agent", description: "Ends a task, or an agent started outside Switchyard.", risk: "system" },
  { name: "list_live", title: "List running agents", description: "Lists the agents running on this computer.", risk: "observe" },
  { name: "list_tasks", title: "List tasks", description: "Lists recent tasks.", risk: "observe" },
  { name: "list_agents", title: "List agents", description: "Lists the agents work can be handed to.", risk: "observe" },
  { name: "ask_model", title: "Ask one of your own models", description: "Sends one question to a custom model.", risk: "observe" },
  { name: "peers", title: "See who else works here", description: "Lists the other agents working on the same project.", risk: "observe" },
  { name: "claim", title: "Claim files", description: "Tells the others which files it is about to change.", risk: "observe" },
  { name: "release", title: "Release files", description: "Gives claimed files up again.", risk: "observe" },
  { name: "send", title: "Message other agents", description: "Sends a message to another agent of the project.", risk: "act" },
  { name: "inbox", title: "Read its messages", description: "Reads what other agents sent it.", risk: "observe" },
  { name: "attach_image", title: "Attach a picture", description: "Adds a picture to its task's report.", risk: "observe" },
  { name: "capture_page", title: "Photograph a web page", description: "Takes a screenshot of a page for its task's report.", risk: "observe" },
];

const AREA_TITLES: Record<ToolGroup, [string, string]> = {
  browser: ["Browser", "A browser of the agent's own."],
  toolbox: ["Small tools", "Dev servers, requests, the clipboard, questions and notices to you."],
  desktop: ["Desktop", "The screen, the mouse, the keyboard and windows."],
  terminal: ["Terminals", "Terminals that stay open, and other computers over SSH."],
  system: ["System", "Processes, software, the network and files of this computer."],
  docker: ["Docker", "Containers, stacks, images and volumes."],
  secrets: ["Secrets", "Stored passwords and keys, used without being shown."],
  memory: ["Memory", "The notes agents keep for the agents after them, and yours."],
  extras: ["Extras", "Voice, events, this computer's profile and Office files."],
};

export interface CatalogSources {
  /** The agents of the roster: id, the program that runs each, and its name. */
  agents: { id: string; harness: string; label: string }[];
  tools: ToolDef[];
  mcp: McpHub;
  /** Built-in tools seen in use that the list above does not have, by program. */
  seen?: Record<string, string[]>;
}

const firstSentence = (text: string) => (text.replace(/\s+/g, " ").trim().match(/^.{20,240}?[.!?](?=\s|$)/)?.[0] ?? text.replace(/\s+/g, " ").trim().slice(0, 240)).trim();

/** Everything there is to switch, in groups, in the order the panel shows them. */
export function catalog(sources: CatalogSources): CapabilityGroup[] {
  const everyone = [...new Set([...sources.agents.map((agent) => agent.id), "zed"])];
  const groups: CapabilityGroup[] = [];
  groups.push({
    id: "switchyard", kind: "switchyard", title: "Working together", description: "Handing work to other agents and agreeing who changes what (Switchyard's own MCP server).",
    entries: COORDINATION.map((tool) => ({ id: `mcp:switchyard:${tool.name}`, title: tool.title, description: tool.description, group: "switchyard", risk: tool.risk, agents: everyone })),
  });
  const areas = [...new Set(sources.tools.map((tool) => tool.group))];
  for (const area of areas) {
    const [title, description] = AREA_TITLES[area] ?? [area, ""];
    const group = `tools:${area}`;
    groups.push({
      id: group, kind: "toolbox", title, description,
      entries: sources.tools.filter((tool) => tool.group === area).map((tool) => ({ id: `mcp:switchyard-tools:${tool.name}`, title: tool.title, description: firstSentence(tool.description), group, risk: riskOf(tool), agents: everyone })),
    });
  }
  for (const harness of HARNESSES) {
    const agents = sources.agents.filter((agent) => agent.harness === harness).map((agent) => agent.id);
    const group = `builtin:${harness}`;
    groups.push({
      id: group, kind: "builtin", title: `${PROGRAMS[harness]}'s own tools`, description: `What ${PROGRAMS[harness]} can do without any MCP server.`,
      entries: [
        ...BUILTINS[harness].map((tool) => ({ id: `builtin:${harness}:${tool.name}`, title: tool.title, description: tool.description, group, risk: tool.risk, agents })),
        ...(sources.seen?.[harness] ?? []).filter((name) => !builtin(harness, name)).map((name) => ({ id: `builtin:${harness}:${name}`, title: name, description: "Seen in use. Switchyard does not know what it does.", group, risk: "act" as const, agents })),
      ],
    });
  }
  const server = (name: string, tools: { name: string; title?: string; description: string; risk: Risk }[], description: string, agents: string[], note?: string): CapabilityGroup => {
    const group = `mcp:${name}`;
    return {
      id: group, kind: "server", title: name, description,
      entries: [
        { id: `mcp:${name}:*`, title: `All of ${name}`, description: tools.length ? `Its ${tools.length} tools, and any it gets later.` : "Every tool it has.", group, risk: worst(tools.map((tool) => tool.risk)), agents, ...(note ? { note } : {}) },
        ...tools.map((tool) => ({ id: `mcp:${name}:${tool.name}`, title: tool.title || tool.name, description: firstSentence(tool.description), group, risk: tool.risk, agents })),
      ],
    };
  };
  for (const one of sources.mcp.list()) {
    const listing = sources.mcp.listing(one);
    groups.push(server(one.name, listing?.tools ?? [], `MCP server, set up in ${places(one)}.`, everyone, listing ? listing.error : "Its tools have not been looked up yet."));
  }
  for (const one of sources.mcp.seenServers()) {
    if (sources.mcp.find(one.name)) continue;
    groups.push(server(one.name, one.tools.map((name) => ({ name, description: "Seen in use.", risk: "act" as const })), `Seen in use by ${programName(one.client)} (a plugin or a connector of its own).`, sources.agents.filter((agent) => agent.harness === one.client).map((agent) => agent.id), "Only the tools an agent has used are listed."));
  }
  return groups;
}

const ORDER: Risk[] = ["observe", "act", "system", "outward"];
const worst = (risks: Risk[]): Risk => (risks.length ? risks.reduce((a, b) => (ORDER.indexOf(b) > ORDER.indexOf(a) ? b : a)) : "act");
const CLIENTS = { claude: "Claude Code", codex: "Codex", cursor: "Cursor", zed: "Zed", switchyard: "Switchyard" };
const places = (server: HubServer) => [...new Set(server.sources.map((source) => CLIENTS[source.client]))].join(" and ");
