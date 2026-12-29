// Carries the tool permissions (src/policy.ts) out, wherever an agent's tool call can be stopped:
//
// - Switchyard's own tools: the toolbox asks here before each call, and so does the coordination
//   MCP server (src/mcp.ts).
// - Workers: a tool that is off is taken from the agent when its session starts, as far as its
//   program allows, and refused when it asks for permission; "ask" always reaches the user.
// - Agents started outside Switchyard: their hook (src/hook.ts) asks here before every tool. The
//   answer comes from memory, since the agent waits for it on each call.
//
// It also holds the kill switch and writes the action log. This is a guard rail for agents that
// mean well, not a cage: an agent with a shell runs as the user and could change these files.
import type * as acp from "@agentclientprotocol/sdk";
import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ActionLog, askArgs, safeArgs, safeOutcome, type Action } from "./actionlog";
import { HOME, harnessOf, type Launch } from "./config";
import type { Hub } from "./hub";
import { projectKey } from "./coord";
import { HOOK_POLICY_FILE, type HookSnapshot } from "./hookpolicy";
import { McpHub, wireName, type WorkerPlace } from "./mcphub";
import { BUILTINS, COORDINATION, HARNESSES, PolicyError, PolicyRules, builtin, builtinId, catalog, programName, type CapabilityGroup, type Harness, type PolicyValue } from "./policy";
import { projectRoot } from "./roots";
import { readJson, writeJson } from "./store";
import { ToolError, clientAgent, safeKey, type Caller } from "./toolbox/outputs";
import type { CallerClaim, Toolbox } from "./toolbox/service";
import { MAX_PERMISSION_DETAIL, questionWhole } from "./toolbox/misc";
import { shortLabel } from "./phone-marks";
import { allowedWhileFrozen, riskCovers, riskOf, scopeCovers, type CallFacts, type Risk, type Scope, type ToolDef } from "./toolbox/tooldef";
import { TOOLS, toolByName } from "./toolbox/tools";
import type { Task } from "./types";

/**
 * `asked`: the user was asked about this very call, and allowed it. `secrets`: a standing answer let it
 * through, and that answer was given to a question that named these stored secrets.
 */
export type Verdict = { allow: true; asked?: boolean; secrets?: string[] } | { allow: false; reason: string };

/**
 * A standing answer: a capability allowed for a caller up to a risk, and with a place, only there.
 * An answer for a family of tools (all that act on the user's screen) holds for each of them there.
 */
interface Grant {
  capability: string;
  risk: Risk;
  scope?: Scope;
  /**
   * Given to a question that was asked because the user wants to be asked about the agent's own
   * commands. Only such an answer covers a command: "Allow in explorer" given for a click is not an
   * answer for what is typed into the Run box.
   */
  shell?: boolean;
  /** The stored secrets the call that was answered named, by name: a call this answer covers may use them unasked. */
  secrets?: string[];
  /** When it was given, and an id to take it back by (the Computer page lists them). */
  at: number;
  id: string;
}

/** A standing answer as the app lists it. */
export interface GrantView {
  id: string;
  caller: string;
  who: string;
  taskId?: string;
  capability: string;
  title: string;
  risk: Risk;
  scope?: { kind: Scope["kind"]; value: string; label: string };
  shell?: boolean;
  secrets?: string[];
  at: number;
}
/** Standing answers kept per caller; the oldest go first. */
const MAX_GRANTS = 200;

/** One call of a tool, as the rules judge it: its arguments, who makes it, and what it is about. */
interface Call {
  args?: Record<string, unknown>;
  caller?: Caller;
  facts?: CallFacts;
}

/**
 * A capability's value and where it comes from: a rule of the user's, the server being off, the
 * default for a tool nobody set (`default`), or the agent's own command tool being off or ask (`shell`).
 */
export interface Resolved {
  value: PolicyValue;
  reason: string;
  by?: "server" | "rule" | "default" | "shell";
  rule?: { capability: string; scope: object };
  /**
   * For a default "ask", why: the call runs programs as the agent's own shell does (`shell`), or it
   * acts as the user, on their screen or in their browser, or changes the computer or reaches outside.
   */
  because?: "shell" | "user" | "risk";
}

/** The tool each program runs commands with: what the shell-like toolbox tools follow. */
const SHELLS: Record<Harness, string> = { claude: "Bash", codex: "shell", cursor: "Shell" };

/**
 * How long a call waits for the user before it is told to come again. The tools server gives a call
 * half a minute more than the tool itself may take, and Codex and Cursor end one after a minute.
 */
const ASK_WAIT_MS = 25_000;
/** A refusal is not asked about again for this long, so an agent that keeps trying does not keep asking. */
const DENIED_MS = 2 * 60_000;
const FROZEN_PATH = join(HOME, "frozen.json");
const SEEN_PATH = join(HOME, "tools-seen.json");
/** The answers that hold for one use. Jarvis gives only these two by voice (src/jarvis.ts, TOOL_ANSWERS). */
export const ALLOW_ONCE = "Allow once";
export const DENY = "Deny";
const OWN = new Set(["switchyard", "switchyard-tools"]);
/** A server's name as Claude Code writes it into the names of its tools. */
const claudeServer = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, "_");

export interface PolicyDeps {
  hub: Hub;
  toolbox: Toolbox;
  /** Tells the user, on the computer and the phone. */
  notify: (title: string, body: string) => void;
  log: (message: string) => void;
  /** The id coordination knows a session by: "task:<id>" for one Switchyard started. */
  identify: (tool: string, session?: string, subagent?: string) => string | undefined;
  /** Folders whose own MCP servers belong in the list. */
  folders: () => string[];
  rules?: PolicyRules;
  mcp?: McpHub;
  actions?: ActionLog;
}

interface Frozen {
  since: number;
  reason: string;
  /** The tasks the kill switch paused, which going on resumes. */
  paused: string[];
}

/** A call's arguments as a key: SHA-256 of their JSON. */
let argsDigest = (text: string): string => createHash("sha256").update(text).digest("hex");
/** For tests: another digest (one that makes calls meet, to show they stay apart). */
export function useArgsDigest(digest: ((text: string) => string) | undefined): void {
  argsDigest = digest ?? ((text) => createHash("sha256").update(text).digest("hex"));
}

export class PolicyService {
  readonly rules: PolicyRules;
  readonly mcp: McpHub;
  readonly actions: ActionLog;
  /**
   * Questions put to the user, by who asked about what with which arguments and what the call turned
   * out to act on (CallFacts.target), and the answers they offer.
   */
  private pending = new Map<string, { askId: string; caller: Caller; capability: string; args?: Record<string, unknown>; facts?: CallFacts; risk: Risk; scope?: Scope; scoped?: string; shell: boolean; secrets: string[]; base: string; always?: boolean; exact: string }>();
  /** Standing answers ("Allow for this task", "Allow on github.com for this session"), by caller. */
  private grants = new Map<string, Grant[]>();
  /** Who each caller with standing answers is, for the list of them. */
  private holders = new Map<string, { who: string; taskId?: string }>();
  private grantSeq = 0;
  private denied = new Map<string, number>();
  /** Questions Switchyard answered itself (a rule changed, an answer covered them): not the user's word on that call. */
  private auto = new Set<string>();
  /** Of those, the ones a standing answer covered (absorb): taking that answer back takes them back too. */
  private covered = new Set<string>();
  private asking = false;
  private seen: Record<string, string[]> = {};
  private seenTimer?: ReturnType<typeof setTimeout>;
  private frozen?: Frozen;

