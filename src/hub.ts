import { readFileSync, readdirSync } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, isAbsolute, join, relative } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { runCheck } from "./checks";
import { TASK_DIR, harnessOf, withCustomModels, type Config } from "./config";
import { agentLaunch, keysReady, listedModel, maskUrl, unavailableReason as customUnavailable, type Health } from "./custom";
import { narrowOptions } from "./freedom";
import { GitError, branchName, commit, diffOf, inspect, type CommitRequest, type RepoInfo } from "./gitops";
import { catalog } from "./models";
import { loadProjects, profileFor, saveProjects, type ProjectProfile } from "./projects";
import { HELPER_MARK } from "./insights";
import { prompt } from "./prompts";
import { detach } from "./memuse";
import { localFolder } from "./roots";
import type { PolicyService } from "./policygate"; // policy
import { captureScreen, capture, capturePage, imageDir, inside, keepImage, previewTarget, IMAGE_TYPES } from "./shots";
import { writeJson } from "./store";
import type { AgentInfo, CreateTaskRequest, FileChange, LogEntry, OptionChoice, Task, TaskImage, TaskSummary } from "./types";
import type { UsageSnapshot } from "./usage";
import { StartAborted, Worker } from "./worker";
import { commandOf } from "./waits";
import { stepFacts } from "./toolstep";
import { phoneMayAllow, shortLabel } from "./phone-marks";
import { WorktreeError, applyWorktree, discardWorktree, materializeWorktree, ownTaskCopy, prepareWorktree, removeWorktree, sealWorktree, sealWorktreeSync, worktreeDiff } from "./worktree";
import { existsSync, mkdirSync, rmSync } from "./files";

const MAX_LOG_ENTRIES = 500;
const MAX_ENTRY_CHARS = 20_000;
const MAX_CHANGED_FILES = 80;
const MAX_CHANGE_CHARS = 120_000;
const MAX_OUTPUT_CHARS = 60_000;
const SUMMARY_PROMPT_CHARS = 600;
const HISTORY_LOADED = 60;
const HARD_CANCEL_MS = 5000;
const LIMIT_EXHAUSTED = 0.995;
/** How long after a limit's reset time a waiting task starts, to let the provider catch up. */
const RESET_GRACE_MS = 90_000;
/** What an agent fails with when its subscription limit has run out. Errors are short and specific, so this can be broad. */
const LIMIT_ERROR = /you'?ve hit your [\w -]*limit|usage limit|rate[_ ]limit|limit reached|quota exceeded/i;
/**
 * What an agent writes instead of its work when its limit runs out. Its report can mention rate
 * limits for any number of reasons ("Added rate limit middleware"), so only the notices themselves count.
 */
const LIMIT_NOTICE = /you'?ve hit your [\w -]*limit|\b(?:usage|session|weekly|5-hour|five-hour) limit (?:reached|exceeded|hit)\b|\blimit reached\W{0,4}(?:resets?|try again)|\bquota (?:exceeded|exhausted)\b|\brate limit(?:ed)?\W{0,4}(?:try again|resets?) (?:in|at)\b/i;
/** While an agent works, its task is written to disk at most this often, so a crash loses little. */
const SAVE_EVERY_MS = 2000;
const MAX_IMAGES = 24;
const ONE_SHOT_TIMEOUT_MS = 120_000;
/** The step in which a finished task saves what it learned gets this long; the task then ends without it. */
const REMEMBER_MS = 3 * 60_000;
/** Switchyard's own memory tools, as the agents' adapters name them in a permission request. */
const MEMORY_TOOL = /^(?:(?:mcp|tool)[:\s]+)?(?:mcp__switchyard-tools__|switchyard-tools[./:\s]+)memory_\w+$/i;
/** Kinds of work that get before/after screenshots when the project has a preview. */
const VISUAL_KINDS = new Set(["ui", "frontend", "design"]);
const FINISHED = new Set(["done", "failed", "cancelled", "interrupted"]);
/** How long a request key keeps answering with the task it started. */
const KEY_TTL_MS = 24 * 3_600_000;
/** With no limit reading, an agent whose task ran into its limit this recently is treated as out of quota. */
const RECENT_LIMIT_MS = 20 * 60_000;

/** Something the outside world may want to hear about (notifications, the phone page). */
export type HubEvent = { type: "finished" | "needs_approval" | "pipeline" | "stuck"; task: Task; text: string };

interface Runtime {
  worker?: Worker;
  idleTimer?: ReturnType<typeof setTimeout>;
  /** Permission requests waiting for the user, oldest first. */
  permissions: { id: string; title: string; detail?: string; /** Every argument is in `detail` (permissionDetail). */ complete?: boolean; options: { optionId: string; name: string; kind: string }[]; resolve: (optionId: string | null) => void; /** The tool permissions say to ask: "allow everything" does not answer it. */ policy?: boolean }[];
  cancelRequested?: boolean;
  /** Timer of a scheduled task. */
  startTimer?: ReturnType<typeof setTimeout>;
  /** Counts turns, so a timer armed for one turn never acts on a later one. */
  turn: number;
  /** The task has ended and its isolated copy is being recorded; the status changes when that is done. */
  finishing?: boolean;
  /** The isolated copy being checked out, including its removal if the task ended meanwhile. */
  materializing?: Promise<void>;
  /** The user asked to pause: the turn is being stopped, and the task waits instead of ending. */
  pauseRequested?: boolean;
  /** The user interrupted the turn to say this instead; it is sent as soon as the agent has stopped. */
  redirect?: string;
  /** Who interrupted: a program or another agent, when it was not the user. */
  redirectFrom?: LogEntry["from"];
  /** The task of the agent that interrupted, when that was the agent that delegated this one. */
  redirectBy?: string;
  /** The turn was asked for by something other than the app (Hub.restrain): it asks before it acts. */
  narrow?: boolean;
  /**
   * The turn that ended last was one such (narrow is cleared when it ends): until the next turn
   * starts, what that turn left running is held to it (Hub.restrained).
   */
  endedNarrow?: boolean;
  /** The running agent was started without the options only the app may give, for such a turn. */
  workerNarrow?: boolean;
  /** The turn was stopped for running past its time limit, which is worth a notice. */
  timedOut?: boolean;
  /** Stops the project's check when the task is stopped. */
  checkAbort?: AbortController;
  /** A pending save of the task (see SAVE_EVERY_MS). */
  saveTimer?: ReturnType<typeof setTimeout>;
  /** Watches the turn: stuck reports and the turn time limit. */
  watchdog?: ReturnType<typeof setInterval>;
  /** When the agent last reported anything. */
  lastActivity?: number;
  /** A stuck report was sent for this turn. */
  toldStuck?: boolean;
  /** Stops the agent that is being started for this task, so a stop does not wait for it to come up. */
  starting?: AbortController;
  /** The work is done and reported; the agent is being asked what the memory should keep. */
  remembering?: boolean;
}

/** A request the caller got wrong; reported back as a 400 with the message. */
export class RoutingError extends Error {}

export class Hub {
  private tasks = new Map<string, Task>();
  private runtime = new Map<string, Runtime>();
  private waiters = new Map<string, Set<() => void>>();
  private active = 0;
  private queue: (() => void)[] = [];
  private seq = 0;
  private choices: Record<string, OptionChoice[]> = {};
  private projects: ProjectProfile[] = loadProjects();
  /** A task the user is composing elsewhere (sent from the editor) for the app to open. */
  draft: { id: string; prompt: string; cwd: string; byProgram?: boolean } | null = null;
  /** Called for events worth a notification. */
  onEvent: (event: HubEvent) => void = () => {};
  /** Called whenever a task reaches an end, after its own follow-up (checks, loop) has been decided. */
  onSettled: (task: Task) => void = () => {};
  /** Hears every update an agent sends about a task, as it comes; the task's report keeps the full record (src/report.ts). */
  onActivity: (task: Task, update: acp.SessionUpdate) => void = () => {};
  /** What a worker is told about the other agents in its project when it starts (src/coord.ts). Set by the daemon. */
  coordBrief: (task: Task) => string = () => "";
  /** What a worker is told of the memory bank when it starts (src/memoryagent.ts). Set by the daemon. */
  memoryBrief: (task: Task) => string = () => "";
  /** What a task is asked before it ends, when it has something to save; "" when it has not. Set by the daemon. */
  memoryWrapUp: (task: Task, since: { at: number; files: number; toolCalls: number }) => string = () => "";
  /** Folders in which a helper job (a plan, a commit message) runs now. */
  private helpers: string[] = [];
  /** Sessions of helper jobs (oneShot) lately: the live view leaves them out, as they are not the user's. */
  private helperSessions = new Set<string>();
  /** Messages from other agents that came while a task was not working, told at the start of its next turn. Set by the daemon. */
  turnNote: (task: Task) => string = () => "";
  /** The address and the token a worker's MCP server uses: valid only for that task and what it delegates. Set by the daemon. */
  scopeToken: (taskId: string) => { port: number; token: string } | undefined = () => undefined;
  // ---- policy (src/policygate.ts) ----
  /** The tool permissions: which tools and MCP servers a worker gets, and what it must ask for. Set by the daemon. */
  policy?: Pick<PolicyService, "prepare" | "permission" | "decided">;
  /** The kill switch: while held, no waiting task starts. */
  private held = false;
  hold(on: boolean): void {
    this.held = on;
    if (!on) this.pump();
  }
  // ---- end policy ----
  /** Whether a custom model's server answered at its last check (src/custom.ts). Set by the daemon. */
  customHealth: (id: string) => Health = () => ({ state: "unknown" });
  /** Asks a custom model's server again when the last check is too old to start a task on. Set by the daemon. */
  freshHealth: (id: string) => Promise<Health> = async (id) => this.customHealth(id);
  /**
   * Throws when the screen may not be pictured now: the user stopped all agents, or a window no
   * agent may see is open (the toolbox's screen guard). Set by the daemon.
   */
  screenGate: () => Promise<void> = async () => {};

  /** True when `id` is `scope` or was delegated, directly or further down, by it. */
  within(scope: string, id: string): boolean {
    for (let at = this.tasks.get(id), hops = 0; at && hops < 20; at = at.parentId ? this.tasks.get(at.parentId) : undefined, hops++) {
      if (at.id === scope) return true;
    }
    return false;
  }

  constructor(
    private config: Config,
    /** How a worker starts the Switchyard MCP server, so it can delegate further. */
    private mcpCommand: { command: string; args: string[] },
    /** Current subscription limits, used to avoid routing to an agent that has none left. */
    private limits: () => UsageSnapshot[] = () => [],
  ) {
    // custom models: each is in the roster as an agent of its own (config.ts), however the config was made
    this.config = withCustomModels(config);
    this.loadHistory();
  }

  /** How full a limit may get before the agent counts as having none left: all of it, less what Settings keeps unused. */
  private get spent(): number {
    return LIMIT_EXHAUSTED - (this.config.tasks?.reserve_percent ?? 0) / 100;
  }

  // ---- roster and routing ----

  private tightestLimit(agentId: string): AgentInfo["limit"] {
    const snapshot = this.limits().find((s) => s.provider === agentId && s.status === "ok");
    if (!snapshot?.windows.length) return undefined;
    const worst = snapshot.windows.reduce((a, b) => (b.used > a.used ? b : a));
    return { label: worst.label, used: worst.used, resetsAt: worst.resetsAt };
  }

  /** True when the agent's latest task to end ran into its limit a short while ago. */
  private recentlyLimited(agentId: string): boolean {
    let latest: Task | undefined;
    for (const task of this.tasks.values()) {
      if (task.agent === agentId && task.endedAt && FINISHED.has(task.status) && (!latest || task.endedAt > latest.endedAt!)) latest = task;
    }
    return Boolean(latest?.limitHit && Date.now() - latest.endedAt! < RECENT_LIMIT_MS);
  }

  agents(): AgentInfo[] {
    return Object.entries(this.config.agents).map(([id, agent]) => {
      const launch = agentLaunch(this.config, id, agent);
      // ---- custom models: the server they run on must answer ----
      const model = agent.custom ? this.config.custom_models?.[agent.custom] : undefined;
      const health = model ? this.customHealth(agent.custom!) : undefined;
      const unavailableReason = !agent.enabled ? "disabled in config" : "error" in launch ? launch.error : model ? customUnavailable(model, health!) : undefined;
      // The address is masked: this list reaches any program holding the token (/agents, /state, /settings).
      const custom: AgentInfo["custom"] = model ? { api: model.api, baseUrl: maskUrl(model.base_url), model: model.model, harness: harnessOf(model), state: health!.state, checkedAt: health!.checkedAt, latencyMs: health!.latencyMs } : undefined;
      // Its models are the ones chosen for it on its page; what the agent running it says it offers are Claude's or OpenAI's.
      const remembered = this.choices[id] ?? [];
      const choices = model
        ? [...(model.models.length ? [{ id: "model", name: "Model", values: model.models.map((m) => ({ value: m, name: m })) }] : []), ...remembered.filter((c) => c.id !== "model")]
        : catalog.merge(id, remembered); // toolchain: completed with the models the adapter itself reported (src/models.ts)
      // ---- end custom models ----
      return {
        id,
        label: agent.label,
        description: agent.description,
        kinds: agent.kinds,
        never: agent.never,
        enabled: agent.enabled,
        available: !unavailableReason,
        unavailableReason,
        running: [...this.tasks.values()].filter((t) => t.agent === id && !FINISHED.has(t.status) && t.status !== "scheduled" && t.status !== "paused").length,
        permissions: agent.permissions,
        defaults: model ? { ...agent.options, model: model.model } : agent.options,
        choices,
        // A custom model runs on the user's own server: no subscription limit applies to it.
        limit: model ? undefined : this.tightestLimit(id),
        recentlyLimited: this.recentlyLimited(id) || undefined,
        ...(custom ? { custom } : {}),
      };
    });
  }

  getConfig(): Config {
    return this.config;
  }

  /** Applies an edited config. Running tasks keep the settings they started with. */
  setConfig(config: Config): void {
    this.config = withCustomModels(config);
    this.pump(); // more tasks may be allowed at once now
  }

  hasActiveTasks(): boolean {
    return [...this.tasks.values()].some((t) => !FINISHED.has(t.status) && t.status !== "scheduled" && t.status !== "paused");
  }

