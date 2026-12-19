import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { runCheck } from "./checks";
import { TASK_DIR, resolveLaunch, type Config } from "./config";
import { GitError, branchName, commit, diffOf, inspect, type CommitRequest, type RepoInfo } from "./gitops";
import { loadProjects, profileFor, saveProjects, type ProjectProfile } from "./projects";
import { capture } from "./shots";
import { writeJson } from "./store";
import type { AgentInfo, CreateTaskRequest, FileChange, LogEntry, OptionChoice, Task, TaskSummary } from "./types";
import type { UsageSnapshot } from "./usage";
import { Worker } from "./worker";
import { WorktreeError, applyWorktree, discardWorktree, materializeWorktree, prepareWorktree, removeWorktree, sealWorktree, sealWorktreeSync, worktreeDiff } from "./worktree";

const MAX_LOG_ENTRIES = 500;
const MAX_ENTRY_CHARS = 20_000;
const MAX_CHANGED_FILES = 80;
const MAX_CHANGE_CHARS = 120_000;
const MAX_OUTPUT_CHARS = 60_000;
const SUMMARY_PROMPT_CHARS = 600;
const HISTORY_LOADED = 60;
const HISTORY_KEPT = 300;
const HARD_CANCEL_MS = 5000;
const LIMIT_EXHAUSTED = 0.995;
/** How long after a limit's reset time a waiting task starts, to let the provider catch up. */
const RESET_GRACE_MS = 90_000;
/** What an agent says, or fails with, when its subscription limit has run out. */
const LIMIT_TEXT = /you'?ve hit your [\w -]*limit|usage limit|rate[_ ]limit|limit reached|quota exceeded/i;
const RESUME_TEXT = "Continue where you left off. You were stopped by a usage limit, which has now reset; pick the work up from its current state and finish it.";
/** An automatic resume that runs into the limit again is tried this many times in all. */
const MAX_AUTO_RESUMES = 3;
const ONE_SHOT_TIMEOUT_MS = 120_000;
/** Kinds of work that get before/after screenshots when the project has a preview. */
const VISUAL_KINDS = new Set(["ui", "frontend", "design"]);
const FINISHED = new Set(["done", "failed", "cancelled", "interrupted"]);

/** Something the outside world may want to hear about (notifications, the phone page). */
export type HubEvent = { type: "finished" | "needs_approval" | "pipeline"; task: Task; text: string };

interface Runtime {
  worker?: Worker;
  idleTimer?: ReturnType<typeof setTimeout>;
  /** Permission requests waiting for the user, oldest first. */
  permissions: { id: string; title: string; options: { optionId: string; name: string; kind: string }[]; resolve: (optionId: string | null) => void }[];
  cancelRequested?: boolean;
  /** Timer of a scheduled task. */
  startTimer?: ReturnType<typeof setTimeout>;
  /** Counts turns, so a timer armed for one turn never acts on a later one. */
  turn: number;
  /** The task has ended and its isolated copy is being recorded; the status changes when that is done. */
  finishing?: boolean;
  /** The isolated copy being checked out, including its removal if the task ended meanwhile. */
  materializing?: Promise<void>;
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
  draft: { id: string; prompt: string; cwd: string } | null = null;
  /** Called for events worth a notification. */
  onEvent: (event: HubEvent) => void = () => {};
  /** Called whenever a task reaches an end, after its own follow-up (checks, loop) has been decided. */
  onSettled: (task: Task) => void = () => {};

  constructor(
    private config: Config,
    /** How a worker starts the Switchyard MCP server, so it can delegate further. */
    private mcpCommand: { command: string; args: string[] },
    /** Current subscription limits, used to avoid routing to an agent that has none left. */
    private limits: () => UsageSnapshot[] = () => [],
  ) {
    this.loadHistory();
  }

  // ---- roster and routing ----

  private tightestLimit(agentId: string): AgentInfo["limit"] {
    const snapshot = this.limits().find((s) => s.provider === agentId && s.status === "ok");
    if (!snapshot?.windows.length) return undefined;
    const worst = snapshot.windows.reduce((a, b) => (b.used > a.used ? b : a));
    return { label: worst.label, used: worst.used, resetsAt: worst.resetsAt };
  }

