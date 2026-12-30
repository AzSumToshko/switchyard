// Recurring tasks: "every weekday at 18:00, review today's changes in this project".
// A schedule may wait for an event instead of a time (a file, a web request, a failing check...):
// what those are and how they are watched is in src/toolbox/extras/triggers.ts.
import { randomBytes } from "node:crypto";
import { readJson, writeJson } from "./store";
import { join } from "node:path";
import { HOME } from "./config";
import { localFolder } from "./roots";
import { TriggerWatcher, cleanTrigger, eventPrompt, secretMatches, type Speed, type Trigger, type TriggerEvent } from "./toolbox/extras/triggers";
import type { CreateTaskRequest, Task } from "./types";
import { existsSync } from "./files";

export const SCHEDULES_PATH = join(HOME, "schedules.json");

export interface Schedule {
  id: string;
  name: string;
  enabled: boolean;
  prompt: string;
  cwd: string;
  /** Agent id, or "auto" to route by kind. */
  agent: string;
  kind: string;
  isolate: boolean;
  /** How often: every day, Monday to Friday, once a week, or every N hours. */
  every: "day" | "weekdays" | "week" | "hours";
  /** Local time of day as "HH:MM" (not used with "hours"). */
  time: string;
  /** Day for "week": 0 = Sunday ... 6 = Saturday. */
  weekday: number;
  /** Interval for "hours". */
  hours: number;
  /** Set when an event starts it instead of the clock; `every`, `time`, `weekday` and `hours` then mean nothing. */
  trigger?: Trigger;
  /**
   * The user let a run started by an event act unasked, with the agent's usual freedom. Only the app
   * sets it (POST /schedules is the owner's); a web request's run never has it.
   */
  actUnasked?: boolean;
  /** When it runs next; 0 for one started by an event, which nobody can tell. */
  nextRunAt: number;
  lastRunAt?: number;
  lastTaskId?: string;
  /** Why the last run did not start, if it did not. */
  lastNote?: string;
}

/** The next time a schedule is due, strictly after `from`. */
export function nextRun(schedule: Pick<Schedule, "every" | "time" | "weekday" | "hours">, from: number): number {
  if (schedule.every === "hours") return from + Math.max(1, schedule.hours) * 3_600_000;
  const [hour, minute] = schedule.time.split(":").map(Number) as [number, number];
  const candidate = new Date(from);
  candidate.setHours(hour, minute, 0, 0);
  for (let i = 0; i < 9; i++) {
    const day = candidate.getDay();
    const fits = schedule.every === "day" || (schedule.every === "weekdays" && day >= 1 && day <= 5) || (schedule.every === "week" && day === schedule.weekday);
    if (fits && candidate.getTime() > from) return candidate.getTime();
    // Moving by calendar day (not 24 hours) keeps the time of day across clock changes.
    candidate.setDate(candidate.getDate() + 1);
    candidate.setHours(hour, minute, 0, 0);
  }
  return candidate.getTime();
}

function clean(raw: any, now: number, strict = true, known?: Schedule): Schedule {
  const text = (value: unknown, max: number) => (typeof value === "string" ? value.slice(0, max) : "");
  const every = ["day", "weekdays", "week", "hours"].includes(raw?.every) ? raw.every : "day";
  const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(raw?.time ?? "") ? raw.time : "09:00";
  const prompt = text(raw?.prompt, 20_000).trim();
  const cwd = text(raw?.cwd, 600).trim();
  if (!prompt) throw new Error("A schedule needs a task to run.");
  // A saved schedule whose folder is missing right now (an unplugged drive) is kept; it is refused only when being saved.
  // A folder not on a drive of this computer is not looked at: Windows would sign in to the server it
  // names. One saved before is kept, and refused when it would run.
  if (cwd && strict && !localFolder(cwd)) throw new Error(`${cwd} is not a folder on this computer's drives.`);
  if (!cwd || (strict && !existsSync(cwd))) throw new Error(`The folder ${cwd || "(none)"} does not exist.`);
  const schedule: Schedule = {
    id: typeof raw?.id === "string" && /^[\w-]{4,40}$/.test(raw.id) ? raw.id : `s${randomBytes(5).toString("hex")}`,
    name: text(raw?.name, 80).trim() || prompt.split("\n")[0]!.slice(0, 60),
    enabled: raw?.enabled !== false,
    prompt,
    cwd,
    agent: text(raw?.agent, 40) || "auto",
    kind: text(raw?.kind, 40),
    isolate: raw?.isolate === true,
    every,
    time,
    weekday: Number.isInteger(raw?.weekday) && raw.weekday >= 0 && raw.weekday <= 6 ? raw.weekday : 1,
    hours: Number.isFinite(raw?.hours) && raw.hours >= 1 ? Math.min(Math.round(raw.hours), 168) : 6,
    trigger: cleanTrigger(raw?.trigger, strict, known?.trigger),
    actUnasked: raw?.actUnasked === true || undefined,
    nextRunAt: 0,
    lastRunAt: typeof raw?.lastRunAt === "number" ? raw.lastRunAt : undefined,
    lastTaskId: typeof raw?.lastTaskId === "string" ? raw.lastTaskId : undefined,
    lastNote: typeof raw?.lastNote === "string" ? raw.lastNote : undefined,
  };
  if (schedule.trigger) return schedule;
  // A stored due time is kept only if it still matches the rule; an edited rule gets a fresh one.
  const stored = typeof raw?.nextRunAt === "number" ? raw.nextRunAt : 0;
  const sameRule = raw?._rule === ruleKey(schedule);
  schedule.nextRunAt = sameRule && stored > 0 ? stored : nextRun(schedule, now);
  return schedule;
}

