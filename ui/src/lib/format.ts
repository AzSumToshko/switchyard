// Words and numbers as the interface writes them: durations, times, percentages, what a task or
// a limit is doing. No DOM and no React here, so every window and the phone page can use it.
import type { AnyTask, LimitWindow, TaskStatus, UsageSnapshot } from "./types";

export const cap = (text: string | undefined | null): string => (text ? text[0]!.toUpperCase() + text.slice(1) : "");
export const agentName = (id: string): string => (id === "you" ? "You" : cap(id));
export const baseName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/** A command that resumes an agent's session in its folder, safe to paste into PowerShell: the folder is quoted literally, the id kept to the characters ids have. */
export const resumeCommand = (provider: string, id: string, cwd?: string): string => {
  const safe = String(id).replace(/[^\w-]/g, "");
  const run = provider === "claude" ? `claude --resume ${safe}` : `codex resume ${safe}`;
  return cwd ? `Set-Location -LiteralPath '${String(cwd).replace(/'/g, "''")}'; ${run}` : run;
};

// ---------------- tasks ----------------

const ACTIVE = new Set<string>(["scheduled", "queued", "running", "needs_approval", "paused"]);
export const isActive = (task: { status: string }): boolean => ACTIVE.has(task.status);

export interface StatusMeta { label: string; icon?: string; tone: "" | "idle" | "warn" | "ok" | "bad" }
export const STATUS: Record<TaskStatus, StatusMeta> = {
  scheduled: { label: "Scheduled", icon: "clock", tone: "idle" },
  queued: { label: "Queued", icon: "clock", tone: "idle" },
  running: { label: "Running", tone: "" },
  needs_approval: { label: "Needs approval", icon: "alert", tone: "warn" },
  paused: { label: "Paused", icon: "pause", tone: "warn" },
  done: { label: "Done", icon: "checkCircle", tone: "ok" },
  failed: { label: "Failed", icon: "xCircle", tone: "bad" },
  cancelled: { label: "Cancelled", icon: "slashCircle", tone: "idle" },
  interrupted: { label: "Interrupted", icon: "slashCircle", tone: "idle" },
};
/** The look of a status, with a neutral one for a status this version does not know. */
export const statusMeta = (status: string): StatusMeta => (STATUS as Record<string, StatusMeta>)[status] ?? { label: status, icon: "clock", tone: "idle" };

/** What an active task is doing right now, in a few words. */
export function activityLabel(task: Pick<AnyTask, "status" | "scheduledReason" | "phase" | "agent">): string {
  if (task.status === "scheduled") return task.scheduledReason ?? "Scheduled";
  if (task.status === "queued") return "Waiting for a free slot";
  if (task.status === "needs_approval") return "Paused until you answer";
  if (task.phase === "checking") return "Running the project's check";
  if (task.phase === "capturing") return "Taking a screenshot";
  if (task.phase === "remembering") return "Saving what it learned";
  return `${agentName(task.agent)} is working`;
}

/** What a message in a task's log is, when Switchyard sent it and not the user (LogEntry.from). */
export const RELAYED: Record<string, string> = {
  check: "The failed check went back to be fixed",
  review: "The review's findings went back to be fixed",
  loop: "Asked to review the fixes",
  resume: "Asked to carry on where it stopped",
  program: "Sent from outside the app: the command line, a program or an agent",
  manager: "Sent by the agent that delegated this task",
};

/** The model a task runs on, read from its session options. */
export const taskModel = (task: Pick<AnyTask, "settings">): string | null => task.settings?.model ?? null;
export const taskEffort = (task: Pick<AnyTask, "settings">): string | null => task.settings?.effort ?? task.settings?.reasoning_effort ?? null;