  /** Picks the agent for a task: explicit choice first, then kind, then the default. */
  route(req: Pick<CreateTaskRequest, "agent" | "kind" | "manager">): { agent: string; reason: string } {
    const roster = this.agents();
    const usable = roster.filter((a) => a.available);
    const kind = req.kind?.trim().toLowerCase() || undefined;
    // Managers write "Codex" or " claude" as often as the id itself.
    const named = req.agent?.trim().toLowerCase();

    if (named && named !== "auto") {
      const chosen = roster.find((a) => a.id === named) ?? roster.find((a) => a.label.toLowerCase() === named);
      if (!chosen) throw new RoutingError(`Unknown agent "${req.agent}". Available: ${usable.map((a) => a.id).join(", ")}`);
      if (!chosen.available) throw new RoutingError(`Agent "${chosen.id}" is unavailable: ${chosen.unavailableReason}`);
      if (kind && chosen.never.includes(kind)) {
        const better = usable.find((a) => a.kinds.includes(kind));
        throw new RoutingError(`Agent "${chosen.id}" must not receive "${kind}" work.${better ? ` Use "${better.id}" instead.` : ""}`);
      }
      return { agent: chosen.id, reason: "chosen by manager" };
    }

    const allowed = usable.filter((a) => !kind || !a.never.includes(kind));
    if (!allowed.length) throw new RoutingError(`No available agent can take ${kind ? `"${kind}"` : "this"} work.`);
    // An agent whose subscription limit is used up would only fail; prefer one that can still work.
    // Without a reading of its limit (reading is off, or failed), a task of it that has just run
    // into the limit says the same.
    const withQuota = allowed.filter((a) => (a.limit ? a.limit.used < this.spent : !this.recentlyLimited(a.id)));
    const pool = withQuota.length ? withQuota : allowed;
    // A custom model whose server does not answer would have been picked: say it was passed over, and why.
    const down = roster.filter((a) => a.enabled && a.custom?.state === "down" && !a.available && (kind ? a.kinds.includes(kind) && !a.never.includes(kind) : a.id === this.config.default_agent));
    const skipped = (picked: string) => {
      const out = allowed.filter((a) => !pool.includes(a) && a.id !== picked).map((a) => a.label);
      const parts = [
        out.length ? `${out.join(" and ")} skipped, limit reached` : "",
        down.length ? `${down.map((a) => a.label).join(" and ")} skipped, ${down.length === 1 ? "its server does" : "their servers do"} not answer` : "",
      ].filter(Boolean);
      return parts.length ? `; ${parts.join("; ")}` : "";
    };

    // Budget mode: the protected agent keeps only the kinds of work reserved for it; everything
    // else goes to another agent when one is allowed to take it.
    const budget = this.config.budget;
    const spare = (picked: (typeof pool)[number]) => {
      if (!budget.enabled || picked.id !== budget.protect || (kind && budget.keep_kinds.includes(kind))) return undefined;
      return pool.find((a) => a.id !== budget.protect);
    };

    if (kind) {
      const specialist = pool.find((a) => a.kinds.includes(kind));
      if (specialist) {
        const instead = spare(specialist);
        if (instead) return { agent: instead.id, reason: `budget mode: sent to ${instead.label} to save ${specialist.label}'s limit` };
        return { agent: specialist.id, reason: `"${kind}" work routes to ${specialist.label}${skipped(specialist.id)}` };
      }
    }
    // Handing work back to the agent that is delegating it is rarely the intent.
    const fallback =
      pool.find((a) => a.id === this.config.default_agent && a.id !== req.manager) ??
      pool.find((a) => a.id !== req.manager) ??
      pool[0]!;
    const instead = spare(fallback);
    if (instead) return { agent: instead.id, reason: `budget mode: sent to ${instead.label} to save ${fallback.label}'s limit` };
    const why = kind ? `no specialist for "${kind}"; fell back to ${fallback.label}` : "default pick";
    return { agent: fallback.id, reason: `${why}${skipped(fallback.id)}` };
  }

  // ---- task lifecycle ----

  create(req: CreateTaskRequest): Task {
    // A folder on another computer is refused by its spelling first, before anything looks at it (localFolder).
    if (!req.reviewOf && !localFolder(req.cwd)) throw new RoutingError(`The working directory must be a folder on this computer's drives, such as C:\\code: ${String(req.cwd).slice(0, 300)}`);
    // The same request sent again (a retried call, a tool call repeated after a timeout) gets the
    // task the first one started, not a second one doing the same work.
    const key = typeof req.key === "string" && req.key.trim() ? req.key.trim().slice(0, 200) : undefined;
    if (key) {
      const earlier = [...this.tasks.values()].find((t) => t.key === key && t.manager === (req.manager ?? t.manager) && Date.now() - t.createdAt < KEY_TTL_MS);
      if (earlier) return earlier;
    }
    if (typeof req.agent === "string") req = { ...req, agent: req.agent.trim().toLowerCase() || undefined };
    if (req.pipeline) {
      const reviewer = this.agents().find((a) => a.id === String(req.pipeline!.reviewer ?? "").trim().toLowerCase());
      if (reviewer && !reviewer.available) throw new RoutingError(`The reviewer "${reviewer.id}" is unavailable: ${reviewer.unavailableReason}`);
      if (reviewer) req = { ...req, pipeline: { ...req.pipeline, reviewer: reviewer.id } };
    }
    const reviewed = req.reviewOf ? this.mustGet(req.reviewOf) : undefined;
    // A review needs no prompt from the caller: the brief is written from the reviewed task.
    const prompt = reviewed && !req.prompt?.trim() ? this.reviewBrief(reviewed, req.note) : req.prompt;
    if (typeof prompt !== "string" || !prompt.trim()) throw new RoutingError("The task is empty.");
    if (req.pipeline && !this.config.agents[req.pipeline.reviewer]) throw new RoutingError(`Unknown reviewer "${req.pipeline.reviewer}".`);
    const parent = reviewed ?? (req.parentId ? this.tasks.get(req.parentId) : undefined);
    const depth = (parent?.depth ?? 0) + 1;
    // The limit stops agents from delegating in circles; a review the user asks for is not that.
    if (!reviewed && depth > this.config.max_depth) throw new RoutingError(`Delegation depth limit (${this.config.max_depth}) reached; do this task yourself.`);
    // A review runs where the work is: the isolated copy while it exists, the project once it was applied.
    let cwd = !reviewed ? req.cwd : reviewed.worktree && reviewed.worktree.state !== "active" ? reviewed.worktree.repo : reviewed.cwd;
    if (reviewed?.worktree?.state === "discarded") throw new RoutingError("That task's changes were discarded, so there is nothing to review.");
    // Told by its spelling before anything looks at it: asking whether a folder on another computer
    // exists signs in to that computer (localFolder).
    if (!localFolder(cwd)) throw new RoutingError(`The working directory must be a folder on this computer's drives, such as C:\\code: ${String(cwd).slice(0, 300)}`);
    if (!existsSync(cwd)) throw new RoutingError(`Working directory does not exist: ${cwd}`);
    // The project's profile supplies defaults the caller did not set.
    const profile = profileFor(req.projectRoot ?? reviewed?.projectRoot ?? reviewed?.worktree?.repo ?? cwd, this.projects);
    const routed = this.route({ ...req, agent: req.agent && req.agent !== "auto" ? req.agent : !reviewed && profile?.agent ? profile.agent : req.agent });
    const { agent } = routed;
    const reason = !req.agent || req.agent === "auto" ? (profile?.agent === agent && !reviewed ? `${profile.name}'s default agent` : routed.reason) : routed.reason;
    // ---- custom models: a task started outside the app runs only a model the user listed ----
    // Its options.model goes to the server as it is (startWorker), and a paid server bills the
    // user's key for whichever model is named; the app may name any, as with a question (mustBeListed).
    const customId = this.config.agents[agent]?.custom;
    const custom = customId ? this.config.custom_models?.[customId] : undefined;
    const named = req.options?.model;
    if (req.outside === true && custom && named !== undefined && (typeof named !== "string" || !listedModel(custom, named))) {
      const offered = [...new Set([custom.model, ...custom.models].filter(Boolean))].join(", ");
      throw new RoutingError(`"${String(named)}" is not one of the models chosen for ${custom.label}. Use ${offered || "the one set in Settings > Custom models"}.`);
    }
    // ---- end custom models ----

    const id = `t${Date.now().toString(36)}${(this.seq++).toString(36)}`;
    let worktree: Task["worktree"];
    if ((req.isolate ?? profile?.isolate) && !reviewed) {
      try {
        ({ worktree, cwd } = prepareWorktree(id, cwd));
      } catch (err) {
        throw new RoutingError((err as Error).message);
      }
    }

    const task: Task = {
      id,
      // One line and LABEL_MAX at most, from every caller: the title names the task in the requests
      // the user is asked to allow, where a long one would push the request itself out of sight.
      title: shortLabel(req.title?.trim() || (reviewed ? `Review: ${reviewed.title}` : titleFrom(prompt))),
      prompt,
      agent,
      kind: req.kind,
      routeReason: reason,
      status: "queued",
      manager: reviewed || !parent ? req.manager : parent.agent,
      parentId: parent?.id,
      reviewOf: reviewed?.id,
      depth,
      cwd,
      options: req.outside === true && req.options ? narrowOptions(req.options).kept : req.options,
      worktree,
      createdAt: Date.now(),
      turns: 0,
      output: "",
      filesChanged: [],
      toolCalls: 0,
      log: [],
      changes: [],
      compareId: req.compareId,
      sessionId: req.resumeSession,
      resumedSession: req.resumeSession,
      batchId: req.batchId,
      projectRoot: req.projectRoot ?? reviewed?.projectRoot,
      planId: req.planId,
      stepId: req.stepId,
      // A task not started in the app asks, and goes without what only the app may give, from its first turn on.
      permissions: req.outside === true ? "ask" : req.permissions === "ask" || req.permissions === "allow" ? req.permissions : undefined,
      ...(req.outside === true ? { outside: true } : {}),
      capture: req.capture === true || undefined,
      screenOnFinish: (req.screenOnFinish === true && req.outside !== true) || undefined,
      key,
      pipeline: req.pipeline && !reviewed ? { reviewer: req.pipeline.reviewer, maxRounds: Math.min(Math.max(Math.round(req.pipeline.maxRounds ?? 2), 1), 5), round: 0, state: "building", ...(req.pipeline.everyTurn === true ? { everyTurn: true, edits: 0 } : {}) } : undefined,
    };
    this.tasks.set(id, task);
    this.runtime.set(id, { turn: 0, permissions: [] });
    const usual = task.outside ? narrowOptions(this.config.agents[agent]?.options).dropped : [];
    if (usual.length) this.log(task, { type: "info", text: `Started outside the app, so it asks before it acts and goes without ${this.config.agents[agent]?.label || agent}'s usual ${usual.join(", ")} setting.` });

    // An agent with no quota left would only fail. Hold the task until its limit resets instead.
    const limit = this.tightestLimit(agent);
    const resetAt = this.config.wait_for_reset && limit && limit.used >= this.spent && limit.resetsAt && limit.resetsAt > Date.now() ? limit.resetsAt + RESET_GRACE_MS : 0;
    const runAt = Math.max(resetAt, typeof req.runAt === "number" ? req.runAt : 0);
    if (runAt > Date.now() + 5000) {
      task.status = "scheduled";
      task.runAt = runAt;
      task.scheduledReason = resetAt >= runAt ? `Waiting for ${this.config.agents[agent]?.label ?? agent}'s ${limit!.label.toLowerCase()} limit to reset` : "Scheduled";
      this.persist(task);
      this.arm(task);
    } else {
      this.persist(task);
      this.start(task);
    }
    return task;
  }

  /** The first message an agent gets: the task, and everything it is told with it (src/prompts.ts). */
  private brief(task: Task, profile: ProjectProfile | undefined, agents: string): string {
    const reviewing = Boolean(task.reviewOf);
    return prompt("brief", {
      manager: task.manager,
      cwd: task.cwd,
      isolated: task.worktree ? prompt("isolated") : "",
      project: profile?.notes.trim() ? `About this project (${profile.name}), from its owner:\n${profile.notes.trim()}` : "",
      check: profile?.check && !reviewing ? `Your work will be checked with: ${profile.check}` : "",
      extra: prompt("extra"),
      pictures: reviewing ? "" : prompt("pictures"),
      tools: prompt("tools"),
      memory: this.memoryBrief(task),
      agents,
      task: task.prompt,
    });
  }

  /** What an agent would be told if it were given `text` in this folder now. */
  previewBrief(cwd: string, text: string): string {
    const task = { id: "preview", manager: "you", cwd, prompt: text || "(your task)" } as Task;
    return this.brief(task, this.profile(cwd), prompt("alone"));
  }

  /** Starts a task's first turn. */
  private start(task: Task): void {
    task.runAt = undefined;
    task.scheduledReason = undefined;
    if (task.status === "scheduled") task.status = "queued";
    const profile = profileFor(task.projectRoot ?? task.worktree?.repo ?? task.cwd, this.projects);
    const brief = this.brief(task, profile, task.reviewOf ? "" : this.coordBrief(task));
    // A task that continues an existing session, or one resuming after a limit, gets the message as it is:
    // the agent already has its instructions from before.
    const resume = task.resumePrompt;
    task.resumePrompt = undefined;
    if (resume && task.resumeRestrained && !task.restrainNext) this.restrain(task, "program", undefined, "saved");
    task.resumeRestrained = undefined;
    if (resume) void this.runTurn(task, resume, resume);
    else if (task.resumedSession && task.turns === 0) void this.runTurn(task, task.prompt, task.prompt);
    else void this.runTurn(task, brief, task.prompt);
  }

  /** Arms the timer of a scheduled task. Long waits are re-armed in steps, since timers cap at about 24 days. */
  private arm(task: Task): void {
    const rt = this.runtime.get(task.id);
    if (!rt || task.status !== "scheduled") return;
    clearTimeout(rt.startTimer);
    const wait = Math.max(0, (task.runAt ?? 0) - Date.now());
    rt.startTimer = setTimeout(() => {
      if (task.status !== "scheduled") return;
      if (Date.now() < (task.runAt ?? 0) - 1000) return this.arm(task);
      // The limit may still be exhausted (for example the weekly one behind the session one): wait again.
      const limit = this.tightestLimit(task.agent);
      if (this.config.wait_for_reset && limit && limit.used >= this.spent && limit.resetsAt && limit.resetsAt > Date.now()) {
        task.runAt = limit.resetsAt + RESET_GRACE_MS;
        if (!task.resumePrompt) task.scheduledReason = `Waiting for ${this.config.agents[task.agent]?.label ?? task.agent}'s ${limit.label.toLowerCase()} limit to reset`;
        this.persist(task);
        this.changed(task);
        return this.arm(task);
      }
      this.start(task);
    }, Math.min(wait, 6 * 3_600_000));
  }

  /**
   * Continues a task that a usage limit stopped. If the agent's limit has not reset yet, the task
   * waits for that moment and continues by itself; otherwise it continues now.
   */
  resume(id: string, automatic = false, from?: LogEntry["from"], by?: string): Task {
    const task = this.mustGet(id);
    if (!FINISHED.has(task.status)) throw new RoutingError(`Task ${id} is still ${task.status}.`);
    if (!task.sessionId) throw new RoutingError(`Task ${id} has no session to continue.`);
    if (task.worktree && task.worktree.state !== "active") throw new RoutingError(`The isolated copy of task ${id} was already ${task.worktree.state}, so it cannot continue.`);
    this.restrainFor(task, from, by);
    const limit = this.tightestLimit(task.agent);
    const label = this.config.agents[task.agent]?.label ?? task.agent;
    let at = 0;
    if (limit && limit.used >= this.spent && limit.resetsAt && limit.resetsAt > Date.now()) at = limit.resetsAt + RESET_GRACE_MS;
    // It ran into the limit a moment ago although the last reading did not show it as used up: readings lag. Give it time.
    // Asked for by the user, it is simply tried now.
    else if (automatic && task.limitHit && Date.now() - (task.endedAt ?? 0) < 120_000) at = Math.min(limit?.resetsAt && limit.resetsAt > Date.now() ? limit.resetsAt + RESET_GRACE_MS : Infinity, Date.now() + 20 * 60_000);
    if (at > Date.now() + 5000) {
      task.status = "scheduled";
      task.runAt = at;
      task.endedAt = undefined;
      task.error = undefined;
      task.resumePrompt = prompt("limit-reset");
      task.scheduledReason = `Continues when ${label}'s limit has reset`;
      this.persist(task);
      this.changed(task);
      this.arm(task);
      return task;
    }
    return this.send(id, prompt("limit-reset"), "resume");
  }

  /** Starts a scheduled task now instead of at its time. */
  startNow(id: string): Task {
    const task = this.mustGet(id);
    if (task.status !== "scheduled") throw new RoutingError(`Task ${id} is not scheduled.`);
    clearTimeout(this.runtime.get(id)?.startTimer);
    this.start(task);
    return task;
  }