const ruleKey = (s: Schedule) => `${s.every}|${s.time}|${s.weekday}|${s.hours}`;

function write(schedules: Schedule[]): void {
  writeJson(SCHEDULES_PATH, schedules.map((s) => ({ ...s, _rule: ruleKey(s) })), { pretty: true });
}

export function loadSchedules(now = Date.now()): Schedule[] {
  const raw = readJson<unknown>(SCHEDULES_PATH, []);
  return (Array.isArray(raw) ? raw : []).flatMap((item) => {
    try {
      return [clean(item, now, false)];
    } catch {
      return []; // not a schedule at all
    }
  });
}

/** A run this late is not started any more. */
const STALE_MS = 15 * 60_000;

/** Runs due schedules. One instance lives in the daemon. */
export class Scheduler {
  private schedules: Schedule[];
  private timer?: ReturnType<typeof setInterval>;
  /** Watches for the events of schedules that have a trigger; made by start(). */
  private triggers?: TriggerWatcher;
  /** Why nothing may start on an event right now (the kill switch is on), or undefined. Set by the daemon. */
  held: () => string | undefined = () => undefined;

  constructor(
    private create: (request: CreateTaskRequest) => Task,
    private taskActive: (id: string) => boolean,
    private now: () => number = Date.now,
  ) {
    this.schedules = loadSchedules(this.now());
    // A run that came due while the service was off is not replayed hours later: it moves to its next slot.
    for (const schedule of this.schedules) {
      if (!schedule.trigger && schedule.nextRunAt < this.now() - STALE_MS) schedule.nextRunAt = nextRun(schedule, this.now());
    }
  }

  start(speed?: Partial<Speed>): void {
    this.timer = setInterval(() => this.tick(), 30_000);
    this.triggers = new TriggerWatcher((id, event) => void this.fire(id, event), (id) => this.waits(this.schedules.find((s) => s.id === id)) !== undefined, speed);
    this.triggers.sync(this.schedules);
  }

  stop(): void {
    clearInterval(this.timer);
    this.triggers?.stop();
    this.triggers = undefined;
  }

  list(): Schedule[] {
    return this.schedules;
  }

  /** Replaces all schedules with a validated copy of `input`. */
  save(input: unknown): Schedule[] {
    if (!Array.isArray(input)) throw new Error("Expected a list of schedules.");
    const before = new Map(this.schedules.map((schedule) => [schedule.id, schedule]));
    this.schedules = input.map((item) => {
      const next = clean(item, this.now(), true, before.get(item?.id));
      const known = before.get(next.id);
      if (!known) return next;
      // What the scheduler itself keeps track of is never taken from the caller, whose copy may be stale.
      next.lastRunAt = known.lastRunAt;
      next.lastTaskId = known.lastTaskId;
      next.lastNote = known.lastNote;
      // An unchanged rule keeps its due time; editing the name or the task must not postpone the next run.
      if (!next.trigger && !known.trigger && ruleKey(known) === ruleKey(next)) next.nextRunAt = known.nextRunAt;
      return next;
    });
    write(this.schedules);
    this.triggers?.sync(this.schedules);
    return this.schedules;
  }

