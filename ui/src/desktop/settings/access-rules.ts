// The rules behind Tool permissions and MCP servers: what is listed, what a click sends, and how
// the page says where a value comes from. Nothing here reaches the daemon or the page, so
// tests/settings-access.test.ts checks it against the daemon's own rules.
import type { McpHub } from "../../../../src/mcphub";
import type { Capability, CapabilityGroup, PolicyRule, PolicyScope, PolicyValue } from "../../../../src/policy";
import type { PolicyService } from "../../../../src/policygate";
import type { Risk } from "../../../../src/toolbox/tooldef";

export type { Capability, CapabilityGroup, PolicyRule, PolicyScope, PolicyValue, Risk };

/** GET /policy/catalog. */
export interface Catalog { agents: { id: string; label: string; harness: string }[]; groups: CapabilityGroup[] }
/** GET /policy/effective: the value of each entry for one agent in one project, and the rule it comes from. */
export type Effective = ReturnType<PolicyService["effective"]>;
type EffectiveValue = Effective["values"][string];
/** GET /policy/mcp. */
export type McpView = ReturnType<McpHub["view"]>;
export type McpServer = McpView["servers"][number];

/** How much a tool can do (src/toolbox/tooldef.ts), in the words the page uses. */
export const RISKS: Record<Risk, { label: string; text: string }> = {
  observe: { label: "Looks", text: "Only looks at things" },
  act: { label: "Changes", text: "Changes things in the work or on the screen" },
  system: { label: "Computer", text: "Can change the computer itself" },
  outward: { label: "Outside", text: "Reaches people or services outside this computer" },
};

export type Show = "all" | "limited" | Risk;

export const scopeOf = (agent: string, project: string): PolicyScope => ({ ...(agent ? { agent } : {}), ...(project ? { project } : {}) });

// ---------------- the list ----------------

/** "mcp:<server>:*": the entry that stands for a whole server. The group's own control is that entry. */
export const isWhole = (entry: Pick<Capability, "id">): boolean => entry.id.startsWith("mcp:") && entry.id.endsWith(":*");

/** The groups as they are shown: only what the agent can have, what matches the words typed, and what "show" asks for. */
export function visibleGroups(groups: CapabilityGroup[], filter: { agent: string; query: string; show: Show }, valueOf: (id: string) => PolicyValue): CapabilityGroup[] {
  const words = filter.query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown: CapabilityGroup[] = [];
  for (const group of groups) {
    const mine = group.entries.filter((entry) => !filter.agent || entry.agents.includes(filter.agent));
    if (!mine.length) continue;
    const entries = mine.filter((entry) => {
      if (filter.show === "limited" ? valueOf(entry.id) === "on" : filter.show !== "all" && entry.risk !== filter.show) return false;
      const text = `${group.title} ${entry.title} ${entry.id} ${entry.description}`.toLowerCase();
      return words.every((word) => text.includes(word));
    });
    if (entries.length) shown.push({ ...group, entries });
  }
  return shown;
}

/** The one value everything has, or undefined when it differs. */
export function commonValue(values: PolicyValue[]): PolicyValue | undefined {
  return values.length && values.every((value) => value === values[0]) ? values[0] : undefined;
}

// ---------------- changing it ----------------

export interface PolicyRequest { path: "/policy/set" | "/policy/reset"; body: unknown }

/** The pattern that covers a whole group. An area of Switchyard's own tools has none: its names share nothing. */
export function groupPattern(group: Pick<CapabilityGroup, "id" | "kind">): string | undefined {
  if (group.kind === "switchyard") return "mcp:switchyard:*";
  return group.kind === "toolbox" ? undefined : `${group.id}:*`;
}

const lower = (text: string | undefined) => (text ?? "").toLowerCase();
/** Folders as the daemon compares them: case and the kind of slash do not matter on Windows. */
const folder = (path: string | undefined) => lower(path).replace(/\\/g, "/").replace(/\/+$/, "");
export const sameScope = (a: PolicyScope, b: PolicyScope): boolean => lower(a.agent) === lower(b.agent) && folder(a.project) === folder(b.project);

/**
 * What to send to give a whole group one value. A pattern keeps it to one rule and counts for
 * tools that come later. Rules for single tools beat the pattern, so those in the same scope are
 * brought along: in the same request when something is taken away, so there is no moment in
 * between, and cleared first when it is allowed.
 */
