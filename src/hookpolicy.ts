// What the hook answers when the daemon does not answer in time: the tool permissions the user set.
//
// The hook (src/hook.ts) gives the daemon a fraction of a second. Most of what the daemon says there
// can be left unsaid when it is late (who else works on a file, notes from the memory), and then the
// hook says nothing. A tool the user turned off, or wants to be asked about, cannot: a daemon that is
// busy must not let it through. So the daemon keeps a copy of the rules beside daemon.json
// (PolicyService writes it whenever they change), and the hook applies it itself when the daemon is
// late or gone (also when Switchyard was quit and daemon.json is deleted): off stays off, ask
// still asks. This file is that copy's shape and how it is applied;
// it reads one file and starts nothing, so the hook stays quick.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { projectRoot } from "./roots";

export const HOOK_POLICY_FILE = "hook-policy.json";

export interface HookRule {
  capability: string;
  agent?: string;
  /** The project's key (src/coord.ts projectKey), when the rule is for one project. */
  projectKey?: string;
  value: "on" | "ask" | "off";
  at: number;
}

export interface HookSnapshot {
  at: number;
  /** Why all agents are stopped, when they are. */
  frozen?: string;
  rules: HookRule[];
  /** Each program's built-in tools by the names its hook uses (lower case): the capability, its title, and whether it only looks. */
  builtins: Record<string, Record<string, { id: string; title: string; looks: boolean }>>;
  /** MCP servers: the names their tools are prefixed with, and what the user chose for them. */
  servers: { name: string; wires: string[]; off?: boolean; agents?: string[]; projectKeys?: string[] }[];
}

// ---- matching, shared with PolicyRules (src/policy.ts) so both decide alike ----

/** A capability pattern: whether an id fits it, and how specific it is. A whole id counts above any pattern. */
export function ruleMatcher(capability: string): { test: (id: string) => boolean; weight: number } {
  const pattern = capability.toLowerCase();
  if (!pattern.includes("*")) return { test: (id) => id === pattern, weight: Infinity };
  const regex = new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return { test: (id) => regex.test(id), weight: pattern.replace(/\*/g, "").length };
}

/** How narrow a rule's scope is: agent and project together, then the project, then the agent, then everyone. */
export const scopeLevel = (scope: { agent?: string; project?: string; projectKey?: string }) => (scope.project || scope.projectKey ? 2 : 0) + (scope.agent ? 1 : 0);

/** Whether `rule` decides over `best`: the narrower scope, then the more specific pattern, then the later rule. */
export function decidesOver(rule: { level: number; weight: number; at: number }, best: { level: number; weight: number; at: number } | undefined): boolean {
  return !best || rule.level > best.level || (rule.level === best.level && (rule.weight > best.weight || (rule.weight === best.weight && rule.at >= best.at)));
}

/** A project's key, as src/coord.ts spells it: projectRoot already gives the long name. */
const keyOf = (root: string) => {
  const plain = root.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? plain.toLowerCase() : plain;
};

// ---- the hook's side ----

export function readSnapshot(home: string): HookSnapshot | undefined {
  try {
    const snapshot = JSON.parse(readFileSync(join(home, HOOK_POLICY_FILE), "utf8")) as HookSnapshot;
    return Array.isArray(snapshot?.rules) && snapshot.builtins && Array.isArray(snapshot.servers) ? snapshot : undefined;
  } catch {
    return undefined;
  }
}

/** A refusal in the shape the program reads from its hook. */
export function refusal(program: string, event: string, reason: string): object {
  return program === "cursor" ? { permission: "deny", user_message: reason, agent_message: reason } : { hookSpecificOutput: { hookEventName: event, permissionDecision: "deny", permissionDecisionReason: reason } };
}

/** Whether the user's rules could refuse or question any tool: then a call the hook cannot read must not simply go ahead. */
export function restricts(snapshot: HookSnapshot): boolean {
  return snapshot.frozen !== undefined || snapshot.rules.some((rule) => rule.value !== "on") || snapshot.servers.some((one) => one.off || one.agents !== undefined || one.projectKeys !== undefined);
}

/**
 * The answer to a hook from the copy of the rules: a refusal or a question in the program's own
 * format, or undefined to say nothing. Only what the user set is applied; Switchyard's own tools
 * are left to the daemon, which decides about each call when it is made.
 */