  constructor(private deps: PolicyDeps) {
    this.rules = deps.rules ?? new PolicyRules();
    this.mcp = deps.mcp ?? new McpHub(undefined, deps.folders);
    this.actions = deps.actions ?? new ActionLog();
    const saved = readJson<{ builtin?: Record<string, string[]>; servers?: { name: string; client: string; tools: string[] }[] }>(SEEN_PATH, {}, () => {});
    for (const harness of HARNESSES) this.seen[harness] = (saved.builtin?.[harness] ?? []).filter((name) => typeof name === "string");
    for (const server of saved.servers ?? []) for (const tool of server.tools ?? []) this.mcp.sawTool(server.client, server.name, tool);

    const { toolbox } = deps;
    toolbox.gate = (tool, caller, args, facts) => (tool.name === "ask_user" && this.decide(`mcp:switchyard-tools:${tool.name}`, caller).value === "ask" ? Promise.resolve({ allow: true }) : this.gate(`mcp:switchyard-tools:${tool.name}`, caller, args, ASK_WAIT_MS, facts));
    const heard = toolbox.onCall;
    toolbox.onCall = (record) => {
      heard(record);
      this.actions.add({ at: record.startedAt, kind: "call", tool: record.tool, risk: record.risk, caller: record.caller, taskId: record.taskId, args: safeArgs(record.tool, record.args, this.hide), ok: record.ok, outcome: safeOutcome(record.tool, record.text, this.hide), ms: record.ms, ...(record.images.length ? { images: record.images } : {}) });
    };
    toolbox.onTaskEnd((key) => this.forget(key));
    const kept = readJson<Frozen | null>(FROZEN_PATH, null, () => {});
    // Stopped before the daemon was started again: still stopped. What it paused is still paused.
    if (kept?.since) {
      this.frozen = { since: kept.since, reason: String(kept.reason ?? ""), paused: Array.isArray(kept.paused) ? kept.paused.map(String) : [] };
      toolbox.freeze(this.frozen.reason);
      if (toolbox.frozen) toolbox.frozen.since = kept.since;
      deps.hub.hold(true);
    }
    this.saveHookPolicy();
  }

  /**
   * The copy of the rules the hook applies by itself when the daemon is too busy to answer in time
   * (src/hookpolicy.ts): written whenever they, the MCP servers' choices or the stop change.
   */
  saveHookPolicy(): void {
    try {
      this.mcp.load();
    } catch {
      // the servers known so far
    }
    const snapshot: HookSnapshot = {
      at: Date.now(),
      ...(this.frozen ? { frozen: this.frozen.reason } : {}),
      rules: this.rules.list().map((rule) => ({
        capability: rule.capability, value: rule.value, at: rule.at,
        ...(rule.scope.agent ? { agent: rule.scope.agent } : {}), ...(rule.scope.project ? { projectKey: projectKey(rule.scope.project) } : {}),
      })),
      builtins: Object.fromEntries(HARNESSES.map((harness) => [harness, Object.fromEntries(BUILTINS[harness].flatMap((tool) => [tool.name, ...(tool.also ?? [])].map((name) => [name.toLowerCase(), { id: builtinId(harness, tool.name), title: tool.title, looks: tool.risk === "observe" }])))])),
      servers: [...new Set([...this.mcp.list().map((server) => server.name), ...this.mcp.seenServers().map((server) => server.name)])].map((name) => {
        const known = this.mcp.find(name);
        const choice = this.mcp.choice(known?.name ?? name);
        return {
          name: known?.name ?? name, wires: [...new Set([name, ...(known?.aliases ?? [])].map(wireName))],
          ...(choice.enabled === false ? { off: true } : {}), ...(choice.agents ? { agents: choice.agents } : {}),
          ...(choice.projects ? { projectKeys: choice.projects.map((folder) => projectKey(projectRoot(folder))) } : {}),
        };
      }),
    };
    try {
      writeJson(join(HOME, HOOK_POLICY_FILE), snapshot);
    } catch (err) {
      this.deps.log(`the hook's copy of the tool permissions could not be saved: ${(err as Error).message}`);
    }
  }

  /** Secrets the toolbox knows of (src/toolbox/secrets) are taken out of whatever is written down. */
  private hide = (text: string): string => (this.deps.toolbox as { redact?: (text: string) => string }).redact?.(text) ?? text;

  // ---------------- who, and what the rules say ----------------

  /** The agent a caller counts as: its task's, or the one its program is known by. */
  agentOf(caller: Pick<Caller, "client" | "taskId">): string {
    const task = caller.taskId ? this.deps.hub.get(caller.taskId) : undefined;
    if (task) return task.agent;
    return clientAgent(caller.client);
  }

  /** The program that runs an agent: a custom model's is Claude Code or Codex. */
  harnessOf(agent: string): string {
    const config = this.deps.hub.getConfig();
    const custom = config.agents[agent]?.custom;
    const model = custom ? config.custom_models?.[custom] : undefined;
    return model ? harnessOf(model) : agent;
  }

  private projectOf(caller: Pick<Caller, "cwd" | "roots" | "taskId">): string | undefined {
    const task = caller.taskId ? this.deps.hub.get(caller.taskId) : undefined;
    return task ? taskProject(task) : caller.cwd ?? caller.roots[0];
  }

  /**
   * What the user set for a capability, and in words why it is off. With a call (its arguments and
   * caller), the default of a tool that has none set is judged for that call: reading mail only looks,
   * sending it reaches people, and the desktop tools ask on the user's screen but not on an agent's own.
   */
  resolve(capability: string, agent: string, project?: string, call?: Call): Resolved {
    const shell = this.shellRule(capability, agent, project, call?.facts);
    // Off for running commands is off for every tool that runs them as freely; ask is at least ask.
    if (shell === "off") return { value: "off", by: "shell", reason: `The user turned "Run commands" off for you in Switchyard's tool permissions, and "${this.title(capability)}" runs commands too. Do the work without it, or tell them what you need it for.` };
    const own = this.ownRule(capability, agent, project, call);
    // Asked because the user asks about the agent's own commands: that is their setting, whatever the tool's own default.
    if (shell === "ask" && (own.value === "on" || (own.value === "ask" && own.by !== "rule"))) return { value: "ask", by: "shell", reason: "" };
    return own;
  }

  private ownRule(capability: string, agent: string, project?: string, call?: Call): Resolved {
    const server = serverOf(capability);
    if (server && !OWN.has(server) && this.mcp.chosenOff(server, agent, project)) {
      return { value: "off", by: "server", reason: `The user turned the MCP server "${server}" off for you in Switchyard. Do the work without it, or ask them to turn it on.` };
    }
    const rule = this.rules.decide(capability, agent, project);
    // A rule the user saved wins over every default.
    if (!rule) {
      const because = this.byDefault(capability, call);
      return because ? { value: "ask", by: "default", because, reason: "" } : { value: "on", reason: "" };
    }
    const where = [rule.scope.agent ? ` for ${this.label(agent)}` : "", rule.scope.project ? " in this project" : ""].join("");
    return {
      value: rule.value, by: "rule", rule: { capability: rule.capability, scope: rule.scope },
      reason: rule.value === "off" ? `The user turned "${this.title(capability)}" off${where} in Switchyard's tool permissions. Do the work without it, or tell them what you need it for.` : "",
    };
  }

  /**
   * What a tool is when the user set nothing for it. Switchyard's own tools that only look or work in
   * the agent's own space are on; those that change the computer, reach outside or use a secret ask,
   * and so do those that run programs like a shell or work on the user's own browser or screen.
   * Everything else (an agent's built-in tools, other MCP servers) is on, as their programs ask by themselves.
   * Answers why a call asks (Resolved.because), or undefined when it is on.
   */
  private byDefault(capability: string, call?: Call): Resolved["because"] | undefined {
    const [kind, owner, ...rest] = capability.split(":");
    const tool = kind === "mcp" && owner === "switchyard-tools" ? toolByName(rest.join(":")) : undefined;
    if (!tool) return undefined;
    // What the call turned out to be about: the user's own browser, say.
    if (call?.facts?.asks) return "user";
    const risk = riskOf(tool, call?.args);
    if (risk === "system" || risk === "outward") return "risk";
    const first = tool.asksFirst;
    // Without a caller (the panel, a worker's start) a tool that decides per call is shown as asking.
    // Those decide by whether the call acts on the user's own screen.
    if (typeof first === "function") return !call?.caller || first(this.deps.toolbox, call.caller, call.args ?? {}) ? "user" : undefined;
    if (!first) return undefined;
    return tool.shellLike ? "shell" : "user";
  }

