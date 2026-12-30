// Plans: one larger goal broken into steps that agents carry out, in parallel where they can.
//
// A plan gets an integration copy of the repository. Every step runs in its own isolated copy
// taken from the integration copy as it stands, and a step that finishes well is merged back
// into it, so later steps build on earlier ones. Nothing reaches the user's project until they
// apply the finished plan.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { HOME } from "./config";
import type { Hub } from "./hub";
import { prompt } from "./prompts";
import { readJson, writeJson } from "./store";
import type { Task } from "./types";
import { localFolder } from "./roots";
import { WorktreeError, applyWorktree, createWorktree, discardWorktree, sealWorktree, type Worktree } from "./worktree";
import { existsSync } from "./files";

export const PLANS_PATH = join(HOME, "plans.json");
const MAX_STEPS = 12;
const DRAFT_TIMEOUT_MS = 6 * 60_000;
/** Plans that are over (applied or discarded) are kept this many deep; unfinished ones are always kept. */
const CLOSED_KEPT = 40;
/** A cancelled agent is stopped the hard way after five seconds. On a busy machine that itself takes a while, so wait generously. */
const STOP_WAIT_MS = 45_000;
const FINISHED = new Set(["done", "failed", "cancelled", "interrupted"]);
const CLOSED = new Set(["applied", "discarded"]);

export interface PlanStep {
  id: string;
  title: string;
  prompt: string;
  kind: string;
  /** Agent id, or "auto" to route by kind. */
  agent: string;
  /** Ids of steps that must be merged before this one starts. */
  dependsOn: string[];
  state: "waiting" | "running" | "done" | "failed" | "conflict";
  taskId?: string;
  /** Earlier attempts whose copies still have to be removed. */
  superseded?: string[];
  note?: string;
}

export interface Plan {
  id: string;
  goal: string;
  /** The user's repository. */
  projectRoot: string;
  /** The folder inside the integration copy that matches the folder the plan was started in. */
  cwd: string;
  createdAt: number;
  /** blocked = a step failed or did not merge, and nothing else can move until it is retried. */
  state: "running" | "blocked" | "ready" | "stopped" | "applied" | "discarded";
  note?: string;
  worktree: Worktree;
  steps: PlanStep[];
  /**
   * "ask" for a plan that was not started in the app (or on the phone): the daemon's token alone may
   * start work but not let it act unasked, so every step, retries included, asks before it acts.
   */
  permissions?: "ask";
}

export class PlanError extends Error {}

export type StepDraft = Pick<PlanStep, "title" | "prompt" | "kind" | "agent" | "dependsOn">;

/** Reads the planner's reply, which should be JSON but may be wrapped in prose or a code fence. */
export function parseDraft(reply: string, knownKinds: string[]): StepDraft[] {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start < 0 || end <= start) throw new PlanError("The planner did not return a plan. Try again, or describe the goal in more detail.");
  let parsed: any;
  try {
    parsed = JSON.parse(reply.slice(start, end + 1));
  } catch {
    throw new PlanError("The planner's plan could not be read. Try again.");
  }
  const raw: any[] = Array.isArray(parsed?.steps) ? parsed.steps.slice(0, MAX_STEPS) : [];
  // The planner numbers its steps from 1 as it wrote them. Unusable steps are dropped, so its
  // numbers are translated to the positions the kept steps end up in.
  const position = new Map<number, number>();
  const kept = raw.flatMap((step, index) => {
    if (typeof step?.title !== "string" || typeof step?.prompt !== "string" || !step.prompt.trim()) return [];
    position.set(index + 1, position.size + 1);
    return [{ step, number: position.size }];
  });
  const steps = kept.map(({ step, number }) => ({
    title: step.title.trim().slice(0, 90) || `Step ${number}`,
    prompt: step.prompt.trim(),
    kind: typeof step.kind === "string" && knownKinds.includes(step.kind.toLowerCase()) ? step.kind.toLowerCase() : "",
    agent: "auto",
    dependsOn: [...new Set((Array.isArray(step.dependsOn) ? step.dependsOn : []).map((n: unknown) => position.get(Number(n))).filter((n: number | undefined): n is number => n !== undefined && n < number))].map((n) => `s${n}`),
  }));
  if (!steps.length) throw new PlanError("The planner returned no usable steps. Try again, or describe the goal in more detail.");
  return steps;
}

