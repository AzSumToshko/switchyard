// The report a finished task leaves behind: what changed and why, the diffs, the check and the
// tests the agent ran, pictures of the result, and the full record of what it did. Each report is
// a folder of plain files (~/.switchyard/reports/<task id>/) described by report.json, so it can be
// read without Switchyard, sent to someone as one HTML file, and survives the task being cleared.
//
// A report is made in the background after the task settles, one at a time. It never fails or
// holds up the task: every part has its own time limit and size cap, and a part that goes wrong is
// recorded as failed in report.json rather than left out. A report still being made when the
// service stops is made again on the next start.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { extname, join, relative } from "node:path";
import { TASK_DIR, HOME } from "./config";
import type { Hub } from "./hub";
import { canCapturePages, capturePage, imageDir, inside, previewTarget, shotPath, IMAGE_TYPES } from "./shots";
import { readJson, writeJson, writeText } from "./store";
import type { Task } from "./types";
import { worktreeDiff } from "./worktree";

export const REPORTS_DIR = join(HOME, "reports");
const FORMAT = 1;
/** Waited after a task settles, so a review loop has decided whether it goes on before the report is made. */
const SETTLE_DELAY_MS = 1500;
/** The longest a whole report may take; a part still running then is recorded as failed. */
const REPORT_TIMEOUT_MS = 5 * 60_000;
const SUMMARY_TIMEOUT_MS = 100_000;
const GIT_TIMEOUT_MS = 30_000;
const MAX_DIFF_CHARS = 2_000_000;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_IMAGES_BYTES = 40 * 1024 * 1024;
const MAX_JOURNAL_BYTES = 20 * 1024 * 1024;
/** Pictures embedded in the single-file export, beyond which they are only named. */
const MAX_EMBED_BYTES = 16 * 1024 * 1024;
const MAX_LOG_TEXT = 8000;
const MAX_TOOL_IO = 4000;
/** Reports kept on disk; older ones are removed when the service starts. */
const KEEP_REPORTS = 400;
/** A task that ended this recently is still worth photographing; later, the page may show other work. */
const FRESH_MS = 10 * 60_000;
/**
 * Tasks a restart cut off this recently get a report on the next start. Tasks that ended normally
 * were reported when they ended (or ended before reports existed, and get one only when asked).
 */
const CATCH_UP_MS = 6 * 3_600_000;
const FINISHED = new Set(["done", "failed", "cancelled", "interrupted"]);
const LOOPING = new Set(["building", "reviewing", "fixing"]);

/**
 * Added to every worker's brief. Agents rarely show their UI work unless asked; the pictures they
 * take this way go into the task's report.
 */
export const PICTURES_BRIEF =
  "If your work changes anything people can see (a page, a screen, a component, an image), show the result before you finish: " +
  "once it runs, take screenshots with the switchyard tool capture_page (your dev server's address, an HTML file in this folder, or nothing for the project's preview page), " +
  "or save screenshots yourself and attach each with attach_image, with a caption saying what it shows. They go into the report the user reads when you finish.";

export type PartState = "pending" | "ok" | "failed" | "skipped";

/** One piece of a report, as listed in report.json. */
export interface ReportPart {
  name: "summary" | "changes" | "checks" | "pictures" | "log" | "export";
  title: string;
  state: PartState;
  /** The files it consists of, relative to the report's folder. */
  files: { name: string; type: string; size: number }[];
  /** Why it failed or was skipped, in plain words. */
  note?: string;
}

export interface ReportFile {
  path: string;
  added: number;
  removed: number;
  change: "added" | "modified" | "deleted" | "binary";
}

export interface ReportImage {
  /** File name inside the report folder, "pictures/<name>". */
  name: string;
  caption: string;
  source: "before" | "after" | "auto" | "agent" | "page" | "screen" | "file";
  size: number;
}

export interface ReportTest {
  command: string;
  outcome: "passed" | "failed" | "unknown";
  at: number;
  durationMs?: number;
}

export interface Report {
  format: number;
  taskId: string;
  title: string;
  /** "waiting": the task goes on (a review loop) and the report is made when it ends. */
  state: "pending" | "building" | "ready" | "partial" | "failed" | "waiting";
  taskStatus: string;
  /** The end of the task this report describes; a later end (a follow-up) makes a new one. */
  taskEndedAt?: number;
  createdAt: number;
  updatedAt: number;
  attempts: number;
  error?: string;
  /** One line for notifications and lists. Written by the helper agent once the report is made. */
  headline: string;
  summary?: { text: string; tryIt: string[]; by: string };
  agent: string;
  model?: string;
  effort?: string;
  prompt: string;
  startedAt?: number;
  durationMs?: number;
  tokens?: number;
  cost?: number;
  turns: number;
  toolCalls: number;
  files: ReportFile[];
  totals: { files: number; added: number; removed: number };
  commits: { sha: string; subject: string }[];
  check?: { command: string; status: string; exitCode?: number; durationMs?: number };
  tests: ReportTest[];
  images: ReportImage[];
  parts: ReportPart[];
  /** The report's folder, for "open folder". */
  dir: string;
}

/** What the task lists carry about a report. */
export interface ReportBrief {
  state: Report["state"];
  headline: string;
}

const PART_TITLES: Record<ReportPart["name"], string> = {
  summary: "Summary", changes: "Changes", checks: "Checks and tests", pictures: "Pictures", log: "Activity log", export: "Single-file report",
};
const TYPES: Record<string, string> = {
  ...IMAGE_TYPES, ".json": "application/json", ".jsonl": "application/x-ndjson", ".md": "text/markdown; charset=utf-8", ".diff": "text/x-diff; charset=utf-8",
  ".txt": "text/plain; charset=utf-8", ".html": "text/html; charset=utf-8",
};
export const typeOf = (name: string) => TYPES[extname(name).toLowerCase()] ?? "application/octet-stream";

const validId = (id: string) => /^[\w-]{1,64}$/.test(id);
export const reportDir = (taskId: string) => join(REPORTS_DIR, taskId.replace(/[^\w-]/g, ""));
const manifestPath = (taskId: string) => join(reportDir(taskId), "report.json");

const cut = (text: string | undefined | null, max: number) => {
  const value = text ?? "";
  return value.length > max ? `${value.slice(0, max)}\n… (${(value.length - max).toLocaleString("en")} more characters)` : value;
};
const oneLine = (text: string, max = 140) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).replace(/\s+\S*$/, "")}…` : flat;
};
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const minutes = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);

/** Runs `work`, giving up after `ms`. The work itself is not stopped; its result is simply not waited for. */
function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} took longer than ${Math.round(ms / 1000)} seconds`)), ms)))]).finally(() => clearTimeout(timer));
}

async function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  if (!existsSync(cwd)) return { ok: false, out: "" };
  try {
    const child = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true });
    const timer = setTimeout(() => child.kill(), GIT_TIMEOUT_MS);
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    clearTimeout(timer);
    return { ok: code === 0, out };
  } catch {
    return { ok: false, out: "" };
  }
}

// ---------------- diffs ----------------

interface Row { type: " " | "+" | "-"; text: string }
const DIFF_MAX_LINES = 2000;