  /**
   * For a tool that runs programs like a shell, or a call that does (keys typed into a console
   * window): "off" or "ask" when that is what the user set for the agent's own command tool.
   */
  private shellRule(capability: string, agent: string, project?: string, facts?: CallFacts): "off" | "ask" | undefined {
    const [kind, owner, ...rest] = capability.split(":");
    if (kind !== "mcp" || owner !== "switchyard-tools" || !(toolByName(rest.join(":"))?.shellLike || facts?.shellLike)) return undefined;
    const name = SHELLS[this.harnessOf(agent) as Harness];
    if (!name) return undefined;
    const value = this.rules.value(builtinId(this.harnessOf(agent), name), agent, project);
    return value === "on" ? undefined : value;
  }

  /**
   * The value for one call. A task the user lets act unasked (its permissions are "allow") is not
   * asked about the tools that ask by default only because they run programs as its own shell does:
   * the user said it may go ahead with that. Acting as the user (on their screen, in their signed-in
   * browser), changing the computer and reaching outside (sending mail, a secret) are still asked
   * about: "allow" is about the agent's own work, not the user's accounts. What the user set
   * themselves (a rule, the agent's command tool) still holds, and so does the kill switch.
   */
  private decide(capability: string, caller: Caller, args?: Record<string, unknown>, facts?: CallFacts): Resolved {
    const resolved = this.resolve(capability, this.agentOf(caller), this.projectOf(caller), { args, caller, facts });
    // A call asked about every time (a file that may run, handed to Windows) is asked about whatever else holds; off is still off.
    if (facts?.always) return resolved.value === "off" ? resolved : { value: "ask", by: "default", because: "user", reason: "" };
    if (resolved.value === "ask" && resolved.by === "default" && resolved.because === "shell" && this.unasked(caller)) return { value: "on", reason: "" };
    return resolved;
  }

  /**
   * Whether the caller is a task whose requests are approved without asking (Hub.allowsUnasked):
   * not in a turn something other than the app asked for, nor in a task started outside the app.
   */
  private unasked(caller: Pick<Caller, "taskId">): boolean {
    const task = caller.taskId ? this.deps.hub.get(caller.taskId) : undefined;
    if (!task) return false;
    return this.deps.hub.allowsUnasked(task);
  }

  private label(agent: string): string {
    return this.deps.hub.getConfig().agents[agent]?.label ?? programName(agent);
  }

  title(capability: string): string {
    const [kind, owner = "", ...rest] = capability.split(":");
    const name = rest.join(":");
    if (kind === "builtin") return builtin(owner, name)?.title ?? name;
    if (owner === "switchyard") return COORDINATION.find((tool) => tool.name === name)?.title ?? name;
    if (owner === "switchyard-tools") return toolByName(name)?.title ?? name;
    return `${name} (${owner})`;
  }

  /** How much a call can do. With its arguments, a tool whose risk depends on them (riskFor, from the extras part) is judged by them. */
  risk(capability: string, args?: Record<string, unknown>): Risk {
    const [kind, owner = "", ...rest] = capability.split(":");
    const name = rest.join(":");
    if (kind === "builtin") return builtin(owner, name)?.risk ?? "act";
    if (owner === "switchyard") return COORDINATION.find((tool) => tool.name === name)?.risk ?? "act";
    if (owner === "switchyard-tools") {
      const tool = toolByName(name);
      return tool ? (riskOf as (tool: ToolDef, args?: Record<string, unknown>) => Risk)(tool, args) : "act";
    }
    const server = this.mcp.find(owner);
    return (server ? this.mcp.listing(server) : undefined)?.tools.find((tool) => tool.name === name)?.risk ?? "act";
  }

  // ---------------- asking the user ----------------

  private forCaller = (caller: Caller) => (caller.taskId ? "Allow for this task" : "Allow for this session");

  /**
   * The standing answer that covers a call, if one does: the same capability (or family) and place,
   * no harsher risk, and for a call asked about as a command, an answer given as one.
   */
  private granted(key: string, capability: string, risk: Risk, scope?: Scope, shell = false): Grant | undefined {
    return (this.grants.get(key) ?? []).find((grant) => {
      if (!riskCovers(grant.risk, risk)) return false;
      if (shell && !grant.shell) return false;
      if (!grant.scope) return grant.capability === capability;
      if (!scope || !scopeCovers(grant.scope, scope)) return false;
      return grant.capability === capability || Boolean(grant.scope.family);
    });
  }

  private grant(caller: Pick<Caller, "key" | "label" | "taskId">, grant: Omit<Grant, "at" | "id">): void {
    const key = caller.key;
    const same = (one: Grant) => one.capability === grant.capability && one.risk === grant.risk && Boolean(one.shell) === Boolean(grant.shell) && JSON.stringify(one.scope) === JSON.stringify(grant.scope);
    const list = (this.grants.get(key) ?? []).filter((one) => !same(one));
    const made: Grant = {
      capability: grant.capability, risk: grant.risk, ...(grant.scope ? { scope: grant.scope } : {}), ...(grant.shell ? { shell: true } : {}), ...(grant.secrets?.length ? { secrets: grant.secrets } : {}),
      at: Date.now(), id: `g${Date.now().toString(36)}${(this.grantSeq++).toString(36)}`,
    };
    this.grants.set(key, [...list, made].slice(-MAX_GRANTS));
    this.holders.set(key, { who: caller.label, ...(caller.taskId ? { taskId: caller.taskId } : {}) });
  }

  /** The standing answers every caller holds now, newest first: for the Computer page. */
  listGrants(): GrantView[] {
    const out: GrantView[] = [];
    for (const [caller, list] of this.grants) {
      const holder = this.holders.get(caller) ?? { who: caller };
      for (const grant of list) {
        out.push({
          id: grant.id, caller, who: holder.who, ...(holder.taskId ? { taskId: holder.taskId } : {}), capability: grant.capability, title: this.title(grant.capability), risk: grant.risk,
          ...(grant.scope ? { scope: { kind: grant.scope.kind, value: grant.scope.value, label: grant.scope.label } } : {}),
          ...(grant.shell ? { shell: true } : {}), ...(grant.secrets?.length ? { secrets: grant.secrets } : {}), at: grant.at,
        });
      }
    }
    return out.sort((a, b) => b.at - a.at);
  }

  /** Takes standing answers back: one by its id, or all a caller holds. Answers how many went. */
  revokeGrants(caller: string, id?: string): number {
    const list = this.grants.get(caller) ?? [];
    const who = this.holders.get(caller)?.who;
    const kept = id ? list.filter((grant) => grant.id !== id) : [];
    const removed = list.length - kept.length;
    if (kept.length) this.grants.set(caller, kept);
    else {
      this.grants.delete(caller);
      this.holders.delete(caller);
    }
    if (removed) {
      // A question a standing answer closed by itself still lets its one call through: not once the answer is taken back.
      // Nor, when every answer is taken back, does an answer for more than once that is still
      // waiting to be taken on (absorb) come back with the caller's next call.
      for (const [key, open] of this.pending) {
        if (open.caller.key !== caller) continue;
        const answer = this.deps.toolbox.asks.get(open.askId)?.answer;
        const standing = !id && answer !== undefined && answer !== DENY && answer !== ALLOW_ONCE && !this.auto.has(open.askId);
        if (!this.covered.has(open.askId) && !standing) continue;
        this.pending.delete(key);
        this.covered.delete(open.askId);
      }
      this.actions.add({ kind: "permission", tool: id ? list.find((grant) => grant.id === id)!.capability : "standing-answers", caller, who, ok: false, outcome: id ? "You took back a standing answer." : "You took back every standing answer it had." });
    }
    return removed;
  }

  /** What a pending question's answer leaves standing, once it is known. */
  private keep(open: { caller: Caller; capability: string; risk: Risk; scope?: Scope; scoped?: string; shell: boolean; secrets: string[]; always?: boolean }, answer: string | undefined): void {
    if (answer === undefined || answer === DENY || answer === ALLOW_ONCE || open.always) return;
    const scoped = answer === open.scoped && open.scope;
    this.grant(open.caller, { capability: open.capability, risk: open.risk, ...(scoped ? { scope: open.scope } : {}), shell: open.shell, secrets: open.secrets });
  }