export function groupRequests(group: CapabilityGroup, value: PolicyValue, scope: PolicyScope, rules: PolicyRule[]): PolicyRequest[] {
  const pattern = groupPattern(group);
  if (!pattern) return [{ path: "/policy/set", body: { rules: group.entries.map((entry) => ({ capability: entry.id, scope, value })) } }];
  if (value === "on") return [{ path: "/policy/reset", body: { capability: pattern, scope } }, { path: "/policy/set", body: { capability: pattern, scope, value } }];
  const start = pattern.slice(0, -1).toLowerCase();
  const inside = rules.filter((rule) => sameScope(rule.scope, scope) && lower(rule.capability).startsWith(start) && lower(rule.capability) !== lower(pattern)).map((rule) => rule.capability);
  return [{ path: "/policy/set", body: { rules: [pattern, ...inside].map((capability) => ({ capability, scope, value })) } }];
}

// ---------------- saying where a value comes from ----------------

/** True when the value was set for exactly the agent and project looked at, so it can be taken back there. */
export function setHere(found: EffectiveValue | undefined, id: string, scope: PolicyScope): boolean {
  const rule = found?.rule as Pick<PolicyRule, "capability" | "scope"> | undefined;
  return Boolean(rule && lower(rule.capability) === lower(id) && sameScope(rule.scope, scope));
}

/** Where a value comes from, when it is not from here: a wider rule, or the server itself being off. */
export function origin(found: EffectiveValue | undefined, id: string, scope: PolicyScope, names: { agent: (id: string) => string; project: (path: string) => string }): string {
  if (!found) return "";
  if (found.by === "server") return "Off, because of what is chosen for the server under MCP servers.";
  if (found.by === "shell") return found.value === "off" ? "Off, because running commands is off." : "Asks, because running commands asks.";
  if (found.by === "default") return "Asks first until you allow it.";
  const rule = found.rule as Pick<PolicyRule, "capability" | "scope"> | undefined;
  if (!rule || setHere(found, id, scope)) return "";
  if (sameScope(rule.scope, scope)) {
    // The group's own pattern, or a wider one written by hand ("mcp:*").
    const whole = `${id.split(":").slice(0, 2).join(":")}:*`;
    return lower(rule.capability) === lower(whole) ? "Set for the whole group." : `Set by the rule for ${rule.capability}.`;
  }
  const who = rule.scope.agent ? names.agent(rule.scope.agent) : "every agent";
  return `Set for ${who}${rule.scope.project ? ` in ${names.project(rule.scope.project)}` : ""}.`;
}

/** Which scope counts first, as the daemon decides it (src/policy.ts): a project before an agent, both before either. */
const level = (scope: PolicyScope) => (scope.project ? 2 : 0) + (scope.agent ? 1 : 0);

/**
 * The narrower rules about one tool, which count before the one that is shown. Without this, "off"
 * for everyone would look like the last word while one agent still has it.
 */
export function exceptions(id: string, scope: PolicyScope, rules: PolicyRule[], names: { agent: (id: string) => string; project: (path: string) => string }): string {
  const found = rules.filter((rule) => {
    if (lower(rule.capability) !== lower(id) || level(rule.scope) <= level(scope)) return false;
    // About somebody or somewhere else than what is looked at: no exception to it.
    return !(scope.agent && rule.scope.agent && lower(rule.scope.agent) !== lower(scope.agent)) && !(scope.project && folder(rule.scope.project) !== folder(scope.project));
  }).map((rule) => `${rule.scope.agent ? names.agent(rule.scope.agent) : "every agent"}${rule.scope.project ? ` in ${names.project(rule.scope.project)}` : ""}: ${rule.value}`);
  return found.length ? `Different for ${found.slice(0, 3).join(", ")}${found.length > 3 ? ` and ${found.length - 3} more` : ""}.` : "";
}

// ---------------- MCP servers ----------------

/** Who gets a server, from its places and what the user chose. */
export function whoGets(server: Pick<McpServer, "enabled" | "choice" | "sources"> & Partial<Pick<McpServer, "transport" | "cwd" | "tools">>, names: { agent: (id: string) => string; project: (path: string) => string }): string {
  const { choice } = server;
  if (!server.enabled) {
    const why = choice.enabled === false ? undefined : server.sources.find((source) => source.why)?.why;
    return `Off${why ? `: ${why}` : ""}. No agent is given it.`;
  }
  // These two cannot be handed on (McpHub.forWorker): only a program that has it in its own settings starts it.
  if (server.transport === "stdio" ? server.cwd : server.tools?.state === "sign-in") return "Only the program it was set up in can use it.";
  const agents = choice.agents ? (choice.agents.length ? `Only ${choice.agents.map(names.agent).join(", ")}` : "No agent") : "Every agent";
  // A server set up inside one project belongs to that project, whatever is chosen here.
  const own = server.sources.every((source) => source.project) ? [...new Set(server.sources.map((source) => names.project(source.project!)))] : [];
  const projects = choice.projects ? choice.projects.map(names.project) : own;
  return `${agents} gets it${projects.length ? `, only in ${projects.join(", ")}` : choice.projects ? ", but in no project" : ""}.`;
}