/** Line diff of two texts. Common ends are skipped first, which keeps the comparison small for typical edits. */
export function diffRows(oldText: string, newText: string): Row[] {
  const a = oldText ? oldText.replace(/\r\n/g, "\n").split("\n") : [];
  const b = newText ? newText.replace(/\r\n/g, "\n").split("\n") : [];
  // A file's last newline ends its last line; it does not start another.
  if (a.at(-1) === "") a.pop();
  if (b.at(-1) === "") b.pop();
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const rows: Row[] = a.slice(0, start).map((text) => ({ type: " ", text }));
  const n = endA - start;
  const m = endB - start;
  if (n > DIFF_MAX_LINES || m > DIFF_MAX_LINES) {
    // Too large to align line by line: the middle is shown as removed, then added.
    for (let i = start; i < endA; i++) rows.push({ type: "-", text: a[i]! });
    for (let j = start; j < endB; j++) rows.push({ type: "+", text: b[j]! });
  } else {
    const width = m + 1;
    const table = new Uint16Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        table[i * width + j] = a[start + i] === b[start + j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[start + i] === b[start + j]) {
        rows.push({ type: " ", text: a[start + i]! });
        i++;
        j++;
      } else if (i < n && (j === m || table[(i + 1) * width + j]! >= table[i * width + j + 1]!)) rows.push({ type: "-", text: a[start + i++]! });
      else rows.push({ type: "+", text: b[start + j++]! });
    }
  }
  for (let k = endA; k < a.length; k++) rows.push({ type: " ", text: a[k]! });
  return rows;
}

/** One file's change as a unified diff, the way git writes it, with three lines of context. */
export function unifiedDiff(path: string, oldText: string | null, newText: string): { text: string; added: number; removed: number } {
  const rows = diffRows(oldText ?? "", newText);
  const added = rows.filter((r) => r.type === "+").length;
  const removed = rows.filter((r) => r.type === "-").length;
  const name = path.replace(/\\/g, "/");
  const head = [`diff --git a/${name} b/${name}`, ...(oldText === null ? ["new file mode 100644"] : []), `--- ${oldText === null ? "/dev/null" : `a/${name}`}`, `+++ b/${name}`];
  const keep = new Uint8Array(rows.length);
  rows.forEach((row, index) => {
    if (row.type === " ") return;
    for (let k = Math.max(0, index - 3); k <= Math.min(rows.length - 1, index + 3); k++) keep[k] = 1;
  });
  const out: string[] = [];
  let oldLine = 0;
  let newLine = 0;
  for (let index = 0; index < rows.length;) {
    if (!keep[index]) {
      if (rows[index]!.type !== "+") oldLine++;
      if (rows[index]!.type !== "-") newLine++;
      index++;
      continue;
    }
    const first = index;
    while (index < rows.length && keep[index]) index++;
    const hunk = rows.slice(first, index);
    const oldCount = hunk.filter((r) => r.type !== "+").length;
    const newCount = hunk.filter((r) => r.type !== "-").length;
    out.push(`@@ -${oldCount ? oldLine + 1 : oldLine},${oldCount} +${newCount ? newLine + 1 : newLine},${newCount} @@`);
    for (const row of hunk) out.push(`${row.type}${row.text}`);
    oldLine += oldCount;
    newLine += newCount;
  }
  return { text: out.length ? `${[...head, ...out].join("\n")}\n` : "", added, removed };
}

/** The files in a unified diff, with how many lines each gained and lost. */
export function filesInDiff(diff: string): ReportFile[] {
  const files: ReportFile[] = [];
  let current: ReportFile | undefined;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    const start = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (start) {
      current = { path: start[2]!, added: 0, removed: 0, change: "modified" };
      files.push(current);
      inHunk = false;
      continue;
    }
    if (!current) continue;
    if (!inHunk) {
      if (line.startsWith("new file mode")) current.change = "added";
      else if (line.startsWith("deleted file mode")) current.change = "deleted";
      else if (line.startsWith("Binary files") || line.startsWith("GIT binary patch")) current.change = "binary";
      else if (line.startsWith("@@")) inHunk = true;
      continue;
    }
    if (line.startsWith("+")) current.added++;
    else if (line.startsWith("-")) current.removed++;
  }
  return files;
}

// ---------------- what the agent did ----------------

/** One line of a task's activity record (journal.jsonl while it works, log.jsonl in the report). */
export interface Activity {
  t: number;
  ev: "message" | "thought" | "tool" | "tool_end" | "plan" | "note";
  id?: string;
  title?: string;
  kind?: string;
  status?: string;
  text?: string;
  input?: string;
  output?: string;
  exitCode?: number;
}

const TEST_COMMAND = /\b(?:(?:bun|npm|pnpm|yarn|deno)\s+(?:run\s+)?test\b|(?:bunx|npx|pnpx)\s+(?:vitest|jest|mocha|playwright\s+test|tsc)\b|pytest\b|python\d*(?:\.exe)?\s+-m\s+(?:pytest|unittest)|cargo\s+(?:test|nextest|check|clippy)\b|go\s+(?:test|vet)\b|dotnet\s+test\b|mvnw?\b[^\n]*\btest\b|gradlew?\b[^\n]*\btest\b|phpunit\b|rspec\b|vitest\b|jest\b|ctest\b|make\s+(?:test|check)\b|tsc\b[^\n]*--noEmit|(?:npm|bun|pnpm|yarn)\s+run\s+(?:typecheck|lint|check)\b)/i;
const FAILED_OUTPUT = /\b[1-9]\d*\s+(?:failed|failing|fail|failures?|errors?)\b|\bFAIL(?:ED)?\b|error TS\d+|tests? failed|exit(?:ed)? (?:with )?code:? [1-9]/;
const PASSED_OUTPUT = /\b0\s+(?:failed|failures?|fail)\b|\ball tests passed\b|\b\d+\s+(?:passed|passing|pass)\b|\bPASS\b|\btests? passed\b|\bok\b|\bFinished\b.*\b(?:test|dev)\b/i;

const asText = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (value == null) return "";
  if (Array.isArray(value)) return value.map(asText).join(" ");
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};

/** The command a tool call ran, when it ran one. */
function commandOf(rawInput: unknown, title?: string): string {
  const input = rawInput && typeof rawInput === "object" ? (rawInput as Record<string, unknown>) : {};
  const command = input.command ?? input.cmd;
  if (typeof command === "string") return command;
  if (Array.isArray(command)) {
    // Codex wraps commands in a shell: ["bash", "-lc", "bun test"].
    const parts = command.map(String);
    return parts.length >= 3 && /^(?:ba|z)?sh$|powershell|pwsh|cmd/i.test(parts[0]!) ? parts.at(-1)! : parts.join(" ");
  }
  return (title ?? "").replace(/^`|`$/g, "").replace(/^(?:Run|Running|Execute|Ran)\s*:?\s*/i, "");
}

/** Text from what a tool call reported back: its content blocks, or its raw output. */
export function outputOf(update: any): { text: string; exitCode?: number } {
  const parts: string[] = [];
  for (const item of update.content ?? []) {
    if (item?.type === "content" && item.content?.type === "text") parts.push(String(item.content.text ?? ""));
    else if (item?.type === "terminal") parts.push(`(terminal ${item.terminalId ?? ""})`);
  }
  const raw = update.rawOutput;
  let exitCode: number | undefined;
  if (raw && typeof raw === "object") {
    const r = raw as Record<string, any>;
    const code = r.exit_code ?? r.exitCode ?? r.metadata?.exit_code ?? r.metadata?.exitCode;
    if (typeof code === "number") exitCode = code;
    const text = r.output ?? r.stdout ?? r.formatted_output ?? r.aggregated_output;
    if (typeof text === "string" && !parts.length) parts.push(text + (typeof r.stderr === "string" && r.stderr ? `\n${r.stderr}` : ""));
  } else if (typeof raw === "string" && !parts.length) parts.push(raw);
  return { text: parts.join("\n").trim(), exitCode };
}

/** The test, build and type-check commands among a task's tool calls, with how each went. */
export function testsFrom(activity: Activity[]): ReportTest[] {
  const ends = new Map(activity.filter((a) => a.ev === "tool_end" && a.id).map((a) => [a.id!, a]));
  const tests: ReportTest[] = [];
  for (const call of activity) {
    if (call.ev !== "tool") continue;
    const command = (call.input && TEST_COMMAND.test(call.input) ? call.input : call.title && TEST_COMMAND.test(call.title) ? commandOf(undefined, call.title) : "").trim();
    if (!command) continue;
    const end = call.id ? ends.get(call.id) : undefined;
    const status = end?.status ?? call.status;
    const output = end?.output ?? "";
    const outcome: ReportTest["outcome"] = typeof end?.exitCode === "number" ? (end.exitCode === 0 ? "passed" : "failed")
      : status === "failed" ? "failed"
      : FAILED_OUTPUT.test(output) ? "failed"
      : PASSED_OUTPUT.test(output) ? "passed"
      : "unknown";
    tests.push({ command: oneLine(command, 200), outcome, at: call.t, durationMs: end ? end.t - call.t : undefined });
  }
  return tests.slice(-30);
}