export class Plans {
  private plans: Plan[] = [];
  /** Per plan, the last change in progress: merges, retries and applies happen one at a time. */
  private chains = new Map<string, Promise<unknown>>();
  /** Called when a plan reaches a state worth a notification. */
  onEvent: (plan: Plan, text: string) => void = () => {};
  /** What the memory holds that bears on a goal (src/memoryagent.ts). Set by the daemon. */
  memoryNotes: (cwd: string, goal: string) => string = () => "";

  constructor(private hub: Hub) {
    const stored = readJson<Plan[]>(PLANS_PATH, []);
    this.plans = Array.isArray(stored) ? stored.filter((plan) => typeof plan?.id === "string" && Array.isArray(plan.steps) && plan.worktree) : [];
    // Whatever was in flight when the service stopped is not running any more.
    for (const plan of this.plans) {
      plan.cwd ??= plan.worktree.path;
      if (plan.state !== "running") continue;
      plan.state = "stopped";
      plan.note = "Stopped when the service restarted. Retry the unfinished steps to continue.";
      for (const step of plan.steps) if (step.state === "running") step.state = "failed";
    }
    hub.onSettled = (task) => {
      const plan = task.planId ? this.plans.find((p) => p.id === task.planId) : undefined;
      if (plan) void this.locked(plan, () => this.settled(plan, task)).catch((err) => console.error("a plan step could not be merged:", err));
    };
  }

  list(): Plan[] {
    return this.plans;
  }

  private mustGet(id: string): Plan {
    const plan = this.plans.find((p) => p.id === id);
    if (!plan) throw new PlanError("That plan no longer exists.");
    return plan;
  }

  private locked<T>(plan: Plan, work: () => Promise<T>): Promise<T> {
    const run = (this.chains.get(plan.id) ?? Promise.resolve()).then(work, work);
    const tail = run.catch(() => {});
    this.chains.set(plan.id, tail);
    void tail.then(() => this.chains.get(plan.id) === tail && this.chains.delete(plan.id));
    return run;
  }

  private save(): void {
    // A plan that still owns copies in the user's repository is never forgotten.
    const closed = this.plans.filter((plan) => CLOSED.has(plan.state)).slice(-CLOSED_KEPT);
    this.plans = this.plans.filter((plan) => !CLOSED.has(plan.state) || closed.includes(plan));
    try {
      writeJson(PLANS_PATH, this.plans, { pretty: true });
    } catch (err) {
      console.error("the plans could not be saved:", err);
    }
  }

  /**
   * Asks an agent to break a goal into steps. The agent works in a throwaway copy of the
   * repository, so whatever its permission settings are, it cannot change the project.
   */
  async draft(goal: string, cwd: string, agent: string): Promise<StepDraft[]> {
    if (!goal.trim()) throw new PlanError("Describe what you want built.");
    // Told by its spelling before anything looks at it: asking whether a folder on another computer exists signs in to it (localFolder).
    if (!localFolder(cwd)) throw new PlanError(`${cwd} is not a folder on this computer's drives.`);
    if (!existsSync(cwd)) throw new PlanError(`The folder ${cwd} does not exist.`);
    const roster = this.hub.agents().filter((a) => a.enabled && a.available);
    const kinds = [...new Set(roster.flatMap((a) => a.kinds))];
    const profile = this.hub.profile(cwd);
    const question = prompt("planner", {
      goal,
      project: profile?.notes.trim() ? `About this project, from its owner:\n${profile.notes.trim()}` : "",
      memory: this.memoryNotes(cwd, goal),
      max_steps: String(MAX_STEPS),
      kinds: kinds.join(", "),
    });
    let scratch: Awaited<ReturnType<typeof createWorktree>>;
    try {
      scratch = await createWorktree(`draft-${Date.now().toString(36)}${randomBytes(2).toString("hex")}`, cwd);
    } catch (err) {
      throw new PlanError((err as Error).message);
    }
    try {
      return parseDraft(await this.hub.oneShot(agent, scratch.cwd, question, { timeoutMs: DRAFT_TIMEOUT_MS, thorough: true }), kinds);
    } finally {
      await discardWorktree(scratch.worktree).catch(() => {});
    }
  }