  /**
   * Takes on the standing answers a caller was given while it was doing something else: an answer
   * that came after its call gave up waiting holds for its next call, whatever that one is. The
   * question itself stays until the call it was about comes again, which is then allowed once.
   */
  private absorb(key: string): void {
    const mine = [...this.pending.values()].filter((open) => open.caller.key === key);
    for (const open of mine) this.keep(open, this.deps.toolbox.asks.get(open.askId)?.answer);
    // A question the answers now cover needs no answer of its own: the call it waits for goes ahead.
    for (const open of mine) {
      if (open.always || this.deps.toolbox.asks.get(open.askId)?.answer !== undefined || !this.granted(key, open.capability, open.risk, open.scope, open.shell)) continue;
      this.closeAsk(open.askId, ALLOW_ONCE);
      // Kept to the last 500, the oldest let go first: emptying the whole set would let calls whose
      // answer is taken back later still go through.
      while (this.covered.size >= 500) this.covered.delete(this.covered.values().next().value!);
      this.covered.add(open.askId);
    }
  }

  /**
   * Where a question stands: made now if it was not yet, and used up once its answer has been read.
   * Besides once and for the whole task (up to the call's risk), it offers the call's place when it
   * has one: a site, a program on the screen, a folder, the program a command starts.
   *
   * A question is about the call's arguments and what they turned out to act on (the window, the
   * tab, the program file): the same arguments aimed at another window later are another question,
   * and an "Allow once" given late for the first does not let the second through. The earlier
   * question, about a target that is no longer the one, is closed.
   */
  private settle(caller: Caller, capability: string, args: unknown, facts?: CallFacts, shell = false): { state: "allowed" | "denied" | "waiting"; askId?: string; error?: string; asked?: boolean; secrets?: string[] } {
    const risk = this.risk(capability, args && typeof args === "object" ? (args as Record<string, unknown>) : undefined);
    const argsText = JSON.stringify(args ?? {});
    const base = `${caller.key}|${capability}|${argsDigest(argsText)}`;
    // What the call acts on (bind) is part of the question too: a call made again after the user was
    // asked works it out afresh, and an answer given for one place must not let it act on another.
    const aim = facts ? { scope: facts.scope ? [facts.scope.kind, facts.scope.value, facts.scope.family ?? ""] : undefined, shellLike: Boolean(facts.shellLike), asks: Boolean(facts.asks), target: facts.target, bind: facts.bind } : {};
    const aimText = JSON.stringify(aim);
    // The call exactly: two calls whose digests met are still two questions (see slot).
    const exact = `${argsText}\0${aimText}\0${shell ? "shell" : ""}`;
    const key = this.slot(`${base}|${argsDigest(aimText)}|${shell ? "shell" : ""}`, exact);
    const open = this.pending.get(key);
    const ask = open ? this.deps.toolbox.asks.get(open.askId) : undefined;
    if (!open || ask?.answer === undefined) {
      this.absorb(caller.key);
      // No standing answer covers a call that is asked about every time.
      const hit = facts?.always ? undefined : this.granted(caller.key, capability, risk, facts?.scope, shell);
      if (hit) return { state: "allowed", ...(hit.secrets?.length ? { secrets: hit.secrets } : {}) };
      if (Date.now() - (this.denied.get(key) ?? 0) < DENIED_MS) return { state: "denied" };
    }
    if (open && ask?.answer !== undefined) {
      this.pending.delete(key);
      const allowed = ask.answer !== DENY;
      this.keep(open, ask.answer);
      if (!allowed) {
        if (this.denied.size > 500) this.denied.clear();
        this.denied.set(key, Date.now());
      }
      this.actions.add({ kind: "permission", tool: capability, risk, caller: caller.key, who: caller.label, taskId: caller.taskId, args: safeArgs(capability.split(":").at(-1)!, args, this.hide), ok: allowed, outcome: `You answered: ${ask.answer}` });
      return { state: allowed ? "allowed" : "denied", asked: allowed && !this.auto.has(ask.id) };
    }
    if (ask) return { state: "waiting", askId: ask.id };
    // The same call, asked about while it was aimed elsewhere: that question is about what is no longer the case.
    for (const [other, one] of this.pending) {
      if (one.base !== base || !one.exact.startsWith(`${argsText}\0`) || other === key || this.deps.toolbox.asks.get(one.askId)?.answer !== undefined) continue;
      this.pending.delete(other);
      this.closeAsk(one.askId, DENY);
    }
    // The user is shown the whole call. One too long to show is not asked about: it would be allowed unseen.
    const detail = this.detail(capability, args, facts);
    if (detail.length > MAX_PERMISSION_DETAIL) return { state: "denied", error: `This call is too long to show the user in full (${detail.length} characters), and they are not asked to allow what they cannot read. Split it into smaller calls.` };
    // The tool first and who asks last, so a long name cannot push the tool out of sight; a question
    // too long to count as whole anyway is answered for this one call only (Ask.complete).
    const question = `Use "${this.title(capability)}"? (${caller.label})`;
    const standing = questionWhole(question);
    const whole = facts?.always || (facts?.placeOnly && facts.scope) || !standing ? undefined : this.forCaller(caller);
    const scoped = facts?.scope && !facts.always && standing ? `Allow ${facts.scope.label} for this ${caller.taskId ? "task" : "session"}`.slice(0, 80) : undefined;
    try {
      this.asking = true;
      const made = this.deps.toolbox.asks.create(caller, { question, options: [ALLOW_ONCE, ...(scoped ? [scoped] : []), ...(whole ? [whole] : []), DENY], detail: detail || undefined, free_text: false, kind: "permission" });
      this.pending.set(key, { askId: made.id, caller, capability, ...(args && typeof args === "object" ? { args: args as Record<string, unknown> } : {}), ...(facts ? { facts } : {}), risk, scope: facts?.scope, scoped, shell, secrets: secretsNamed(capability.split(":").at(-1)!, args), base, exact, ...(facts?.always ? { always: true } : {}) });
      return { state: "waiting", askId: made.id };
    } catch (err) {
      if (err instanceof ToolError) return { state: "denied", error: `The user has to allow "${this.title(capability)}" first, and three questions of yours already wait for them. Wait for those answers.` };
      throw err;
    } finally {
      this.asking = false;
    }
  }

  /**
   * The key of a call's question: its digest, unless a question of another call holds that digest,
   * then the next free one. An answer is for the call it was asked about, compared in full.
   */
  private slot(key: string, exact: string): string {
    for (let n = 0; ; n++) {
      const candidate = n ? `${key}#${n}` : key;
      const open = this.pending.get(candidate);
      if (!open || open.exact === exact) return candidate;
    }
  }

  private isPending(askId: string): boolean {
    return [...this.pending.values()].some((one) => one.askId === askId);
  }

  /** The question's text under the title: what the call acts on, what a standing answer would cover, and every argument in full. */
  private detail(capability: string, args: unknown, facts?: CallFacts): string {
    const name = capability.split(":").at(-1)!;
    const shown = (askArgs(args, this.hide) ?? {}) as Record<string, unknown>;
    // The secrets the call uses, by name: one answer here is the answer for them as well (Caller.approved).
    const secrets = secretsNamed(name, shown);
    const lines = [
      facts?.about ?? "",
      secrets.length ? `It uses the stored secret${secrets.length === 1 ? "" : "s"} ${secrets.map((one) => `"${one}"`).join(", ")}. This answer covers that use too, and an answer for more than once covers it in the calls that answer allows; the agent does not see the value.` : "",
      describe(shown) ?? "",
    ];
    return lines.filter(Boolean).join("\n");
  }

  /** Whether the question just being made is one of these, so the daemon can tell the phone in the right way. */
  get isAsking(): boolean {
    return this.asking;
  }

  /** Whether a call only looks at this computer: all that may run while the kill switch is on. */
  private looksOnly(capability: string, args?: Record<string, unknown>): boolean {
    const [kind, owner, ...rest] = capability.split(":");
    const tool = kind === "mcp" && owner === "switchyard-tools" ? toolByName(rest.join(":")) : undefined;
    // Without its arguments a tool counts as what its riskiest call does.
    if (tool) return args ? allowedWhileFrozen(tool, args) : riskOf(tool) === "observe" && !tool.reachesOut;
    return this.risk(capability, args) === "observe";
  }