/**
 * Writes down everything an agent reports while it works, as it comes, so the report has the full
 * record: what each tool was given and gave back, and when, which the task itself does not keep.
 * Lines are buffered for a moment and appended together; message text is gathered into one line.
 */
class Journal {
  private buffers = new Map<string, { lines: string[]; text?: Activity; timer?: ReturnType<typeof setTimeout> }>();
  private tools = new Map<string, Map<string, { t: number; title?: string }>>();

  record(task: Task, update: any): void {
    const at = Date.now();
    const buffer = this.buffers.get(task.id) ?? { lines: [] };
    this.buffers.set(task.id, buffer);
    const kind = update?.sessionUpdate;
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      if (update.content?.type !== "text") return;
      const ev = kind === "agent_message_chunk" ? "message" : "thought";
      if (buffer.text?.ev !== ev || (buffer.text.text?.length ?? 0) > MAX_LOG_TEXT) this.closeText(buffer);
      buffer.text ??= { t: at, ev, text: "" };
      buffer.text.text += String(update.content.text ?? "");
      this.soon(task.id, buffer);
      return;
    }
    this.closeText(buffer);
    const calls = this.tools.get(task.id) ?? new Map();
    this.tools.set(task.id, calls);
    if (kind === "tool_call") {
      calls.set(update.toolCallId, { t: at, title: update.title });
      buffer.lines.push(JSON.stringify({ t: at, ev: "tool", id: update.toolCallId, title: update.title, kind: update.kind, status: update.status, input: cut(asText(commandOf(update.rawInput, "") || update.rawInput), MAX_TOOL_IO) || undefined } satisfies Activity));
      if (update.status === "completed" || update.status === "failed") this.end(buffer, update, at);
    } else if (kind === "tool_call_update") {
      if (update.status === "completed" || update.status === "failed") this.end(buffer, update, at);
      else if (update.rawInput !== undefined && !calls.get(update.toolCallId)?.title) {
        // Some agents send what a tool is given only after the call was announced.
        buffer.lines.push(JSON.stringify({ t: at, ev: "tool", id: update.toolCallId, title: update.title, kind: update.kind, status: update.status ?? "in_progress", input: cut(asText(commandOf(update.rawInput, "") || update.rawInput), MAX_TOOL_IO) || undefined } satisfies Activity));
        calls.set(update.toolCallId, { t: calls.get(update.toolCallId)?.t ?? at, title: update.title ?? "tool" });
      }
    } else if (kind === "plan") {
      buffer.lines.push(JSON.stringify({ t: at, ev: "plan", text: (update.entries ?? []).map((e: any) => `[${e.status}] ${e.content}`).join("\n") } satisfies Activity));
    } else return;
    this.soon(task.id, buffer);
  }

  private end(buffer: { lines: string[] }, update: any, at: number): void {
    const { text, exitCode } = outputOf(update);
    buffer.lines.push(JSON.stringify({ t: at, ev: "tool_end", id: update.toolCallId, status: update.status, title: update.title, output: cut(text, MAX_TOOL_IO) || undefined, exitCode } satisfies Activity));
  }

  private closeText(buffer: { lines: string[]; text?: Activity }): void {
    if (buffer.text?.text) buffer.lines.push(JSON.stringify(buffer.text));
    buffer.text = undefined;
  }

  private soon(taskId: string, buffer: { timer?: ReturnType<typeof setTimeout> }): void {
    buffer.timer ??= setTimeout(() => this.flush(taskId, false), 1000);
  }

  /** Writes what is buffered for a task. `all` also writes the message being gathered. */
  flush(taskId: string, all = true): void {
    const buffer = this.buffers.get(taskId);
    if (!buffer) return;
    clearTimeout(buffer.timer);
    buffer.timer = undefined;
    if (all) this.closeText(buffer);
    const lines = buffer.lines.splice(0);
    if (all) {
      this.buffers.delete(taskId);
      this.tools.delete(taskId);
    }
    if (!lines.length) return;
    try {
      const dir = reportDir(taskId);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const path = join(dir, "journal.jsonl");
      // A runaway task must not fill the disk; what it did up to here is kept.
      if (existsSync(path) && statSync(path).size > MAX_JOURNAL_BYTES) return;
      appendFileSync(path, `${lines.join("\n")}\n`);
    } catch {
      // the record is best-effort; the task's own log still has the outline
    }
  }

  read(taskId: string): Activity[] {
    const path = join(reportDir(taskId), "journal.jsonl");
    if (!existsSync(path)) return [];
    const out: Activity[] = [];
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // a line cut off by a crash
      }
    }
    return out;
  }
}

// ---------------- summaries ----------------