  /** The brief a reviewer gets: what was asked, what was reported, what changed, and how to answer. */
  private reviewBrief(task: Task, note?: string): string {
    const relative = (file: string) => (file.startsWith(task.cwd) ? file.slice(task.cwd.length).replace(/^[\\/]/, "") : file);
    const files = task.filesChanged.length ? task.filesChanged.map((file) => `- ${relative(file)}`).join("\n") : "(none reported)";
    const check = task.check && task.check.status !== "running"
      ? `The project's check command (${task.check.command}) ${task.check.status} after its work.${task.check.status === "failed" ? `\nEnd of its output:\n${task.check.output?.slice(-1500) ?? ""}` : ""}`
      : "";
    return prompt("review", {
      agent: this.config.agents[task.agent]?.label ?? task.agent,
      task: task.prompt,
      report: task.output || "(it wrote no report)",
      files,
      check,
      note: note?.trim() ? `Pay particular attention to: ${note.trim()}` : "",
    });
  }

  /**
   * Sends a follow-up message into a finished task's session. A message `from` "program" did not
   * come from the app: the agent is told so, and that turn goes without what only the app gives
   * (restrain). One `from` "manager" is the agent that delegated the task (its task is `by`): the
   * agent is told it is that agent's, and it goes on with the freedom it already has.
   * `inApp`: the user wrote it in the app (see inAppTurn).
   */
  send(id: string, message: string, from?: LogEntry["from"], by?: string, inApp = false): Task {
    const task = this.mustGet(id);
    if (!message.trim()) throw new RoutingError("The message is empty.");
    // A paused task goes on with this message instead of the usual "continue".
    if (task.status === "paused") return this.unpause(id, message, from, by, inApp);
    if (!FINISHED.has(task.status)) throw new RoutingError(`Task ${id} is still ${task.status}; interrupt it to say something now, or wait for it.`);
    if (!task.sessionId) throw new RoutingError(`Task ${id} has no session to continue.`);
    if (task.worktree && task.worktree.state !== "active") throw new RoutingError(`The isolated copy of task ${id} was already ${task.worktree.state}, so it cannot continue.`);
    // Accepted: the turn that starts now carries the user's message alone.
    this.inAppTurn(task, inApp && !from);
    this.restrainFor(task, from, by);
    // A conversation is checked and reviewed turn by turn: a new message begins the loop again,
    // with the restraint of that message (a program's turn makes a loop whose turns are restrained too).
    // While the loop runs, the messages are its own (a failed check, a review) and change nothing here.
    const loop = task.pipeline;
    if (loop?.everyTurn && !["building", "reviewing", "fixing"].includes(loop.state)) {
      task.pipeline = { reviewer: loop.reviewer, maxRounds: loop.maxRounds, reviewId: loop.reviewId, everyTurn: true, round: 0, state: "building", edits: 0, ...(task.restrainNext ? { narrow: true } : {}) };
    }
    // The loop's own messages (a failed check, a review, a review asked for again) were not asked for
    // by anyone: they carry the restraint of the turn that started the round.
    const owner = task.pipeline ? task : task.reviewOf ? this.tasks.get(task.reviewOf) : undefined;
    if ((from === "check" || from === "review" || from === "loop") && owner?.pipeline?.narrow && !task.restrainNext) this.restrain(task, from, by, "loop");
    task.status = "queued";
    task.error = undefined;
    task.endedAt = undefined;
    void this.runTurn(task, this.told(message, from, by), message, from);
    return task;
  }

  /** What the agent is told when `from` sent it `message`: whose it is, when it is not the user's. */
  private told(message: string, from?: LogEntry["from"], by?: string): string {
    if (from === "program") return prompt("relayed", { message });
    if (from === "manager") return prompt("from-manager", { message, agent: this.managerName(by) });
    return message;
  }

  /** The agent that delegated a task, as the task and its agent are told it: its name and what it works on. */
  private managerName(by?: string): string {
    const manager = by ? this.tasks.get(by) : undefined;
    if (!manager) return "The agent that delegated this task to you";
    const title = manager.title.length > 80 ? `${manager.title.slice(0, 79)}…` : manager.title;
    return `${this.config.agents[manager.agent]?.label || manager.agent} (working on "${title}")`;
  }

  /** Who sent something, for the task's log: said after "Resumed", "Interrupted" and the like. */
  private sentBy(from?: LogEntry["from"], by?: string): string {
    return from === "manager" ? `by ${this.managerName(by)}, the agent that delegated it` : "from outside the app (the command line, a program or an agent)";
  }

  /**
   * Restrains the next turn of a task that something other than the app continues. The agent that
   * delegated a task continues it within the freedom it already has: it started the task, and
   * through its scoped token it can do nothing more. Unless its own turn is restrained, because
   * something other than the app continued it: what it passes on is restrained too.
   */
  /**
   * The names of the options a turn that goes without what only the app may give leaves out: the
   * task's own and the agent's usual ones (src/freedom.ts).
   */
  private withheld(task: Task): string[] {
    const agent = this.config.agents[task.agent];
    return [...new Set([...narrowOptions(task.options).dropped, ...narrowOptions(agent?.options).dropped])];
  }

  /**
   * The user, in the app, starts a turn of their own (`mine`): a turn something else asked for that
   * has not run yet (restrain) is the user's now, with the freedom the user gave the task. Called
   * only where a request has been accepted and the turn that starts carries nothing but what the
   * user said: never on a way back to waiting (scheduled, or a pause before its time), never for a
   * request that is refused, and never when what it goes on with came from outside the app (a
   * program's text added to a task that has not started, kept through a pause, or a program's turn
   * that was paused): the app's Resume lets that go on, it does not make it the user's. The
   * assistant's calls for a phone's command, which show the app's proof, are not the user's here
   * (continuesInApp).
   */
  private inAppTurn(task: Task, mine: boolean): void {
    if (!mine || !task.restrainNext) return;
    task.restrainNext = undefined;
    this.persist(task);
  }

  private restrainFor(task: Task, from?: LogEntry["from"], by?: string): void {
    if (from === "program" || (from === "manager" && (!by || this.restrained(by) || this.tasks.get(by)?.restrainNext))) this.restrain(task, from, by);
  }

  /**
   * Whether the task's latest turn, working or ended, was one something other than the app asked
   * for: what its agent asks for, or something that turn left running, gets no more than that turn had.
   */
  restrained(id: string): boolean {
    const rt = this.runtime.get(id);
    return Boolean(rt?.narrow || rt?.endedNarrow);
  }

  /**
   * Whether what a task's agent does now answers to something other than the app: the task was
   * started outside it, its latest turn (working or ended) was asked for outside it (restrained),
   * or such a turn is about to start. What it writes for every project (memory notes) is held back
   * then. An unknown task counts as held back.
   */
  heldBack(id: string): boolean {
    const task = this.tasks.get(id);
    return !task || Boolean(task.outside || task.restrainNext) || this.restrained(id);
  }

  /**
   * Sets aside, for the next turn only, what only the app may give a task, before something other
   * than the app continues it: approving its requests without asking, and options such as a mode
   * that acts unasked (src/freedom.ts). The token alone may start a task with neither, so continuing
   * one that has them must not borrow the user's trust. The task keeps them: the next turn the user
   * asks for in the app has them again, so a message from the command line does not take for good
   * what the user gave. The agent's usual settings that act unasked (a mode that bypasses its
   * prompts, a sandbox with full access) are set aside for that turn too: the user chose them for
   * the work they ask for, not for what any holder of the token asks.
   */
  restrain(task: Task, from: LogEntry["from"] = "program", by?: string, why?: "loop" | "limit" | "saved"): void {
    const dropped = this.withheld(task);
    // What it would approve by itself: its own setting, or else the agent's that it falls back to.
    const wide = (task.permissions ?? this.config.agents[task.agent]?.permissions) === "allow";
    // The turn is marked as one from outside the app even when the task has nothing of its own to
    // take back: the permission path never approves such a turn by itself (allowsUnasked), whatever
    // the task or the agent says, and what its agent passes on to a task it delegated is marked too.
    task.restrainNext = true;
    // A turn that is being interrupted for it asks from now on, too.
    const rt = this.runtime.get(task.id);
    if (rt) rt.narrow = true;
    if (!wide && !dropped.length) {
      this.persist(task);
      return;
    }
    const taken = [wide ? "asks before it acts" : "", dropped.length ? `goes without its ${dropped.join(", ")} setting` : ""].filter(Boolean).join(" and ");
    const text =
      why === "loop" ? `This turn of the review loop ${taken}: the turn that started the loop came from outside the app.`
      : why === "limit" ? `Going on after its limit, it ${taken}, as the turn that hit the limit did: that turn came from outside the app.`
      : why === "saved" ? `The message it waited with came from outside the app: that turn ${taken}.`
      : `Continued ${this.sentBy(from, by)}, not from the app: that turn ${taken}. A message from the app gives it back.`;
    this.log(task, { type: "info", text });
    this.persist(task);
    this.changed(task);
  }

  async cancel(id: string): Promise<Task> {
    const task = this.mustGet(id);
    const rt = this.runtime.get(id)!;
    if (FINISHED.has(task.status)) return task;
    // A paused task holds no turn (or one that is already being stopped): it simply ends.
    if (task.status === "scheduled" || (task.status === "paused" && !rt.pauseRequested)) {
      clearTimeout(rt.startTimer);
      task.paused = undefined;
      this.finish(task, "cancelled");
      return task;
    }
    rt.cancelRequested = true;
    rt.pauseRequested = false;
    rt.redirect = undefined;
    // The check is part of the task: stopping the task stops it too, and frees its slot.
    rt.checkAbort?.abort();
    for (const pending of rt.permissions.splice(0)) pending.resolve(null);
    // Still waiting for a slot, or about to: no agent is working on it, so it ends now rather than in a few seconds.
    if (task.status === "queued") {
      this.finish(task, "cancelled");
      return task;
    }
    // An agent that is still starting has not been given anything to stop gracefully: it is ended now.
    rt.starting?.abort();
    // A worker that ignores the cancel is stopped the hard way, but only if this same turn is still running.
    // The timer is armed first: an agent that stopped reading its input must not be able to block the cancel.
    const turn = rt.turn;
    setTimeout(() => {
      if (rt.turn !== turn || FINISHED.has(task.status)) return;
      rt.worker?.close();
      this.finish(task, "cancelled");
    }, HARD_CANCEL_MS);
    void rt.worker?.cancel();
    return task;
  }

  async cancelAll(): Promise<number> {
    // Tasks waiting for a limit to reset, or paused, are not running; "stop all" leaves them be.
    const active = [...this.tasks.values()].filter((t) => !FINISHED.has(t.status) && t.status !== "scheduled" && t.status !== "paused");
    await Promise.all(active.map((t) => this.cancel(t.id)));
    return active.length;
  }

  /**
   * Pauses a task. A scheduled one stops counting down; one waiting for a slot stays out of the
   * queue; a working one is stopped mid-turn, keeping its session, so Resume picks it up where it was.
   */
  pause(id: string): Task {
    const task = this.mustGet(id);
    const rt = this.runtime.get(id)!;
    if (FINISHED.has(task.status)) throw new RoutingError(`Task ${id} has already ended.`);
    if (task.status === "paused") return task;
    // Its turn is over and its isolated copy is being recorded: there is nothing left to pause, and a
    // pause asked for now would stay behind and stop the next turn the moment it began.
    if (rt.finishing) throw new RoutingError("It has just finished and its work is being recorded, so there is nothing to pause.");
    if (task.status === "scheduled") {
      clearTimeout(rt.startTimer);
      task.paused = { at: Date.now(), from: "scheduled", runAt: task.runAt };
      task.status = "paused";
      this.log(task, { type: "info", text: "Paused by you before it started" });
      this.persist(task);
      this.changed(task);
      return task;
    }
    const from = task.status === "queued" ? "queued" : "running";
    rt.pauseRequested = true;
    rt.redirect = undefined;
    task.paused = { at: Date.now(), from };
    task.status = "paused";
    task.pendingPermission = undefined;
    for (const pending of rt.permissions.splice(0)) pending.resolve(null);
    if (from === "running") {
      rt.checkAbort?.abort();
      // An agent that ignores the request is stopped the hard way; its session can still be resumed.
      const turn = rt.turn;
      setTimeout(() => {
        if (rt.turn === turn && rt.pauseRequested) rt.worker?.close();
      }, HARD_CANCEL_MS);
      void rt.worker?.cancel();
    }
    this.persist(task);
    this.changed(task);
    return task;
  }

  /**
   * Lets a paused task go on: with `message` when given, else with a plain "continue". Asked `from`
   * "program" or "manager", with a message or without, it is told and restrained as `send` does.
   * `inApp`: the user asked for it in the app (see inAppTurn).
   */
  unpause(id: string, message?: string, from?: LogEntry["from"], by?: string, inApp = false): Task {
    const task = this.mustGet(id);
    const rt = this.runtime.get(id)!;
    if (task.status !== "paused") throw new RoutingError(`Task ${id} is not paused.`);
    if (rt.pauseRequested) throw new RoutingError("It is still being paused; try again in a moment.");
    const paused = task.paused;
    task.paused = undefined;
    task.error = undefined;
    const said = message?.trim();
    const outside = from === "program" || from === "manager";
    // Paused before its time came: it goes back to waiting for that time, unless told something now.
    if (paused?.from === "scheduled" && paused.runAt && paused.runAt > Date.now() + 5000 && !said) {
      task.status = "scheduled";
      task.runAt = paused.runAt;
      this.persist(task);
      this.changed(task);
      this.arm(task);
      return task;
    }
    if (outside) this.restrainFor(task, from, by);
    this.log(task, { type: "info", text: outside ? `Resumed ${this.sentBy(from, by)}` : "Resumed by you" });
    // Never started: it starts now, with anything said meanwhile added to the task. A turn set aside
    // for a program stays so, also when the user resumes it in the app: what the program added to
    // the task is in what it starts with.
    if (!task.turns && !task.sessionId && !task.resumePrompt) {
      if (said) task.prompt = `${task.prompt}\n\nAdded before it started${outside ? ` (sent ${this.sentBy(from, by)}, not by the user)` : ""}: ${said}`;
      task.status = "queued";
      this.persist(task);
      this.start(task);
      return task;
    }
    // Paused while waiting for a slot: what it was about to be told is still to be said.
    const pending = task.resumePrompt;
    task.resumePrompt = undefined;
    // What it was about to be told came from outside the app: the app's Resume lets it go on, but
    // does not make that text the user's, so the turn that carries it stays restrained.
    if (pending && task.resumeRestrained && !task.restrainNext) this.restrain(task, "program", undefined, "saved");
    // The user's own turn: a message of theirs, with nothing a program said waiting before it. A
    // plain Resume of a program's turn that was paused goes on restrained (parkPaused).
    else this.inAppTurn(task, inApp && !outside && (pending ? !task.resumeRestrained : Boolean(said)));
    task.resumeRestrained = undefined;
    const told = said ? this.told(said, outside ? from : undefined, by) : undefined;
    const text = pending ? (told ? `${pending}\n\n${told}` : pending) : told ?? (outside ? prompt("resumed-relayed", { who: this.sentBy(from, by) }) : prompt("resumed"));
    task.status = "queued";
    task.endedAt = undefined;
    this.persist(task);
    void this.runTurn(task, text, said ?? (pending ? undefined : "Continue where you left off."), outside ? from : undefined);
    return task;
  }

