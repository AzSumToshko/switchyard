// The phone page's way to the computer: same-origin requests to /api with the pairing cookie, and
// the shapes of what comes back (src/remote.ts, `api`).
import type { TasksConfig } from "../../../src/config";
import type { Report, SessionReportBrief } from "../lib/types";
import type { Rival } from "./see"; // seeing and deciding

/** The message of whatever was thrown. */
export const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Where the pairing page keeps the pairing's second key: this page's own storage, which no other port of the address can read. */
const KEY = "switchyard_key";

/** The headers every call carries: the pairing's second key with the cookie (src/remote.ts, KEY_HEADER). */
function keyed(more: Record<string, string> = {}): Record<string, string> {
  let key = "";
  try { key = localStorage.getItem(KEY) ?? ""; } catch { /* storage switched off: the computer asks to pair again */ }
  return { ...more, "x-switchyard-key": key };
}

/** Forgets the pairing's second key, when the phone is unpaired. */
export function forgetKey(): void {
  try { localStorage.removeItem(KEY); } catch { /* nothing kept */ }
}

/** Off to the pairing page when the computer does not know this phone, saying why when it has to be paired again. */
async function unpaired(res: Response): Promise<never> {
  const again = Boolean(((await res.json().catch(() => ({}))) as { again?: boolean }).again);
  location.replace(again ? "/pair?again=1" : "/pair");
  throw new Error("This phone is not paired any more.");
}

export async function api<T = unknown>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const res = await fetch("/api" + path, { method, credentials: "same-origin", headers: keyed({ "content-type": "application/json" }), body: method === "POST" ? JSON.stringify(body || {}) : undefined });
  if (res.status === 401) return unpaired(res);
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(data.error || "That did not work.");
  return data as T;
}

/** A picture of the computer's screen, as an address the page can show. */
export async function screenPicture(): Promise<string> {
  const res = await fetch("/api/screen", { cache: "no-store", credentials: "same-origin", headers: keyed() });
  if (res.status === 401) return unpaired(res);
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error || "The screen could not be captured.");
  return URL.createObjectURL(await res.blob());
}

/** A picture of a task's, fetched with the pairing's key, as an address the page can show (an <img> sends no header). */
export async function picture(path: string): Promise<string> {
  const res = await fetch(path, { credentials: "same-origin", headers: keyed() });
  if (res.status === 401) return unpaired(res);
  if (!res.ok) throw new Error("The picture could not be loaded.");
  return URL.createObjectURL(await res.blob());
}

/** Asks the computer to sleep. The answer's status matters (409: work is running), so it is given back whole; null when the computer was not reached. */
export async function sleepRequest(force: boolean): Promise<{ status: number; ok: boolean; error?: string } | null> {
  const res = await fetch("/api/power/sleep", { method: "POST", credentials: "same-origin", headers: keyed({ "content-type": "application/json" }), body: JSON.stringify({ force }) }).catch(() => null);
  if (!res) return null;
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  return { status: res.status, ok: res.ok, error: data.error };
}

// ---------------- GET /api/state ----------------

export interface AskOption { id?: string; name: string; kind: string }
export interface Permission { id?: string; title?: string; detail?: string; /** Shown whole, so it may be allowed from here (phoneMayAllow in src/phone-marks.ts). */ complete?: boolean; options?: AskOption[] }
export interface Wait { id: string; kind: string; label: string; detail?: string; since: number; background?: boolean }

export interface PhoneTask {
  id: string; title: string; status: string; agent: string; kind?: string; active: boolean; project: string;
  parentId?: string; manager?: string; from?: string; limitHit?: unknown; canResume?: boolean;
  createdAt: number; startedAt?: number; endedAt?: number; runAt?: number; lastAt?: number;
  activity?: string; pending?: boolean; paused?: boolean;
  ask?: string; askId?: string; askDetail?: string; askOptions?: AskOption[]; askWhole?: boolean;
  tokens?: number; isolated?: boolean; planId?: string; files?: string[]; waits?: Wait[];
}