  /**
   * A task whose work is done, asked what the memory should keep (src/hub.ts remember), may use the
   * memory's tools and look around, nothing else: its turn is not a way to do more work unasked.
   */
  private remembering(taskId: string | undefined, capability: string, args?: Record<string, unknown>): string | undefined {
    if (!taskId || this.deps.hub.get(taskId)?.phase !== "remembering") return undefined;
    if (capability.startsWith("mcp:switchyard-tools:memory_") || (!capability.startsWith("mcp:") && this.looksOnly(capability, args))) return undefined;
    return "This task's work is done; in this last step only the memory's tools (memory_search, memory_read, memory_save, memory_edit) may be used. Save what you learned, then answer in one short line.";
  }

  private stopped(capability: string, args?: Record<string, unknown>): string | undefined {
    const { frozen } = this.deps.toolbox;
    if (!frozen || this.looksOnly(capability, args)) return undefined;
    return `The user stopped all agents${frozen.reason ? ` (${frozen.reason})` : ""}. Until they let you go on, only tools that look at this computer work. Wait, and do not try to get around it.`;
  }

  /** Decides about one call of one of Switchyard's own tools; for "ask" it waits for the user a while. */
  async gate(capability: string, caller: Caller, args: Record<string, unknown>, waitMs = ASK_WAIT_MS, facts?: CallFacts): Promise<Verdict> {
    const refuse = (reason: string): Verdict => {
      this.actions.add({ kind: "refused", tool: capability, risk: this.risk(capability), caller: caller.key, who: caller.label, taskId: caller.taskId, args: safeArgs(capability.split(":").at(-1)!, args, this.hide), ok: false, outcome: reason });
      return { allow: false, reason };
    };
    const stopped = this.stopped(capability, args) ?? this.remembering(caller.taskId, capability, args);
    if (stopped) return refuse(stopped);
    const now = this.decide(capability, caller, args, facts);
    if (now.value === "off") return refuse(now.reason);
    if (now.value === "on") return { allow: true };
    const shell = now.by === "shell";
    let state = this.settle(caller, capability, args, facts, shell);
    if (state.state === "waiting") {
      await this.deps.toolbox.asks.wait(state.askId!, waitMs, caller.signal);
      const answer = this.deps.toolbox.asks.get(state.askId!)?.answer;
      // The same call made twice at once waits for one question, and a caller that ended has none left.
      // The first to read the answer takes it; "Allow once" lets that one through and no other. The
      // others go through only on what now holds (a standing answer the user gave, the tool turned
      // on), and are otherwise asked about anew.
      if (answer !== undefined) {
        if (this.isPending(state.askId!)) state = this.settle(caller, capability, args, facts, shell);
        else if (answer === DENY) state = { state: "denied" };
        else {
          const again = this.decide(capability, caller, args, facts);
          state = again.value === "on" ? { state: "allowed" } : again.value === "off" ? { state: "denied" } : this.settle(caller, capability, args, facts, again.by === "shell");
        }
      }
    }
    if (state.state === "waiting") return { allow: false, reason: `The user is asked before "${this.title(capability)}" is used, and has not answered yet. Nothing was done. Call it again with the same arguments to keep waiting, or carry on with something else first.` };
    if (state.state === "denied") return state.error ? refuse(state.error) : { allow: false, reason: `The user did not allow "${this.title(capability)}" this time. Do the work without it, or tell them why you need it.` };
    // Much can happen while a question waits: everything stopped, or the tool turned off after all.
    const after = this.decide(capability, caller, args, facts);
    const late = this.stopped(capability, args) ?? (after.value === "off" ? after.reason : undefined);
    return late ? refuse(late) : { allow: true, ...(state.asked ? { asked: true } : {}), ...(state.secrets?.length ? { secrets: state.secrets } : {}) };
  }

  /** The same for a tool of the "switchyard" MCP server, which asks before each call. */
  check(tool: string, who: "full" | { scope: string }, claim: CallerClaim | undefined, args: Record<string, unknown>): Promise<Verdict> {
    return this.gate(`mcp:switchyard:${tool}`, this.deps.toolbox.caller(who, claim), args);
  }

  /**
   * What a worker's token is used for directly, checked again at the daemon's door: a worker does
   * not get around its tools server. Only "off" and the kill switch count here; "ask" was asked by the server.
   */
  scopedRefusal(taskId: string, method: string, path: string): string | undefined {
    const tool = routeTool(method, path);
    if (!tool) return undefined;
    const capability = `mcp:switchyard:${tool}`;
    const caller = this.deps.toolbox.caller({ scope: taskId });
    const now = this.decide(capability, caller);
    return this.stopped(capability) ?? (now.value === "off" ? now.reason : undefined);
  }

  /** A task's open question, in the shape of a permission request, for the phone. */
  taskAsk(taskId: string): NonNullable<Task["pendingPermission"]> | undefined {
    for (const { askId, caller } of this.pending.values()) {
      const ask = caller.taskId === taskId ? this.deps.toolbox.asks.get(askId) : undefined;
      if (!ask || ask.answer !== undefined) continue;
      return { id: ask.id, title: ask.question, detail: ask.detail, ...(ask.complete === false ? { complete: false } : {}), options: ask.options.map((name) => ({ optionId: name, name, kind: name === ALLOW_ONCE ? "allow_once" : name === DENY ? "reject_once" : "allow_always" })) };
    }
    return undefined;
  }

  answerAsk(askId: string, option: string): void {
    this.deps.toolbox.asks.answer(askId, option);
  }

  /** A caller is gone: what it was allowed ends with it, and its open questions need no answer any more. */
  private forget(key: string): void {
    this.grants.delete(key);
    this.holders.delete(key);
    for (const [id, one] of this.pending) {
      if (one.caller.key !== key) continue;
      this.pending.delete(id);
      this.closeAsk(one.askId, DENY);
    }
  }

  private closeAsk(askId: string, answer: string): void {
    if (this.deps.toolbox.asks.get(askId)?.answer !== undefined) return;
    if (this.auto.size > 500) this.auto.clear();
    this.auto.add(askId);
    try {
      this.deps.toolbox.asks.answer(askId, answer);
    } catch {
      // answered in the meantime
    }
  }

  /** After a change of the rules: a question about something that is now simply on or off answers itself. */
  private settleOpen(): void {
    for (const { askId, caller, capability, args, facts, always } of this.pending.values()) {
      // Judged on the call as it was asked about: without its arguments and what it acts on, a call
      // that asks only because of them (the user's own browser, another repository) would look on.
      const { value } = this.decide(capability, caller, args, facts);
      // A question asked every time is answered by the user, never by a tool being turned on; nor is
      // one about a particular place or target: the rule changed may not be about what it acts on.
      const aimed = Boolean(facts?.asks || facts?.scope || facts?.bind);
      if (value === "off" || (value === "on" && !always && !aimed)) this.closeAsk(askId, value === "on" ? ALLOW_ONCE : DENY);
    }
  }

  // ---------------- workers ----------------