  /** Stops a task at once: its agent's processes are ended without waiting for the agent to wind down. */
  kill(id: string): Task {
    const task = this.mustGet(id);
    const rt = this.runtime.get(id)!;
    if (FINISHED.has(task.status)) return task;
    clearTimeout(rt.startTimer);
    rt.cancelRequested = true;
    rt.pauseRequested = false;
    rt.redirect = undefined;
    rt.checkAbort?.abort();
    for (const pending of rt.permissions.splice(0)) pending.resolve(null);
    task.paused = undefined;
    this.log(task, { type: "info", text: "Stopped at once by you" });
    rt.starting?.abort();
    rt.worker?.close();
    this.finish(task, "cancelled");
    return task;
  }

  /**
   * Stops what the agent is doing and tells it `message` instead, in the same session. A task that
   * is not working takes the message the usual way: as a follow-up, or as what it resumes with.
   * `inApp`: the user said it in the app (see inAppTurn).
   */
  interrupt(id: string, message: string, from?: LogEntry["from"], by?: string, inApp = false): Task {
    const task = this.mustGet(id);
    const rt = this.runtime.get(id)!;
    const text = message.trim();
    const outside = from === "program" || from === "manager";
    if (!text) throw new RoutingError("The message is empty.");
    if (task.status === "paused") return this.unpause(id, text, from, by, inApp);
    if (FINISHED.has(task.status)) return this.send(id, text, from, by, inApp);
    // The turn is over and its work is being recorded; what is said now is a follow-up, said once it has ended.
    if (rt.finishing) throw new RoutingError("It has just finished and its work is being recorded. Send the message in a moment.");
    if (task.status === "scheduled" && !task.turns) {
      if (outside) this.restrainFor(task, from, by);
      task.prompt = `${task.prompt}\n\nAdded later${outside ? ` (sent ${this.sentBy(from, by)}, not by the user)` : ""}: ${text}`;
      this.persist(task);
      this.changed(task);
      return task;
    }
    if (task.status === "scheduled" || task.status === "queued") throw new RoutingError("The task is not working yet. Pause it and resume it with the message, or wait until it works.");
    // The turn it is told this in carries the user's words alone: a program's that waited is replaced.
    this.inAppTurn(task, inApp && !outside);
    if (outside) this.restrainFor(task, from, by);
    rt.redirect = text;
    rt.redirectFrom = outside ? from : undefined;
    rt.redirectBy = outside ? by : undefined;
    rt.pauseRequested = false;
    rt.checkAbort?.abort();
    for (const pending of rt.permissions.splice(0)) pending.resolve(null);
    this.log(task, { type: "info", text: outside ? `Interrupted ${this.sentBy(from, by)}` : "Interrupted by you" });
    const turn = rt.turn;
    setTimeout(() => {
      if (rt.turn === turn && rt.redirect) rt.worker?.close();
    }, HARD_CANCEL_MS);
    void rt.worker?.cancel();
    this.changed(task);
    return task;
  }

  /**
   * Sets whether this task's permission requests wait for you. Switching to "allow" answers any that
   * are waiting. `fromPhone`: the phone is held to what it may allow (src/phone-marks.ts). It may not
   * lift the restraint on a task started outside the app, nor on a turn a program asked for, and a
   * waiting request it cannot show whole keeps waiting for an answer at the computer.
   */
  setPermissions(id: string, mode: "allow" | "ask", fromPhone = false): Task {
    const task = this.mustGet(id);
    if (mode !== "allow" && mode !== "ask") throw new RoutingError('The mode is "allow" or "ask".');
    if (fromPhone && mode === "allow" && task.outside) throw new RoutingError("This task was started outside the app. To let it act without asking, set that on the computer.");
    task.permissions = mode;
    // Said in the app, "allow" is the user's trust: a task started outside the app has the agent's usual options again from its next start.
    if (mode === "allow") task.outside = undefined;
    this.log(task, { type: "info", text: mode === "ask" ? "You will be asked before it acts" : "Its requests are approved automatically from now on" });
    const rt = this.runtime.get(id);
    // Said in the app, it holds for a turn something else asked for, too. From the phone, that turn
    // still asks; the next one the user asks for does not.
    if (mode === "allow" && rt && !fromPhone) rt.narrow = rt.endedNarrow = false;
    if (mode === "allow" && rt?.permissions.length && !rt.narrow) {
      // What the tool permissions say to ask about keeps waiting for an answer, and so does, from the
      // phone, a request it cannot show whole.
      const keeps = (one: Runtime["permissions"][number]) => Boolean(one.policy) || (fromPhone && !phoneMayAllow(one));
      for (const pending of rt.permissions.splice(0, rt.permissions.length, ...rt.permissions.filter(keeps))) {
        if (keeps(pending)) continue;
        const allow = pending.options.find((o) => o.kind === "allow_once") ?? pending.options.find((o) => o.kind === "allow_always") ?? pending.options[0];
        this.log(task, { type: "info", text: `approved: ${pending.title}` });
        pending.resolve(allow?.optionId ?? null);
      }
      this.showNextPermission(task, rt);
    }
    this.persist(task);
    this.changed(task);
    return task;
  }

  /** Starts the same task again as a new one, on another agent or with a changed prompt when asked. */
  /**
   * `ask` is set when the request did not come from the app: the token alone may start a task but
   * not choose how much it does unasked, so a rerun asks before it acts, whatever the first run was given.
   */
  rerun(id: string, overrides: { agent?: string; prompt?: string; ask?: boolean } = {}): Task {
    const t = this.mustGet(id);
    const agent = overrides.agent?.trim() || t.agent;
    // A task that was started outside the app stays so when it is run again, whoever asks.
    const outside = overrides.ask || t.outside ? { outside: true } : {};
    if (t.reviewOf && this.tasks.has(t.reviewOf)) return this.create({ reviewOf: t.reviewOf, prompt: overrides.prompt?.trim() || undefined, agent, kind: "review", manager: "you", cwd: t.cwd, ...(overrides.ask ? { permissions: "ask" as const } : {}), ...outside });
    // An isolated copy's own folder is gone once the task is settled; the project it came from is not.
    const inner = t.worktree && t.cwd.toLowerCase().startsWith(t.worktree.path.toLowerCase()) ? t.cwd.slice(t.worktree.path.length).replace(/^[\\/]+/, "") : "";
    const cwd = t.worktree ? (inner ? join(t.worktree.repo, inner) : t.worktree.repo) : t.cwd;
    let options = agent === t.agent ? t.options : undefined;
    // The agent's own options that are not plainly harmless (a mode that bypasses its permission
    // prompts, say) are part of that freedom too (src/freedom.ts).
    if (overrides.ask && options) options = narrowOptions(options).kept;
    return this.create({
      prompt: overrides.prompt?.trim() || t.prompt, title: t.title, cwd, manager: "you", agent, kind: t.kind,
      options, isolate: Boolean(t.worktree) || undefined, projectRoot: t.projectRoot,
      permissions: overrides.ask ? "ask" : t.permissions, capture: t.capture, screenOnFinish: overrides.ask ? undefined : t.screenOnFinish,
      pipeline: t.pipeline ? { reviewer: t.pipeline.reviewer, maxRounds: t.pipeline.maxRounds } : undefined,
      ...outside,
    });
  }

  /** Attaches an image file to a task: one its agent made, or one in its folder. */
  attachImage(id: string, path: string, caption = "", source: TaskImage["source"] = "agent", alsoFrom: string[] = []): TaskImage {
    const task = this.mustGet(id);
    if ((task.images?.length ?? 0) >= MAX_IMAGES) throw new RoutingError(`A task holds at most ${MAX_IMAGES} pictures.`);
    const full = isAbsolute(path) ? path : join(task.cwd, path);
    const allowed = [task.cwd, task.worktree?.path, task.worktree?.repo, task.projectRoot, tmpdir(), ...alsoFrom /* toolbox: the task's own folder of browser pictures */].filter((folder): folder is string => Boolean(folder));
    let file: string;
    try {
      file = keepImage(task.id, full, allowed, `${source}${Date.now().toString(36)}${(this.seq++).toString(36)}`);
    } catch (err) {
      throw new RoutingError((err as Error).message);
    }
    const image: TaskImage = { file, caption: caption.trim().slice(0, 300), source, at: Date.now() };
    task.images = [...(task.images ?? []), image];
    this.log(task, { type: "info", text: `Picture attached${image.caption ? `: ${image.caption}` : ""}` });
    this.persist(task);
    this.changed(task);
    return image;
  }

