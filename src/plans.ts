// Plans: one larger goal broken into steps that agents carry out, in parallel where they can.
//
// A plan gets an integration copy of the repository. Every step runs in its own isolated copy
// taken from the integration copy as it stands, and a step that finishes well is merged back
// into it, so later steps build on earlier ones. Nothing reaches the user's project until they
// apply the finished plan.
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "./config";
import type { Hub } from "./hub";
import { readJson, writeJson } from "./store";
import type { Task } from "./types";
import { WorktreeError, applyWorktree, createWorktree, discardWorktree, sealWorktree, type Worktree } from "./worktree";

export const PLANS_PATH = join(HOME, "plans.json");
const MAX_STEPS = 12;
const DRAFT_TIMEOUT_MS = 6 * 60_000;
const FINISHED = new Set(["done", "failed", "cancelled", "interrupted"]);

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
  note?: string;
}

export interface Plan {
  id: string;
  goal: string;
  /** The user's repository. */
  projectRoot: string;
  createdAt: number;
  /** blocked = a step failed or did not merge, and nothing else can move until it is retried. */
  state: "running" | "blocked" | "ready" | "stopped" | "applied" | "discarded";
  note?: string;
  worktree: Worktree;
  steps: PlanStep[];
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
  const steps = raw
    .filter((step) => typeof step?.title === "string" && typeof step?.prompt === "string" && step.prompt.trim())
    .map((step, index) => ({
      title: step.title.trim().slice(0, 90) || `Step ${index + 1}`,
      prompt: step.prompt.trim(),
      kind: typeof step.kind === "string" && knownKinds.includes(step.kind.toLowerCase()) ? step.kind.toLowerCase() : "",
      agent: "auto",
      // The planner refers to earlier steps by their number, starting at 1.
      dependsOn: (Array.isArray(step.dependsOn) ? step.dependsOn : [])
        .map((n: unknown) => Number(n))
        .filter((n: number) => Number.isInteger(n) && n >= 1 && n <= index)
        .map((n: number) => `s${n}`),
    }));
  if (!steps.length) throw new PlanError("The planner returned no usable steps. Try again, or describe the goal in more detail.");
  return steps;
}

export class Plans {
  private plans: Plan[] = [];
  /** Per plan, the last change in progress: merges, retries and applies happen one at a time. */
  private chains = new Map<string, Promise<unknown>>();

  constructor(private hub: Hub) {
    const stored = readJson<Plan[]>(PLANS_PATH, []);
    this.plans = Array.isArray(stored) ? stored.filter((plan) => typeof plan?.id === "string" && Array.isArray(plan.steps)) : [];
    // Whatever was in flight when the service stopped is not running any more.
    for (const plan of this.plans) {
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

  private locked<T>(plan: Plan, work: () => Promise<T>): Promise<T> {
    const run = (this.chains.get(plan.id) ?? Promise.resolve()).then(work, work);
    const tail = run.catch(() => {});
    this.chains.set(plan.id, tail);
    void tail.then(() => this.chains.get(plan.id) === tail && this.chains.delete(plan.id));
    return run;
  }

  list(): Plan[] {
    return this.plans;
  }

  private mustGet(id: string): Plan {
    const plan = this.plans.find((p) => p.id === id);
    if (!plan) throw new PlanError("That plan no longer exists.");
    return plan;
  }

  private save(): void {
    try {
      writeJson(PLANS_PATH, this.plans.slice(-40), { pretty: true });
    } catch {
      // best-effort, like task history
    }
  }

  /** Asks an agent to break a goal into steps. It may read the project, but it changes nothing. */
  async draft(goal: string, cwd: string, agent: string): Promise<StepDraft[]> {
    if (!goal.trim()) throw new PlanError("Describe what you want built.");
    if (!existsSync(cwd)) throw new PlanError(`The folder ${cwd} does not exist.`);
    const roster = this.hub.agents().filter((a) => a.enabled && a.available);
    const kinds = [...new Set(roster.flatMap((a) => a.kinds))];
    const profile = this.hub.profile(cwd);
    const prompt = [
      "You are planning work that other coding agents will carry out. Do not make any changes yourself; you may read files in this folder to understand the project.",
      `Goal:\n${goal.trim()}`,
      profile?.notes.trim() ? `About this project, from its owner:\n${profile.notes.trim()}` : "",
      `Break the goal into ${MAX_STEPS} or fewer steps. Use as few as the goal honestly needs; one or two is fine for a small goal.`,
      "Rules for the steps:\n" +
        "- Each step is done by a separate agent that knows nothing but its own prompt and what is in the folder. Write each prompt so it stands alone: what to build, which files, and what done looks like.\n" +
        "- Steps without a dependency run at the same time, each in its own copy of the repository, and are merged afterwards. Two steps that edit the same file must not run at the same time: make one depend on the other.\n" +
        "- A step that needs another step's result lists it in dependsOn, by step number (the first step is 1).\n" +
        `- Give each step a kind from this list, which decides the agent that gets it: ${kinds.join(", ")}.`,
      'Reply with JSON only, in exactly this shape:\n{"steps":[{"title":"short title","kind":"one of the kinds","dependsOn":[],"prompt":"the full, self-contained instructions"}]}',
    ].filter(Boolean).join("\n\n");
    return parseDraft(await this.hub.oneShot(agent, cwd, prompt, { timeoutMs: DRAFT_TIMEOUT_MS, thorough: true }), kinds);
  }

  /** Creates the integration copy and starts every step that has nothing to wait for. */
  async start(input: { goal: string; cwd: string; steps: StepDraft[] }): Promise<Plan> {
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
    let created: { worktree: Worktree };
    try {
      created = await createWorktree(id, input.cwd);
    } catch (err) {
      throw new PlanError((err as Error).message);
    }
    const plan: Plan = { id, goal: input.goal.trim(), projectRoot: created.worktree.repo, createdAt: Date.now(), state: "running", worktree: created.worktree, steps };
    this.plans.push(plan);
    this.advance(plan);
    return plan;
  }

  /** Starts every waiting step whose dependencies are merged, then works out where the plan stands. */
  private advance(plan: Plan): void {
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
            cwd: plan.worktree.path,
            isolate: true,
            manager: "you",
            planId: plan.id,
            stepId: step.id,
            projectRoot: plan.projectRoot,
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
        this.hub.onEvent({ type: "pipeline", task: this.hub.get(plan.steps.at(-1)!.taskId!)!, text: `Plan ready: ${plan.goal.slice(0, 80)}` });
      } else if (!running && stuck.length) {
        plan.state = "blocked";
        plan.note = `${stuck.length === 1 ? `"${stuck[0]!.title}" needs` : `${stuck.length} steps need`} attention before the plan can go on.`;
      }
    }
    this.save();
  }

