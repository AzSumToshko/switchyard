// Words and numbers as the phone page writes them: how long ago, how long left, what a task or
// an agent is doing. The phone has its own wording ("5 min ago"), apart from the desktop's.
import type { LiveAgent, PhoneState, PhoneTask, Wait } from "./api";

export const ago = (time: number): string => { const s = Math.max(0, Math.round((Date.now() - time) / 1000)); return s < 60 ? "just now" : s < 3600 ? Math.round(s / 60) + " min ago" : s < 86400 ? Math.round(s / 3600) + " h ago" : Math.round(s / 86400) + " d ago"; };
export const span = (ms: number): string => { const m = Math.max(0, Math.round(ms / 60000)); return m < 60 ? m + " min" : m < 1440 ? Math.floor(m / 60) + " h " + (m % 60) + " min" : Math.round(m / 1440) + " days"; };
export const tokens = (n: number | undefined | null): string => (!n ? "" : n >= 1e6 ? (n / 1e6).toFixed(1) + "M tokens" : n >= 1000 ? Math.round(n / 1000) + "k tokens" : n + " tokens");
export const clock = (time: number): string => new Date(time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
export const lasted = (ms: number): string => (ms < 60000 ? Math.max(1, Math.round(ms / 1000)) + " s" : span(ms));
/** "3 files", "1 file". */
export const count = (n: number, one: string, many = one + "s"): string => n + (n === 1 ? " " + one : " " + many);

export const STATUS: Record<string, string> = { queued: "Queued", scheduled: "Waiting to start", running: "Working", needs_approval: "Needs your approval", paused: "Paused", done: "Done", failed: "Failed", cancelled: "Stopped", interrupted: "Interrupted" };
const LIVE: Record<string, string> = { working: "Working", waiting: "Waiting for you", done: "Finished", stalled: "No activity for a while", limited: "Stopped by its usage limit" };
export const PLAN: Record<string, string> = { running: "Running", blocked: "Needs attention", ready: "Ready to apply", stopped: "Stopped", applied: "Applied" };
export const STEP: Record<string, string> = { waiting: "Waiting", running: "Working", done: "Merged", failed: "Failed", conflict: "Did not merge" };
export const stepTone: Record<string, string> = { waiting: "", running: "working", done: "done", failed: "failed", conflict: "asking" };
export const WAIT_KIND: Record<string, string> = { test: "Tests", build: "Build", lint: "Lint", typecheck: "Types", install: "Install", command: "Command", web: "Web", tool: "Tool", wait: "Waiting", check: "Check" };

/** What a task is doing, in a few words. */
export function taskLine(t: PhoneTask): string {
  if (t.status === "scheduled") return t.activity || "Waiting to start";
  if (t.limitHit && !t.active) return "Stopped by a usage limit";
  if (t.status === "paused") return "Paused, waiting for you to resume it";
  if (t.active) return t.activity || STATUS[t.status]!;
  return STATUS[t.status] + " · " + ago(t.endedAt || t.createdAt);
}
// The same meanings as on the computer: ink is in progress, green is finished well, amber needs you, red failed.
export const taskTone = (t: { status: string; limitHit?: unknown }): string => (t.status === "running" ? "working" : t.status === "failed" ? "failed" : t.status === "needs_approval" || t.status === "paused" || t.limitHit || t.status === "scheduled" ? "asking" : t.status === "done" ? "done" : "");
export const liveLine = (a: LiveAgent): string => (a.state === "working" ? a.activity || "Working" : a.state === "waiting" && a.waitingFor ? "Waiting for its agents" : LIVE[a.state] || a.state);

/** The first thing it waits on in the foreground, for the line on its map card. */
export const firstWait = (item: { waits?: Wait[] } | undefined | null): Wait | null | undefined => (item && item.waits ? item.waits.find((w) => !w.background) : null);

const SOON_MS = 45 * 60000;
/** How long until an agent's limit runs out at this pace, when that is soon. */
export function limitSoon(state: PhoneState, provider: string): number {
  const u = state.usage.find((x) => x.provider === provider && (x.status === "ok" || x.status === "estimated"));
  const ends = (u ? u.windows : []).map((w) => w.exhaustsAt).filter((at): at is number => Boolean(at && at > Date.now() && at - Date.now() < SOON_MS));
  return ends.length ? Math.min(...ends) - Date.now() : 0;
}

/** The lines of two versions of a file, marked as kept, removed or added; long unchanged stretches shortened. */
export function lineDiff(before: string, after: string): [string, string][] {
  const a = before.split("\n"), b = after.split("\n");
  if (a.length * b.length > 400000) return [...a.map((x): [string, string] => ["del", x]), ...b.map((x): [string, string] => ["add", x])];
  const L = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) L[i]![j] = a[i] === b[j] ? L[i + 1]![j + 1]! + 1 : Math.max(L[i + 1]![j]!, L[i]![j + 1]!);
  const out: [string, string][] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { out.push(["", a[i]!]); i++; j++; }
    else if (i < a.length && (j >= b.length || L[i + 1]![j]! >= L[i]![j + 1]!)) out.push(["del", a[i++]!]);
    else out.push(["add", b[j++]!]);
  }
  const near = out.map((_, k) => out.slice(Math.max(0, k - 3), k + 4).some((line) => line[0] !== ""));
  const short: [string, string][] = [];
  out.forEach((line, k) => { if (near[k]) short.push(line); else if (k === 0 || near[k - 1]) short.push(["hunk", "⋯"]); });
  return short;
}
