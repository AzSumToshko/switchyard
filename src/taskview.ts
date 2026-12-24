// How a task reads to a manager: in the MCP tools' answers and on the command line. One place,
// so that an agent in Claude Code, Codex or Cursor and a person at a terminal are told the same.
import type { Task, TaskSummary } from "./types";

export const FINISHED = new Set(["done", "failed", "cancelled", "interrupted"]);
/** A report longer than this is cut, keeping its end, where agents put their summary. MCP clients cap what a tool may return. */
const MAX_REPORT_CHARS = 20_000;
const MAX_FILES_LISTED = 40;

export function isFinished(task: Pick<TaskSummary, "status">): boolean {
  return FINISHED.has(task.status);
}

/** "45s", "3m12s", "2h05m". */
export function span(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 90) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 120) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

export function duration(task: TaskSummary): string {
  return span((task.endedAt ?? Date.now()) - (task.startedAt ?? task.createdAt));
}

/** Whatever a "waits" field holds (added to tasks and live agents by the live view), as one short line. */
export function waitsText(waits: unknown): string | undefined {
  const one = (wait: unknown): string => {
    if (typeof wait === "string") return wait;
    if (!wait || typeof wait !== "object") return String(wait);
    const w = wait as Record<string, unknown>;
    const what = [w.title, w.label, w.description, w.text, w.kind, w.id].find((value) => typeof value === "string" && value.trim()) as string | undefined;
    const since = typeof w.since === "number" ? w.since : typeof w.startedAt === "number" ? w.startedAt : undefined;
    const id = typeof w.id === "string" && what !== w.id ? ` [${w.id}]` : "";
    return `${what ?? "something"}${id}${since ? ` for ${span(Date.now() - since)}` : ""}`;
  };
  const list = Array.isArray(waits) ? waits : waits ? [waits] : [];
  return list.length ? list.map(one).join("; ") : undefined;
}

/** What the worker is doing right now, read from its log. */
export function activity(task: Task): { now: string; since?: number; quietMs: number } {
  const last = task.log.at(-1);
  const quietMs = Date.now() - (last?.t ?? task.startedAt ?? task.createdAt);
  if (task.status === "needs_approval") return { now: `waiting for the user to approve "${task.pendingPermission?.title ?? "a request"}"${task.pendingPermission?.detail ? ` (${task.pendingPermission.detail.split("\n")[0]})` : ""}`, quietMs };
  if (task.phase === "checking") return { now: `running the project's check${task.check?.command ? ` (${task.check.command})` : ""}`, quietMs };
  if (task.phase === "remembering") return { now: "saving what it learned to the memory", quietMs };
  if (task.phase === "capturing") return { now: "taking screenshots of the preview", quietMs };
  if (task.status === "queued") return { now: "waiting for a free slot or for its agent to start", quietMs };
  if (task.status === "scheduled") return { now: `not started: ${task.scheduledReason ?? "scheduled"}, around ${new Date(task.runAt ?? Date.now()).toLocaleString()}`, quietMs };
  if (task.status === "paused") return { now: "paused by the user", since: task.paused?.at, quietMs };
  const tool = task.log.findLast((entry) => entry.type === "tool" && (entry.status === "pending" || entry.status === "in_progress"));
  if (tool) return { now: `running a tool: ${tool.text.trim().slice(0, 200)}`, since: tool.t, quietMs };
  if (last?.type === "thought") return { now: "thinking", since: last.t, quietMs };
  if (last?.type === "text") return { now: `writing: ${last.text.trim().slice(-160).replace(/\s+/g, " ")}`, since: last.t, quietMs };
  if (last?.type === "tool") return { now: `just finished: ${last.text.trim().slice(0, 160)}`, since: last.t, quietMs };
  if (last?.type === "info" || last?.type === "error") return { now: last.text.trim().slice(0, 160), since: last.t, quietMs };
  // Given its brief, and nothing reported since.
  if (task.sessionId) return { now: "working on its brief; it has reported nothing yet", since: last?.t, quietMs };
  return { now: "starting its agent", since: task.startedAt, quietMs };
}

