import type { CheckResult } from "./checks";
import type { CommitResult } from "./gitops";
import type { Worktree } from "./worktree";

export type TaskStatus = "scheduled" | "queued" | "running" | "needs_approval" | "paused" | "done" | "failed" | "cancelled" | "interrupted";

export interface LogEntry {
  t: number;
  type: "user" | "text" | "thought" | "tool" | "info" | "error";
  text: string;
  /** Tool call id, so later status updates can rewrite the same entry. */
  toolId?: string;
  status?: string;
  /**
   * For a message the user did not write: what sent it. "check" is a failed check going back to
   * the agent, "review" a reviewer's findings, "loop" the request to review again, "resume" the
   * request to carry on after a limit, "program" a message sent with the daemon's token from
   * somewhere other than the app (the command line, a program, an agent's tools), "manager" a
   * message from the agent that delegated the task, with the token scoped to its own work.
   */
  from?: "check" | "review" | "loop" | "resume" | "program" | "manager";
  /** For a command the agent runs: the whole command, so what a task is waiting on can be named. */
  detail?: string;
  /** For a step: its kind as the agent names it ("read", "edit", "execute"), what it was called with (JSON), what came back, both cut short, and when it ended (src/toolstep.ts). */
  kind?: string;
  args?: string;
  result?: string;
  endedAt?: number;
}

export interface PendingPermission {
  /** Identifies this request, so an answer can say which question it is for. */
  id: string;
  title: string;
  /** What exactly it wants to do: the command, the file, the address. Cut short. */
  detail?: string;
  /** False when `detail` leaves out an argument the request was made with, or cuts one (permissionDetail in src/hub.ts). */
  complete?: boolean;
  options: { optionId: string; name: string; kind: string }[];
}

/** A picture that belongs to a task: one its agent attached, a capture of a page, or of the screen. */
export interface TaskImage {
  /** File name inside the task's image folder. */
  file: string;
  caption: string;
  source: "agent" | "page" | "screen" | "file";
  at: number;
}

export interface Task {
  id: string;
  title: string;
  prompt: string;
  agent: string;
  kind?: string;
  routeReason: string;
  status: TaskStatus;
  /** Who handed this task out: an agent id, or the name the MCP client reported. */
  manager: string;
  /** The live agent that delegated it ("claude:<session>", or "claude:<session>/<sub-agent>"), once its log has shown which one it was. */
  managerSession?: string;
  parentId?: string;
  depth: number;
  cwd: string;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  sessionId?: string;
  turns: number;
  /** Text the agent wrote after its last tool call in the current turn: its answer. */
  output: string;
  filesChanged: string[];
  toolCalls: number;
  plan?: { content: string; status: string }[];
  usage?: { used?: number; size?: number; cost?: number; totalTokens?: number };
  stopReason?: string;
  error?: string;
  pendingPermission?: PendingPermission;
  /** Overrides the agent's setting for this task: "ask" parks every permission request for you. */
  permissions?: "allow" | "ask";
  /**
   * Started by something other than the app (a program holding the token, an agent's delegation
   * that may not act unasked, a schedule's web address, a plan started that way): every turn runs
   * without the agent's usual options that let it act unasked (src/freedom.ts). Cleared when the
   * user sets the task to "allow" in the app.
   */
  outside?: boolean;
  /** Set while the task is paused: what it was doing, so Resume knows how to go on. */
  paused?: { at: number; from: "scheduled" | "queued" | "running"; runAt?: number };
  /** Take a picture of the project's preview after each turn, whatever the kind of work. */
  capture?: boolean;
  /** Take a picture of this computer's screen when the task finishes. */
  screenOnFinish?: boolean;
  /** Pictures of the work. */
  images?: TaskImage[];
  /** Session options in effect for this task (model, effort, mode...). */
  settings?: Record<string, string>;
  /** Per-task overrides of the agent's default session options. */
  options?: Record<string, string | boolean>;
  /** Set when the task works in an isolated copy of the repository. */
  worktree?: Worktree;
  /** Id of the task this one was asked to review. */
  reviewOf?: string;
  /** When a scheduled task will start, and why it is waiting. */
  runAt?: number;
  scheduledReason?: string;
  /** The agent stopped because its subscription limit ran out, not because the work was done. */
  limitHit?: boolean;
  /** What to send when a waiting task starts again, instead of its original brief. */
  resumePrompt?: string;
  /**
   * The saved resumePrompt was asked for by something other than the app: it runs restrained
   * whoever lets the task go on, since the app's Resume does not make that text the user's.
   */
  resumeRestrained?: boolean;
  /**
   * Its next turn was asked for by something other than the app (Hub.restrain): that turn asks
   * before it acts and leaves out the options only the app may give. Cleared when the turn starts.
   */
  restrainNext?: boolean;
  /** How many times it was resumed automatically after a limit, so that cannot go on for ever. */
  autoResumes?: number;
  /** The session started elsewhere (in an editor or a terminal) that this task continues. */
  resumedSession?: string;
  /** What the task is doing after the agent's turn ended and before it counts as finished. */
  phase?: "checking" | "capturing" | "remembering";
  /** Result of the project's check command for the latest turn. */
  check?: CheckResult;
  /** Set on a task that runs in a build, review and fix loop. */
  pipeline?: Pipeline;
  /** Tasks started together to compare agents share this id. */
  compareId?: string;
  /** Tasks started together over several folders share this id. */
  batchId?: string;
  /** Which preview screenshots exist for this task. */
  shots?: { before?: boolean; after?: boolean };
  /** The commit made from this task's work. */
  committed?: CommitResult;
  /** How the project's check went after the first turn, before any fixes. */
  firstCheck?: "passed" | "failed";
  /** The user's project this task belongs to, when its folder is a copy inside another copy. */
  projectRoot?: string;
  /** The plan and step this task carries out. */
  planId?: string;
  stepId?: string;
  /** The caller's key for the request that created it; the same request again gets this task back. */
  key?: string;
  log: LogEntry[];
  /** Before and after text of each file the agent edited, as it reported them. */
  changes: FileChange[];
}