/** The agent's own first real sentence: skips headings, "Done." and the like. */
function firstSentence(output: string): string {
  for (const raw of output.split("\n")) {
    const line = raw.replace(/^[\s>#*\-•]+/, "").replace(/\*\*|__|`/g, "").trim();
    if (line.split(/\s+/).length < 4 || /^(?:summary|report|done|all done|changes|what i did)\b[\s:.!]*$/i.test(line) || line.endsWith(":")) continue;
    return oneLine(line.match(/^(.{20,}?[.!?])(\s|$)/)?.[1] ?? line, 140);
  }
  return "";
}

/**
 * The one line a notification carries, made from what the task already holds: what the agent said
 * it did, how many files it changed, how the check went. Cheap enough for the moment it finishes.
 */
export function reportLine(task: Task): string {
  if (task.status === "failed" || task.status === "interrupted") return oneLine(`Failed: ${task.error || firstSentence(task.output) || "it stopped before it finished."}`, 160);
  const facts = [
    task.filesChanged.length || task.worktree?.files?.length ? plural(task.worktree?.files?.length ?? task.filesChanged.length, "file") + " changed" : "",
    task.check && task.check.status !== "running" ? `check ${task.check.status}` : "",
    task.images?.length ? plural(task.images.length, "picture") : "",
  ].filter(Boolean);
  const said = firstSentence(task.output) || (task.status === "cancelled" ? "Stopped." : "");
  return oneLine([said, facts.join(", ")].filter(Boolean).join(" · ") || task.title, 160);
}

/** Whatever the helper agent was told to write, taken apart. Missing pieces are left empty. */
export function parseSummary(text: string): { headline: string; summary: string; tryIt: string[] } {
  const clean = text.replace(/^```\w*\n?|\n?```$/g, "").trim();
  const headline = clean.match(/^\W*HEADLINE\W*:\s*(.+)$/im)?.[1]?.replace(/\*\*/g, "").trim() ?? "";
  const summary = clean.match(/^\W*SUMMARY\W*:\s*([\s\S]*?)(?=^\W*TRY\W*:|$(?![\s\S]))/im)?.[1]?.trim() ?? "";
  const tryBlock = clean.match(/^\W*TRY\W*:\s*([\s\S]*)$/im)?.[1] ?? "";
  const tryIt = tryBlock.split("\n").map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim()).filter(Boolean).slice(0, 6);
  // Not in the form asked for: used only when it says enough to stand as a summary.
  if (!headline && !summary) return clean.length >= 60 ? { headline: firstSentence(clean), summary: clean, tryIt } : { headline: "", summary: "", tryIt: [] };
  return { headline: oneLine(headline, 140), summary, tryIt };
}

/** What a report says without help: the facts, in sentences. Used when no agent is available or it did not answer. */
function plainSummary(task: Task, report: Report, label: string, preview?: string): { text: string; tryIt: string[] } {
  const sentences: string[] = [];
  const took = report.durationMs ? ` in ${minutes(report.durationMs)}` : "";
  sentences.push(task.status === "done" ? `${label} finished${took}.` : task.status === "cancelled" ? `${label} was stopped${took}.` : `${label} did not finish${task.error ? `: ${oneLine(task.error, 300)}` : "."}`);
  const { files, added, removed } = report.totals;
  if (files) {
    const names = report.files.slice(0, 3).map((f) => f.path.split("/").pop()).join(", ");
    sentences.push(`It changed ${plural(files, "file")} (+${added} −${removed}): ${names}${files > 3 ? ` and ${files - 3} more` : ""}.`);
  } else sentences.push("It changed no files that Switchyard could see.");
  if (report.check) sentences.push(`The project's check (${report.check.command}) ${report.check.status}.`);
  const failedTests = report.tests.filter((t) => t.outcome === "failed").length;
  if (report.tests.length) sentences.push(`It ran ${plural(report.tests.length, "test or check command")}${failedTests ? `, ${failedTests} of which failed` : ""}.`);
  if (report.commits.length) sentences.push(`It made ${plural(report.commits.length, "commit")}.`);
  if (task.worktree?.state === "active" && !task.worktree.pending) sentences.push("The work waits in an isolated copy until it is applied.");
  const own = task.output.trim();
  const text = `${sentences.join(" ")}${own ? `\n\nIn its own words:\n${cut(own, 1200)}` : ""}`;
  const tryIt: string[] = [];
  if (preview) tryIt.push(`Open the preview page: ${preview}`);
  if (task.worktree?.state === "active" && !task.worktree.pending) tryIt.push("Read the changes, then press Apply to bring them into the project.");
  if (report.check) tryIt.push(`Run the check: ${report.check.command}`);
  const test = report.tests.find((t) => !report.check || t.command !== report.check.command);
  if (test) tryIt.push(`Run the tests again: ${test.command}`);
  if (report.files[0]) tryIt.push(`Start reading at ${report.files[0].path}.`);
  return { text, tryIt: tryIt.slice(0, 4) };
}

/** The question for the helper agent. Everything it needs is in it; it is told not to use tools. */
function summaryPrompt(task: Task, report: Report, diff: string): string {
  // Every quoted line starts with "| ", so nothing quoted can read as an instruction line of its own.
  const quote = (text: string, max: number) => cut(text, max).split("\n").map((line) => `| ${line}`).join("\n");
  const tests = report.tests.map((t) => `- ${t.command}: ${t.outcome}`).join("\n");
  const files = report.files.slice(0, 60).map((f) => `- ${f.path} (${f.change}, +${f.added} −${f.removed})`).join("\n");
  return [
    "You are writing the short report a developer reads when a coding agent has finished a task. Do not use any tools and do not read any files: everything you need is below.",
    "Reply in exactly this form, in plain text:\nHEADLINE: one sentence of at most 100 characters saying what changed (or why it failed), in the past tense\nSUMMARY:\ntwo to five short sentences: what was done, anything left open, risky or worth checking\nTRY:\n- one to four short steps a person can take to see or check the change: what to open, click or run",
    `The task (it ended as: ${task.status}${task.error ? `, error: ${oneLine(task.error, 400)}` : ""}):\n${quote(task.prompt, 3000)}`,
    `The agent's own report:\n${quote(task.output || "(it wrote none)", 4000)}`,
    report.check ? `The project's check: ${report.check.command} ${report.check.status}.` : "",
    tests ? `Test and check commands the agent ran:\n${tests}` : "",
    files ? `Files changed:\n${files}` : "No file changes were recorded.",
    diff ? `The diff (it may be cut short):\n${quote(diff, 16_000)}` : "",
  ].filter(Boolean).join("\n\n");
}

// ---------------- rendering ----------------

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const clock = (t: number) => new Date(t).toLocaleTimeString("en-GB", { hour12: false });

/** The timeline of a task: its own log, with what the activity record knows about each tool call added. */
export function timeline(task: Task, activity: Activity[]): (Activity & { durationMs?: number })[] {
  const calls = new Map<string, Activity>();
  const ends = new Map<string, Activity>();
  for (const entry of activity) {
    if (entry.ev === "tool" && entry.id && !calls.has(entry.id)) calls.set(entry.id, entry);
    if (entry.ev === "tool_end" && entry.id) ends.set(entry.id, entry);
  }
  const out: (Activity & { durationMs?: number })[] = [];
  // The task keeps its last 500 log entries; what happened before them comes from the record.
  const firstKept = task.log[0]?.t ?? Infinity;
  for (const entry of activity) {
    if (entry.t >= firstKept || entry.ev === "tool_end") continue;
    if (entry.ev === "tool" && entry.id) {
      const end = ends.get(entry.id);
      out.push({ ...entry, status: end?.status ?? entry.status, output: end?.output, exitCode: end?.exitCode, durationMs: end ? end.t - entry.t : undefined });
    } else out.push(entry);
  }
  for (const entry of task.log) {
    if (entry.type === "tool") {
      const call = entry.toolId ? calls.get(entry.toolId) : undefined;
      const end = entry.toolId ? ends.get(entry.toolId) : undefined;
      out.push({ t: entry.t, ev: "tool", id: entry.toolId, title: entry.text, kind: call?.kind, status: entry.status, input: call?.input, output: end?.output, exitCode: end?.exitCode, durationMs: end ? end.t - entry.t : undefined });
    } else {
      const ev: Activity["ev"] = entry.type === "text" ? "message" : entry.type === "thought" ? "thought" : "note";
      out.push({ t: entry.t, ev, kind: entry.type, text: entry.text, status: entry.type === "error" ? "error" : undefined });
    }
  }
  return out;
}

function logMarkdown(task: Task, report: Report, lines: ReturnType<typeof timeline>): string {
  const fence = (text: string) => `\`\`\`\n${text.replace(/```/g, "ˋˋˋ")}\n\`\`\``;
  const out = [`# Activity log: ${task.title}`, "", `- Task: ${task.id}`, `- Agent: ${report.agent}${report.model ? ` (${report.model}${report.effort ? `, ${report.effort} effort` : ""})` : ""}`,
    `- Status: ${task.status}${task.error ? ` (${task.error})` : ""}`, `- Started: ${task.startedAt ? new Date(task.startedAt).toISOString() : "never"}`, `- Ended: ${task.endedAt ? new Date(task.endedAt).toISOString() : "-"}`,
    report.tokens ? `- Tokens: ${report.tokens.toLocaleString("en")}` : "", report.cost ? `- Cost (agent's estimate): $${report.cost.toFixed(3)}` : "", "", "## Prompt", "", fence(task.prompt), "", "## Timeline", ""].filter((line) => line !== undefined);
  for (const entry of lines) {
    const at = `\`${clock(entry.t)}\``;
    if (entry.ev === "tool") {
      const took = entry.durationMs !== undefined ? ` in ${(entry.durationMs / 1000).toFixed(1)} s` : "";
      out.push(`- ${at} **${entry.title ?? "tool"}** (${entry.status ?? "?"}${took}${entry.exitCode !== undefined ? `, exit ${entry.exitCode}` : ""})`);
      if (entry.input) out.push("", "  Input:", "", fence(cut(entry.input, 1500)).replace(/^/gm, "  "), "");
      if (entry.output) out.push("", "  Output:", "", fence(cut(entry.output, 1500)).replace(/^/gm, "  "), "");
    } else if (entry.ev === "message") out.push(`- ${at} Agent:`, "", cut(entry.text, MAX_LOG_TEXT)!.replace(/^/gm, "  > "), "");
    else if (entry.ev === "thought") out.push(`- ${at} Thinking: ${oneLine(entry.text ?? "", 400)}`);
    else if (entry.ev === "plan") out.push(`- ${at} Plan:`, "", (entry.text ?? "").replace(/^/gm, "  "), "");
    else out.push(`- ${at} ${entry.kind === "user" ? "**You / manager:**" : entry.status === "error" ? "**Error:**" : ""} ${cut(entry.text, 2000)}`);
  }
  return `${out.join("\n")}\n`;
}