  // ---- schedules started by an event ----

  /** Why an event would not start this schedule now, or undefined when it would. */
  private waits(schedule: Schedule | undefined): string | undefined {
    if (!schedule) return "That schedule no longer exists.";
    if (!schedule.enabled) return "The schedule is paused.";
    const held = this.held();
    if (held) return `Skipped a run because ${held}.`;
    if (schedule.lastTaskId && this.taskActive(schedule.lastTaskId)) return "Skipped a run because the previous one was still working.";
    return undefined;
  }

  /** Something a schedule waits for happened: starts its task, with what happened added to the prompt, unless it has to be skipped. */
  fire(id: string, event: TriggerEvent): { started: true; task: string } | { started: false; reason: string } {
    const schedule = this.schedules.find((s) => s.id === id);
    let reason = this.waits(schedule);
    if (schedule && !reason) {
      try {
        return { started: true, task: this.run(schedule, event).id };
      } catch (err) {
        reason = `Could not start: ${(err as Error).message}`;
      }
    }
    if (schedule?.enabled) {
      schedule.lastNote = reason;
      write(this.schedules);
    }
    return { started: false, reason: reason! };
  }

  /** The schedule a web request is for, when it named its secret; undefined otherwise, whichever part was wrong. */
  hook(id: string, secret: string): Schedule | undefined {
    const schedule = this.schedules.find((s) => s.id === id);
    return schedule?.trigger?.type === "webhook" && secretMatches(schedule.trigger.secret, secret) ? schedule : undefined;
  }

  // ---- end schedules started by an event ----

  /**
   * Starts a schedule's task now, without moving its next due time. Not while its previous run is
   * still working, as at its time: a second run on top of it would work on the same things at once.
   */
  runNow(id: string): Task {
    const schedule = this.schedules.find((s) => s.id === id);
    if (!schedule) throw new Error("That schedule no longer exists.");
    if (schedule.lastTaskId && this.taskActive(schedule.lastTaskId)) throw new Error("Its previous run is still working. Wait for it, or stop it first.");
    return this.run(schedule);
  }

  tick(): void {
    const now = this.now();
    let changed = false;
    for (const schedule of this.schedules) {
      if (!schedule.enabled || schedule.trigger || schedule.nextRunAt > now) continue;
      const late = now - schedule.nextRunAt;
      schedule.nextRunAt = nextRun(schedule, now);
      changed = true;
      // The computer was asleep or off through the due time: the run is skipped, not started hours late.
      if (late > STALE_MS) {
        schedule.lastNote = "Skipped a run because the computer was not awake at its time.";
        continue;
      }
      // The previous run is still going: starting another on top of it helps nobody.
      if (schedule.lastTaskId && this.taskActive(schedule.lastTaskId)) {
        schedule.lastNote = "Skipped a run because the previous one was still working.";
        continue;
      }
      try {
        this.run(schedule);
      } catch (err) {
        schedule.lastNote = `Could not start: ${(err as Error).message}`;
      }
    }
    if (changed) write(this.schedules);
  }

  private run(schedule: Schedule, event?: TriggerEvent): Task {
    if (!localFolder(schedule.cwd) || !existsSync(schedule.cwd)) throw new Error(`the folder ${schedule.cwd} was not found`);
    // What an event brings goes into the prompt, and others can write it: a web request comes from
    // any program that holds the token and the address, a file's name from whoever put it there, a
    // window's title from a web page, a check's output from the code it ran. Such a task asks before
    // it acts and goes without the agent's usual options that act unasked, as a task started outside
    // the app does, unless the user let this schedule act unasked in the app. A web request's run
    // never may: a schedule that must is run at its time or from the app.
    const free = schedule.actUnasked && schedule.trigger?.type !== "webhook";
    const fromOutside = event && !free ? { permissions: "ask" as const, outside: true } : {};
    const task = this.create({
      prompt: event ? eventPrompt(schedule.prompt, event) : schedule.prompt,
      title: schedule.name,
      cwd: schedule.cwd,
      agent: schedule.agent,
      kind: schedule.kind || undefined,
      isolate: schedule.isolate || undefined,
      manager: "schedule",
      ...fromOutside,
    });
    schedule.lastRunAt = this.now();
    schedule.lastTaskId = task.id;
    schedule.lastNote = undefined;
    write(this.schedules);
    return task;
  }
}