export interface LiveAgent {
  id: string; provider: string; kind: "session" | "subagent" | (string & {}); parentId?: string; title: string;
  state: "working" | "waiting" | "done" | "stalled" | "limited" | (string & {});
  activity?: string; note?: string; startedAt?: number; files?: string[]; project: string; source?: string; tokens?: number; lastAt: number;
  waitingFor?: boolean; canContinue?: boolean; waits?: Wait[]; canStop?: boolean; canDismiss?: boolean;
  /** seeing and deciding: what it was last asked, its model and its branch. */
  asked?: string; model?: string; branch?: string;
}

export interface UsageWindow { label: string; used: number; resetsAt?: number; exhaustsAt?: number; windowMs?: number }
export interface Usage { provider: string; status: string; windows: UsageWindow[]; plan?: string; note?: string; fetchedAt?: number }
export interface Choice { id: string; name: string; values?: { value: string; name: string }[] }
export interface Agent {
  id: string; label: string; available: boolean; permissions?: string; kinds?: string[];
  limit?: { label: string; used: number; resetsAt?: number } | null;
  defaults?: Record<string, string>; choices?: Choice[];
}
export interface PlanStep { title: string; state: string; note?: string; taskId?: string; after?: number[] }
export interface Plan { id: string; goal: string; state: string; note?: string; project: string; merged: number; steps: PlanStep[] }
export interface Schedule { id: string; name: string; enabled: boolean; when: string; project: string; nextRunAt?: number; lastRunAt?: number; lastNote?: string; lastTaskId?: string; /** An event starts it, not the clock. */ event?: boolean }
export interface Tool { id: string; label: string; current?: string; latest?: string; state: string; detail?: string }

/** Coordination in one project, compact: the claims of each agent, who reaches for the same file, the last messages. */
export interface CoordProject {
  root: string; name: string;
  claims: { id: string; agent: string; title: string; shown: string; reason?: string; until: number }[];
  conflicts: { file: string; agents: string[]; titles: string[]; kind: string }[];
  peers: { id: string; title: string }[];
  messages: { at: number; from: string; to: string; text: string; system?: boolean }[];
}

export interface PhoneState {
  /** The Android app this computer carries. */
  app: { version: string; code: number } | null;
  tasks: PhoneTask[];
  live: LiveAgent[];
  usage: Usage[];
  alerts: { title: string; body: string; at: number; kind?: string }[];
  collisions?: { file: string; agents: string[] }[];
  coord?: CoordProject[];
  watches?: string[];
  agents: Agent[];
  folders?: boolean;
  screen?: boolean;
  kinds: string[];
  projects: { name: string; path: string }[];
  plans: Plan[];
  schedules: Schedule[];
  /** The assistant's name, whether she is on, and her question to something typed on a phone. */
  voice?: { name: string; enabled: boolean; pending?: string } | null;
  /** What agents have asked and still wait for (openAsks in src/remote.ts). */
  asks?: PhoneAsk[];
  versions?: { auto: boolean; checkedAt?: number; tools: Tool[] } | null;
  // ---- seeing and deciding ----
  /** Questions agents asked that wait for an answer. */
  /** Set while every agent is stopped: since when, why, and whether a phone did it (only then may a phone lift it). */
  frozen?: { since: number; reason: string; byPhone: boolean };
  // ---- settings ----
  /** Where the switches of a new task stand. */
  defaults?: Pick<TasksConfig, "isolate" | "review" | "rounds" | "capture">;
  /** How full a limit is when its bar turns amber, and red. */
  marks?: { warn: number; alarm: number };
}

/** A question of an agent's. `permission` and `handoff` are Switchyard's own: a tool to be allowed, the user's turn in a browser. */
export interface PhoneAsk {
  id: string; from: string; taskId?: string; question: string; detail?: string; options: string[]; freeText: boolean; at: number;
  kind?: "permission" | "handoff";
  /** For a request to use a tool: shown whole, so it may be allowed from here. */
  complete?: boolean;
}

// ---------------- GET /api/tasks/:id ----------------