function summaryMarkdown(report: Report): string {
  const out = [`# ${report.title}`, "", `**${report.headline}**`, "", report.summary?.text ?? "", ""];
  if (report.summary?.tryIt.length) out.push("## How to try it", "", ...report.summary.tryIt.map((step) => `- ${step}`), "");
  out.push("## Facts", "", `- Agent: ${report.agent}${report.model ? ` (${report.model})` : ""}`, `- Ended as: ${report.taskStatus}`);
  if (report.durationMs) out.push(`- Took: ${minutes(report.durationMs)}`);
  if (report.tokens) out.push(`- Tokens: ${report.tokens.toLocaleString("en")}`);
  out.push(`- Files: ${report.totals.files} (+${report.totals.added} −${report.totals.removed})`);
  if (report.files.length) out.push("", "## Files", "", ...report.files.map((f) => `- ${f.path} (${f.change}, +${f.added} −${f.removed})`));
  if (report.check) out.push("", "## Check", "", `- ${report.check.command}: ${report.check.status}`);
  if (report.tests.length) out.push("", "## Tests the agent ran", "", ...report.tests.map((t) => `- ${t.command}: ${t.outcome}`));
  if (report.commits.length) out.push("", "## Commits", "", ...report.commits.map((c) => `- ${c.sha} ${c.subject}`));
  if (report.images.length) out.push("", "## Pictures", "", ...report.images.map((i) => `- ${i.name}: ${i.caption}`));
  out.push("", `_Summary written by ${report.summary?.by ?? "Switchyard"}._`, "");
  return out.join("\n");
}

/** The whole report as one HTML file with its pictures inside, to keep or send to someone. */
function reportHtml(report: Report, dir: string, diff: string, checkText: string, lines: ReturnType<typeof timeline>): string {
  const e = escapeHtml;
  let embedded = 0;
  const pictures = report.images.map((image) => {
    const path = join(dir, image.name);
    if (!existsSync(path) || embedded + image.size > MAX_EMBED_BYTES) return `<figure><figcaption>${e(image.caption)} <i>(${e(image.name)}, not embedded)</i></figcaption></figure>`;
    embedded += image.size;
    return `<figure><img src="data:${typeOf(image.name)};base64,${readFileSync(path).toString("base64")}" alt="${e(image.caption)}"><figcaption>${e(image.caption)}</figcaption></figure>`;
  }).join("\n");
  const diffHtml = cut(diff, 600_000).split("\n").map((line) => {
    const tone = line.startsWith("diff --git") ? "file" : line.startsWith("@@") ? "hunk" : line.startsWith("+") && !line.startsWith("+++") ? "add" : line.startsWith("-") && !line.startsWith("---") ? "del" : "";
    return `<div class="${tone}">${e(line) || " "}</div>`;
  }).join("");
  const log = lines.slice(-1500).map((entry) => {
    const time = `<time>${clock(entry.t)}</time>`;
    if (entry.ev === "tool") {
      const took = entry.durationMs !== undefined ? ` · ${(entry.durationMs / 1000).toFixed(1)} s` : "";
      const body = [entry.input ? `<pre>${e(cut(entry.input, 1500))}</pre>` : "", entry.output ? `<pre>${e(cut(entry.output, 1500))}</pre>` : ""].join("");
      return `<details class="tool ${e(entry.status ?? "")}"><summary>${time}<b>${e(entry.title ?? "tool")}</b><span>${e(entry.status ?? "")}${took}</span></summary>${body || "<p>No details were reported.</p>"}</details>`;
    }
    if (entry.ev === "thought") return "";
    return `<div class="entry ${e(entry.kind ?? entry.ev)}">${time}<div>${e(cut(entry.text, 4000))}</div></div>`;
  }).join("\n");
  const facts = [
    ["Agent", `${report.agent}${report.model ? ` · ${report.model}` : ""}${report.effort ? ` · ${report.effort} effort` : ""}`],
    ["Ended as", report.taskStatus], ["Took", report.durationMs ? minutes(report.durationMs) : ""], ["Tokens", report.tokens ? report.tokens.toLocaleString("en") : ""],
    ["Cost", report.cost ? `$${report.cost.toFixed(2)} (agent's estimate)` : ""], ["Files", `${report.totals.files} (+${report.totals.added} −${report.totals.removed})`],
    ["Check", report.check ? `${report.check.status}: ${report.check.command}` : ""],
  ].filter(([, value]) => value).map(([label, value]) => `<dt>${e(label!)}</dt><dd>${e(value!)}</dd>`).join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(report.title)} · Switchyard report</title>
