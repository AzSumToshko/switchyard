// What the task history says about which agent handles which kind of work well,
// and routing changes it would support.
import type { Config } from "./config";
import type { Task } from "./types";

export interface Cell {
  agent: string;
  kind: string;
  /** Tasks that ran to an end (done or failed). Cancelled and interrupted ones say nothing about quality. */
  tasks: number;
  /** Finished without a failed check, a fix round or a follow-up. */
  clean: number;
  failed: number;
  /** Median time from start to end of the tasks that finished, in ms. */
  medianMs: number;
  /** Median tokens per task, where the agent reported them. */
  medianTokens: number;
}

export interface Suggestion {
  kind: string;
  /** The agent this kind routes to today. */
  from: string;
  to: string;
  text: string;
}

export interface RoutingStats {
  cells: Cell[];
  suggestions: Suggestion[];
  /** How many tasks the numbers are based on. */
  sample: number;
  /** The last year, day by day, oldest first. Days without a task are left out. */
  days: DayCount[];
}

/** The tasks that were started on one day, however they ended. Reviews are left out: they are part of the task they judge. */
export interface DayCount {
  /** Local date, YYYY-MM-DD. */
  date: string;
  tasks: number;
  failed: number;
}

/** A year of whole weeks, which is what the calendar on the Usage page shows. */
const DAYS_BACK = 53 * 7;

/** A sample this small cannot support a recommendation. */
const MIN_TASKS = 4;
/** How much better (in clean rate) another agent has to be before a change is suggested. */
const MIN_GAP = 0.25;

const median = (values: number[]) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
};

/** A task counts as clean when its first attempt stood: no failed check, no fix round, no follow-up, and it finished. */
export function isClean(task: Pick<Task, "status" | "firstCheck" | "pipeline" | "turns">): boolean {
  return task.status === "done" && task.firstCheck !== "failed" && (task.pipeline?.round ?? 0) === 0 && task.turns <= 1;
}

export function tasksPerDay(tasks: Pick<Task, "createdAt" | "startedAt" | "status" | "reviewOf">[], now = Date.now()): DayCount[] {
  const from = new Date(now);
  from.setHours(0, 0, 0, 0);
  from.setDate(from.getDate() - DAYS_BACK + 1);
  const days = new Map<string, DayCount>();
  for (const task of tasks) {
    const time = task.startedAt ?? task.createdAt;
    if (task.reviewOf || !(time >= from.getTime() && time <= now)) continue;
    const at = new Date(time);
    const date = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
    const day = days.get(date) ?? { date, tasks: 0, failed: 0 };
    day.tasks++;
    if (task.status === "failed") day.failed++;
    days.set(date, day);
  }
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export function routingStats(tasks: Task[], config: Config): RoutingStats {
  const groups = new Map<string, Task[]>();
  let sample = 0;
  for (const task of tasks) {
    // Reviews judge someone else's work, and helper runs are not routed work.
    if (task.reviewOf || (task.status !== "done" && task.status !== "failed")) continue;
    const key = `${task.agent}|${task.kind?.toLowerCase() || "unspecified"}`;
    groups.set(key, [...(groups.get(key) ?? []), task]);
    sample++;
  }
  const cells: Cell[] = [...groups].map(([key, list]) => {
    const [agent, kind] = key.split("|") as [string, string];
    const finished = list.filter((t) => t.status === "done");
    return {
      agent, kind,
      tasks: list.length,
      clean: list.filter(isClean).length,
      failed: list.filter((t) => t.status === "failed").length,
      medianMs: median(finished.map((t) => (t.endedAt ?? 0) - (t.startedAt ?? t.createdAt)).filter((ms) => ms > 0)),
      medianTokens: median(list.map((t) => t.usage?.totalTokens ?? 0).filter(Boolean)),
    };
  }).sort((a, b) => a.kind.localeCompare(b.kind) || b.tasks - a.tasks);

  const label = (id: string) => config.agents[id]?.label ?? id;
  const suggestions: Suggestion[] = [];
  for (const kind of new Set(cells.map((c) => c.kind))) {
    if (kind === "unspecified") continue;
    const current = Object.entries(config.agents).find(([, agent]) => agent.enabled && agent.kinds.includes(kind))?.[0] ?? config.default_agent;
    const own = cells.find((c) => c.kind === kind && c.agent === current);
    if (!own || own.tasks < MIN_TASKS) continue;
    const best = cells
      .filter((c) => c.kind === kind && c.agent !== current && c.tasks >= MIN_TASKS && config.agents[c.agent]?.enabled && !config.agents[c.agent]!.never.includes(kind))
      .sort((a, b) => b.clean / b.tasks - a.clean / a.tasks)[0];
    if (!best || best.clean / best.tasks - own.clean / own.tasks < MIN_GAP) continue;
    suggestions.push({
      kind, from: current, to: best.agent,
      text: `${label(best.agent)} got ${best.clean} of ${best.tasks} ${kind} tasks right the first time; ${label(current)}, which gets them now, got ${own.clean} of ${own.tasks}.`,
    });
  }
  return { cells, suggestions, sample, days: tasksPerDay(tasks) };
}

/** The config with `kind` moved to `to`: first in its list, and removed from the others. */
export function applySuggestion(config: Config, kind: string, to: string): Config {
  const target = config.agents[to];
  if (!kind.trim() || !target) throw new Error("That suggestion no longer matches the agents in the settings.");
  if (target.never.includes(kind)) throw new Error(`${target.label || to} must never get ${kind} work.`);
  const agents = Object.fromEntries(Object.entries(config.agents).map(([id, agent]) => [id, {
    ...agent,
    kinds: id === to ? [kind, ...agent.kinds.filter((k) => k !== kind)] : agent.kinds.filter((k) => k !== kind),
  }]));
  return { ...config, agents };
}