  /** Creates the integration copy and starts every step that has nothing to wait for. */
  async start(input: { goal: string; cwd: string; steps: StepDraft[]; permissions?: "ask" }): Promise<Plan> {
    const drafts = Array.isArray(input.steps) ? input.steps.slice(0, MAX_STEPS) : [];
    if (!drafts.length) throw new PlanError("The plan has no steps.");
    const id = `p${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;
    const steps: PlanStep[] = drafts.map((draft, index) => ({
      id: `s${index + 1}`,
      title: String(draft.title ?? "").trim().slice(0, 90) || `Step ${index + 1}`,
      prompt: String(draft.prompt ?? "").trim(),
      kind: String(draft.kind ?? "").trim().toLowerCase(),
      agent: String(draft.agent ?? "").trim() || "auto",
      dependsOn: (Array.isArray(draft.dependsOn) ? draft.dependsOn : []).map(String),
      state: "waiting",
    }));
    const ids = new Set(steps.map((s) => s.id));
    for (const step of steps) {
      if (!step.prompt) throw new PlanError(`"${step.title}" has no instructions.`);
      // Only earlier steps can be depended on, which also rules out cycles.
      step.dependsOn = step.dependsOn.filter((dep) => ids.has(dep) && Number(dep.slice(1)) < Number(step.id.slice(1)));
    }
    if (!localFolder(input.cwd)) throw new PlanError(`${String(input.cwd)} is not a folder on this computer's drives.`);
    let created: Awaited<ReturnType<typeof createWorktree>>;
    try {
      created = await createWorktree(id, input.cwd);
    } catch (err) {
      throw new PlanError((err as Error).message);
    }
    const plan: Plan = { id, goal: String(input.goal ?? "").trim(), projectRoot: created.worktree.repo, cwd: created.cwd, createdAt: Date.now(), state: "running", worktree: created.worktree, steps, ...(input.permissions === "ask" ? { permissions: "ask" as const } : {}) };
    this.plans.push(plan);
    this.advance(plan);
    return plan;
  }

  /** Starts every waiting step whose dependencies are merged, then works out where the plan stands. */
  private advance(plan: Plan): void {
    let announce = "";
    if (plan.state === "running") {
      const done = new Set(plan.steps.filter((s) => s.state === "done").map((s) => s.id));
      for (const step of plan.steps) {
        if (step.state !== "waiting" || !step.dependsOn.every((dep) => done.has(dep))) continue;
        const finished = plan.steps.filter((s) => s.state === "done").map((s) => `- ${s.title}`).join("\n");
        try {
          const task = this.hub.create({
            title: step.title,
            prompt:
              `This is step ${step.id.slice(1)} of ${plan.steps.length} of a larger plan.\nOverall goal: ${plan.goal}\n` +
              (finished ? `Steps already finished, whose work is in this folder:\n${finished}\n` : "") +
              `Do only this step; other agents handle the rest.\n\n${step.prompt}`,
            kind: step.kind || undefined,
            agent: step.agent,
            cwd: plan.cwd,
            isolate: true,
            manager: "you",
            planId: plan.id,
            stepId: step.id,
            projectRoot: plan.projectRoot,
            // Without it a step would take the agent's own setting, which may be "allow", and the
            // agent's usual options that act unasked (Task.outside).
            ...(plan.permissions === "ask" ? { permissions: "ask" as const, outside: true } : {}),
          });
          step.taskId = task.id;
          step.state = "running";
          step.note = undefined;
        } catch (err) {
          step.state = "failed";
          step.note = (err as Error).message;
        }
      }
      const running = plan.steps.some((s) => s.state === "running");
      const stuck = plan.steps.filter((s) => s.state === "failed" || s.state === "conflict");
      if (plan.steps.every((s) => s.state === "done")) {
        plan.state = "ready";
        plan.note = `All ${plan.steps.length} steps are merged: ${plan.worktree.summary ?? "no changes"}.`;
        announce = `Ready to apply. ${plan.note}`;
      } else if (!running && stuck.length) {
        plan.state = "blocked";
        plan.note = `${stuck.length === 1 ? `"${stuck[0]!.title}" needs` : `${stuck.length} steps need`} attention before the plan can go on.`;
        announce = plan.note;
      }
    }
    // Saved before anyone is told: a failing notification must not leave the stored plan behind.
    this.save();
    if (announce) {
      try {
        this.onEvent(plan, announce);
      } catch (err) {
        console.error("a plan notification failed:", err);
      }
    }
  }