/** What `task_status` and `switchyard status` say about one task. */
export function statusText(task: Task, now = Date.now()): string {
  const lines = [`Task ${task.id} [${task.status}] on ${task.agent}: ${task.title}`];
  const started = task.startedAt ? `started ${span(now - task.startedAt)} ago` : `created ${span(now - task.createdAt)} ago`;
  lines.push(`${started}, ${task.turns} ${task.turns === 1 ? "turn" : "turns"}, ${task.toolCalls} tool calls${task.filesChanged.length ? `, ${task.filesChanged.length} files changed` : ""}${task.usage?.totalTokens ? `, ${task.usage.totalTokens} tokens` : ""}`);
  if (isFinished(task)) {
    lines.push(`Ended ${span(now - (task.endedAt ?? now))} ago${task.error ? `: ${task.error}` : "."}`);
  } else {
    const doing = activity(task);
    lines.push(`Now: ${doing.now}${doing.since ? ` (for ${span(now - doing.since)})` : ""}`);
    if (doing.quietMs > 60_000 && (task.status === "running" || task.status === "needs_approval")) lines.push(`Nothing new from the agent for ${span(doing.quietMs)}.`);
  }
  const waits = waitsText((task as Task & { waits?: unknown }).waits);
  if (waits) lines.push(`Waiting on: ${waits}`);
  if (task.plan?.length) {
    const done = task.plan.filter((step) => step.status === "completed").length;
    const current = task.plan.find((step) => step.status === "in_progress");
    lines.push(`Its plan: ${done} of ${task.plan.length} steps done${current ? `; now: ${current.content}` : ""}`);
  }
  if (task.pipeline) lines.push(`Review loop with ${task.pipeline.reviewer}: ${task.pipeline.state}${task.pipeline.note ? ` (${task.pipeline.note})` : ""}`);
  return lines.join("\n");
}

const relativeTo = (task: Task, file: string) => (file.toLowerCase().startsWith(task.cwd.toLowerCase()) ? file.slice(task.cwd.length).replace(/^[\\/]/, "") : file);

/** The task's report, cut to what a tool answer can carry. */
function reportOf(task: Task): string {
  const text = task.output.trim();
  if (text.length <= MAX_REPORT_CHARS) return text;
  return `(the first ${text.length - MAX_REPORT_CHARS} characters are cut; the whole report is in the Switchyard app, or: switchyard logs ${task.id})\n…${text.slice(-MAX_REPORT_CHARS)}`;
}

/**
 * The result of a task as a manager needs it: status, what changed, whether the check passed,
 * where the work is, what to do next, and the agent's own report. `report` is the location of
 * the written task report, when the daemon has one.
 */