  /**
   * What a worker starts with: the user's MCP servers its agent does not load by itself, and its
   * agent told, in the way its program takes it, which tools it does not have and which to ask about.
   */
  prepare(task: Task, launch: Launch): { launch: Launch; servers: acp.McpServer[]; notes: string[] } {
    const { agent } = task;
    const harness = this.harnessOf(agent);
    const project = taskProject(task);
    const place: WorkerPlace = { agent, harness, custom: Boolean(this.deps.hub.getConfig().agents[agent]?.custom), cwd: task.cwd, project };
    const { servers, skipped } = this.mcp.forWorker(place, (server) => this.resolve(`mcp:${server}:*`, agent, project).value === "off");
    const notes = [
      servers.length ? `MCP servers given to it: ${servers.map((server) => server.name).join(", ")}.` : "",
      ...skipped.filter((one) => /not found|folder of its own/.test(one.reason)).map((one) => `The MCP server ${one.name} was left out: ${one.reason}.`),
    ].filter(Boolean);

    const values = (Object.hasOwn(BUILTINS, harness) ? BUILTINS[harness as Harness] : []).map((tool) => ({ tool, value: this.resolve(`builtin:${harness}:${tool.name}`, agent, project).value }));
    const off = values.filter((one) => one.value === "off").map((one) => one.tool);
    const asked = values.filter((one) => one.value === "ask").map((one) => one.tool);
    if (off.length) notes.push(`Turned off for it: ${off.map((tool) => tool.title.toLowerCase()).join(", ")}.`);
    if (asked.length) notes.push(`You are asked before it uses: ${asked.map((tool) => tool.title.toLowerCase()).join(", ")}.`);

    // The tools of MCP servers one by one: those known from the server's own list, and those a rule names.
    const mcpTools = this.mcpCapabilities().map((id) => ({ server: serverOf(id)!, tool: id.split(":").slice(2).join(":"), value: this.resolve(id, agent, project).value })).filter((one) => one.value !== "on");
    if (harness === "claude") {
      const wire = (one: { server: string; tool: string }) => `mcp__${claudeServer(one.server)}__${one.tool}`;
      const disallowed = [...off.flatMap((tool) => [tool.name, ...(tool.also ?? [])]), ...mcpTools.filter((one) => one.value === "off").map(wire)];
      // Switchyard's own tools ask by themselves; asking here too would put the question twice.
      const ask = [...asked.flatMap((tool) => [tool.name, ...(tool.also ?? [])]), ...mcpTools.filter((one) => one.value === "ask" && !OWN.has(one.server)).map(wire)];
      if (disallowed.length || ask.length) launch = { ...launch, sessionMeta: claudeMeta(launch.sessionMeta, disallowed, ask) };
    } else if (harness === "codex") {
      const settings: Record<string, any> = {};
      if (off.some((tool) => tool.name === "shell")) settings.features = { shell_tool: false };
      if (off.some((tool) => tool.name === "web_search")) settings.web_search = "disabled";
      // Only servers Codex loads from its own settings can be changed there; naming another one would hide the one it is given.
      for (const server of this.mcp.list()) {
        if (!this.mcp.loadsItself(server, place)) continue;
        const name = server.sources.find((source) => source.client === "codex")!.name;
        const tools = mcpTools.filter((one) => one.server === server.name && one.value === "off" && one.tool !== "*").map((one) => one.tool);
        if (this.mcp.allows(server, agent, project) || this.resolve(`mcp:${server.name}:*`, agent, project).value === "off") (settings.mcp_servers ??= {})[name] = { enabled: false };
        else if (tools.length) (settings.mcp_servers ??= {})[name] = { disabled_tools: tools };
      }
      if (Object.keys(settings).length) launch = { ...launch, env: { ...launch.env, CODEX_CONFIG: JSON.stringify(merge(parse(launch.env?.CODEX_CONFIG ?? process.env.CODEX_CONFIG), settings)) } };
    }
    return { launch, servers, notes };
  }

  /** Every MCP capability that is known by name: servers, their listed tools, Switchyard's own tools, and what rules name. */
  private mcpCapabilities(): string[] {
    const ids = new Set<string>();
    for (const tool of TOOLS) ids.add(`mcp:switchyard-tools:${tool.name}`);
    for (const tool of COORDINATION) ids.add(`mcp:switchyard:${tool.name}`);
    for (const server of this.mcp.list()) {
      ids.add(`mcp:${server.name}:*`);
      for (const tool of this.mcp.listing(server)?.tools ?? []) ids.add(`mcp:${server.name}:${tool.name}`);
    }
    for (const server of this.mcp.seenServers()) for (const tool of server.tools) ids.add(`mcp:${server.name}:${tool}`);
    for (const rule of this.rules.list()) if (rule.capability.startsWith("mcp:") && rule.capability.split(":").length > 2 && !rule.capability.slice(0, -1).includes("*")) ids.add(rule.capability);
    return [...ids];
  }

  /** What a worker's permission request is about, and what the user set for it. */
  permission(task: Task, request: acp.RequestPermissionRequest): { value: PolicyValue; capability?: string; reason: string } {
    const capability = this.requested(task, request);
    const { frozen } = this.deps.toolbox;
    if (frozen && (!capability || !this.looksOnly(capability))) return { value: "off", capability, reason: "you stopped all agents" };
    if (!capability) return { value: "on", reason: "" };
    const { value } = this.resolve(capability, task.agent, taskProject(task));
    const server = serverOf(capability);
    // Switchyard's own tools put the question themselves, when they are called.
    if (value === "ask" && ((server && OWN.has(server)) || this.granted(`task-${task.id}`, capability, this.risk(capability)) !== undefined)) return { value: "on", capability, reason: "" };
    return { value, capability, reason: value === "off" ? "turned off in the tool permissions" : "" };
  }

  /** The answer to a worker's permission request, for the log; "allow always" holds for the task's rules as well. */
  decided(task: Task, title: string, capability: string | undefined, outcome: string, kind?: string): void {
    const allowed = kind ? kind.startsWith("allow") : false;
    if (kind === "allow_always" && capability) this.grant({ key: `task-${task.id}`, label: task.title, taskId: task.id }, { capability, risk: this.risk(capability) });
    this.actions.add({ kind: "permission", tool: capability ?? "unknown", risk: capability ? this.risk(capability) : undefined, caller: `task-${task.id}`, who: task.title, taskId: task.id, args: { title: safeOutcome("permission", title, this.hide) }, ok: allowed, outcome });
  }