<style>
body { font: 14px/20px "Segoe UI", system-ui, sans-serif; color: #18181b; background: #f4f4f5; margin: 0; }
main { max-width: 960px; margin: 0 auto; padding: 32px 24px; }
h1 { font-size: 20px; line-height: 28px; margin: 0 0 4px; } h2 { font-size: 14px; margin: 32px 0 12px; }
.headline { font-size: 16px; line-height: 24px; font-weight: 600; margin: 16px 0 8px; }
.meta { color: #6c6c77; font-size: 12px; } .summary { white-space: pre-wrap; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 16px; margin: 0; } dt { color: #6c6c77; } dd { margin: 0; }
section { background: #fff; border: 1px solid #e6e6e9; border-radius: 8px; padding: 16px; margin-top: 16px; }
.pictures { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 16px; }
figure { margin: 0; } figure img { width: 100%; border: 1px solid #d3d3d8; border-radius: 8px; } figcaption { color: #4f4f59; font-size: 12px; margin-top: 4px; }
.diff { font: 12px/18px Consolas, monospace; overflow-x: auto; white-space: pre; border: 1px solid #e6e6e9; border-radius: 8px; }
.diff div { padding: 0 8px; } .diff .add { background: #e3f3e8; } .diff .del { background: #fbe3e5; } .diff .hunk { color: #6c6c77; background: #f6f6f7; } .diff .file { font-weight: 600; background: #ececee; }
pre { font: 12px/18px Consolas, monospace; white-space: pre-wrap; word-break: break-word; background: #f6f6f7; border: 1px solid #e6e6e9; border-radius: 6px; padding: 8px 12px; margin: 8px 0; }
time { color: #6c6c77; font: 12px Consolas, monospace; margin-right: 8px; }
.entry { display: flex; gap: 8px; margin: 8px 0; } .entry div { white-space: pre-wrap; word-break: break-word; } .entry.user div { font-weight: 600; } .entry.error div { color: #c9323e; }
details.tool summary { cursor: pointer; display: flex; gap: 8px; align-items: baseline; } details.tool summary span { color: #6c6c77; font-size: 12px; margin-left: auto; } details.tool.failed b { color: #c9323e; }
ul { margin: 0; padding-left: 20px; } .tests .failed { color: #c9323e; } .tests .passed { color: #177a41; }
</style></head><body><main>
<h1>${e(report.title)}</h1>
<div class="meta">Switchyard report · task ${e(report.taskId)} · ${report.taskEndedAt ? e(new Date(report.taskEndedAt).toLocaleString("en-GB")) : ""}</div>
<div class="headline">${e(report.headline)}</div>
<div class="summary">${e(report.summary?.text ?? "")}</div>
${report.summary?.tryIt.length ? `<h2>How to try it</h2><ul>${report.summary.tryIt.map((step) => `<li>${e(step)}</li>`).join("")}</ul>` : ""}
<section><dl>${facts}</dl></section>
${pictures ? `<h2>Pictures</h2><div class="pictures">${pictures}</div>` : ""}
${report.files.length ? `<h2>Files changed</h2><section><ul>${report.files.map((f) => `<li>${e(f.path)} <span class="meta">${f.change} · +${f.added} −${f.removed}</span></li>`).join("")}</ul></section>` : ""}
${diff ? `<h2>Diff</h2><div class="diff">${diffHtml}</div>` : ""}
${report.tests.length ? `<h2>Tests the agent ran</h2><section><ul class="tests">${report.tests.map((t) => `<li class="${t.outcome}">${e(t.command)}: ${t.outcome}</li>`).join("")}</ul></section>` : ""}
${checkText ? `<h2>Check</h2><pre>${e(checkText)}</pre>` : ""}
${report.commits.length ? `<h2>Commits</h2><section><ul>${report.commits.map((c) => `<li><code>${e(c.sha)}</code> ${e(c.subject)}</li>`).join("")}</ul></section>` : ""}
<h2>Prompt</h2><pre>${e(cut(report.prompt, 20_000))}</pre>
<h2>Activity</h2><section>${log || "<p>Nothing was recorded.</p>"}</section>
</main></body></html>
`;
}

// ---------------- the reports ----------------

export interface ReportOptions {
  /**
   * Writes the summary. Given the prompt and the task, returns the helper agent's answer, or ""
   * when there is no agent to ask. Replaced in tests; by default the helper agent is asked.
   */
  summarize?: (prompt: string, task: Task) => Promise<string>;
  /** How long after a task settles its report is started. */
  delayMs?: number;
}

export class Reports {
  private journal = new Journal();
  private queue: { id: string; force: boolean }[] = [];
  private running?: string;
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** report.json files already read, so task lists do not read the disk every time. */
  private cache = new Map<string, Report | null>();
  private summarize: (prompt: string, task: Task) => Promise<string>;
  private delayMs: number;

  constructor(private hub: Hub, options: ReportOptions = {}) {
    this.summarize = options.summarize ?? ((prompt, task) => this.askAgent(prompt, task));
    this.delayMs = options.delayMs ?? SETTLE_DELAY_MS;
    // Plans listen to the same moment; both are told.
    const before = hub.onSettled;
    hub.onSettled = (task) => {
      before(task);
      this.settled(task);
    };
    const heard = hub.onActivity;
    hub.onActivity = (task, update) => {
      heard(task, update);
      try {
        this.journal.record(task, update);
      } catch {
        // the record must never get in the agent's way
      }
    };
    if (!existsSync(REPORTS_DIR)) mkdirSync(REPORTS_DIR, { recursive: true });
    this.prune();
    this.resume();
  }

  // ---- reading ----

  /** The report of a task, as report.json has it, or undefined when there is none. */
  get(taskId: string): Report | undefined {
    if (!validId(taskId)) return undefined;
    if (this.cache.has(taskId)) return this.cache.get(taskId) ?? undefined;
    // A damaged report is simply made again; it is not one of the state files the health page warns about.
    const report = readJson<Report | null>(manifestPath(taskId), null, () => {});
    const valid = report && typeof report === "object" && report.taskId === taskId ? report : null;
    this.cache.set(taskId, valid);
    return valid ?? undefined;
  }

  /** What a task list shows about a task's report. */
  brief(taskId: string): ReportBrief | undefined {
    const report = this.get(taskId);
    return report ? { state: report.state, headline: report.headline } : undefined;
  }

  /** The report with its summary text, for the windows. */
  read(taskId: string): { report: Report | null; summary: string; canMake: boolean } {
    const report = this.get(taskId) ?? null;
    const summary = report ? this.text(taskId, "summary.md") ?? "" : "";
    const task = this.findTask(taskId);
    return { report, summary, canMake: Boolean(task && FINISHED.has(task.status)) };
  }

  private text(taskId: string, name: string): string | undefined {
    const path = join(reportDir(taskId), name);
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  }

  /**
   * The file behind one fragment of a report. Only files the report lists can be had, and only
   * from inside its folder: a name cannot reach anything else, whatever it says.
   */
  file(taskId: string, name: string): { path: string; type: string; size: number } | undefined {
    if (!validId(taskId) || typeof name !== "string" || !/^[\w.-]+(?:\/[\w.-]+)?$/.test(name) || name.includes("..")) return undefined;
    const report = this.get(taskId);
    if (!report) return undefined;
    const listed = name === "report.json" || report.parts.some((part) => part.files.some((file) => file.name === name)) || report.images.some((image) => image.name === name);
    if (!listed) return undefined;
    const dir = reportDir(taskId);
    const path = join(dir, name);
    if (!inside(path, dir) || !existsSync(path)) return undefined;
    const stat = statSync(path);
    return stat.isFile() ? { path, type: typeOf(name), size: stat.size } : undefined;
  }

  /** Copies the single-file report to the Downloads folder (or the report's own folder), and says where. */
  export(taskId: string): { path: string; folder: string } {
    const found = this.file(taskId, "report.html");
    if (!found) throw new Error("This report has no single-file version yet. Make the report first.");
    const downloads = join(homedir(), "Downloads");
    const folder = existsSync(downloads) ? downloads : reportDir(taskId);
    const title = (this.get(taskId)?.title ?? taskId).replace(/[^\w -]+/g, "").trim().slice(0, 60) || taskId;
    const path = join(folder, `Switchyard report - ${title} (${taskId}).html`);
    if (path !== found.path) copyFileSync(found.path, path);
    return { path, folder };
  }

  // ---- making ----

  /** Asks for a report again, for any finished task, including old ones only on disk. */
  regenerate(taskId: string): Report {
    const task = this.findTask(taskId);
    if (!task) throw new Error(`No task with id "${taskId}".`);
    if (!FINISHED.has(task.status)) throw new Error("The task is still working. Its report is made when it finishes.");
    const report = this.pending(task, true);
    this.enqueue(task.id, true, 0);
    return report;
  }

  /** Resolves once every report asked for so far has been made. */
  async drain(): Promise<void> {
    while (this.queue.length || this.running || this.timers.size) await Bun.sleep(20);
  }

  private settled(task: Task): void {
    try {
      this.journal.flush(task.id);
      this.pending(task);
      // The loop's builder is reported when its loop ends, which is decided when its reviewer settles.
      const builder = task.reviewOf ? this.hub.get(task.reviewOf) : undefined;
      if (builder?.pipeline) this.enqueue(builder.id, false, this.delayMs);
      this.enqueue(task.id, false, this.delayMs);
    } catch (err) {
      console.error(`the report of task ${task.id} could not be started:`, err);
    }
  }

  /** Records that a report is on its way, with the line a notification can use straight away. */
  private pending(task: Task, force = false): Report {
    const existing = this.get(task.id);
    const fresh = existing && existing.taskEndedAt === task.endedAt && (existing.state === "ready" || existing.state === "partial");
    if (fresh && !force) return existing;
    const report: Report = {
      ...this.blank(task),
      ...(existing ? { createdAt: existing.createdAt, attempts: existing.attempts } : {}),
      state: "pending",
    };
    this.save(report);
    return report;
  }

  private blank(task: Task): Report {
    const now = Date.now();
    return {
      format: FORMAT, taskId: task.id, title: task.title, state: "pending", taskStatus: task.status, taskEndedAt: task.endedAt, createdAt: now, updatedAt: now, attempts: 0,
      headline: reportLine(task), agent: this.hub.getConfig().agents[task.agent]?.label ?? task.agent,
      model: task.settings?.model, effort: task.settings?.effort ?? task.settings?.reasoning_effort, prompt: cut(task.prompt, 20_000),
      startedAt: task.startedAt, durationMs: task.startedAt && task.endedAt ? task.endedAt - task.startedAt : undefined,
      tokens: task.usage?.totalTokens, cost: task.usage?.cost, turns: task.turns, toolCalls: task.toolCalls,
      files: [], totals: { files: 0, added: 0, removed: 0 }, commits: [], tests: [], images: [],
      parts: (Object.keys(PART_TITLES) as ReportPart["name"][]).map((name) => ({ name, title: PART_TITLES[name], state: "pending", files: [] })),
      dir: reportDir(task.id),
    };
  }

  private save(report: Report): void {
    report.updatedAt = Date.now();
    try {
      const dir = reportDir(report.taskId);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeJson(manifestPath(report.taskId), report, { pretty: true });
      this.cache.set(report.taskId, report);
    } catch (err) {
      console.error(`the report of task ${report.taskId} could not be saved:`, err);
    }
  }

  private enqueue(id: string, force: boolean, delay: number): void {
    clearTimeout(this.timers.get(id));
    this.timers.set(id, setTimeout(() => {
      this.timers.delete(id);
      const queued = this.queue.find((job) => job.id === id);
      if (queued) queued.force ||= force;
      else this.queue.push({ id, force });
      void this.next();
    }, delay));
  }

  private async next(): Promise<void> {
    if (this.running) return;
    const job = this.queue.shift();
    if (!job) return;
    this.running = job.id;
    try {
      await this.build(job.id, job.force);
    } catch (err) {
      console.error(`the report of task ${job.id} failed:`, err);
    } finally {
      this.running = undefined;
      void this.next();
    }
  }

  /** Reports a restart cut off are made again; recent tasks the restart itself cut off get one. */
  private resume(): void {
    let names: string[] = [];
    try {
      names = readdirSync(REPORTS_DIR);
    } catch {
      return;
    }
    for (const id of names) {
      const report = this.get(id);
      if (report && (report.state === "pending" || report.state === "building" || report.state === "waiting")) this.enqueue(id, false, 3000);
    }
    const now = Date.now();
    for (const task of this.hub.list()) {
      if (task.status !== "interrupted" || !task.endedAt || now - task.endedAt > CATCH_UP_MS || this.get(task.id)) continue;
      const full = this.hub.get(task.id);
      if (full) this.pending(full);
      this.enqueue(task.id, false, 3000);
    }
  }

  /** Removes the oldest reports beyond the number kept. */
  private prune(): void {
    try {
      const dirs = readdirSync(REPORTS_DIR).map((name) => {
        try {
          return { name, at: statSync(join(REPORTS_DIR, name)).mtimeMs };
        } catch {
          return { name, at: 0 };
        }
      }).sort((a, b) => b.at - a.at);
      for (const old of dirs.slice(KEEP_REPORTS)) rmSync(join(REPORTS_DIR, old.name), { recursive: true, force: true });
    } catch {
      // nothing to prune
    }
  }

  /** A task in memory, or one only on disk (older history). */
  private findTask(id: string): Task | undefined {
    if (!validId(id)) return undefined;
    const live = this.hub.get(id);
    if (live) return live;
    const stored = readJson<Task | null>(join(TASK_DIR, `${id}.json`), null, () => {});
    return stored && stored.id === id && Array.isArray(stored.log) ? { ...stored, changes: stored.changes ?? [], filesChanged: stored.filesChanged ?? [] } : undefined;
  }

  private async build(id: string, force: boolean): Promise<void> {
    const live = this.findTask(id);
    if (!live) return;
    // A copy taken now: the task may be continued while its report is made.
    const task = structuredClone(live) as Task;
    const looping = task.pipeline && LOOPING.has(task.pipeline.state);
    if (!FINISHED.has(task.status) || looping) {
      const existing = this.get(id);
      if (existing && existing.state !== "ready" && existing.state !== "partial") this.save({ ...existing, state: "waiting" });
      return;
    }
    const existing = this.get(id);
    if (!force && existing && existing.taskEndedAt === task.endedAt && (existing.state === "ready" || existing.state === "partial")) return;
    this.journal.flush(id);
    const report: Report = { ...this.blank(task), createdAt: existing?.createdAt ?? Date.now(), attempts: (existing?.attempts ?? 0) + 1, state: "building" };
    // Give up on one that failed again and again (a task whose files make something here crash).
    if (report.attempts > 4 && !force) {
      this.save({ ...report, state: "failed", error: "It could not be made after several tries. Ask for it again to retry." });
      return;
    }
    this.save(report);
    try {
      await within(REPORT_TIMEOUT_MS, "Making the report", this.make(task, report));
      const failed = report.parts.filter((part) => part.state === "failed");
      report.state = failed.length ? "partial" : "ready";
      if (failed.length) report.error = `${failed.map((part) => part.title).join(", ")} could not be made.`;
    } catch (err) {
      report.state = "failed";
      report.error = (err as Error).message;
      for (const part of report.parts) if (part.state === "pending") Object.assign(part, { state: "failed", note: "Not finished in time." });
    }
    this.save(report);
  }

  /** Runs one part, recording how it went. A part that throws is failed; the others go on. */
  private async part(report: Report, name: ReportPart["name"], work: (part: ReportPart) => Promise<void> | void): Promise<void> {
    const part = report.parts.find((p) => p.name === name)!;
    try {
      await work(part);
      if (part.state === "pending") part.state = "ok";
    } catch (err) {
      part.state = "failed";
      part.note = (err as Error).message;
    }
    this.save(report);
  }

  private write(report: Report, part: ReportPart, name: string, text: string): void {
    const path = join(reportDir(report.taskId), name);
    writeText(path, text);
    part.files = [...part.files.filter((file) => file.name !== name), { name, type: typeOf(name), size: Buffer.byteLength(text) }];
  }

  private async make(task: Task, report: Report): Promise<void> {
    const dir = reportDir(task.id);
    const profile = this.hub.profile(task.projectRoot ?? task.worktree?.repo ?? task.cwd);
    let diff = "";
    let checkText = "";
    const activity = this.journal.read(task.id);
    const lines = timeline(task, activity);

    await this.part(report, "changes", async (part) => {
      const copy = task.worktree;
      if (copy && copy.state === "active" && !copy.pending && existsSync(copy.path)) {
        diff = await within(GIT_TIMEOUT_MS * 2, "Reading the isolated copy's diff", worktreeDiff(copy));
        const log = await git(copy.path, ["log", "--format=%h%x09%s", "--max-count=40", `${copy.base}..HEAD`]);
        report.commits = log.out.split("\n").filter(Boolean).map((line) => {
          const [sha = "", ...subject] = line.split("\t");
          return { sha, subject: subject.join("\t") };
        }).filter((commit) => !commit.subject.startsWith("Switchyard: "));
      } else {
        const base = copy?.path && task.cwd.toLowerCase().startsWith(copy.path.toLowerCase()) ? copy.path : task.cwd;
        diff = task.changes.map((change) => {
          const name = relative(base, change.path).replace(/\\/g, "/") || change.path;
          if (change.truncated) return `diff --git a/${name} b/${name}\n(too large to keep)\n`;
          return unifiedDiff(name.startsWith("..") ? change.path : name, change.oldText, change.newText).text;
        }).join("");
        if (!task.changes.length && copy?.files?.length) part.note = `The isolated copy was ${copy.state}; ${plural(copy.files.length, "file")} changed (${copy.summary ?? ""}), but its diff is no longer available.`;
        // Commits made in the project while it worked, if it is a repository.
        if (task.startedAt && task.endedAt && !copy) {
          const log = await git(task.cwd, ["log", "--format=%h%x09%at%x09%s", "--max-count=20", `--since=${new Date(task.startedAt - 1000).toISOString()}`]);
          report.commits = log.out.split("\n").filter(Boolean).map((line) => {
            const [sha = "", at = "0", ...subject] = line.split("\t");
            return { sha, at: Number(at) * 1000, subject: subject.join("\t") };
          }).filter((c) => c.at <= task.endedAt! + 60_000 && !c.subject.startsWith("Switchyard: ")).map(({ sha, subject }) => ({ sha, subject }));
        }
      }
      if (task.committed && !report.commits.some((c) => task.committed!.sha.startsWith(c.sha) || c.sha.startsWith(task.committed!.sha))) report.commits.push({ sha: task.committed.sha, subject: `Committed from Switchyard on ${task.committed.branch}` });
      report.files = filesInDiff(diff);
      if (!report.files.length && copy?.files?.length) report.files = copy.files.map((path) => ({ path, added: 0, removed: 0, change: "modified" as const }));
      report.totals = { files: report.files.length, added: report.files.reduce((n, f) => n + f.added, 0), removed: report.files.reduce((n, f) => n + f.removed, 0) };
      if (diff.length > MAX_DIFF_CHARS) {
        diff = cut(diff, MAX_DIFF_CHARS);
        part.note = "The diff was cut short; it is very large.";
      }
      if (diff) this.write(report, part, "changes.diff", diff);
      else if (!part.note) {
        part.state = "skipped";
        part.note = "No file changes were recorded.";
      }
    });

    await this.part(report, "checks", (part) => {
      report.tests = testsFrom(activity.length ? activity : lines);
      const check = task.check && task.check.status !== "running" ? task.check : undefined;
      if (check) {
        report.check = { command: check.command, status: check.status, exitCode: check.exitCode, durationMs: check.durationMs };
        checkText = `$ ${check.command}\n${check.status}${check.exitCode !== undefined ? ` (exit code ${check.exitCode})` : ""}${check.durationMs ? ` after ${minutes(check.durationMs)}` : ""}\n\n${check.output ?? ""}`;
        this.write(report, part, "check.txt", checkText);
      }
      if (report.tests.length) this.write(report, part, "tests.json", JSON.stringify(report.tests, null, 2));
      if (!check && !report.tests.length) {
        part.state = "skipped";
        part.note = profile?.check ? "The check did not run for this turn." : "The project has no check command, and no test runs were seen.";
      }
    });

    await this.part(report, "pictures", async (part) => {
      const folder = join(dir, "pictures");
      rmSync(folder, { recursive: true, force: true });
      mkdirSync(folder, { recursive: true });
      let total = 0;
      const skipped: string[] = [];
      const keep = (source: string, file: string, caption: string, kind: ReportImage["source"]) => {
        if (!existsSync(source)) return;
        const size = statSync(source).size;
        if (!size || size > MAX_IMAGE_BYTES || total + size > MAX_IMAGES_BYTES) return void skipped.push(caption);
        copyFileSync(source, join(folder, file));
        total += size;
        report.images.push({ name: `pictures/${file}`, caption, source: kind, size });
      };
      if (task.shots?.before) keep(shotPath(task.id, "before"), "before.png", "Before the task", "before");
      if (task.shots?.after) keep(shotPath(task.id, "after"), "after.png", "After the task", "after");
      // The preview is photographed for the report when nobody did, as long as the page still shows this task's work.
      const fresh = task.endedAt && Date.now() - task.endedAt < FRESH_MS;
      const changed = task.filesChanged.length > 0 || (task.worktree?.files?.length ?? 0) > 0;
      if (profile?.preview && !task.shots?.after && !task.reviewOf && task.status === "done" && changed && fresh && canCapturePages()) {
        const where = [task.cwd, task.worktree?.repo, task.projectRoot].find((folder) => folder && existsSync(folder)) ?? tmpdir();
        const out = join(folder, "after-auto.png");
        if (await capturePage(previewTarget(profile.preview, where), out).catch(() => false)) {
          const size = statSync(out).size;
          total += size;
          report.images.push({ name: "pictures/after-auto.png", caption: "The preview page when it finished", source: "auto", size });
        } else part.note = "The preview page could not be photographed.";
      }
      for (const image of task.images ?? []) {
        const file = image.file.replace(/[^\w.-]/g, "");
        if (file) keep(join(imageDir(task.id), image.file), file, image.caption || image.file, image.source);
      }
      part.files = report.images.map((image) => ({ name: image.name, type: typeOf(image.name), size: image.size }));
      if (skipped.length) part.note = `${plural(skipped.length, "picture")} left out for size: ${skipped.join(", ")}.`;
      if (!report.images.length) rmSync(folder, { recursive: true, force: true });
      if (!report.images.length && part.state === "pending") {
        part.state = "skipped";
        part.note ??= profile?.preview ? "No pictures were taken." : "No pictures were taken, and the project has no preview page set.";
      }
    });

    await this.part(report, "log", (part) => {
      const header = { t: task.createdAt, ev: "task", id: task.id, title: task.title, prompt: task.prompt, agent: task.agent, model: report.model, effort: report.effort, kind: task.kind, cwd: task.cwd, manager: task.manager, routeReason: task.routeReason, options: task.options, settings: task.settings };
      const end = { t: task.endedAt ?? Date.now(), ev: "end", status: task.status, error: task.error, stopReason: task.stopReason, turns: task.turns, toolCalls: task.toolCalls, usage: task.usage, durationMs: report.durationMs, filesChanged: task.filesChanged };
      this.write(report, part, "log.jsonl", [header, ...lines, end].map((line) => JSON.stringify(line)).join("\n") + "\n");
      this.write(report, part, "log.md", logMarkdown(task, report, lines));
    });

    await this.part(report, "summary", async (part) => {
      const label = report.agent;
      const plain = plainSummary(task, report, label, profile?.preview ? previewTarget(profile.preview, task.worktree?.repo ?? task.cwd) : undefined);
      let written: ReturnType<typeof parseSummary> | undefined;
      let by = this.summaryAgent() ? "Switchyard, from the facts" : "Switchyard, from the facts (no helper agent was available)";
      // A task that changed nothing and wrote its own answer needs no second opinion; that saves a helper's quota.
      const worthAsking = report.totals.files > 0 || task.status !== "done";
      if (worthAsking) {
        try {
          const answer = await within(SUMMARY_TIMEOUT_MS, "Writing the summary", this.summarize(summaryPrompt(task, report, diff), task));
          const parsed = parseSummary(answer);
          if (parsed.summary || parsed.headline) {
            written = parsed;
            by = this.summaryAgent() ? `${this.hub.getConfig().agents[this.summaryAgent()!]?.label ?? this.summaryAgent()} (helper agent)` : "the helper agent";
          } else if (answer.trim()) part.note = "The helper agent's answer was too short to use; this summary is made from the facts.";
        } catch (err) {
          part.note = `The helper agent did not write it (${(err as Error).message}); this summary is made from the facts.`;
        }
      } else by = "Switchyard (nothing changed, so no helper agent was asked)";
      report.headline = written?.headline || reportLine(task);
      report.summary = { text: written?.summary || plain.text, tryIt: written?.tryIt.length ? written.tryIt : plain.tryIt, by };
      this.write(report, part, "summary.md", summaryMarkdown(report));
    });

    await this.part(report, "export", (part) => {
      this.write(report, part, "report.html", reportHtml(report, dir, diff, checkText, lines));
    });
  }

  // ---- the helper agent ----

  /** Claude when it can take it (Codex's quota usually runs short first), else the configured helper, else nobody. */
  private summaryAgent(): string | undefined {
    const usable = this.hub.agents().filter((agent) => agent.available && (!agent.limit || agent.limit.used < 0.95));
    const helper = this.hub.getConfig().utility_agent;
    return usable.find((agent) => agent.id === "claude")?.id ?? usable.find((agent) => agent.id === helper)?.id;
  }

  private async askAgent(prompt: string, task: Task): Promise<string> {
    const agent = this.summaryAgent();
    if (!agent) return "";
    const where = [task.projectRoot, task.worktree?.repo, task.cwd].find((folder) => folder && existsSync(folder)) ?? tmpdir();
    return this.hub.oneShot(agent, where, prompt, { timeoutMs: SUMMARY_TIMEOUT_MS - 5000 });
  }
}