export function fallbackVerdict(program: string, event: string, input: any, snapshot: HookSnapshot, gone = false): object | undefined {
  const point = event.toLowerCase();
  const shell = program === "cursor" && point === "beforeshellexecution";
  const mcpCall = program === "cursor" && point === "beforemcpexecution";
  if (point !== "pretooluse" && !shell && !mcpCall) return undefined;
  const name = shell ? "Shell" : String(input?.tool_name ?? "");
  if (!name || mcpCall || /^MCP:/i.test(name)) return undefined; // Cursor names an MCP tool without its server
  const builtin = snapshot.builtins[program]?.[name.toLowerCase()];
  let capability: string;
  let title: string;
  let server: HookSnapshot["servers"][number] | undefined;
  if (builtin) {
    capability = builtin.id;
    title = builtin.title;
  } else if (name.startsWith("mcp__")) {
    const rest = name.slice(5).toLowerCase();
    // The longest name first: "git__hub" before "git".
    const known = snapshot.servers.flatMap((one) => one.wires.map((wire) => ({ one, wire }))).sort((a, b) => b.wire.length - a.wire.length).find(({ wire }) => rest.startsWith(`${wire}__`));
    const at = rest.indexOf("__");
    const serverName = known?.one.name ?? (at > 0 ? name.slice(5, 5 + at) : "");
    const tool = known ? name.slice(5 + known.wire.length + 2) : at > 0 ? name.slice(5 + at + 2) : "";
    if (!serverName || !tool) return undefined;
    if (serverName === "switchyard" || serverName === "switchyard-tools") return undefined;
    server = known?.one;
    capability = `mcp:${serverName}:${tool}`;
    title = tool;
  } else {
    capability = `builtin:${program}:${name}`;
    title = name;
  }
  const cwd = typeof input?.cwd === "string" && input.cwd ? input.cwd : Array.isArray(input?.workspace_roots) ? String(input.workspace_roots[0] ?? "") : "";
  const key = cwd ? keyOf(projectRoot(cwd)) : undefined;
  const deny = (reason: string) => refusal(program, event, reason);

  if (snapshot.frozen !== undefined && !builtin?.looks) return deny(`The user stopped all agents${snapshot.frozen ? ` (${snapshot.frozen})` : ""}. Until they let you go on, only tools that look at this computer work. Wait, and do not try to get around it.`);
  if (server && (server.off || (server.agents && !server.agents.includes(program)) || (server.projectKeys && key && !server.projectKeys.includes(key)))) {
    return deny(`The user turned the MCP server "${server.name}" off for you in Switchyard. Do the work without it, or ask them to turn it on.`);
  }
  const id = capability.toLowerCase();
  let best: (HookRule & { level: number; weight: number }) | undefined;
  for (const rule of snapshot.rules) {
    if (rule.agent && rule.agent !== program) continue;
    if (rule.projectKey && rule.projectKey !== key) continue;
    const match = ruleMatcher(rule.capability);
    if (!match.test(id)) continue;
    const candidate = { ...rule, level: scopeLevel(rule), weight: match.weight };
    if (decidesOver(candidate, best)) best = candidate;
  }
  if (!best || best.value === "on") return undefined;
  if (best.value === "off") return deny(`The user turned "${title}" off in Switchyard's tool permissions. Do the work without it, or tell them what you need it for.`);
  const question = `You asked Switchyard to check with you before "${title}" is used.`;
  if (program === "claude") return { hookSpecificOutput: { hookEventName: event, permissionDecision: "ask", permissionDecisionReason: question } };
  if (shell) return { permission: "ask", user_message: question, agent_message: question };
  // Cursor asks about its commands at a point of their own, a moment later.
  if (program === "cursor" && name === "Shell") return undefined;
  // Codex, and Cursor for its other tools, cannot ask from a hook; the question cannot reach the app now either.
  // When Switchyard is not running at all, trying again is no use: say so, instead of a retry loop.
  if (gone) return deny(`The user is asked before "${title}" is used, and Switchyard is not running to ask them. Do the work without it, or tell them you need it and that Switchyard has to be started.`);
  return deny(`The user is asked before "${title}" is used, and Switchyard did not answer in time to ask them. Wait a little, then make exactly the same call again.`);
}