  /** A step's task ended: merge its work into the integration copy, or record why it could not be. */
  private async settled(plan: Plan, task: Task): Promise<void> {
    if (!FINISHED.has(task.status)) return;
    const step = plan.steps.find((s) => s.id === task.stepId);
    if (!step) return;
    if (step.taskId !== task.id) {
      // An earlier attempt that was still stopping when the step was retried: just remove its copy.
      if (step.superseded?.includes(task.id)) {
        await this.hub.discard(task.id).catch(() => {});
        step.superseded = step.superseded.filter((id) => id !== task.id);
        this.save();
      }
      return;
    }
    if (step.state !== "running") return;
    if (task.status !== "done") {
      step.state = "failed";
      step.note = task.error ?? `The agent did not finish (${task.status}).`;
    } else if (task.check?.status === "failed") {
      step.state = "failed";
      step.note = "The project's check failed after this step.";
    } else {
      try {
        await this.hub.apply(task.id);
        await sealWorktree(plan.worktree, `Step ${step.id.slice(1)}: ${step.title}`);
        step.state = "done";
        step.note = undefined;
      } catch (err) {
        step.state = "conflict";
        step.note = `Its changes did not merge with the other steps' work. ${err instanceof WorktreeError ? "" : (err as Error).message}`.trim();
      }
    }
    this.advance(plan);
  }

  /** Runs a failed or unmerged step again, from the integration copy as it is now. */
  retry(planId: string, stepId: string): Promise<Plan> {
    const plan = this.mustGet(planId);
    return this.locked(plan, async () => {
      const step = plan.steps.find((s) => s.id === stepId);
      if (!step) throw new PlanError("That step no longer exists.");
      if (step.state !== "failed" && step.state !== "conflict") throw new PlanError("Only a step that failed or did not merge can be retried.");
      if (!["running", "blocked", "stopped"].includes(plan.state)) throw new PlanError(`This plan was already ${plan.state}.`);
      const previous = step.taskId ? this.hub.get(step.taskId) : undefined;
      if (previous && !FINISHED.has(previous.status)) {
        // Still stopping: its copy is removed when it ends (see settled).
        step.superseded = [...(step.superseded ?? []), previous.id];
      } else {
        await this.dropCopy(step.taskId);
      }
      step.taskId = undefined;
      step.state = "waiting";
      step.note = undefined;
      plan.state = "running";
      plan.note = undefined;
      this.advance(plan);
      return plan;
    });
  }

  /** Removes the isolated copy of a step's task, waiting first for a task that is still stopping. */
  private async dropCopy(taskId: string | undefined): Promise<void> {
    const task = taskId ? this.hub.get(taskId) : undefined;
    if (taskId) await this.hub.quiesce(taskId);
    if (!task?.worktree || task.worktree.state !== "active") return;
    if (!FINISHED.has(task.status)) await this.hub.wait(task.id, STOP_WAIT_MS);
    if (!FINISHED.has(task.status)) return;
    await this.hub.discard(task.id).catch(() => {});
  }

  private async dropCopies(plan: Plan): Promise<void> {
    for (const step of plan.steps) {
      for (const id of [step.taskId, ...(step.superseded ?? [])]) await this.dropCopy(id);
      step.superseded = undefined;
    }
  }

  /** Stops the plan where it stands; steps that are running are cancelled. */
  async stop(id: string): Promise<Plan> {
    const plan = this.mustGet(id);
    if (plan.state !== "running") return plan;
    plan.state = "stopped";
    plan.note = "Stopped by you.";
    for (const step of plan.steps) {
      if (step.state !== "running" || !step.taskId) continue;
      step.state = "failed";
      step.note = "Stopped.";
      await this.hub.cancel(step.taskId).catch(() => {});
    }
    this.save();
    return plan;
  }

  /** Brings everything merged so far into the user's project as uncommitted edits. */
  apply(id: string): Promise<Plan> {
    const plan = this.mustGet(id);
    return this.locked(plan, async () => {
      if (plan.state === "running") throw new PlanError("The plan is still running; wait for it or stop it first.");
      if (CLOSED.has(plan.state)) throw new PlanError(`This plan was already ${plan.state}.`);
      if (!plan.steps.some((s) => s.state === "done")) throw new PlanError("No step has been merged yet, so there is nothing to apply.");
      // The steps' copies hang off the integration copy, so they go first, while it still exists.
      await this.dropCopies(plan);
      try {
        await applyWorktree(plan.worktree);
      } catch (err) {
        this.save();
        throw new PlanError((err as Error).message);
      }
      plan.state = "applied";
      plan.note = `Applied to ${plan.projectRoot} as uncommitted edits.`;
      this.save();
      return plan;
    });
  }

  async discard(id: string): Promise<Plan> {
    const plan = this.mustGet(id);
    if (CLOSED.has(plan.state)) return plan;
    await this.stop(id);
    return this.locked(plan, async () => {
      await this.dropCopies(plan);
      await discardWorktree(plan.worktree);
      plan.state = "discarded";
      plan.note = "Discarded.";
      this.save();
      return plan;
    });
  }
}