  agents(): AgentInfo[] {
    return Object.entries(this.config.agents).map(([id, agent]) => {
      const launch = resolveLaunch(id, agent);
      const unavailableReason = !agent.enabled ? "disabled in config" : "error" in launch ? launch.error : undefined;
      return {
        id,
        label: agent.label,
        description: agent.description,
        kinds: agent.kinds,
        never: agent.never,
        enabled: agent.enabled,
        available: !unavailableReason,
        unavailableReason,
        running: [...this.tasks.values()].filter((t) => t.agent === id && !FINISHED.has(t.status) && t.status !== "scheduled").length,
        permissions: agent.permissions,
        defaults: agent.options,
        choices: this.choices[id] ?? [],
        limit: this.tightestLimit(id),
      };
    });
  }

  getConfig(): Config {
    return this.config;
  }

  /** Applies an edited config. Running tasks keep the settings they started with. */
  setConfig(config: Config): void {
    this.config = config;
  }

  hasActiveTasks(): boolean {
    return [...this.tasks.values()].some((t) => !FINISHED.has(t.status) && t.status !== "scheduled");
  }

  /** Picks the agent for a task: explicit choice first, then kind, then the default. */
  route(req: Pick<CreateTaskRequest, "agent" | "kind" | "manager">): { agent: string; reason: string } {
    const roster = this.agents();
    const usable = roster.filter((a) => a.available);
    const kind = req.kind?.toLowerCase();

    if (req.agent && req.agent !== "auto") {
      const chosen = roster.find((a) => a.id === req.agent);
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
    const withQuota = allowed.filter((a) => !a.limit || a.limit.used < LIMIT_EXHAUSTED);
    const pool = withQuota.length ? withQuota : allowed;
    const skipped = (picked: string) => {
      const out = allowed.filter((a) => !pool.includes(a) && a.id !== picked).map((a) => a.label);
      return out.length ? `; ${out.join(" and ")} skipped, limit reached` : "";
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
    if (typeof cwd !== "string" || !existsSync(cwd)) throw new RoutingError(`Working directory does not exist: ${cwd}`);
    // The project's profile supplies defaults the caller did not set.
    const profile = profileFor(req.projectRoot ?? reviewed?.projectRoot ?? reviewed?.worktree?.repo ?? cwd, this.projects);
    const routed = this.route({ ...req, agent: req.agent && req.agent !== "auto" ? req.agent : !reviewed && profile?.agent ? profile.agent : req.agent });
    const { agent } = routed;
    const reason = !req.agent || req.agent === "auto" ? (profile?.agent === agent && !reviewed ? `${profile.name}'s default agent` : routed.reason) : routed.reason;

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
      title: req.title?.trim() || (reviewed ? `Review: ${reviewed.title}` : titleFrom(prompt)),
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
      options: req.options,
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
      pipeline: req.pipeline && !reviewed ? { reviewer: req.pipeline.reviewer, maxRounds: Math.min(Math.max(Math.round(req.pipeline.maxRounds ?? 2), 1), 5), round: 0, state: "building" } : undefined,
    };
    this.tasks.set(id, task);
    this.runtime.set(id, { turn: 0, permissions: [] });

    // An agent with no quota left would only fail. Hold the task until its limit resets instead.
    const limit = this.tightestLimit(agent);
    const resetAt = this.config.wait_for_reset && limit && limit.used >= LIMIT_EXHAUSTED && limit.resetsAt && limit.resetsAt > Date.now() ? limit.resetsAt + RESET_GRACE_MS : 0;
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

  /** Starts a task's first turn. */
  private start(task: Task): void {
    task.runAt = undefined;
    task.scheduledReason = undefined;
    if (task.status === "scheduled") task.status = "queued";
    const profile = profileFor(task.projectRoot ?? task.worktree?.repo ?? task.cwd, this.projects);
    const brief =
      `You are a worker agent. The task below was delegated to you by ${task.manager} through Switchyard.\n` +
      `Do the work in ${task.cwd}.${task.worktree ? " This folder is an isolated copy of the repository on its own branch; leave your changes in it, do not push, and do not switch branches." : ""} ` +
      `When finished, end with a short report: what you did, files changed, anything left open.\n\n` +
      (profile?.notes.trim() ? `About this project (${profile.name}), from its owner:\n${profile.notes.trim()}\n\n` : "") +
      (profile?.check && !task.reviewOf ? `Your work will be checked with: ${profile.check}\n\n` : "") +
      `Task:\n${task.prompt}`;
    // A task that continues an existing session, or one resuming after a limit, gets the message as it is:
    // the agent already has its instructions from before.
    const resume = task.resumePrompt;
    task.resumePrompt = undefined;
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
      if (this.config.wait_for_reset && limit && limit.used >= LIMIT_EXHAUSTED && limit.resetsAt && limit.resetsAt > Date.now()) {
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
  resume(id: string, automatic = false): Task {
    const task = this.mustGet(id);
    if (!FINISHED.has(task.status)) throw new RoutingError(`Task ${id} is still ${task.status}.`);
    if (!task.sessionId) throw new RoutingError(`Task ${id} has no session to continue.`);
    if (task.worktree && task.worktree.state !== "active") throw new RoutingError(`The isolated copy of task ${id} was already ${task.worktree.state}, so it cannot continue.`);
    const limit = this.tightestLimit(task.agent);
    const label = this.config.agents[task.agent]?.label ?? task.agent;
    let at = 0;
    if (limit && limit.used >= LIMIT_EXHAUSTED && limit.resetsAt && limit.resetsAt > Date.now()) at = limit.resetsAt + RESET_GRACE_MS;
    // It ran into the limit a moment ago although the last reading did not show it as used up: readings lag. Give it time.
    // Asked for by the user, it is simply tried now.
    else if (automatic && task.limitHit && Date.now() - (task.endedAt ?? 0) < 120_000) at = Math.min(limit?.resetsAt && limit.resetsAt > Date.now() ? limit.resetsAt + RESET_GRACE_MS : Infinity, Date.now() + 20 * 60_000);
    if (at > Date.now() + 5000) {
      task.status = "scheduled";
      task.runAt = at;
      task.endedAt = undefined;
      task.error = undefined;
      task.resumePrompt = RESUME_TEXT;
      task.scheduledReason = `Continues when ${label}'s limit has reset`;
      this.persist(task);
      this.changed(task);
      this.arm(task);
      return task;
    }
    return this.send(id, RESUME_TEXT);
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
    return [
      `Review the work another agent (${this.config.agents[task.agent]?.label ?? task.agent}) has just done in this folder. Do not rewrite it and do not change any files: report what you find.`,
      `The task it was given:\n${task.prompt}`,
      `Its own report:\n${task.output || "(it wrote no report)"}`,
      `Files it changed:\n${files}`,
      check,
      "Check that the work does what the task asked. Look for bugs, regressions, missed requirements and anything left unfinished, and run the project's tests or build if it has them.",
      "Start your reply with exactly one of these lines: `VERDICT: READY` or `VERDICT: NEEDS CHANGES`. Then list your findings ordered by severity with file and line, then anything you could not verify. Only ask for changes that matter; do not hold the work back for taste.",
      note?.trim() ? `Pay particular attention to: ${note.trim()}` : "",
    ].filter(Boolean).join("\n\n");
  }

  /** Sends a follow-up message into a finished task's session. */
  send(id: string, message: string): Task {
    const task = this.mustGet(id);
    if (!message.trim()) throw new RoutingError("The message is empty.");
    if (!FINISHED.has(task.status)) throw new RoutingError(`Task ${id} is still ${task.status}; wait for it or cancel it first.`);
    if (!task.sessionId) throw new RoutingError(`Task ${id} has no session to continue.`);
    if (task.worktree && task.worktree.state !== "active") throw new RoutingError(`The isolated copy of task ${id} was already ${task.worktree.state}, so it cannot continue.`);
    task.status = "queued";
    task.error = undefined;
    task.endedAt = undefined;
    void this.runTurn(task, message, message);
    return task;
  }

  async cancel(id: string): Promise<Task> {
    const task = this.mustGet(id);
    const rt = this.runtime.get(id)!;
    if (FINISHED.has(task.status)) return task;
    if (task.status === "scheduled") {
      clearTimeout(rt.startTimer);
      this.finish(task, "cancelled");
      return task;
    }
    rt.cancelRequested = true;
    for (const pending of rt.permissions.splice(0)) pending.resolve(null);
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
    // Tasks waiting for a limit to reset are not running; "stop all" leaves them scheduled.
    const active = [...this.tasks.values()].filter((t) => !FINISHED.has(t.status) && t.status !== "scheduled");
    await Promise.all(active.map((t) => this.cancel(t.id)));
    return active.length;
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

  /** Resolves when the task finishes or needs approval, or after timeoutMs. */
  wait(id: string, timeoutMs: number): Promise<Task> {
    const task = this.mustGet(id);
    // A scheduled task will not move for a while, so a waiter is told at once rather than held.
    const settled = () => FINISHED.has(task.status) || task.status === "needs_approval" || task.status === "scheduled";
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
      if (task && !FINISHED.has(task.status) && task.status !== "scheduled") this.finish(task, "interrupted", true);
      clearTimeout(rt.idleTimer);
      clearTimeout(rt.startTimer);
      rt.worker?.close();
    }
  }

  // ---- the build, review and fix loop ----

  /** Moves a loop forward when its builder or its reviewer finishes. */
  private advance(task: Task): void {
    try {
      this.onSettled(task);
    } catch (err) {
      console.error("a plan could not be advanced:", err);
    }
    try {
      const builder = task.pipeline ? task : task.reviewOf ? this.tasks.get(task.reviewOf) : undefined;
      const loop = builder?.pipeline;
      if (!builder || !loop || !["building", "reviewing", "fixing"].includes(loop.state)) return;
      const end = (state: "ready" | "exhausted" | "stopped", note: string) => {
        builder.pipeline = { ...loop, state, note };
        this.persist(builder);
        this.changed(builder);
        this.onEvent({ type: "pipeline", task: builder, text: note });
      };
      const label = (id: string) => this.config.agents[id]?.label ?? id;

      if (task === builder) {
        if (task.status !== "done") return end("stopped", `${label(task.agent)} did not finish (${task.status}).`);
        // A failing check goes straight back to the builder: there is no point reviewing work that does not pass.
        if (task.check?.status === "failed") {
          if (loop.round >= loop.maxRounds) return end("exhausted", `The check still fails after ${loop.round} ${loop.round === 1 ? "round" : "rounds"} of fixes.`);
          builder.pipeline = { ...loop, round: loop.round + 1, state: "fixing", note: "Fixing a failed check." };
          this.send(builder.id, `The project's check command failed after your work.\n\nCommand: ${task.check.command}\nEnd of its output:\n${task.check.output?.slice(-3000) ?? "(no output)"}\n\nFix the cause, then report what you changed.`);
          return;
        }
        builder.pipeline = { ...loop, state: "reviewing", note: `${label(loop.reviewer)} is reviewing.` };
        const existing = loop.reviewId ? this.tasks.get(loop.reviewId) : undefined;
        if (existing?.sessionId && FINISHED.has(existing.status)) {
          this.send(existing.id, `${label(builder.agent)} has addressed your findings. Its report:\n\n${builder.output || "(no report)"}\n\nReview the work again. Start with \`VERDICT: READY\` or \`VERDICT: NEEDS CHANGES\`, then your findings.`);
        } else {
          const review = this.create({ reviewOf: builder.id, agent: loop.reviewer, kind: "review", manager: builder.manager, cwd: builder.cwd });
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
      this.send(builder.id, `${label(task.agent)} reviewed your work on this task. Address its findings, then report what you changed and anything you disagree with.\n\nReview:\n${task.output}`);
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
   */
  async oneShot(agentId: string, cwd: string, prompt: string, options: { timeoutMs?: number; thorough?: boolean } = {}): Promise<string> {
    const agent = this.config.agents[agentId];
    if (!agent) throw new RoutingError(`Unknown agent "${agentId}".`);
    const launch = resolveLaunch(agentId, agent);
    if ("error" in launch) throw new RoutingError(launch.error);
    let text = "";
    const worker = await Worker.start({
      launch, cwd, mcpServers: [],
      // A quick helper job needs no deep reasoning; a thorough one (planning) keeps the agent's usual effort.
      options: options.thorough ? agent.options : { ...agent.options, effort: "low", reasoning_effort: "low" },
      handlers: {
        onUpdate: (update) => {
          const u = update as any;
          if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") text += u.content.text;
        },
        onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
        onInfo: () => {},
        onExit: () => {},
      },
    });
    try {
      let timer: ReturnType<typeof setTimeout>;
      await Promise.race([
        worker.prompt(prompt),
        new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("The agent took too long to answer.")), options.timeoutMs ?? ONE_SHOT_TIMEOUT_MS))),
      ]).finally(() => clearTimeout(timer));
      return text.trim();
    } finally {
      worker.close();
    }
  }

  /** Where a task's work lives now: its project once an isolated copy was applied, else its folder. */
  private commitTarget(task: Task): { cwd: string; paths: string[] } {
    if (task.worktree?.state === "active") throw new RoutingError("Apply the isolated copy first; then its changes can be committed.");
    if (task.worktree?.state === "discarded") throw new RoutingError("This task's changes were discarded.");
    if (task.worktree) return { cwd: task.worktree.repo, paths: task.worktree.files ?? [] };
    return { cwd: task.cwd, paths: task.filesChanged };
  }

  /** What committing this task's work would include. */
  async commitInfo(id: string): Promise<RepoInfo & { suggestedBranch: string }> {
    const task = this.mustGet(id);
    const { cwd, paths } = this.commitTarget(task);
    try {
      return { ...(await inspect(cwd, paths)), suggestedBranch: branchName(task.title) };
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
    const prompt =
      "Write a git commit message for the change below. Do not use any tools and do not read any files: everything you need is here.\n" +
      "Rules: imperative mood, capitalised subject of at most 50 characters with no full stop; add a body only if it says something the subject cannot, wrapped at 72 characters. Reply with the commit message only, no quotes and no commentary.\n\n" +
      `What the change was for:\n${task.prompt.slice(0, 1500)}\n\n` +
      `Files: ${info.files.join(", ")}\n\nDiff:\n${diff.slice(0, 24_000) || "(new files only; see the file list)"}`;
    const message = (await this.oneShot(this.config.utility_agent, cwd, prompt)).replace(/^```\w*\n?|\n?```$/g, "").trim();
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

  private historyCache: { at: number; tasks: Task[] } = { at: 0, tasks: [] };

  /** Every task still on disk (up to the history limit), for statistics. Most are not in memory, so they are read, at most once a minute. */
  history(): Task[] {
    if (Date.now() - this.historyCache.at < 60_000) return this.historyCache.tasks.map((task) => this.tasks.get(task.id) ?? task);
    const out: Task[] = [];
    for (const file of readdirSync(TASK_DIR)) {
      if (!file.endsWith(".json")) continue;
      try {
        const task = JSON.parse(readFileSync(join(TASK_DIR, file), "utf8")) as Task;
        if (typeof task?.id === "string") out.push(this.tasks.get(task.id) ?? task);
      } catch {
        // skip unreadable files
      }
    }
    // Statistics need neither the logs nor the file contents; keeping them would hold a lot of memory.
    this.historyCache = { at: Date.now(), tasks: out.map((task) => (this.tasks.has(task.id) ? task : { ...task, log: [], changes: [], output: "" })) };
    return out;
  }

  // ---- internals ----

  private mustGet(id: string): Task {
    const task = this.tasks.get(id);
    if (!task) throw new RoutingError(`No task with id "${id}".`);
    return task;
  }

  private async acquireSlot(): Promise<void> {
    if (this.active < this.config.max_concurrent) {
      this.active++;
      return;
    }
    // A released slot is handed straight to the next waiter, so `active` stays put.
    await new Promise<void>((resolve) => this.queue.push(resolve));
  }

  private releaseSlot(): void {
    const next = this.queue.shift();
    if (next) next();
    else this.active--;
  }

  private async runTurn(task: Task, promptText: string, shownText: string): Promise<void> {
    const rt = this.runtime.get(task.id)!;
    const turn = ++rt.turn;
    clearTimeout(rt.idleTimer);
    rt.cancelRequested = false;
    this.log(task, { type: "user", text: shownText });
    await this.acquireSlot();
    try {
      if (rt.cancelRequested || FINISHED.has(task.status)) {
        this.finish(task, "cancelled");
        return;
      }
      task.status = "running";
      task.startedAt ??= Date.now();
      task.turns++;
      task.output = "";
      task.check = undefined;
      this.persist(task);
      this.changed(task);

      const profile = profileFor(task.projectRoot ?? task.worktree?.repo ?? task.cwd, this.projects);
      const visual = Boolean(profile?.preview) && !task.reviewOf && VISUAL_KINDS.has(task.kind ?? "");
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
        const started = await this.startWorker(task, rt);
        // Cancelled, or superseded by a newer turn, while the agent was starting: this worker is not wanted.
        if (rt.turn !== turn || FINISHED.has(task.status)) {
          started.close();
          return;
        }
        rt.worker = started;
        // Stopped while the agent was starting: it must not be handed the work after all.
        if (rt.cancelRequested) return this.finish(task, "cancelled");
      }
      task.sessionId = rt.worker.sessionId;
      this.rememberOptions(task, rt.worker.configOptions);
      this.changed(task);
      const response = await rt.worker.prompt(promptText);
      task.stopReason = response.stopReason;
      const total = (response as any).usage?.totalTokens;
      if (typeof total === "number") task.usage = { ...task.usage, totalTokens: total };
      // The agent is done; before the task counts as finished, see what it left behind.
      if (response.stopReason !== "cancelled" && response.stopReason !== "refusal" && !task.reviewOf) {
        if (visual) {
          task.phase = "capturing";
          this.changed(task);
          if (await capture(task.id, "after", profile!.preview, task.cwd)) task.shots = { ...task.shots, after: true };
        }
        if (profile?.check && !rt.cancelRequested) {
          task.phase = "checking";
          task.check = { command: profile.check, status: "running" };
          this.changed(task);
          task.check = await runCheck(profile.check, task.cwd);
          if (task.turns === 1 && task.check.status !== "running") task.firstCheck = task.check.status;
          this.log(task, { type: task.check.status === "passed" ? "info" : "error", text: `Check ${task.check.status}: ${profile.check}` });
        }
        task.phase = undefined;
        if (rt.turn !== turn || FINISHED.has(task.status)) return;
      }
      this.finish(task, response.stopReason === "cancelled" ? "cancelled" : response.stopReason === "refusal" ? "failed" : "done");
    } catch (err) {
      if (FINISHED.has(task.status) || rt.finishing) return; // already closed by a hard cancel or an exit
      const detail = rt.worker?.stderrTail();
      task.error = `${(err as Error)?.message ?? String(err)}${detail ? ` (${detail})` : ""}`;
      this.log(task, { type: "error", text: task.error });
      this.finish(task, rt.cancelRequested ? "cancelled" : "failed");
    } finally {
      this.releaseSlot();
      if (rt.turn === turn) {
        clearTimeout(rt.idleTimer);
        rt.idleTimer = setTimeout(() => rt.worker?.close(), this.config.idle_minutes * 60_000);
      }
    }
  }

  private async startWorker(task: Task, rt: Runtime): Promise<Worker> {
    const agent = this.config.agents[task.agent];
    if (!agent) throw new Error(`Agent "${task.agent}" is no longer in the config.`);
    const launch = resolveLaunch(task.agent, agent);
    if ("error" in launch) throw new Error(launch.error);
    if (!existsSync(task.cwd)) throw new Error(`The working directory no longer exists: ${task.cwd}`);

    const mcpServers: acp.McpServer[] =
      task.depth < this.config.max_depth
        ? [{
            name: "switchyard",
            command: this.mcpCommand.command,
            args: this.mcpCommand.args,
            env: [
              { name: "SWITCHYARD_PARENT_TASK", value: task.id },
              { name: "SWITCHYARD_AGENT", value: task.agent },
            ],
          }]
        : [];

    let worker: Worker | undefined;
    worker = await Worker.start({
      launch,
      cwd: task.cwd,
      mcpServers,
      options: { ...agent.options, ...this.budgetOptions(task.agent), ...task.options },
      resumeSessionId: task.sessionId,
      handlers: {
        onUpdate: (update) => this.onUpdate(task, update),
        onPermission: (request) => this.onPermission(task, request),
        onInfo: (line) => this.log(task, { type: "info", text: line }),
        onExit: (code) => {
          // Only the task's current worker may fail it; an old one closing is routine.
          // (During startup rt.worker is not set yet; Worker.start rejects and runTurn reports that.)
          if (rt.worker !== worker || FINISHED.has(task.status) || rt.finishing) return;
          const detail = worker?.stderrTail();
          task.error = `The agent process exited unexpectedly (code ${code})${detail ? `: ${detail}` : ""}`;
          this.log(task, { type: "error", text: task.error });
          this.finish(task, "failed");
        },
      },
    });
    return worker;
  }

  private rememberOptions(task: Task, options: acp.SessionConfigOption[]): void {
    if (!options.length) return;
    task.settings = Object.fromEntries(options.map((o) => [o.id, String(o.currentValue)]));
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
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
        if (u.content?.type === "text") {
          if (task.output.length < MAX_OUTPUT_CHARS) task.output += u.content.text;
          this.appendText(task, "text", u.content.text);
        }
        break;
      case "agent_thought_chunk":
        if (u.content?.type === "text") this.appendText(task, "thought", u.content.text);
        break;
      case "tool_call":
        task.toolCalls++;
        task.output = ""; // text before a tool call is commentary, not the answer
        this.collectChanges(task, u);
        this.log(task, { type: "tool", text: u.title ?? u.kind ?? "tool", toolId: u.toolCallId, status: u.status ?? "pending" });
        break;
      case "tool_call_update": {
        this.collectChanges(task, u);
        const entry = task.log.findLast((e) => e.toolId === u.toolCallId);
        if (entry) {
          if (u.title) entry.text = u.title;
          if (u.status) entry.status = u.status;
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
        task.usage = { ...task.usage, used: u.used, size: u.size, cost: u.cost?.amount ?? task.usage?.cost };
        break;
      default:
        return;
    }
    this.changed(task);
  }

  /** Records the before/after text of files the agent edits, as its tool calls report them. */
  private collectChanges(task: Task, toolCall: any): void {
    for (const item of toolCall.content ?? []) {
      if (item.type !== "diff" || typeof item.path !== "string" || typeof item.newText !== "string") continue;
      if (!task.filesChanged.includes(item.path)) task.filesChanged.push(item.path);
      const tooLarge = item.newText.length > MAX_CHANGE_CHARS || (item.oldText?.length ?? 0) > MAX_CHANGE_CHARS;
      const existing = task.changes.find((c) => c.path === item.path);
      if (existing) {
        // Keep the text from before the first edit, so the change reads as one diff per file.
        existing.newText = tooLarge ? "" : item.newText;
        existing.truncated = existing.truncated || tooLarge;
        if (existing.truncated) existing.oldText = existing.newText = "";
      } else if (task.changes.length < MAX_CHANGED_FILES) {
        const change: FileChange = { path: item.path, oldText: tooLarge ? "" : item.oldText ?? null, newText: tooLarge ? "" : item.newText };
        if (tooLarge) change.truncated = true;
        task.changes.push(change);
      }
    }
  }

  private async onPermission(task: Task, request: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
    const title = request.toolCall.title ?? "tool call";
    if (!request.options.length) return { outcome: { outcome: "cancelled" } };
    const pick = (kinds: string[]) => request.options.find((o) => kinds.includes(o.kind));
    if (this.config.agents[task.agent]?.permissions !== "ask") {
      const allow = pick(["allow_once"]) ?? pick(["allow_always"]) ?? request.options[0]!;
      this.log(task, { type: "info", text: `auto-approved: ${title}` });
      return { outcome: { outcome: "selected", optionId: allow.optionId } };
    }

    const rt = this.runtime.get(task.id);
    if (!rt || FINISHED.has(task.status)) return { outcome: { outcome: "cancelled" } };
    // An agent can ask for several things at once. They are answered one at a time, oldest first.
    this.log(task, { type: "info", text: `waiting for approval: ${title}` });
    const optionId = await new Promise<string | null>((resolve) => {
      rt.permissions.push({ id: `${task.id}.${++this.seq}`, title, options: request.options.map(({ optionId, name, kind }) => ({ optionId, name, kind })), resolve });
      this.showNextPermission(task, rt);
    });
    return optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } };
  }

  /** Puts the oldest unanswered permission request on the task, or clears it when none is left. */
  private showNextPermission(task: Task, rt: Runtime): void {
    if (FINISHED.has(task.status)) return;
    const next = rt.permissions[0];
    task.pendingPermission = next ? { id: next.id, title: next.title, options: next.options } : undefined;
    const asking = next && task.status !== "needs_approval";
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
    task.log.push({ t: Date.now(), ...entry, text: entry.text.slice(0, MAX_ENTRY_CHARS) });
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
    task.status = status;
    task.endedAt = Date.now();
    task.pendingPermission = undefined;
    task.phase = undefined;
    task.runAt = undefined;
    if (task.check?.status === "running") task.check = undefined;
    for (const pending of this.runtime.get(task.id)?.permissions.splice(0) ?? []) pending.resolve(null);
    // An agent that ends on a tool call has still written its answer earlier in the turn.
    task.output = task.output.trim() || task.log.findLast((e) => e.type === "text")?.text.trim() || "";
    // An agent out of quota ends its turn with a short notice (or an error) instead of the work.
    task.limitHit = (status === "done" || status === "failed") && (LIMIT_TEXT.test(task.error ?? "") || (task.output.length < 400 && LIMIT_TEXT.test(task.output))) ? true : undefined;
    if (task.limitHit && this.config.auto_resume && (task.autoResumes ?? 0) < MAX_AUTO_RESUMES && task.sessionId) {
      task.autoResumes = (task.autoResumes ?? 0) + 1;
      queueMicrotask(() => {
        try {
          this.resume(task.id, true);
        } catch {
          // left as it is; the user can resume it by hand
        }
      });
    }
    for (const entry of task.log) if (entry.type === "tool" && (entry.status === "pending" || entry.status === "in_progress")) entry.status = status === "done" ? "completed" : "failed";
    this.persist(task);
    this.changed(task);
    // A task inside a loop reports through the loop; anything else that ends is worth a notice.
    const inLoop = Boolean(task.pipeline) || Boolean(task.reviewOf && this.tasks.get(task.reviewOf)?.pipeline?.reviewId === task.id);
    if (!inLoop && (status === "done" || status === "failed")) {
      this.onEvent({ type: "finished", task, text: status === "done" ? (task.check?.status === "failed" ? "Finished, but the project's check failed." : "Finished.") : task.error ?? "Failed." });
    }
    queueMicrotask(() => this.advance(task));
  }

  private persist(task: Task): void {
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
    const all = readdirSync(TASK_DIR);
    // Left behind by a write that was cut off.
    for (const temp of all.filter((f) => f.endsWith(".tmp"))) rmSync(join(TASK_DIR, temp), { force: true });
    const files = all.filter((f) => f.endsWith(".json")).sort();
    // Only the most recent tasks are listed, and old history is pruned so the folder cannot grow
    // without bound. A task whose isolated copy still exists is the exception to both: forgetting
    // it would leave its folder and branch in the user's repository with nothing to remove them.
    const recent = new Set(files.slice(-HISTORY_LOADED));
    const prunable = new Set(files.slice(0, Math.max(0, files.length - HISTORY_KEPT)));
    for (const file of files) {
      try {
        if (!recent.has(file)) {
          const text = readFileSync(join(TASK_DIR, file), "utf8");
          const owns = /"worktree":\{[^}]*"state":"active"/.test(text) && !/"pending":true/.test(text);
          if (!owns) {
            if (prunable.has(file)) rmSync(join(TASK_DIR, file), { force: true });
            continue;
          }
        }
        const task = JSON.parse(readFileSync(join(TASK_DIR, file), "utf8")) as Task;
        if (typeof task?.id !== "string" || !Array.isArray(task.log)) continue;
        if (!FINISHED.has(task.status) && task.worktree?.pending) task.worktree.state = "discarded"; // cut off before its copy existed
        // A task that was waiting for its start time is still waiting; anything else that was in flight was cut off.
        const waiting = task.status === "scheduled" && typeof task.runAt === "number";
        if (!FINISHED.has(task.status) && !waiting) task.status = "interrupted";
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
  }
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