export interface LogEntry { type: string; t?: number; status?: string; from?: string; text: string }
type WorkKind = NonNullable<Report["work"]>["kind"];
/** One line of GET /api/reports/sessions. */
export type SessionReport = SessionReportBrief;
/** What the phone gets of a report (reportFor in src/remote.ts). */
export interface ReportView {
  state: string; title?: string; agent?: string; work?: WorkKind; headline?: string; summary?: string; tryIt?: string[];
  totals?: { files: number; added: number; removed: number };
  check?: { status: string } | null;
  tests?: { outcome: string; command?: string }[];
  images?: { name: string; caption: string; source: string }[];
  failed?: string[];
  links?: Report["links"]; cause?: string; open?: string[]; locations?: Report["locations"]; deploy?: Report["deploy"];
  shots?: Report["shots"]; finalMessage?: string; helpers?: Report["helpers"];
  // seeing and deciding
  commits?: { sha: string; subject: string }[]; durationMs?: number; tokens?: number; cost?: number;
}
export interface TaskDetail {
  id: string; title: string; status: string; agent: string; kind?: string; project?: string;
  limitHit?: unknown; canResume?: boolean; scheduledReason?: string; runAt?: number;
  createdAt: number; startedAt?: number; endedAt?: number; turns?: number; phase?: string;
  prompt: string; output?: string; error?: string; log?: LogEntry[];
  model?: string; effort?: string; mode?: string;
  usage?: { totalTokens?: number; used?: number; size?: number; cost?: number }; files?: string[]; changes?: number; permissions?: string;
  /** Started outside the app: it may be made to ask from here, never to act unasked. */
  outside?: boolean;
  pendingPermission?: Permission;
  images?: { file: string; caption?: string }[];
  shots?: { before?: unknown; after?: unknown };
  worktree?: { state: string; summary?: string };
  check?: { status: string; command: string; output?: string };
  pipeline?: { state: string; reviewer: string; round: number; maxRounds: number; note?: string };
  reviewOf?: string;
  committed?: { sha: string; branch: string; pushed?: boolean; pullRequest?: string };
  children?: { id: string; title: string; status: string; agent: string; review?: boolean }[];
  compare?: { id: string; agent: string; status: string }[];
  canMessage?: boolean; canPause?: boolean; canStop?: boolean; canRerun?: boolean; canReview?: boolean; canCommit?: boolean; canCapture?: boolean;
  waits?: Wait[];
  report?: ReportView | null;
  // ---- seeing and deciding ----
  toolCalls?: number; routeReason?: string; planSteps?: { text: string; status: string }[]; plan?: { id: string };
  /** The review of a task that is in a loop; and for a review, the task it judges. */
  reviewId?: string; reviewed?: { id: string; title: string; agent: string; canMessage: boolean };
  isolated?: boolean; canDecide?: boolean; rivals?: Rival[];
}

// ---------------- the rest ----------------

/** `onDefault`: the computer is on its main branch, which the phone does not commit onto. */
export interface CommitInfo { files: string[]; branch: string; remote?: string; gh?: boolean; suggestedBranch?: string; onDefault?: boolean }
export interface Committed { committed?: { sha: string; branch?: string; pushed?: boolean; stayedOn?: string } }
export interface FolderList { path: string; name: string; parent: string; folders: { name: string; path: string; repo?: boolean }[] }
export interface DigestSession { provider: string; title: string; prompts: number; tokens?: number; lastAt: number }
export interface Digest {
  projects: { name: string; sessions: DigestSession[]; tasks: { id?: string; title?: string; agent?: string; status?: string }[]; commits: { subject?: string }[]; open: string[]; tokens?: number }[];
  totals?: { sessions: number; tasks: number; commits: number; tokens: number };
}
export interface FoundSession { id?: string; provider: string; title: string; project?: string; turns?: number; lastAt: number; match?: string }
export interface DraftStep { title: string; prompt: string; kind?: string; agent?: string; after?: number[] }
export interface PlanDraftResult { state: "working" | "ready" | "failed" | (string & {}); error?: string; project?: string; steps?: DraftStep[] }
/** What starting something answers with: the task or plan that was made. */
export interface Made { id?: string }