export interface Pipeline {
  reviewer: string;
  maxRounds: number;
  /** Rounds of fixes requested so far. */
  round: number;
  state: "building" | "reviewing" | "fixing" | "ready" | "exhausted" | "stopped";
  /** The review task, reused across rounds so the reviewer keeps its context. */
  reviewId?: string;
  /** Why the loop ended or what it is waiting for, in plain words. */
  note?: string;
  /**
   * For a conversation (the editor's chat): the loop starts again with every message the user
   * sends, and a turn in which the agent changed no file is not reviewed.
   */
  everyTurn?: boolean;
  /** How many file edits the agent has reported in this turn. */
  edits?: number;
  /**
   * The turn that started this round of the loop was asked for by something other than the app
   * (Hub.restrain). Its fix and review turns go without what only the app gives, as that turn did,
   * and a reviewer it starts asks before it acts.
   */
  narrow?: boolean;
}

export interface FileChange {
  path: string;
  /** Text before the agent's first edit; null for a new file. */
  oldText: string | null;
  newText: string;
  /** True when the texts were too large to keep. */
  truncated?: boolean;
  /** True when the texts were left out because the file holds secrets (.env, a key). */
  secret?: boolean;
  /**
   * True when the texts are the piece of the file the agent changed (Claude's Edit tool reports
   * the text it replaced and what it put there), not the whole file: putting the file back means
   * putting that piece back, never writing it over the whole file.
   */
  fragment?: boolean;
  /**
   * True when the agent edited the file more than once and at least one edit was such a piece:
   * the texts are then the first edit's before and the last edit's after, which do not belong
   * together, and the change cannot be put back from them.
   */
  several?: boolean;
  /**
   * True when both texts come from one report of the agent, so they describe the same span of the
   * file. Older records lack it: they could pair the short piece an edit replaced with a longer
   * piece reported later, and putting that back would delete the lines around the change.
   */
  paired?: boolean;
}

/** What task lists carry: no log, changes or report, and the prompt cut short. */
export type TaskSummary = Omit<Task, "log" | "changes" | "output">;

export interface AgentInfo {
  id: string;
  label: string;
  description: string;
  kinds: string[];
  never: string[];
  enabled: boolean;
  available: boolean;
  unavailableReason?: string;
  running: number;
  permissions: "allow" | "ask";
  /** Default session options from the config. */
  defaults: Record<string, string | boolean>;
  /** Options the agent offered in its most recent session; empty until it has run once. */
  choices: OptionChoice[];
  /** The agent's tightest subscription limit right now, when known. */
  limit?: { label: string; used: number; resetsAt?: number };
  /** Its latest task ran into its limit a short while ago: without a reading of the limit, routing passes it over for that. */
  recentlyLimited?: boolean;
  /** Set for a custom model (src/custom.ts): the server it runs on, the agent that runs it, and whether the server answered at its last check. */
  custom?: { api: string; baseUrl: string; model: string; harness: "claude" | "codex"; state: "ok" | "down" | "unknown"; checkedAt?: number; latencyMs?: number };
}

export interface OptionChoice {
  id: string;
  name: string;
  values: { value: string; name: string }[];
}

export interface CreateTaskRequest {
  /** The task. May be left out when reviewOf is given: the review brief is written for you. */
  prompt?: string;
  title?: string;
  agent?: string;
  kind?: string;
  cwd: string;
  manager: string;
  parentId?: string;
  options?: Record<string, string | boolean>;
  /** Work in an isolated copy of the repository (a git worktree). */
  isolate?: boolean;
  /** Review the work of this task: runs in its folder and is listed under it. */
  reviewOf?: string;
  /** What the reviewer should look at most closely (with reviewOf). */
  note?: string;
  /** Build, then have this agent review, then send findings back, up to maxRounds times. */
  pipeline?: { reviewer: string; maxRounds?: number; everyTurn?: boolean };
  compareId?: string;
  batchId?: string;
  /** Start no earlier than this time (ms since epoch). */
  runAt?: number;
  projectRoot?: string;
  planId?: string;
  stepId?: string;
  /** Continue this existing session of the agent instead of starting a new one. */
  resumeSession?: string;
  /** "ask" parks this task's permission requests for you, whatever the agent's own setting. */
  permissions?: "allow" | "ask";
  /**
   * Set by the daemon, never taken from the caller: the task was not started in the app, so it
   * asks before it acts and runs without the agent's usual options that act unasked (Task.outside).
   * The app may ask for it, never take it away: a task a program filled in, started unchanged.
   */
  outside?: boolean;
  /** Picture the project's preview after each turn, whatever the kind of work. */
  capture?: boolean;
  /** Picture this computer's screen when the task finishes. */
  screenOnFinish?: boolean;
  /**
   * Any string unique to this request. Sending the same request again with the same key (a retry
   * after a timeout) returns the task the first one started instead of starting another.
   */
  key?: string;
}