  /**
   * Takes a picture for a task: of a page (an address, a file in its folder, or its project's
   * preview when none is given), or of this computer's screen. `shoot`, when given, takes the page's
   * picture in place of capturePage: the phone's holds what the page loads to the task's own (src/remote-capture.ts).
   */
  async captureFor(id: string, kind: "page" | "screen", target?: string, caption?: string, shoot?: (url: string, out: string) => Promise<boolean>): Promise<TaskImage> {
    const task = this.mustGet(id);
    if ((task.images?.length ?? 0) >= MAX_IMAGES) throw new RoutingError(`A task holds at most ${MAX_IMAGES} pictures.`);
    const dir = imageDir(task.id);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const name = `${kind}${Date.now().toString(36)}${(this.seq++).toString(36)}`;
    let file: string;
    if (kind === "screen") {
      // The same checks as an agent's screen_capture: not while the user has stopped the agents, and
      // not while a password manager or another private window is open on the screen.
      try {
        await this.screenGate();
      } catch (err) {
        throw new RoutingError((err as Error).message);
      }
      file = `${name}.jpg`;
      if (!(await captureScreen(join(dir, file)))) throw new RoutingError("The screen could not be captured. It comes out only while someone is signed in and the computer is not locked.");
    } else {
      const given = target?.trim();
      const profile = profileFor(task.projectRoot ?? task.worktree?.repo ?? task.cwd, this.projects);
      // Only web addresses and files inside the task's folder: a picture of anything else is not this task's.
      if (given && !/^https?:\/\//i.test(given) && !inside(isAbsolute(given) ? given : join(task.cwd, given), task.cwd)) throw new RoutingError("Give a web address (http or https), or a file inside the task's folder.");
      const url = given ? previewTarget(given, task.cwd) : profile?.preview ? previewTarget(profile.preview, task.cwd) : undefined;
      if (!url) throw new RoutingError("Give the address of the page, or set a preview page in the project's settings.");
      file = `${name}.png`;
      if (!(await (shoot ?? capturePage)(url, join(dir, file)))) throw new RoutingError("The page could not be captured. Is Edge or Chrome installed, and is the page reachable?");
    }
    const image: TaskImage = { file, caption: (caption ?? (kind === "screen" ? "The computer's screen" : target?.trim() || "Preview")).slice(0, 300), source: kind, at: Date.now() };
    task.images = [...(task.images ?? []), image];
    this.persist(task);
    this.changed(task);
    return image;
  }

  /** The file behind one of a task's pictures, and its type. */
  imageFile(id: string, file: string): { path: string; type: string } | undefined {
    const task = this.tasks.get(id);
    const image = task?.images?.find((candidate) => candidate.file === file);
    if (!task || !image) return undefined;
    const path = join(imageDir(task.id), image.file);
    return existsSync(path) ? { path, type: IMAGE_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream" } : undefined;
  }

  /** Answers the request being shown. `askId`, when given, must name that request. */
  resolvePermission(id: string, optionId: string | null, askId?: string): Task {
    const task = this.mustGet(id);
    const rt = this.runtime.get(id);
    const pending = rt?.permissions.shift();
    if (!rt || !pending) throw new RoutingError(`Task ${id} is not waiting for approval.`);
    if ((askId !== undefined && askId !== pending.id) || (optionId !== null && !pending.options.some((o) => o.optionId === optionId))) {
      rt.permissions.unshift(pending);
      throw new RoutingError("That answer does not belong to the request being shown; refresh and try again.");
    }
    pending.resolve(optionId);
    this.showNextPermission(task, rt);
    return task;
  }

  /**
   * Resolves when the task finishes or needs approval, or after timeoutMs. A question or a pause
   * the caller has already been told about (it was there when the wait began) does not end the
   * wait again: a manager that waits in a loop would otherwise be answered at once, every time,
   * and spend its turns asking.
   */
  wait(id: string, timeoutMs: number): Promise<Task> {
    const task = this.mustGet(id);
    const holding = () => (task.status === "needs_approval" ? `ask:${task.pendingPermission?.id}` : task.status === "paused" ? "paused" : undefined);
    let known = holding();
    // A scheduled task will not move for a while, so a waiter is told at once rather than held.
    const settled = () => {
      if (FINISHED.has(task.status) || task.status === "scheduled") return true;
      const now = holding();
      if (now === known) return false;
      // Once it has moved on, the same kind of hold later on is news again.
      known = undefined;
      return now !== undefined;
    };
    if (settled()) return Promise.resolve(task);
    return new Promise((resolve) => {
      const set = this.waiters.get(id) ?? new Set();
      this.waiters.set(id, set);
      const done = () => {
        clearTimeout(timer);
        set.delete(check);
        if (!set.size) this.waiters.delete(id);
        resolve(task);
      };
      const check = () => {
        if (settled()) done();
      };
      const timer = setTimeout(done, Math.max(0, timeoutMs));
      set.add(check);
    });
  }

  list(): TaskSummary[] {
    return [...this.tasks.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(({ log, changes, output, prompt, ...summary }) => ({ ...summary, prompt: prompt.length > SUMMARY_PROMPT_CHARS ? prompt.slice(0, SUMMARY_PROMPT_CHARS) : prompt }));
  }

  get(id: string): Task | undefined {
    return this.tasks.get(id);
  }

  /** Records which live agent delegated a task, once that is known. */
  delegatedBy(id: string, agent: string): void {
    const task = this.tasks.get(id);
    if (!task || task.managerSession === agent) return;
    task.managerSession = agent;
    this.persist(task);
  }

  /** The unified diff of an isolated task's work, for review before applying it. */
  async diff(id: string): Promise<string> {
    const task = this.mustGet(id);
    if (!task.worktree) throw new RoutingError(`Task ${id} did not run in an isolated copy.`);
    return task.worktree.state === "active" ? worktreeDiff(task.worktree) : "";
  }

  /** Resolves once nothing is being created for the task any more. A cancelled task can still have its copy on the way. */
  async quiesce(id: string): Promise<void> {
    await this.runtime.get(id)?.materializing?.catch(() => {});
  }

  /** Brings an isolated task's changes into the user's working tree. */
  apply(id: string): Promise<Task> {
    return this.settleWorktree(id, (task) => applyWorktree(task.worktree!));
  }

  /** Throws an isolated task's changes away. */
  discard(id: string): Promise<Task> {
    return this.settleWorktree(id, (task) => discardWorktree(task.worktree!));
  }

  private async settleWorktree(id: string, action: (task: Task) => Promise<void>): Promise<Task> {
    const task = this.mustGet(id);
    if (!task.worktree) throw new RoutingError(`Task ${id} did not run in an isolated copy.`);
    if (!FINISHED.has(task.status)) throw new RoutingError(`Task ${id} is still ${task.status}; stop it or wait for it first.`);
    const reviewers = [...this.tasks.values()].filter((t) => t.reviewOf === id && !FINISHED.has(t.status));
    if (reviewers.length) throw new RoutingError("A review of this task is still running in its folder; wait for it or stop it first.");
    // Workers hold the folder open (their working directory), and so do the idle workers of
    // finished reviews of this task. All of them have to go before the folder can.
    for (const [otherId, other] of this.tasks) {
      if (otherId === id || other.reviewOf === id) this.runtime.get(otherId)?.worker?.close();
    }
    try {
      await action(task);
    } catch (err) {
      if (err instanceof WorktreeError) throw new RoutingError(err.message);
      throw err;
    } finally {
      // Applying records its outcome on the task before it cleans up, so save it either way.
      this.persist(task);
      this.changed(task);
    }
    return task;
  }

  /** Removes finished tasks from the list and from disk. Tasks with unapplied isolated work are kept. */
  clearFinished(): { removed: number; kept: number } {
    let removed = 0;
    let kept = 0;
    for (const [id, task] of this.tasks) {
      if (!FINISHED.has(task.status)) continue;
      if (task.worktree?.state === "active") {
        kept++;
        continue;
      }
      const rt = this.runtime.get(id);
      clearTimeout(rt?.idleTimer);
      rt?.worker?.close();
      this.tasks.delete(id);
      this.runtime.delete(id);
      this.waiters.delete(id);
      rmSync(join(TASK_DIR, `${id}.json`), { force: true });
      removed++;
    }
    return { removed, kept };
  }

  shutdown(): void {
    for (const [id, rt] of this.runtime) {
      const task = this.tasks.get(id);
      if (task && !FINISHED.has(task.status) && task.status !== "scheduled" && task.status !== "paused") this.finish(task, "interrupted", true);
      if (task?.status === "paused") this.persist(task);
      clearTimeout(rt.idleTimer);
      clearTimeout(rt.startTimer);
      rt.starting?.abort();
      rt.worker?.close();
    }
  }

  // ---- the build, review and fix loop ----

  /**
   * Moves a loop forward when its builder or its reviewer finishes. `narrow`: the turn that ended
   * was one something other than the app asked for (Hub.restrain).
   */
  private advance(task: Task, narrow = false): void {
    try {
      this.onSettled(task);
    } catch (err) {
      console.error("a plan could not be advanced:", err);
    }
    try {
      const builder = task.pipeline ? task : task.reviewOf ? this.tasks.get(task.reviewOf) : undefined;
      if (!builder?.pipeline || !["building", "reviewing", "fixing"].includes(builder.pipeline.state)) return;
      // A turn of the loop that something other than the app asked for (a message to the builder or
      // the reviewer while it runs) restrains the rest of the round, as the turn that started it would.
      const ours = task === builder || builder.pipeline.reviewId === task.id;
      if (ours && narrow && !builder.pipeline.narrow) builder.pipeline = { ...builder.pipeline, narrow: true };
      const loop = builder.pipeline;
      const end = (state: "ready" | "exhausted" | "stopped", note: string) => {
        builder.pipeline = { ...loop, state, note };
        this.persist(builder);
        this.changed(builder);
        this.onEvent({ type: "pipeline", task: builder, text: note });
      };
      const label = (id: string) => this.config.agents[id]?.label ?? id;

      if (task === builder) {
        if (task.status !== "done") return end("stopped", `${label(task.agent)} did not finish (${task.status}).`);
        // In a conversation, a turn that changed no file (a question answered) has nothing to check
        // or review. It ends quietly: nobody needs to be told that nothing happened.
        if (loop.everyTurn && loop.state === "building" && !loop.edits) {
          builder.pipeline = { ...loop, state: "ready", note: "Nothing was changed in this turn, so there was nothing to review." };
          this.persist(builder);
          this.changed(builder);
          return;
        }
        // A failing check goes straight back to the builder: there is no point reviewing work that does not pass.
        if (task.check?.status === "failed") {
          if (loop.round >= loop.maxRounds) return end("exhausted", `The check still fails after ${loop.round} ${loop.round === 1 ? "round" : "rounds"} of fixes.`);
          builder.pipeline = { ...loop, round: loop.round + 1, state: "fixing", note: "Fixing a failed check." };
          this.send(builder.id, prompt("fix-check", { command: task.check.command, output: task.check.output?.slice(-3000) || "(no output)" }), "check");
          return;
        }
        builder.pipeline = { ...loop, state: "reviewing", note: `${label(loop.reviewer)} is reviewing.` };
        const existing = loop.reviewId ? this.tasks.get(loop.reviewId) : undefined;
        if (existing?.sessionId && FINISHED.has(existing.status)) {
          this.send(existing.id, prompt("review-again", { agent: label(builder.agent), report: builder.output || "(no report)" }), "loop");
        } else {
          // Without its own setting a reviewer takes its agent's, which may be "allow": it asks when the
          // builder was made to ask, or when the round was started from outside the app.
          // A builder started outside the app, or a round started from there, gives its reviewer none of the agent's usual options that act unasked either.
          const asks = builder.permissions === "ask" || loop.narrow;
          const outside = builder.outside || loop.narrow;
          const review = this.create({ reviewOf: builder.id, agent: loop.reviewer, kind: "review", manager: builder.manager, cwd: builder.cwd, ...(asks ? { permissions: "ask" as const } : {}), ...(outside ? { outside: true } : {}) });
          builder.pipeline = { ...builder.pipeline, reviewId: review.id };
        }
        this.persist(builder);
        this.changed(builder);
        return;
      }

      // The reviewer finished.
      if (loop.reviewId !== task.id) return;
      if (task.status !== "done") return end("stopped", `The review did not finish (${task.status}).`);
      const verdict = task.output.match(/VERDICT:\s*(READY|NEEDS CHANGES)/i)?.[1]?.toUpperCase();
      if (verdict === "READY") return end("ready", `${label(task.agent)} judged the work ready${loop.round ? ` after ${loop.round} ${loop.round === 1 ? "round" : "rounds"} of fixes` : ""}.`);
      if (!verdict) return end("stopped", "The reviewer gave no clear verdict; read its findings and decide.");
      if (loop.round >= loop.maxRounds) return end("exhausted", `${label(task.agent)} still asks for changes after ${loop.round} ${loop.round === 1 ? "round" : "rounds"}.`);
      if (builder.worktree && builder.worktree.state !== "active") return end("stopped", "The builder's isolated copy was closed, so it cannot continue.");
      builder.pipeline = { ...loop, round: loop.round + 1, state: "fixing", note: `${label(builder.agent)} is addressing the review.` };
      this.send(builder.id, prompt("fix-review", { agent: label(task.agent), review: task.output }), "review");
    } catch (err) {
      const builder = task.pipeline ? task : task.reviewOf ? this.tasks.get(task.reviewOf) : undefined;
      if (builder?.pipeline) {
        builder.pipeline = { ...builder.pipeline, state: "stopped", note: `The loop stopped: ${(err as Error).message}` };
        this.persist(builder);
        this.changed(builder);
      }
    }
  }

  /** Ends a loop where it stands. Tasks already running are left to finish. */
  stopPipeline(id: string): Task {
    const task = this.mustGet(id);
    if (!task.pipeline) throw new RoutingError(`Task ${id} is not in a loop.`);
    if (["building", "reviewing", "fixing"].includes(task.pipeline.state)) {
      task.pipeline = { ...task.pipeline, state: "stopped", note: "Stopped by you." };
      this.persist(task);
      this.changed(task);
    }
    return task;
  }

  // ---- budget, projects, helper jobs, commits ----

  /** Session options the protected agent runs with while budget mode is on. */
  private budgetOptions(agentId: string): Record<string, string> {
    const { enabled, protect, effort } = this.config.budget;
    return enabled && agentId === protect && effort ? { effort, reasoning_effort: effort } : {};
  }

  getProjects(): ProjectProfile[] {
    return this.projects;
  }

  setProjects(input: unknown): ProjectProfile[] {
    try {
      return (this.projects = saveProjects(input));
    } catch (err) {
      throw new RoutingError((err as Error).message);
    }
  }

  profile(folder: string): ProjectProfile | undefined {
    return profileFor(folder, this.projects);
  }

  /**
   * Asks an agent one question and returns its answer. Used for small helper jobs such as
   * writing a commit message; it is not listed as a task and the agent is closed afterwards.
   * `signal` stops it early (the user no longer wants the answer): the agent is closed and the call fails.
   */
  async oneShot(agentId: string, cwd: string, question: string, options: { timeoutMs?: number; thorough?: boolean; signal?: AbortSignal } = {}): Promise<string> {
    const agent = this.config.agents[agentId];
    if (!agent) throw new RoutingError(`Unknown agent "${agentId}".`);
    if (agent.custom) await keysReady().catch(() => {});
    const launch = agentLaunch(this.config, agentId, agent);
    if ("error" in launch) throw new RoutingError(launch.error);
    let text = "";
    this.helpers.push(cwd);
    const over = () => this.helpers.splice(this.helpers.indexOf(cwd), 1);
    const worker = await Worker.start({
      launch, cwd, mcpServers: [], signal: options.signal,
      // A quick helper job needs no deep reasoning; a thorough one (planning) keeps the agent's usual effort.
      // A helper job only answers: its requests are refused below, and it runs without the options
      // that would let it act unasked (a mode that skips the agent's prompts, src/freedom.ts), since
      // what it reads (a goal sent by any holder of the token, a diff) is not the user's word.
      options: options.thorough ? narrowOptions(agent.options).kept : { ...narrowOptions(agent.options).kept, effort: "low", reasoning_effort: "low" },
      handlers: {
        onUpdate: (update) => {
          const u = update as any;
          if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") text += u.content.text;
        },
        onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
        onInfo: () => {},
        onExit: () => {},
      },
    }).catch((err) => {
      over();
      throw err;
    });
    if (worker.sessionId) {
      this.helperSessions.add(worker.sessionId);
      if (this.helperSessions.size > 200) this.helperSessions.delete(this.helperSessions.values().next().value!);
    }
    let stopped: (() => void) | undefined;
    try {
      let timer: ReturnType<typeof setTimeout>;
      await Promise.race([
        // Marked, so its session's log reads as Switchyard's own after a restart too (src/insights.ts).
        worker.prompt(`${HELPER_MARK}\n\n${question}`),
        new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("The agent took too long to answer.")), options.timeoutMs ?? ONE_SHOT_TIMEOUT_MS))),
        new Promise((_, reject) => {
          stopped = () => reject(new Error("Stopped."));
          if (options.signal?.aborted) stopped();
          else options.signal?.addEventListener("abort", stopped, { once: true });
        }),
      ]).finally(() => clearTimeout(timer));
      return text.trim();
    } finally {
      if (stopped) options.signal?.removeEventListener("abort", stopped);
      over();
      worker.close();
    }
  }

  /** True for the session of one of Switchyard's own helper jobs. */
  isHelperSession(sessionId: string): boolean {
    return this.helperSessions.has(sessionId);
  }

  /** True while Switchyard starts an agent of its own in this folder: a session that appears there is not the user's. */
  startingIn(cwd: string): boolean {
    const same = (folder: string) => relative(folder, cwd) === "";
    return this.helpers.some(same) || [...this.runtime].some(([id, rt]) => rt.starting && same(this.tasks.get(id)?.cwd ?? ""));
  }

  /** Where a task's work lives now: its project once an isolated copy was applied, else its folder. */
  private commitTarget(task: Task): { cwd: string; paths: string[] } {
    if (task.worktree?.state === "active") throw new RoutingError("Apply the isolated copy first; then its changes can be committed.");
    if (task.worktree?.state === "discarded") throw new RoutingError("This task's changes were discarded.");
    if (task.worktree) return { cwd: task.worktree.repo, paths: task.worktree.files ?? [] };
    return { cwd: task.cwd, paths: task.filesChanged };
  }

  /**
   * What committing this task's work would include. Only the phone needs to know which branches it
   * may not commit onto, and for that the remote is asked over the network (git ls-remote): the
   * desktop's commit dialog does not wait for it.
   */
  async commitInfo(id: string, options: { askRemote?: boolean } = {}): Promise<RepoInfo & { suggestedBranch: string }> {
    const task = this.mustGet(id);
    const { cwd, paths } = this.commitTarget(task);
    try {
      return { ...(await inspect(cwd, paths, { askRemote: options.askRemote === true })), suggestedBranch: branchName(task.title) };
    } catch (err) {
      throw new RoutingError((err as Error).message);
    }
  }

  /** Has the helper agent write a commit message for the task's diff, in the usual git style. */
  async commitMessage(id: string): Promise<string> {
    const task = this.mustGet(id);
    const { cwd, paths } = this.commitTarget(task);
    const info = await this.commitInfo(id);
    if (!info.files.length) throw new RoutingError("None of this task's files differ from the last commit.");
    void paths;
    const diff = await diffOf(info.root, info.files);
    const text = prompt("commit-message", { task: task.prompt.slice(0, 1500), files: info.files.join(", "), diff: diff.slice(0, 24_000) || "(new files only; see the file list)" });
    const message = (await this.oneShot(this.config.utility_agent, cwd, text)).replace(/^```\w*\n?|\n?```$/g, "").trim();
    return message || task.title;
  }

  async commitTask(id: string, request: CommitRequest): Promise<Task> {
    const task = this.mustGet(id);
    const { cwd, paths } = this.commitTarget(task);
    try {
      task.committed = await commit(cwd, paths, request);
    } catch (err) {
      if (err instanceof GitError) throw new RoutingError(err.message);
      throw err;
    }
    this.persist(task);
    this.changed(task);
    return task;
  }

  /** Every task file on disk, as last read: its time of change, and the task without its log (see history). */
  private historyIndex = new Map<string, { mtimeMs: number; task: Task }>();
  private historyAt = 0;
  private historyRun?: Promise<void>;

  /**
   * Every task still on disk, for statistics, the digest and telling Switchyard's own sessions
   * apart; those in memory as they are now. Answered at once from an index that is brought up to
   * date in the background at most once a minute, reading only the files that changed: the live
   * view asks for it every few seconds, and reading hundreds of task files there held the daemon up.
   */
  history(): Task[] {
    if (Date.now() - this.historyAt > 60_000) void this.refreshHistory();
    const out: Task[] = [];
    const seen = new Set<string>();
    for (const { task } of this.historyIndex.values()) {
      if (seen.has(task.id)) continue;
      seen.add(task.id);
      out.push(this.tasks.get(task.id) ?? task);
    }
    // Made since the index was last read.
    for (const task of this.tasks.values()) if (!seen.has(task.id)) out.push(task);
    return out;
  }

  /** The same, waiting for the index to be read when it is older than `maxAgeMs`. */
  async historyFresh(maxAgeMs = 60_000): Promise<Task[]> {
    if (Date.now() - this.historyAt > maxAgeMs) await this.refreshHistory();
    return this.history();
  }

  private refreshHistory(): Promise<void> {
    this.historyRun ??= (async () => {
      const files = await readdir(TASK_DIR).catch(() => [] as string[]);
      const next = new Map<string, { mtimeMs: number; task: Task }>();
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
        const path = join(TASK_DIR, file);
        const info = await stat(path).catch(() => undefined);
        if (!info) continue;
        const known = this.historyIndex.get(file);
        if (known && known.mtimeMs === info.mtimeMs) {
          next.set(file, known);
          continue;
        }
        try {
          const task = JSON.parse(await readFile(path, "utf8")) as Task;
          // Statistics need neither the logs nor the file contents; keeping them would hold a lot of memory.
          if (typeof task?.id === "string") next.set(file, { mtimeMs: info.mtimeMs, task: { ...task, log: [], changes: [], output: "" } });
        } catch {
          // skip unreadable files
        }
      }
      this.historyIndex = next;
      this.historyAt = Date.now();
    })().finally(() => (this.historyRun = undefined));
    return this.historyRun;
  }

  // ---- internals ----

  private mustGet(id: string): Task {
    const task = this.tasks.get(id);
    if (!task) throw new RoutingError(`No task with id "${id}".`);
    return task;
  }

  private async acquireSlot(): Promise<void> {
    if (!this.held && this.active < this.config.max_concurrent) {
      this.active++;
      return;
    }
    // Whoever lets it go on (pump) has counted it as active already.
    await new Promise<void>((resolve) => this.queue.push(resolve));
  }

  private releaseSlot(): void {
    this.active--;
    this.pump();
  }

  /** Starts as many waiting tasks, oldest first, as the limit allows: when one ends, when the limit is raised, when the stop is lifted. */
  private pump(): void {
    while (!this.held && this.queue.length && this.active < this.config.max_concurrent) {
      this.active++;
      this.queue.shift()!();
    }
  }

  private async runTurn(task: Task, promptText: string, shownText: string | undefined, from?: LogEntry["from"]): Promise<void> {
    const rt = this.runtime.get(task.id)!;
    const turn = ++rt.turn;
    clearTimeout(rt.idleTimer);
    rt.cancelRequested = false;
    rt.timedOut = false;
    if (shownText !== undefined) this.log(task, { type: "user", text: shownText, ...(from ? { from } : {}) });
    await this.acquireSlot();
    let stopping: ReturnType<typeof setInterval> | undefined;
    try {
      // Paused while it waited for a slot: what it was to be told waits with it.
      if (task.status === "paused" && rt.pauseRequested) {
        rt.pauseRequested = false;
        task.resumePrompt = promptText;
        // The text keeps the mark of whoever asked for it (see unpause).
        task.resumeRestrained = task.restrainNext || undefined;
        this.persist(task);
        this.changed(task);
        return;
      }
      if (rt.cancelRequested || FINISHED.has(task.status)) {
        this.finish(task, "cancelled");
        return;
      }
      // A turn something other than the app asked for goes without what only the app gives
      // (restrain); the next one the app asks for has it again. The agent is started again, in the
      // same session, when the options it runs with have to change for that.
      const narrow = Boolean(task.restrainNext);
      task.restrainNext = undefined;
      rt.narrow = narrow;
      rt.endedNarrow = false;
      if (rt.worker?.alive && Boolean(rt.workerNarrow) !== this.narrowedStart(task, narrow)) rt.worker.close();
      task.status = "running";
      task.startedAt ??= Date.now();
      task.turns++;
      task.output = "";
      task.check = undefined;
      const began = { at: Date.now(), files: task.filesChanged.length, toolCalls: task.toolCalls };
      this.persist(task);
      this.changed(task);

      const profile = profileFor(task.projectRoot ?? task.worktree?.repo ?? task.cwd, this.projects);
      const visual = Boolean(profile?.preview) && !task.reviewOf && (VISUAL_KINDS.has(task.kind ?? "") || task.capture === true);
      if (visual && task.turns === 1) {
        task.phase = "capturing";
        this.changed(task);
        if (await capture(task.id, "before", profile!.preview, task.cwd)) task.shots = { ...task.shots, before: true };
        task.phase = undefined;
        if (rt.turn !== turn || FINISHED.has(task.status)) return;
      }

      if (task.worktree?.pending) {
        const copy = task.worktree;
        const superseded = () => rt.turn !== turn || FINISHED.has(task.status);
        rt.materializing = (async () => {
          await materializeWorktree(copy);
          // Stopped while its copy was being checked out: the task is over, so the copy that has just appeared goes again.
          if (superseded()) await removeWorktree(copy).catch(() => {});
        })();
        await rt.materializing.finally(() => (rt.materializing = undefined));
        this.persist(task);
        if (superseded()) return;
      }
      if (!rt.worker?.alive) {
        const starting = (rt.starting = new AbortController());
        const started = await this.startWorker(task, rt, starting.signal).finally(() => rt.starting === starting && (rt.starting = undefined));
        // Cancelled, or superseded by a newer turn, while the agent was starting: this worker is not wanted.
        if (rt.turn !== turn || FINISHED.has(task.status)) {
          started.close();
          return;
        }
        rt.worker = started;
        // Stopped while the agent was starting: it must not be handed the work after all.
        if (rt.cancelRequested) return this.finish(task, "cancelled");
        // Paused while it was starting: it has not been told anything yet, so that is what it waits with.
        if (rt.pauseRequested) {
          task.resumePrompt = promptText;
          // What it waits with is still what something other than the app asked for.
          if (narrow) task.restrainNext = true;
          task.resumeRestrained = narrow || undefined;
          task.sessionId = started.sessionId;
          return this.parkPaused(task, rt);
        }
      }
      task.sessionId = rt.worker.sessionId;
      this.rememberOptions(task, rt.worker.configOptions);
      // Saved at once: with the session on disk, a task cut off by a crash can still be continued.
      this.persist(task);
      this.changed(task);
      // Watches the turn: says once when the agent has gone quiet, and stops a turn that runs past its time limit.
      const turnStart = Date.now();
      rt.lastActivity = turnStart;
      rt.toldStuck = false;
      stopping = setInterval(() => {
        if (rt.turn !== turn || task.status !== "running" || task.phase) return;
        const { turn_timeout_minutes: limit, stuck_minutes: quiet } = this.config;
        if (limit > 0 && Date.now() - turnStart > limit * 60_000) {
          task.error = `Stopped: the turn ran longer than ${limit} minutes (the limit set in Settings).`;
          this.log(task, { type: "error", text: task.error });
          // Nobody asked for this stop, so it is told like a failure (see finished).
          rt.timedOut = true;
          void this.cancel(task.id);
          return;
        }
        if (quiet > 0 && !rt.toldStuck && Date.now() - (rt.lastActivity ?? turnStart) > quiet * 60_000) {
          rt.toldStuck = true;
          const text = `No activity for ${quiet} minutes. It may be stuck: interrupt it with a message, pause it, or stop it.`;
          this.log(task, { type: "info", text });
          this.onEvent({ type: "stuck", task, text });
        }
      }, 30_000);
      rt.watchdog = stopping;
      // What other agents in the project said while this task was not working comes first.
      const note = task.turns > 1 ? this.turnNote(task) : "";
      if (note) this.log(task, { type: "info", text: "Told about messages from other agents working on this project." });
      const response = await rt.worker.prompt(note ? `${note}\n\n${promptText}` : promptText);
      task.stopReason = response.stopReason;
      const total = (response as any).usage?.totalTokens;
      if (typeof total === "number") task.usage = { ...task.usage, totalTokens: total };
      // Paused or interrupted by the user: the task waits, or goes on with what the user said.
      if (rt.pauseRequested) return this.parkPaused(task, rt);
      if (rt.redirect) return this.redirectTurn(task, rt);
      // The agent is done; before the task counts as finished, see what it left behind.
      if (response.stopReason !== "cancelled" && response.stopReason !== "refusal" && !task.reviewOf) {
        if (visual) {
          task.phase = "capturing";
          this.changed(task);
          if (await capture(task.id, "after", profile!.preview, task.cwd)) task.shots = { ...task.shots, after: true };
        }
        // The check runs the project's own scripts, which the agent may just have edited. A task
        // that asks before it acts asks before this too; one whose requests are approved
        // automatically runs it straight away.
        const mayCheck = !profile?.check || this.allowsUnasked(task) || (await this.askToCheck(task, rt, profile.check));
        if (profile?.check && !mayCheck && !rt.cancelRequested) this.log(task, { type: "info", text: `Check not run: ${profile.check}` });
        if (profile?.check && mayCheck && !rt.cancelRequested && !rt.pauseRequested && !rt.redirect) {
          task.phase = "checking";
          task.check = { command: profile.check, status: "running", startedAt: Date.now() };
          this.changed(task);
          rt.checkAbort = new AbortController();
          task.check = await runCheck(profile.check, task.cwd, undefined, rt.checkAbort.signal);
          rt.checkAbort = undefined;
          if (task.turns === 1 && task.check.status !== "running") task.firstCheck = task.check.status;
          this.log(task, { type: task.check.status === "passed" ? "info" : "error", text: `Check ${task.check.status}: ${profile.check}` });
        }
        // Work that goes back to the agent for a fix is not over yet; what it learned is asked when it is.
        const again = Boolean(task.pipeline) && task.check?.status === "failed";
        const limited = task.output.length < 600 && LIMIT_NOTICE.test(task.output);
        const ask = again || limited || rt.cancelRequested || rt.pauseRequested || rt.redirect || rt.turn !== turn ? "" : this.memoryWrapUp(task, began);
        if (ask) await this.remember(task, rt, ask);
        task.phase = undefined;
        if (rt.pauseRequested) return this.parkPaused(task, rt);
        if (rt.redirect) return this.redirectTurn(task, rt);
        if (rt.turn !== turn || FINISHED.has(task.status)) return;
        // Stopped while its check or pictures were being made: the task was stopped, not done.
        if (rt.cancelRequested) return this.finish(task, "cancelled");
      }
      this.finish(task, response.stopReason === "cancelled" ? "cancelled" : response.stopReason === "refusal" ? "failed" : "done");
    } catch (err) {
      if (FINISHED.has(task.status) || rt.finishing) return; // already closed by a hard cancel or an exit
      // Stopped the hard way to pause it or to say something else: not a failure.
      if (rt.pauseRequested) return this.parkPaused(task, rt);
      if (rt.redirect) return this.redirectTurn(task, rt);
      // Stopped by the user while the agent was starting or answering: not a failure, and not worth an error.
      if (rt.cancelRequested && (err instanceof StartAborted || !rt.worker?.alive)) return this.finish(task, "cancelled");
      const detail = rt.worker?.stderrTail();
      task.error = `${(err as Error)?.message ?? String(err)}${detail ? ` (${detail})` : ""}`;
      this.log(task, { type: "error", text: task.error });
      this.finish(task, rt.cancelRequested ? "cancelled" : "failed");
    } finally {
      clearInterval(stopping);
      this.releaseSlot();
      if (rt.turn === turn) {
        clearTimeout(rt.idleTimer);
        rt.idleTimer = setTimeout(() => rt.worker?.close(), this.config.idle_minutes * 60_000);
      }
    }
  }

  /**
   * Asks the agent, its work done and reported, what the memory should keep. The report stays what
   * it was, and nothing that goes wrong here makes the task fail: it ends as it would have.
   */
  private async remember(task: Task, rt: Runtime, ask: string): Promise<void> {
    // An agent that ends on a tool call has written its answer earlier; what it says now is not it.
    task.output = task.output.trim() || task.log.findLast((e) => e.type === "text")?.text.trim() || "";
    task.phase = "remembering";
    rt.remembering = true;
    this.log(task, { type: "info", text: "Asked what the memory should keep of this task" });
    this.persist(task);
    this.changed(task);
    let hard: ReturnType<typeof setTimeout> | undefined;
    const soft = setTimeout(() => {
      void rt.worker?.cancel();
      hard = setTimeout(() => rt.worker?.close(), HARD_CANCEL_MS);
    }, REMEMBER_MS);
    // memory: this turn may only use the memory's tools. An agent whose own mode edits without asking
    // (Claude's acceptEdits) asks for this turn instead, and onPermission refuses all but those tools.
    const mode = rt.worker!.configOptions.find((option) => option.id === "mode")?.currentValue;
    const asked = typeof mode === "string" && mode !== "default" && (await rt.worker!.setOption("mode", "default"));
    try {
      await rt.worker!.prompt(ask);
    } catch (err) {
      this.log(task, { type: "info", text: `The memory step ended early: ${(err as Error).message}` });
    } finally {
      clearTimeout(soft);
      clearTimeout(hard);
      rt.remembering = false;
      if (asked) await rt.worker?.setOption("mode", mode as string);
    }
  }

  /** Ends a turn the user paused: the task waits, with its session, until it is resumed. */
  private parkPaused(task: Task, rt: Runtime): void {
    rt.pauseRequested = false;
    // A turn something other than the app asked for, paused: going on with it later, from wherever,
    // goes on with what that turn was given (unpause), until the user says something of their own.
    if (rt.narrow) task.restrainNext = true;
    task.status = "paused";
    task.paused ??= { at: Date.now(), from: "running" };
    task.phase = undefined;
    task.pendingPermission = undefined;
    if (task.check?.status === "running") task.check = undefined;
    task.output = task.output.trim() || task.log.findLast((e) => e.type === "text")?.text.trim() || "";
    for (const entry of task.log) if (entry.type === "tool" && (entry.status === "pending" || entry.status === "in_progress")) entry.status = "failed";
    this.log(task, { type: "info", text: "Paused. Resume it to go on where it stopped." });
    this.persist(task);
    this.changed(task);
  }

  /** Ends a turn the user interrupted, and starts the next one with what they said. */
  private redirectTurn(task: Task, rt: Runtime): void {
    const message = rt.redirect!;
    const from = rt.redirectFrom;
    const by = rt.redirectBy;
    rt.redirect = undefined;
    rt.redirectFrom = undefined;
    rt.redirectBy = undefined;
    task.phase = undefined;
    task.pendingPermission = undefined;
    if (task.check?.status === "running") task.check = undefined;
    for (const entry of task.log) if (entry.type === "tool" && (entry.status === "pending" || entry.status === "in_progress")) entry.status = "failed";
    task.status = "queued";
    this.persist(task);
    this.changed(task);
    // After this turn has given its slot back.
    setTimeout(() => {
      const text = from === "manager" ? prompt("interrupted-manager", { message, agent: this.managerName(by) }) : prompt(from === "program" ? "interrupted-relayed" : "interrupted", { message });
      if (task.status === "queued") void this.runTurn(task, text, message, from);
    }, 0);
  }

  /**
   * Whether the agent for this turn starts with options left out: the turn goes without what only
   * the app may give (a restrained turn, or any turn of a task started outside the app), and the
   * task or its agent has such options to leave out.
   */
  private narrowedStart(task: Task, narrow: boolean | undefined): boolean {
    return Boolean(narrow || task.outside) && this.withheld(task).length > 0;
  }

  private async startWorker(task: Task, rt: Runtime, signal?: AbortSignal): Promise<Worker> {
    const agent = this.config.agents[task.agent];
    if (!agent) throw new Error(`Agent "${task.agent}" is no longer in the config.`);
    // ---- custom models: the model goes to the agent at its start, and its server must answer ----
    // A task on a custom model names its model in its options; the agent running it learns it from
    // its environment, not as a session option (which would list Claude's or OpenAI's models).
    // A restrained turn's agent, and every turn of a task started outside the app, runs without the
    // options only the app may give (restrain): the task's own, and the agent's usual ones.
    const narrowed = this.narrowedStart(task, rt.narrow);
    const ownOptions = narrowed ? narrowOptions(task.options).kept : task.options;
    const usualOptions = narrowed ? narrowOptions(agent.options).kept : agent.options;
    const { model: chosenModel, ...taskOptions } = ownOptions ?? {};
    const { model: defaultModel, ...agentOptions } = usualOptions;
    const customModel = agent.custom ? String(chosenModel ?? defaultModel ?? this.config.custom_models?.[agent.custom]?.model ?? "") : undefined;
    if (agent.custom) {
      const health = await this.freshHealth(agent.custom);
      if (health.state === "down") throw new Error(`${agent.label}'s server does not answer, so the task was not started: ${health.error ?? "no answer"}`);
    }
    // Its key is opened before it is read (customLaunch looks it up without waiting).
    if (agent.custom) await keysReady().catch(() => {});
    let launch = agentLaunch(this.config, task.agent, agent, customModel);
    // ---- end custom models ----
    // It is told not to update itself there when it runs Claude Code (agentLaunch).
    if ("error" in launch) throw new Error(launch.error);
    if (!existsSync(task.cwd)) throw new Error(`The working directory no longer exists: ${task.cwd}`);

    // Every worker gets Switchyard's tools: to attach pictures of its work, and to delegate further
    // while it is above the depth limit (deeper, delegate is refused). Its server is handed a token
    // that reaches only this task and what it delegates, never the daemon's own.
    const scoped = this.scopeToken(task.id);
    const mcpServers: acp.McpServer[] = [{
      name: "switchyard",
      command: this.mcpCommand.command,
      args: this.mcpCommand.args,
      env: [
        { name: "SWITCHYARD_PARENT_TASK", value: task.id },
        { name: "SWITCHYARD_AGENT", value: task.agent },
        ...(scoped ? [{ name: "SWITCHYARD_SCOPE", value: task.id }, { name: "SWITCHYARD_TOKEN", value: scoped.token }, { name: "SWITCHYARD_PORT", value: String(scoped.port) }] : []),
      ],
    }];
    // ---- toolbox (src/toolbox): the worker's own browser, dev servers and small tools ----
    // The same program with "tools mcp" in place of "mcp", and the same token: the daemon knows
    // the caller as this task, so its browser and its files are this task's and nobody else's.
    if (this.mcpCommand.args.at(-1) === "mcp") mcpServers.push({ ...mcpServers[0]!, name: "switchyard-tools", args: [...this.mcpCommand.args.slice(0, -1), "tools", "mcp"] });
    // ---- end toolbox ----
    // ---- policy: the user's other MCP servers, and the tools that are off or to be asked about ----
    if (this.policy) {
      const plan = this.policy.prepare(task, launch);
      launch = plan.launch;
      mcpServers.push(...plan.servers);
      for (const note of plan.notes) this.log(task, { type: "info", text: note });
    }
    // ---- end policy ----

    let worker: Worker | undefined;
    worker = await Worker.start({
      launch,
      cwd: task.cwd,
      mcpServers,
      options: agent.custom ? { ...agentOptions, ...taskOptions } : { ...usualOptions, ...this.budgetOptions(task.agent), ...ownOptions },
      resumeSessionId: task.sessionId,
      signal,
      handlers: {
        onUpdate: (update) => {
          this.onUpdate(task, update);
          this.onActivity(task, update);
        },
        onPermission: (request) => this.onPermission(task, request),
        onInfo: (line) => this.log(task, { type: "info", text: line }),
        onExit: (code) => {
          // Only the task's current worker may fail it; an old one closing is routine, and so is
          // one closed on purpose whose process ends a moment later, when a new turn may already be starting.
          // (During startup rt.worker is not set yet; Worker.start rejects and runTurn reports that.)
          if (rt.worker !== worker || worker?.closedOnPurpose || FINISHED.has(task.status) || rt.finishing || rt.pauseRequested || rt.redirect || rt.remembering) return;
          const detail = worker?.stderrTail();
          task.error = `The agent process exited unexpectedly (code ${code})${detail ? `: ${detail}` : ""}`;
          this.log(task, { type: "error", text: task.error });
          this.finish(task, "failed");
        },
      },
    });
    rt.workerNarrow = narrowed;
    return worker;
  }

  private rememberOptions(task: Task, options: acp.SessionConfigOption[]): void {
    // A custom model's task shows the model it runs, not the aliases the agent running it reports.
    const agent = this.config.agents[task.agent];
    const custom = agent?.custom ? String(task.options?.model ?? agent.options.model ?? this.config.custom_models?.[agent.custom]?.model ?? "") : "";
    if (!options.length) {
      if (custom) task.settings = { ...task.settings, model: custom };
      return;
    }
    task.settings = Object.fromEntries(options.map((o) => [o.id, String(o.currentValue)]));
    if (custom) task.settings.model = custom;
    this.choices[task.agent] = options
      .filter((o) => o.type === "select")
      .map((o) => ({
        id: o.id,
        name: o.name,
        values: (o.options as any[]).flatMap((v) => (Array.isArray(v.options) ? v.options : [v])).map((v) => ({ value: v.value, name: v.name })),
      }));
  }

  private onUpdate(task: Task, update: acp.SessionUpdate): void {
    const u = update as any;
    const remembering = this.runtime.get(task.id)?.remembering === true;
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
        if (u.content?.type === "text" && remembering) this.appendText(task, "thought", u.content.text);
        else if (u.content?.type === "text") {
          if (task.output.length < MAX_OUTPUT_CHARS) task.output += u.content.text;
          this.appendText(task, "text", u.content.text);
        }
        break;
      case "agent_thought_chunk":
        if (u.content?.type === "text") this.appendText(task, "thought", u.content.text);
        break;
      case "tool_call":
        task.toolCalls++;
        if (!remembering) task.output = ""; // text before a tool call is commentary, not the answer
        // memory: the last step only saves what was learned; a change it makes by itself ends it.
        else if (["edit", "delete", "move", "execute"].includes(u.kind) && !MEMORY_TOOL.test(String(u._meta?.claudeCode?.toolName ?? u.title ?? "").trim())) {
          this.log(task, { type: "info", text: `The memory step tried something else (${u.title ?? u.kind}) and was stopped` });
          void this.runtime.get(task.id)?.worker?.cancel();
        }
        this.collectChanges(task, u);
        this.log(task, { type: "tool", text: u.title ?? u.kind ?? "tool", toolId: u.toolCallId, status: u.status ?? "pending", detail: commandOf(u.rawInput), ...stepFacts(u) });
        break;
      case "tool_call_update": {
        this.collectChanges(task, u);
        const entry = task.log.findLast((e) => e.toolId === u.toolCallId);
        if (entry) {
          if (u.title) entry.text = u.title;
          if (u.status) entry.status = u.status;
          // Some adapters send the command only once the call is under way.
          if (!entry.detail && u.rawInput) entry.detail = commandOf(u.rawInput);
          Object.assign(entry, stepFacts(u, entry));
        }
        break;
      }
      case "plan":
        task.plan = (u.entries ?? []).map((e: any) => ({ content: e.content, status: e.status }));
        break;
      case "config_option_update":
        this.rememberOptions(task, u.configOptions ?? []);
        break;
      case "usage_update":
        // An agent prices a custom model's tokens as if they were its own provider's; they cost nothing there.
        task.usage = { ...task.usage, used: u.used, size: u.size, cost: this.config.agents[task.agent]?.custom ? undefined : u.cost?.amount ?? task.usage?.cost };
        break;
      default:
        return;
    }
    const rt = this.runtime.get(task.id);
    if (rt) rt.lastActivity = Date.now();
    this.persistSoon(task);
    this.changed(task);
  }

  /**
   * For each recorded change, the tool call that last edited it and what the record held before
   * that call. A call is reported as it starts and again as it ends, and Claude's last report of an
   * Edit holds a longer piece (the change with lines around it) than its first: each report of a
   * call replaces the one before it, both texts together, so the two always describe one span.
   */
  private changeCalls = new WeakMap<FileChange, { callId: string; before: Omit<FileChange, "path"> | null }>();
  /** What each tool call's input said about the edit, by call id: a call's later reports often come without their input. */
  private callInputs = new WeakMap<Task, Map<string, { pieces: boolean; written?: string }>>();

  /** Records the before/after text of files the agent edits, as its tool calls report them. */
  private collectChanges(task: Task, toolCall: any): void {
    const diffs = (toolCall.content ?? []).filter((item: any) => item?.type === "diff" && typeof item.path === "string" && typeof item.newText === "string");
    const callId = String(toolCall.toolCallId ?? "");
    let calls = this.callInputs.get(task);
    if (!calls) this.callInputs.set(task, (calls = new Map()));
    const input = toolCall.rawInput;
    let known = callId ? calls.get(callId) : undefined;
    if (input && typeof input === "object" && !Array.isArray(input)) {
      // Claude's Edit and MultiEdit report the replaced piece and its replacement, not the whole file.
      // Its Write reports the whole new file first; its last report may hold only the changed lines.
      const pieces = typeof input.old_string === "string" || typeof input.new_string === "string" || Array.isArray(input.edits);
      const written = [input.content, input.file_text, input.file_content].find((text) => typeof text === "string") as string | undefined;
      known = { pieces: pieces || known?.pieces === true, written: written ?? known?.written };
      if (callId) {
        calls.delete(callId);
        calls.set(callId, known);
        // Only calls still under way need this, so the oldest are forgotten.
        if (calls.size > 64) calls.delete(calls.keys().next().value!);
      }
    }
    const byPath = new Map<string, any[]>();
    for (const item of diffs) byPath.set(item.path, [...(byPath.get(item.path) ?? []), item]);
    for (const [path, items] of byPath) {
      if (!task.filesChanged.includes(path)) task.filesChanged.push(path);
      // A conversation's turn is reviewed only when it edited something; the list below holds one entry
      // per file however often it is edited, so the edits of the turn are counted by themselves.
      if (task.pipeline?.everyTurn) task.pipeline.edits = (task.pipeline.edits ?? 0) + items.length;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      // One report with several pieces of a file changed it in several places: no one pair says what.
      const several = items.length > 1;
      // A Write's report that does not hold the text the Write put there is the changed lines alone.
      const fragment = several || known?.pieces === true || (known?.written !== undefined && first.newText !== known.written);
      const tooLarge = items.some((item) => item.newText.length > MAX_CHANGE_CHARS || (item.oldText?.length ?? 0) > MAX_CHANGE_CHARS);
      const report: Omit<FileChange, "path"> = { oldText: first.oldText ?? null, newText: last.newText, fragment, several, truncated: tooLarge, paired: !several };
      const existing = task.changes.find((c) => c.path === path);
      const tracked = existing ? this.changeCalls.get(existing) : undefined;
      let before: Omit<FileChange, "path"> | null;
      // The same call reported again: its earlier report is replaced, not added to.
      if (existing && tracked && callId !== "" && tracked.callId === callId) before = tracked.before;
      else if (existing) before = { oldText: existing.oldText, newText: existing.newText, fragment: existing.fragment, several: existing.several, truncated: existing.truncated, paired: existing.paired };
      else if (task.changes.length < MAX_CHANGED_FILES) before = null;
      else continue;
      const next = before ? joinedChange(before, report) : report;
      const change: FileChange = existing ?? { path, oldText: null, newText: "" };
      change.oldText = next.truncated ? "" : next.oldText;
      change.newText = next.truncated ? "" : next.newText;
      for (const flag of ["truncated", "fragment", "several", "paired"] as const) {
        if (next[flag]) change[flag] = true;
        else delete change[flag];
      }
      if (!existing) task.changes.push(change);
      this.changeCalls.set(change, { callId, before });
    }
  }

  private async onPermission(task: Task, request: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
    const title = request.toolCall.title ?? "tool call";
    if (!request.options.length) return { outcome: { outcome: "cancelled" } };
    const pick = (kinds: string[]) => request.options.find((o) => kinds.includes(o.kind));
    const rtNow = this.runtime.get(task.id);
    if (rtNow) rtNow.lastActivity = Date.now();
    // Being paused or redirected: nothing new is started.
    if (task.status === "paused" || rtNow?.pauseRequested || rtNow?.redirect) return { outcome: { outcome: "cancelled" } };
    // ---- policy: off is refused, "ask" reaches the user whatever the agent's own permissions say ----
    const rule = this.policy?.permission(task, request);
    if (rule?.value === "off") {
      const refuse = pick(["reject_once"]) ?? pick(["reject_always"]);
      this.log(task, { type: "info", text: `refused: ${title} (${rule.reason})` });
      this.policy!.decided(task, title, rule.capability, `Refused: ${rule.reason}`);
      return { outcome: refuse ? { outcome: "selected", optionId: refuse.optionId } : { outcome: "cancelled" } };
    }
    // ---- end policy ----
    // Notes in the memory are what every agent may keep without asking, unless the tool permissions
    // say otherwise; while it saves what it learned, a finished task does nothing else.
    const memory = rule?.capability ? rule.capability.startsWith("mcp:switchyard-tools:memory_") : MEMORY_TOOL.test(title.trim()) && !commandOf(request.toolCall.rawInput);
    if (rtNow?.remembering && !memory) return { outcome: { outcome: "cancelled" } };
    if (rule?.value !== "ask" && (memory || this.allowsUnasked(task))) {
      const allow = pick(["allow_once"]) ?? pick(["allow_always"]) ?? request.options[0]!;
      this.log(task, { type: "info", text: `auto-approved: ${title}` });
      this.policy?.decided(task, title, rule?.capability, "Approved automatically", "allow_once");
      return { outcome: { outcome: "selected", optionId: allow.optionId } };
    }

    const rt = this.runtime.get(task.id);
    if (!rt || FINISHED.has(task.status)) return { outcome: { outcome: "cancelled" } };
    // An agent can ask for several things at once. They are answered one at a time, oldest first.
    this.log(task, { type: "info", text: `waiting for approval: ${title}` });
    const optionId = await new Promise<string | null>((resolve) => {
      const shown = permissionDetail(request.toolCall);
      rt.permissions.push({ id: `${task.id}.${++this.seq}`, title, detail: shown.text, complete: shown.complete, options: request.options.map(({ optionId, name, kind }) => ({ optionId, name, kind })), resolve, policy: rule?.value === "ask" });
      this.showNextPermission(task, rt);
    });
    const chosen = request.options.find((option) => option.optionId === optionId);
    this.policy?.decided(task, title, rule?.capability, chosen ? `You answered: ${chosen.name}` : "Not answered", chosen?.kind);
    return optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } };
  }

  /**
   * Whether the task's requests are approved without asking now. Only the word "allow" does that;
   * anything else asks, and so does a turn that something other than the app asked for (restrain),
   * whether the "allow" is the task's own or the agent's that it falls back to.
   */
  allowsUnasked(task: Task): boolean {
    if (task.outside || this.restrained(task.id)) return false;
    return (task.permissions ?? this.config.agents[task.agent]?.permissions) === "allow";
  }

  /**
   * Whether a turn of the task the app asked for would have what only the app may give: approving
   * its requests by itself, or options that act unasked (a mode that bypasses the agent's prompts),
   * its own or its agent's usual ones. Judged on the task and the settings alone, never on how its
   * last turn ran, so it says the same before the task has ever started.
   */
  actsUnaskedAsSet(task: Task): boolean {
    if (task.outside) return false;
    return (task.permissions ?? this.config.agents[task.agent]?.permissions) === "allow" || this.withheld(task).length > 0;
  }

  /** Asks, as the agent's own requests are asked, whether the project's check may run. */
  private async askToCheck(task: Task, rt: Runtime, command: string): Promise<boolean> {
    if (rt.cancelRequested || rt.pauseRequested || rt.redirect || FINISHED.has(task.status)) return false;
    this.log(task, { type: "info", text: `waiting for approval: run the check` });
    const answer = await new Promise<string | null>((resolve) => {
      rt.permissions.push({
        id: `${task.id}.${++this.seq}`,
        title: "Run the project's check",
        detail: command,
        complete: true,
        options: [{ optionId: "run-check", name: "Run it", kind: "allow_once" }, { optionId: "skip-check", name: "Skip it", kind: "reject_once" }],
        resolve,
      });
      this.showNextPermission(task, rt);
    });
    return answer === "run-check";
  }

  /** Puts the oldest unanswered permission request on the task, or clears it when none is left. */
  private showNextPermission(task: Task, rt: Runtime): void {
    if (FINISHED.has(task.status) || task.status === "paused") return;
    const next = rt.permissions[0];
    const before = task.pendingPermission?.id;
    task.pendingPermission = next ? { id: next.id, title: next.title, detail: next.detail, complete: next.complete, options: next.options } : undefined;
    // Each request is told once, when it is the one shown: the next in the queue as well, once the one before is answered.
    const asking = next && (task.status !== "needs_approval" || next.id !== before);
    task.status = next ? "needs_approval" : "running";
    this.changed(task);
    if (asking) this.onEvent({ type: "needs_approval", task, text: next.title });
  }

  private appendText(task: Task, type: "text" | "thought", text: string): void {
    const last = task.log.at(-1);
    if (last?.type === type && last.text.length < MAX_ENTRY_CHARS) last.text += text;
    else this.log(task, { type, text });
  }

  private log(task: Task, entry: Omit<LogEntry, "t">): void {
    // A copy: a cut piece of a tool's output would keep the whole output alive (src/memuse.ts).
    task.log.push({ t: Date.now(), ...entry, text: detach(entry.text.slice(0, MAX_ENTRY_CHARS)) });
    if (task.log.length > MAX_LOG_ENTRIES) task.log.splice(0, task.log.length - MAX_LOG_ENTRIES);
  }

  /**
   * Ends a task. An isolated copy is recorded first, without blocking, and the status changes
   * once that is done, so whoever sees the task finished also sees what it changed.
   * `now` records it at once instead; only shutdown needs that.
   */
  private finish(task: Task, status: Task["status"], now = false): void {
    const rt = this.runtime.get(task.id);
    if (FINISHED.has(task.status) || (rt?.finishing && !now)) return;
    const copy = task.worktree?.state === "active" ? task.worktree : undefined;
    const failed = (err: unknown) => this.log(task, { type: "error", text: `Could not record the isolated copy's changes: ${(err as Error).message}` });
    if (copy?.pending) {
      copy.state = "discarded"; // the task never started, so there is no copy to keep
      return this.finished(task, status);
    }
    if (!copy) return this.finished(task, status);
    if (now) {
      try {
        sealWorktreeSync(copy, task.title);
      } catch (err) {
        failed(err);
      }
      return this.finished(task, status);
    }
    if (rt) rt.finishing = true;
    for (const pending of rt?.permissions.splice(0) ?? []) pending.resolve(null);
    void sealWorktree(copy, task.title).catch(failed).finally(() => {
      if (rt) rt.finishing = false;
      this.finished(task, status);
    });
  }

  private finished(task: Task, status: Task["status"]): void {
    if (FINISHED.has(task.status)) return;
    const rt = this.runtime.get(task.id);
    const timedOut = Boolean(rt?.timedOut);
    // Whether the turn that ends was one something other than the app asked for. Kept on the task
    // afterwards it would go on judging what is asked of it while nothing runs; the loop and the
    // turn after a usage limit are told here instead.
    const narrow = Boolean(rt?.narrow);
    // A pause or an interruption asked for while the task was ending has nothing left to act on;
    // kept, it would stop the next turn as soon as that began.
    if (rt) {
      rt.endedNarrow = narrow;
      rt.narrow = false;
      rt.pauseRequested = false;
      rt.redirect = undefined;
      rt.redirectFrom = undefined;
      rt.redirectBy = undefined;
      rt.timedOut = false;
    }
    // The turn something else asked for will not run now: the next one is asked for anew.
    task.restrainNext = undefined;
    // So does what a pause kept for later, and whose it was: kept on an ended task, it would make
    // the user's own Resume later carry a program's text, restrained (0.23.2 review).
    task.resumePrompt = undefined;
    task.resumeRestrained = undefined;
    task.paused = undefined;
    task.status = status;
    task.endedAt = Date.now();
    task.pendingPermission = undefined;
    task.phase = undefined;
    task.runAt = undefined;
    if (task.check?.status === "running") task.check = undefined;
    for (const pending of this.runtime.get(task.id)?.permissions.splice(0) ?? []) pending.resolve(null);
    // A stopped task's agent is not kept waiting for a follow-up: whatever it started (a test run,
    // a server, a build) would go on running with it. A follow-up starts it again in the same session.
    if (status === "cancelled") this.runtime.get(task.id)?.worker?.close();
    // An agent that ends on a tool call has still written its answer earlier in the turn.
    task.output = task.output.trim() || task.log.findLast((e) => e.type === "text")?.text.trim() || "";
    // An agent out of quota ends its turn with a short notice (or an error) instead of the work.
    task.limitHit = (status === "done" || status === "failed") && (LIMIT_ERROR.test(task.error ?? "") || (task.output.length < 600 && LIMIT_NOTICE.test(task.output))) ? true : undefined;
    if (status === "done" || status === "failed") {
      this.keepChangedImages(task);
      // A turn something other than the app asked for ends without a picture of the user's screen.
      if (task.screenOnFinish && !narrow && !task.outside) void this.captureFor(task.id, "screen", undefined, "The screen when it finished").catch((err) => this.log(task, { type: "info", text: (err as Error).message }));
    }
    // Continued after its limit, the task has not really ended: its loop or plan moves on when the
    // continued turn ends, not now (which would read "running" as "did not finish" and stop a review loop).
    const resuming = Boolean(task.limitHit && this.config.auto_resume && (task.autoResumes ?? 0) < (this.config.tasks?.auto_resumes ?? 3) && task.sessionId);
    if (resuming) {
      task.autoResumes = (task.autoResumes ?? 0) + 1;
      // The turn that hit the limit was asked for by something other than the app: the turn that
      // goes on after it, now or once the limit has reset, is restrained the same way.
      queueMicrotask(() => {
        try {
          if (narrow) this.restrain(task, "program", undefined, "limit");
          this.resume(task.id, true);
        } catch {
          // Left as it is; the user can resume it by hand, and what waits on it moves on now.
          task.restrainNext = undefined;
          this.advance(task, narrow);
        }
      });
    }
    for (const entry of task.log) if (entry.type === "tool" && (entry.status === "pending" || entry.status === "in_progress")) entry.status = status === "done" ? "completed" : "failed";
    this.persist(task);
    this.changed(task);
    // A task inside a loop reports through the loop; anything else that ends is worth a notice. One
    // that goes on by itself after its limit has not ended, and one stopped for running past its
    // time limit has: nobody asked for that stop.
    const inLoop = Boolean(task.pipeline) || Boolean(task.reviewOf && this.tasks.get(task.reviewOf)?.pipeline?.reviewId === task.id);
    if (!inLoop && !resuming && (status === "done" || status === "failed" || (status === "cancelled" && timedOut))) {
      this.onEvent({ type: "finished", task, text: status === "done" ? (task.check?.status === "failed" ? "Finished, but the project's check failed." : "Finished.") : task.error ?? "Failed." });
    }
    if (!resuming) queueMicrotask(() => this.advance(task, narrow));
  }

  /** Saves a working task soon, at most every SAVE_EVERY_MS, so that a crash loses only the last moments. */
  private persistSoon(task: Task): void {
    const rt = this.runtime.get(task.id);
    if (!rt || rt.saveTimer) return;
    rt.saveTimer = setTimeout(() => {
      rt.saveTimer = undefined;
      this.persist(task);
    }, SAVE_EVERY_MS);
  }

  /** Images the agent wrote or changed (a screenshot, a generated picture) are kept with the task, so they can be looked at from anywhere. */
  private keepChangedImages(task: Task): void {
    const known = new Set((task.images ?? []).map((image) => image.caption));
    const fromCopy = task.worktree && task.worktree.state === "active" && !task.worktree.pending ? (task.worktree.files ?? []).map((file) => join(task.worktree!.path, file)) : [];
    const candidates = [...new Set([...task.filesChanged, ...fromCopy])].filter((file) => IMAGE_TYPES[extname(file).toLowerCase()]).slice(0, 8);
    for (const file of candidates) {
      const caption = relative(task.worktree?.path && inside(file, task.worktree.path) ? task.worktree.path : task.cwd, file) || file;
      if (known.has(caption) || (task.images?.length ?? 0) >= MAX_IMAGES) continue;
      try {
        this.attachImage(task.id, file, caption, "file");
        known.add(caption);
      } catch {
        // deleted again, too large, or outside the folder: not shown
      }
    }
  }

  private persist(task: Task): void {
    const rt = this.runtime.get(task.id);
    if (rt?.saveTimer) {
      clearTimeout(rt.saveTimer);
      rt.saveTimer = undefined;
    }
    try {
      writeJson(join(TASK_DIR, `${task.id}.json`), task);
    } catch {
      // history is best-effort
    }
  }

  private changed(task: Task): void {
    for (const check of [...(this.waiters.get(task.id) ?? [])]) check();
  }

  private loadHistory(): void {
    // A first start, or a test's fresh home: no history yet is not an error.
    if (!existsSync(TASK_DIR)) return;
    const all = readdirSync(TASK_DIR);
    /** Tasks cut off with work in an isolated copy that was never recorded. */
    const recover: Task[] = [];
    // Left behind by a write that was cut off.
    for (const temp of all.filter((f) => f.endsWith(".tmp"))) rmSync(join(TASK_DIR, temp), { force: true });
    const files = all.filter((f) => f.endsWith(".json")).sort();
    // Only the most recent tasks are listed, and old history is pruned so the folder cannot grow
    // without bound. A task whose isolated copy still exists is the exception to both: forgetting
    // it would leave its folder and branch in the user's repository with nothing to remove them.
    const recent = new Set(files.slice(-HISTORY_LOADED));
    const prunable = new Set(files.slice(0, Math.max(0, files.length - (this.config.tasks?.history ?? 300))));
    for (const file of files) {
      try {
        if (!recent.has(file)) {
          const text = readFileSync(join(TASK_DIR, file), "utf8");
          const owns = /"worktree":\{[^}]*"state":"active"/.test(text) && !/"pending":true/.test(text);
          // A task that waits (for its time, or for you to resume it) must not be forgotten either.
          const waits = /"status":"(?:scheduled|paused)"/.test(text);
          if (!owns && !waits) {
            if (prunable.has(file)) rmSync(join(TASK_DIR, file), { force: true });
            continue;
          }
        }
        const task = JSON.parse(readFileSync(join(TASK_DIR, file), "utf8")) as Task;
        if (typeof task?.id !== "string" || !Array.isArray(task.log)) continue;
        // A record on disk can be written by any program. A task's copy is always WORKTREE_DIR\<its id>
        // on the branch switchyard/<its id>; a record that names another folder or branch is not
        // taken, so Apply, Discard and the removal of the copy never act on a folder it chose.
        if (task.worktree && !ownTaskCopy(task.id, task.worktree)) {
          console.error(`[${new Date().toISOString()}] task record ${file} was not loaded: its isolated copy is not where Switchyard puts that task's copy`);
          continue;
        }
        if (!FINISHED.has(task.status) && task.worktree?.pending) task.worktree.state = "discarded"; // cut off before its copy existed
        // A task that was waiting for its start time is still waiting; anything else that was in flight was cut off.
        const waiting = task.status === "scheduled" && typeof task.runAt === "number";
        const paused = task.status === "paused";
        const cutOff = !FINISHED.has(task.status) && !waiting && !paused;
        if (cutOff) {
          task.status = "interrupted";
          task.endedAt ??= Date.now();
          task.error ??= task.sessionId ? "The service stopped while this task was working. Send a follow-up to continue it in the same session." : "The service stopped before this task got going. Run it again to start it.";
          if (task.worktree?.state === "active" && !task.worktree.pending) recover.push(task);
        }
        task.changes ??= [];
        task.filesChanged ??= [];
        task.pendingPermission = undefined;
        task.phase = undefined;
        if (task.check?.status === "running") task.check = undefined;
        if (task.pipeline && ["building", "reviewing", "fixing"].includes(task.pipeline.state)) task.pipeline = { ...task.pipeline, state: "stopped", note: "Stopped when the service restarted." };
        this.tasks.set(task.id, task);
        this.runtime.set(task.id, { turn: 0, permissions: [] });
        if (waiting) this.arm(task);
      } catch {
        // skip unreadable history files
      }
    }
    // The service ended without recording what these agents left in their copies (a crash, a power
    // cut). Recording it now lets Apply and Discard work as usual, and a follow-up continue it.
    for (const task of recover) {
      void sealWorktree(task.worktree!, task.title)
        .then(() => this.log(task, { type: "info", text: `The work in its isolated copy was recorded after the service restarted: ${task.worktree!.summary ?? "no changes"}.` }))
        .catch((err) => this.log(task, { type: "error", text: `Could not record its isolated copy after the restart: ${(err as Error).message}. The folder is kept at ${task.worktree!.path}.` }))
        .finally(() => this.persist(task));
    }
  }
}