  private requested(task: Task, request: acp.RequestPermissionRequest): string | undefined {
    const harness = this.harnessOf(task.agent);
    const call = request.toolCall as { toolCallId: string; title?: string | null; kind?: string | null; rawInput?: any; _meta?: any };
    const named = call._meta?.claudeCode?.toolName;
    if (typeof named === "string") return this.capabilityOf(harness, named);
    if ((request._meta as any)?.is_mcp_tool_approval) {
      // Codex asks for an MCP tool as if it were a command; the call it is about came just before, titled "server: tool".
      const before = task.log.findLast((entry) => entry.toolId === call.toolCallId)?.text.match(/^(.+?): (\S+)$/);
      const server = before?.[1] ?? call.rawInput?.serverName;
      const tool = before?.[2] ?? String(call.rawInput?.description ?? "").match(/tool ["“'`]([^"”'`]+)/)?.[1] ?? "*";
      return server ? `mcp:${this.mcp.find(String(server))?.name ?? server}:${tool}` : undefined;
    }
    if (!Object.hasOwn(BUILTINS, harness)) return undefined;
    const byKind: Record<string, Record<string, string>> = {
      claude: { execute: "Bash", edit: "Edit", delete: "Edit", move: "Edit", read: "Read", search: "Grep", fetch: "WebFetch" },
      codex: { execute: "shell", edit: "apply_patch", delete: "apply_patch", move: "apply_patch" },
      cursor: { execute: "Shell", edit: "Write", delete: "Delete", move: "Write", read: "Read", search: "Grep", fetch: "WebFetch" },
    };
    const name = byKind[harness]?.[String(call.kind ?? "")];
    return name ? builtinId(harness, name) : undefined;
  }

  /** The capability behind a tool's name, as Claude Code and Codex write it. */
  private capabilityOf(harness: string, name: string): string {
    const mcp = this.mcp.parseTool(name);
    return mcp ? `mcp:${mcp.server}:${mcp.tool}` : builtinId(harness, name);
  }

  // ---------------- sessions outside Switchyard: the hook ----------------

  /**
   * Answers the hook that runs before a tool: undefined to let it go on, or the refusal (or, where
   * the program can ask its user, the question) in the program's own format. Reads nothing from disk.
   */
  hook(program: Harness, event: string, input: any): object | undefined {
    const point = event.toLowerCase();
    const shell = program === "cursor" && point === "beforeshellexecution";
    const mcpCall = program === "cursor" && point === "beforemcpexecution";
    if (point !== "pretooluse" && !shell && !mcpCall) return undefined;
    const name = shell ? "Shell" : String(input?.tool_name ?? "");
    if (!name) return undefined;
    const capability = program === "cursor" && (mcpCall || /^MCP:/i.test(name)) ? this.cursorMcp(name.replace(/^MCP:\s*/i, ""), input) : this.capabilityOf(program, name);
    if (!capability) return undefined;
    this.remember(program, capability);

    const session = String((program === "cursor" ? input?.conversation_id ?? input?.session_id : input?.session_id) ?? "");
    const id = this.deps.identify(program, session);
    const task = id?.startsWith("task:") ? this.deps.hub.get(id.slice(5)) : undefined;
    const cwd = typeof input?.cwd === "string" && input.cwd ? input.cwd : Array.isArray(input?.workspace_roots) ? String(input.workspace_roots[0] ?? "") : "";
    const agent = task?.agent ?? program;
    const where = cwd ? cwd.split(/[\\/]/).filter(Boolean).at(-1) : undefined;
    const caller: Caller = task
      ? { key: `task-${task.id}`, label: shortLabel(task.title), taskId: task.id, cwd: task.cwd, roots: [task.cwd], client: agent }
      : { key: `session-${safeKey(session || "shared")}`, label: shortLabel(`${programName(program)}${where ? ` in ${shortLabel(where, 45)}` : ""}`), cwd: cwd || undefined, roots: cwd ? [cwd] : [], client: program };
    const args = shell ? { command: input?.command } : input?.tool_input ?? {};
    const deny = (reason: string, quiet = false) => {
      if (!quiet) this.actions.add({ kind: "hook", tool: capability, risk: this.risk(capability), caller: id ?? caller.key, who: caller.label, taskId: caller.taskId, args: safeArgs(name, args, this.hide), ok: false, outcome: reason });
      return program === "cursor" ? { permission: "deny", user_message: reason, agent_message: reason } : { hookSpecificOutput: { hookEventName: event, permissionDecision: "deny", permissionDecisionReason: reason } };
    };

    const stopped = this.stopped(capability, args && typeof args === "object" ? args : {}) ?? this.remembering(task?.id, capability, args && typeof args === "object" ? args : {});
    if (stopped) return deny(stopped);
    const now = this.resolve(capability, agent, task ? taskProject(task) : cwd || undefined);
    if (now.value === "off") return deny(now.reason);
    if (now.value === "on") return undefined;
    const server = serverOf(capability);
    // Switchyard's own tools put the question themselves; what was allowed for the whole task is not asked again.
    if ((server && OWN.has(server)) || this.granted(caller.key, capability, this.risk(capability, args && typeof args === "object" ? args : undefined)) !== undefined) return undefined;
    const question = `You asked Switchyard to check with you before "${this.title(capability)}" is used.`;
    if (program === "claude") return { hookSpecificOutput: { hookEventName: event, permissionDecision: "ask", permissionDecisionReason: question } };
    if (shell || mcpCall) return { permission: "ask", user_message: question, agent_message: question };
    // Cursor asks about these at a point of their own, a moment later.
    if (program === "cursor" && (name === "Shell" || /^MCP:/i.test(name))) return undefined;
    // Codex, and Cursor for its other tools, cannot ask from a hook. The question goes to Switchyard,
    // the call is refused for now, and the same call goes through once the user has allowed it.
    const state = this.settle(caller, capability, args);
    if (state.state === "allowed") return undefined;
    if (state.state === "denied") return deny(state.error ?? `The user did not allow "${this.title(capability)}" this time. Do the work without it.`);
    return deny(`The user is asked before "${this.title(capability)}" is used; the question is open in the Switchyard app. Wait a little, then make exactly the same call again: it goes through once they allow it.`, true);
  }

  /** Cursor names an MCP tool without its server; how the server is started or reached tells which it is. */
  private cursorMcp(tool: string, input: any): string | undefined {
    const known = this.mcp.serverBy({ url: input?.url, command: input?.command });
    if (known) return `mcp:${known}:${tool}`;
    if (toolByName(tool)) return `mcp:switchyard-tools:${tool}`;
    const only = this.mcp.serverOfTool(tool);
    if (only) return `mcp:${only}:${tool}`;
    return COORDINATION.some((one) => one.name === tool) && /switchyard/i.test(String(input?.command ?? "")) ? `mcp:switchyard:${tool}` : undefined;
  }

  /** A tool nobody listed is remembered the first time it is seen, so the user finds it in the panel. */
  private remember(program: Harness, capability: string): void {
    const server = serverOf(capability);
    if (server) {
      if (OWN.has(server)) return;
      const before = this.mcp.seenServers().find((one) => one.name === server)?.tools.length ?? 0;
      this.mcp.sawTool(program, server, capability.split(":").slice(2).join(":"));
      if ((this.mcp.seenServers().find((one) => one.name === server)?.tools.length ?? 0) === before) return;
    } else {
      const name = capability.split(":").slice(2).join(":");
      const list = (this.seen[program] ??= []);
      if (builtin(program, name) || list.includes(name) || list.length >= 100 || !/^[A-Za-z][\w.-]{0,60}$/.test(name)) return;
      list.push(name);
    }
    this.seenTimer ??= setTimeout(() => this.saveSeen(), 1000);
  }

  private saveSeen(): void {
    clearTimeout(this.seenTimer);
    this.seenTimer = undefined;
    try {
      writeJson(SEEN_PATH, { builtin: this.seen, servers: this.mcp.seenServers() });
    } catch {
      // seen again next time
    }
  }

  // ---------------- the kill switch ----------------

  /** Stops every agent: Switchyard's tasks are paused, nothing waiting starts, and every tool that does more than look is refused. */
  freeze(reason: string): Frozen {
    const { hub, toolbox, notify, log } = this.deps;
    toolbox.freeze(reason);
    hub.hold(true);
    const paused = new Set(this.frozen?.paused ?? []);
    for (const task of hub.list()) {
      if (task.status !== "running" && task.status !== "needs_approval") continue;
      try {
        hub.pause(task.id);
        paused.add(task.id);
      } catch (err) {
        log(`task ${task.id} could not be paused: ${(err as Error).message}`);
      }
    }
    const again = Boolean(this.frozen);
    this.frozen = { since: this.frozen?.since ?? toolbox.frozen?.since ?? Date.now(), reason, paused: [...paused] };
    this.saveFrozen();
    if (!again) {
      this.actions.add({ kind: "stop", tool: "stop-all", caller: "you", ok: true, outcome: `All agents stopped: ${reason}` });
      const count = paused.size;
      notify("All agents are stopped", `${count ? `${count} ${count === 1 ? "task was" : "tasks were"} paused. ` : ""}Agents may only look at things until you let them go on.`);
    }
    return this.frozen;
  }

  /** Lets the agents go on, and resumes the tasks the stop had paused. */
  unfreeze(): { resumed: string[] } {
    const { hub, toolbox, notify } = this.deps;
    const was = this.frozen;
    this.frozen = undefined;
    toolbox.unfreeze();
    this.saveFrozen();
    hub.hold(false);
    const resumed = (was?.paused ?? []).filter((id) => hub.get(id)?.status === "paused");
    for (const id of resumed) void this.resume(id);
    if (was) {
      this.actions.add({ kind: "stop", tool: "go-on", caller: "you", ok: true, outcome: "Agents may go on" });
      notify("Agents may go on", resumed.length ? `${resumed.length} ${resumed.length === 1 ? "task goes" : "tasks go"} on where ${resumed.length === 1 ? "it" : "they"} stopped.` : "Their tools work again.");
    }
    return { resumed };
  }

  /** A task that was paused a moment ago may still be stopping; it is asked again until it has. */
  private async resume(id: string): Promise<void> {
    for (let attempt = 0; attempt < 40; attempt++) {
      if (this.frozen || this.deps.hub.get(id)?.status !== "paused") return;
      try {
        this.deps.hub.unpause(id);
        return;
      } catch {
        await Bun.sleep(300);
      }
    }
    this.deps.log(`task ${id} could not be resumed after the stop; it is still paused`);
  }

  private saveFrozen(): void {
    this.saveHookPolicy();
    try {
      if (this.frozen) writeJson(FROZEN_PATH, this.frozen);
      else if (existsSync(FROZEN_PATH)) rmSync(FROZEN_PATH, { force: true });
    } catch (err) {
      this.deps.log(`the stop could not be saved: ${(err as Error).message}`);
    }
  }

  // ---------------- for the app and the command line ----------------

  groups(): CapabilityGroup[] {
    this.mcp.load();
    return catalog({ agents: this.agents(), tools: TOOLS, mcp: this.mcp, seen: this.seen });
  }

  private agents() {
    return Object.entries(this.deps.hub.getConfig().agents).map(([id, agent]) => ({ id, label: agent.label, harness: this.harnessOf(id) }));
  }

  /** The value of everything for one agent in one project, and the rule it comes from. */
  effective(agent: string, project?: string): { agent: string; project?: string; values: Record<string, { value: PolicyValue; by?: string; rule?: object }> } {
    const values: Record<string, { value: PolicyValue; by?: string; rule?: object }> = {};
    // An agent that is not in the roster (a program run by hand, say) is shown everything.
    const known = this.agents().some((one) => one.id === agent);
    for (const group of this.groups()) {
      for (const entry of group.entries) {
        if (known && !entry.agents.includes(agent)) continue;
        const { value, by, rule } = this.resolve(entry.id, agent, project);
        values[entry.id] = { value, ...(by ? { by } : {}), ...(rule ? { rule } : {}) };
      }
    }
    return { agent, ...(project ? { project: projectRoot(project) } : {}), values };
  }

  /** The daemon's /policy routes. Undefined for a path that is not one. */
  async route(method: string, path: string, body: any, query: URLSearchParams): Promise<unknown> {
    const post = method === "POST";
    if (path === "/policy" && !post) return { rules: this.rules.list(), frozen: this.frozen ?? null };
    if (path === "/policy/catalog" && !post) return { agents: this.agents(), groups: this.groups() };
    if (path === "/policy/effective" && !post) return this.effective((query.get("agent") ?? "").toLowerCase(), query.get("project") || undefined);
    if (path === "/policy/set" && post) {
      this.rules.set(Array.isArray(body.rules) ? body.rules : body);
      this.settleOpen();
      this.saveHookPolicy();
      return { rules: this.rules.list() };
    }
    if (path === "/policy/reset" && post) {
      const removed = this.rules.reset(body);
      this.settleOpen();
      this.saveHookPolicy();
      return { removed, rules: this.rules.list() };
    }
    if (path === "/policy/frozen" && !post) return { frozen: this.frozen ?? null };
    // The standing answers agents hold, and taking them back: the app's alone (src/peer.ts).
    if (path === "/policy/grants" && !post) return { grants: this.listGrants() };
    if (path === "/policy/grants/revoke" && post) {
      const caller = typeof body?.caller === "string" ? body.caller : "";
      if (!caller) throw new PolicyError('Say whose standing answers to take back ("caller").');
      const removed = this.revokeGrants(caller, typeof body.id === "string" && body.id ? body.id : undefined);
      return { removed, grants: this.listGrants() };
    }
    if (path === "/policy/actions" && !post) {
      const moment = (name: string) => {
        const given = query.get(name);
        const at = given ? (Number(given) || Date.parse(given)) : undefined;
        if (at !== undefined && !Number.isFinite(at)) throw new PolicyError(`"${name}" is a time in milliseconds or a date.`);
        return at;
      };
      return { actions: await this.actions.read({ since: moment("since"), until: moment("until"), task: query.get("task") || undefined, caller: query.get("caller") || undefined, limit: Number(query.get("limit")) || undefined }) };
    }
    if (path === "/policy/mcp" && !post) return this.mcp.view();
    if (path === "/policy/mcp/list" && post) {
      await this.mcp.listAll(Array.isArray(body.names) ? body.names.map(String) : typeof body.name === "string" ? [body.name] : undefined);
      return this.mcp.view();
    }
    if (path === "/policy/mcp/set" && post) {
      this.mcp.choose(String(body.name ?? ""), body);
      this.settleOpen();
      this.saveHookPolicy();
      return this.mcp.view();
    }
    if (path === "/policy/mcp/save" && post) {
      this.mcp.saveServer(String(body.name ?? ""), body.server ?? body);
      this.saveHookPolicy();
      return this.mcp.view();
    }
    if (path === "/policy/mcp/remove" && post) {
      this.mcp.removeServer(String(body.name ?? ""));
      this.saveHookPolicy();
      return this.mcp.view();
    }
    return undefined;
  }

  /** What a task did through Switchyard's tools, for its report: oldest first, without what only looked. */
  async taskActions(taskId: string, since: number): Promise<Action[]> {
    return (await this.actions.read({ task: taskId, since, limit: 2000 })).filter((action) => action.risk !== "observe" || !action.ok).reverse();
  }

  close(): void {
    if (this.seenTimer) this.saveSeen();
    this.actions.close();
  }
}

/** The project a task belongs to, also when it works in a copy of it. */
const taskProject = (task: Pick<Task, "projectRoot" | "worktree" | "cwd">) => projectRoot(task.projectRoot ?? task.worktree?.repo ?? task.cwd);

/** "mcp:<server>:<tool>" names a server; a built-in tool does not. */
const serverOf = (capability: string) => (capability.startsWith("mcp:") ? capability.split(":")[1] : undefined);

/** The tool of the "switchyard" server that a request with a worker's token stands for. */
function routeTool(method: string, path: string): string | undefined {
  const coord = path.match(/^\/coord\/(peers|claim|release|send|inbox)$/);
  if (coord) return coord[1];
  if (path === "/tasks" && method === "POST") return "delegate";
  if (path === "/custom-models/ask") return "ask_model";
  const action = path.match(/^\/tasks\/[^/]+\/([\w-]+)$/)?.[1];
  if (method !== "POST" || !action) return undefined;
  return { attach: "attach_image", capture: "capture_page", message: "task_message", interrupt: "task_message", cancel: "task_cancel", kill: "task_cancel" }[action];
}

/**
 * The hook runs before every tool, while coordination is about edits: for any other tool it is
 * told who is calling, but not which file, or reading a file would count as being about to change it.
 */
export function editsOnly(program: Harness, event: string, input: any): any {
  if (program === "codex" || event.toLowerCase() !== "pretooluse") return input;
  return /^(?:Edit|Write|MultiEdit|NotebookEdit|StrReplace|EditNotebook|Delete)$/.test(String(input?.tool_name ?? "")) ? input : { ...input, tool_input: {}, file_path: undefined };
}

/** The stored secrets a call names, by name, lowercased: what one answer to its question covers too. */
export function secretsNamed(tool: string, args: unknown): string[] {
  const given = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  const env = given.secret_env && typeof given.secret_env === "object" ? Object.values(given.secret_env as Record<string, unknown>) : [];
  const names = [given.secret, /^secret_/.test(tool) ? given.name : undefined, ...env].filter((one): one is string => typeof one === "string" && one.trim() !== "");
  return [...new Set(names)];
}

/** Arguments one to a line, in full, for the question the user is asked: nothing is cut, as what is allowed is what was shown. */
function describe(args: unknown): string | undefined {
  const entries = args && typeof args === "object" ? Object.entries(args) : [];
  return entries.filter(([, value]) => value !== undefined).map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`).join("\n") || undefined;
}

/** Claude Code's session settings with tools taken away and tools to ask about added to what is there. */
function claudeMeta(meta: Record<string, any> | undefined, disallowed: string[], ask: string[]): Record<string, unknown> {
  const options = meta?.claudeCode?.options ?? {};
  const settings = options.settings && typeof options.settings === "object" ? options.settings : {};
  return {
    ...meta,
    claudeCode: {
      ...meta?.claudeCode,
      options: {
        ...options,
        ...(disallowed.length ? { disallowedTools: [...new Set([...(options.disallowedTools ?? []), ...disallowed])] } : {}),
        ...(ask.length ? { settings: { ...settings, permissions: { ...settings.permissions, ask: [...new Set([...(settings.permissions?.ask ?? []), ...ask])] } } } : {}),
      },
    },
  };
}

function parse(text: string | undefined): Record<string, any> {
  try {
    const value = text ? JSON.parse(text) : {};
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

function merge(base: Record<string, any>, more: Record<string, any>): Record<string, any> {
  const out = { ...base };
  for (const [key, value] of Object.entries(more)) out[key] = value && typeof value === "object" && !Array.isArray(value) ? merge(out[key] && typeof out[key] === "object" ? out[key] : {}, value) : value;
  return out;
}