// ---------------- time ----------------

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(seconds / 3600)}h ${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}m`;
}

/** A coarser duration for countdowns: "3h 08m", "2d 17h". */
export function formatSpan(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
  return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
}

export const taskElapsed = (task: Pick<AnyTask, "endedAt" | "startedAt" | "createdAt">, now = Date.now()): string =>
  formatDuration((task.endedAt ?? now) - (task.startedAt ?? task.createdAt));

export function formatAgo(time: number | undefined | null, now = Date.now()): string {
  if (!time) return "";
  const minutes = Math.round((now - time) / 60000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}

/** Whether the time of day is written with AM and PM; undefined as the system writes it. Chosen under Settings, Appearance (lib/prefs.ts) and on the phone. */
let hour12: boolean | undefined;
export const setClock = (clock: "system" | "24" | "12"): void => { hour12 = clock === "system" ? undefined : clock === "12"; };
/** A time of day: "14:05", or "2:05 PM". */
export const formatTime = (time: number | Date, seconds = false): string =>
  new Date(time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" as const } : {}), ...(hour12 === undefined ? {} : hour12 ? { hour12: true } : { hourCycle: "h23" as const }) });

export function formatClock(time: number): string {
  const date = new Date(time);
  const sameDay = date.toDateString() === new Date().toDateString();
  const clock = formatTime(date);
  return sameDay ? clock : `${date.toLocaleDateString([], { weekday: "short" })} ${clock}`;
}

export function formatTokens(count: number | undefined | null): string {
  if (count == null) return "";
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1000) return `${Math.round(count / 1000)}k`;
  return String(count);
}

// ---------------- usage limits ----------------

export const percent = (used: number): number => Math.round(used * 100);
/** A usage reading that is current: read just now, or carried forward from one with what this computer used since. */
export const usageLive = (snapshot: Pick<UsageSnapshot, "status">): boolean => snapshot.status === "ok" || snapshot.status === "estimated";
/** Says, in a tooltip, that a limit's value is an estimate. */
export const ESTIMATE_NOTE = "Estimated: the last reading plus what this computer used since. Use on other devices shows at the next reading.";
let marks = { warn: 0.8, alarm: 0.95 };
/** The two steps chosen under Settings, Notifications, as the daemon sends them with the state. */
export const setMarks = (next: { warn: number; alarm: number } | undefined): void => { if (next && next.warn > 0 && next.alarm > 0) marks = { warn: next.warn, alarm: next.alarm }; };
/**
 * How full a limit is, for the colour of its bar. The steps are the ones a notification is sent at
 * (app/src/main.rs): a bar turns when the user is told, not before.
 */
export const level = (used: number): "" | "warn" | "bad" => (used >= marks.alarm ? "bad" : used >= marks.warn ? "warn" : "");

export interface Pace { elapsed: number; tone: "" | "warn" | "bad"; text: string }

/**
 * Compares how much of a limit is used with how much of its window has passed.
 * Returns the elapsed fraction and, when usage is running ahead, when the limit would be hit.
 */
export function pace(window: Pick<LimitWindow, "windowMs" | "resetsAt" | "used">, now = Date.now()): Pace | null {
  if (!window.windowMs || !window.resetsAt) return null;
  const left = window.resetsAt - now;
  const elapsed = Math.min(1, Math.max(0, 1 - left / window.windowMs));
  if (window.used >= 1) return { elapsed, tone: "bad", text: `Limit reached. Resets in ${formatSpan(left)}.` };
  // Too early in the window to say anything about the rate.
  if (elapsed < 0.08 || window.used < 0.02) return { elapsed, tone: "", text: "" };
  const projected = window.used / elapsed;
  if (projected <= 1) return { elapsed, tone: "", text: `On pace to use about ${Math.min(100, Math.round(projected * 100))}% by the reset.` };
  const msToLimit = ((1 - window.used) / window.used) * (elapsed * window.windowMs);
  const early = left - msToLimit;
  return { elapsed, tone: early > window.windowMs * 0.1 ? "bad" : "warn", text: `At this rate the limit is reached in ${formatSpan(msToLimit)}, ${formatSpan(early)} before the reset.` };
}