/**
 * A file's record after one more edit of it: the text from before the first edit and the text
 * after the last. Whole files join into one change; with a piece on either side, the first
 * piece's before and the last one's after are no pair, and the change cannot be put back.
 */
function joinedChange(before: Omit<FileChange, "path">, report: Omit<FileChange, "path">): Omit<FileChange, "path"> {
  const several = Boolean(before.several || report.several || before.fragment || report.fragment);
  return {
    oldText: before.oldText,
    newText: report.newText,
    fragment: Boolean(before.fragment || report.fragment),
    several,
    truncated: Boolean(before.truncated || report.truncated),
    paired: !several && Boolean(before.paired && report.paired),
  };
}

/** How much of a permission request's arguments is shown with it, in characters. */
const DETAIL_MAX = 600;
/** Arguments that only say how long a command may take: leaving them out hides nothing it does. */
const QUIET_ARGS = new Set(["timeout", "timeout_ms"]);

/**
 * What a permission request is about: the command it wants to run, the file it wants to write, the
 * address it wants to open, and any other argument after them. Shown with the request, so it can
 * be judged from a phone. `complete` is true only when every argument is in `text` uncut and in a
 * shape that reads plainly (a command, a path, an address, a folder, a reason): the phone offers
 * Allow outside its page only then. A file's new content, an edit, or a tool's own arguments are
 * listed but never complete, and decided where all of it shows.
 */