  /** A step's task ended: merge its work into the integration copy, or record why it could not be. */
  private async settled(plan: Plan, task: Task): Promise<void> {
    if (!FINISHED.has(task.status)) return;
    const step = plan.steps.find((s) => s.id === task.stepId);
    if (!step || step.taskId !== task.id || step.state !== "running") return;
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
    return this.locked(plan, () => this.retryStep(plan, stepId));
  }

  private async retryStep(plan: Plan, stepId: string): Promise<Plan> {
    const step = plan.steps.find((s) => s.id === stepId);
    if (!step) throw new PlanError("That step no longer exists.");
    if (step.state !== "failed" && step.state !== "conflict") throw new PlanError("Only a step that failed or did not merge can be retried.");
    if (!["running", "blocked", "stopped"].includes(plan.state)) throw new PlanError(`This plan was already ${plan.state}.`);
    await this.dropCopy(step);
    step.state = "waiting";
    step.note = undefined;
    plan.state = "running";
    plan.note = undefined;
    this.advance(plan);
    return plan;
  }

  private async dropCopy(step: PlanStep): Promise<void> {
    const task = step.taskId ? this.hub.get(step.taskId) : undefined;
    if (task?.worktree?.state === "active" && FINISHED.has(task.status)) {
      try {
        await this.hub.discard(task.id);
      } catch {
        // already gone
      }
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
    return this.locked(plan, () => this.applyPlan(plan));
  }

  private async applyPlan(plan: Plan): Promise<Plan> {
    if (plan.state === "running") throw new PlanError("The plan is still running; wait for it or stop it first.");
    if (plan.state === "applied" || plan.state === "discarded") throw new PlanError(`This plan was already ${plan.state}.`);
    if (!plan.steps.some((s) => s.state === "done")) throw new PlanError("No step has been merged yet, so there is nothing to apply.");
    try {
      await applyWorktree(plan.worktree);
    } catch (err) {
      throw new PlanError((err as Error).message);
    }
    for (const step of plan.steps) await this.dropCopy(step);
    plan.state = "applied";
    plan.note = `Applied to ${plan.projectRoot} as uncommitted edits.`;
    this.save();
    return plan;
  }

  async discard(id: string): Promise<Plan> {
    const plan = this.mustGet(id);
    if (plan.state === "applied" || plan.state === "discarded") return plan;
    await this.stop(id);
    return this.locked(plan, async () => {
      // Cancelled steps need a moment to end and let go of their folders.
      const ended = () => plan.steps.every((step) => !step.taskId || FINISHED.has(this.hub.get(step.taskId)?.status ?? "done"));
      for (let waited = 0; !ended() && waited < 8000; waited += 100) await Bun.sleep(100);
      for (const step of plan.steps) await this.dropCopy(step);
      await discardWorktree(plan.worktree);
      plan.state = "discarded";
      plan.note = "Discarded.";
      this.save();
      return plan;
    });
  }
}