export function resultText(task: Task, report?: string): string {
  const head = `Task ${task.id} [${task.status}] - ${task.agent} (${task.routeReason}), ${duration(task)}, ${task.toolCalls} tool calls`;
  const lines = [head];
  const files = task.worktree?.files?.length ? task.worktree.files : task.filesChanged.map((file) => relativeTo(task, file));
  if (files.length) lines.push(`Files changed (${files.length}):\n${files.slice(0, MAX_FILES_LISTED).map((file) => `- ${file}`).join("\n")}${files.length > MAX_FILES_LISTED ? `\n- … and ${files.length - MAX_FILES_LISTED} more` : ""}`);
  if (task.check && task.check.status !== "running") {
    lines.push(`Check (${task.check.command}): ${task.check.status}.${task.check.status === "failed" ? ` End of its output:\n${task.check.output?.slice(-1200) ?? ""}` : ""}`);
  }
  if (task.worktree?.state === "active" && !task.worktree.pending) {
    lines.push(`The work is in an isolated copy at ${task.worktree.path} (branch ${task.worktree.branch}; ${task.worktree.summary ?? "changes recorded"}), not in the user's working tree yet. The user reviews and applies it in the Switchyard app; tell them.`);
  }
  if (task.pipeline) {
    const running = ["building", "reviewing", "fixing"].includes(task.pipeline.state);
    lines.push(`Review loop with ${task.pipeline.reviewer}: ${task.pipeline.state}${task.pipeline.note ? ` (${task.pipeline.note})` : ""}.${running ? " The loop is still running; call task_wait again for the final result." : ""}`);
  }
  if (report) lines.push(`Written report: ${report}`);
  switch (task.status) {
    case "done":
      lines.push(`Next: task_message with id "${task.id}" continues the same worker with its memory of this work.`);
      lines.push(`\nReport from ${task.agent}:\n${reportOf(task) || "(the agent finished without a written report)"}`);
      break;
    case "failed":
      lines.push(`Failed: ${task.error ?? task.stopReason ?? "unknown error"}`);
      if (task.limitHit) lines.push("Its subscription limit ran out. Delegate the work to another agent, or wait for the reset.");
      if (task.output) lines.push(`\nPartial output:\n${reportOf(task)}`);
      break;
    case "interrupted":
      lines.push(`${task.error ?? "It was cut off."}${task.sessionId ? ` task_message with id "${task.id}" continues it in the same session.` : ""}`);
      if (task.output) lines.push(`\nPartial output:\n${reportOf(task)}`);
      break;
    case "cancelled":
      lines.push(`It was stopped.${task.sessionId ? ` task_message with id "${task.id}" starts it again in the same session.` : ""}`);
      if (task.output) lines.push(`\nPartial output:\n${reportOf(task)}`);
      break;
    case "scheduled":
      lines.push(`Not started: ${task.scheduledReason ?? "scheduled"}. It starts by itself around ${new Date(task.runAt ?? Date.now()).toLocaleString()}. Do not wait for it; tell the user, or delegate to another agent if the work cannot wait.`);
      break;
    case "paused":
      lines.push(`The user paused it. It goes on when they resume it in the Switchyard app, or when you send it a task_message. Waiting again returns only once that has happened.`);
      break;
    case "needs_approval":
      lines.push(`The worker waits for the user to approve "${task.pendingPermission?.title}"${task.pendingPermission?.detail ? ` (${task.pendingPermission.detail.split("\n")[0]})` : ""} in the Switchyard app or on their phone. Tell the user. Waiting again returns once it is answered, not before.`);
      break;
    default: {
      const doing = activity(task);
      lines.push(`Still working. Now: ${doing.now}${doing.since ? ` (for ${span(Date.now() - doing.since)})` : ""}.`);
      lines.push(`Call task_wait with id "${task.id}" to keep waiting (it returns the moment the task finishes), or do other work first.`);
    }
  }
  return lines.join("\n");
}

/** One line per task, for lists. */
export function taskLine(task: TaskSummary & { waits?: unknown }): string {
  const waits = waitsText(task.waits);
  return `${task.id}  ${task.status.padEnd(14)} ${task.manager} -> ${task.agent}  ${duration(task).padStart(6)}  ${task.title}${waits ? `  (waiting on: ${waits})` : ""}`;
}

/** A live agent (one Switchyard did not start, or a worker as the tool's logs show it), as one line. */
export interface LiveView {
  id: string;
  provider: string;
  kind: string;
  state: string;
  title: string;
  projectName?: string;
  project?: string;
  activity?: string;
  lastAt: number;
  source?: string;
  taskId?: string;
  parentId?: string;
  waits?: unknown;
}

export function liveLine(agent: LiveView, now = Date.now()): string {
  const where = agent.projectName ?? agent.project?.split(/[\\/]/).pop() ?? "";
  const waits = waitsText(agent.waits);
  return [
    `${agent.id}  ${agent.state.padEnd(8)} ${agent.kind === "subagent" ? "sub-agent" : agent.source ?? agent.kind}${where ? ` in ${where}` : ""}: ${agent.title}`,
    agent.activity ? `    last: ${agent.activity} (${span(now - agent.lastAt)} ago)` : `    last seen ${span(now - agent.lastAt)} ago`,
    waits ? `    waiting on: ${waits}` : "",
    agent.taskId ? `    Switchyard task ${agent.taskId}` : "",
  ].filter(Boolean).join("\n");
}