export function permissionDetail(toolCall: { rawInput?: unknown; locations?: { path?: string }[] | null; kind?: string | null }): { text?: string; complete: boolean } {
  const input = toolCall.rawInput && typeof toolCall.rawInput === "object" && !Array.isArray(toolCall.rawInput) ? (toolCall.rawInput as Record<string, unknown>) : {};
  const shown = new Set<string>();
  const take = (...keys: string[]) => keys.flatMap((key) => {
    const value = input[key];
    if (typeof value === "string" && value.trim()) {
      shown.add(key);
      return [value];
    }
    return [];
  });
  const lines: string[] = [];
  for (const command of take("command", "cmd")) lines.push(`$ ${command}`);
  if (Array.isArray(input.command) && input.command.every((part) => typeof part === "string")) {
    shown.add("command");
    lines.push(`$ ${(input.command as string[]).join(" ")}`);
  }
  lines.push(...take("file_path", "path", "notebook_path", "filePath"), ...take("url", "uri"));
  for (const folder of take("cwd", "workdir")) lines.push(`in ${folder}`);
  lines.push(...take("description", "reason"));
  if (typeof input.run_in_background === "boolean") {
    shown.add("run_in_background");
    if (input.run_in_background) lines.push("(keeps running in the background)");
  }
  for (const key of QUIET_ARGS) if (typeof input[key] === "number") shown.add(key);
  // Everything else it was given, by name, as written: listed, so nothing is left out of view.
  const rest = Object.entries(input).filter(([key, value]) => !shown.has(key) && value !== undefined && value !== null && value !== "");
  for (const [key, value] of rest) lines.push(`${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  if (!Object.keys(input).length) for (const place of toolCall.locations ?? []) if (place?.path) lines.push(place.path);
  const text = lines.join("\n").trim();
  if (!text) return { complete: !Object.keys(input).some((key) => input[key] !== undefined && input[key] !== null && input[key] !== "") };
  const cut = text.length > DETAIL_MAX;
  return { text: cut ? `${text.slice(0, DETAIL_MAX)}…` : text, complete: !cut && !rest.length };
}

/** A short label for a task: its first sentence or line, cut at a word. */
export function titleFrom(prompt: string): string {
  const firstLine = prompt.trim().split("\n")[0]!.trim();
  const sentence = firstLine.match(/^(.{12,}?[.!?:])(\s|$)/)?.[1] ?? firstLine;
  const text = sentence.replace(/[.:]$/, "");
  if (text.length <= 64) return text;
  const cut = text.slice(0, 64);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 30 ? cut.lastIndexOf(" ") : 64)}…`;
}
