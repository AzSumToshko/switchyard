// The report a finished task leaves behind: what changed and why, the diffs, the check and the
// tests the agent ran, pictures of the result, and the full record of what it did. Each report is
// a folder of plain files (~/.switchyard/reports/<task id>/) described by report.json, so it can be
// read without Switchyard, sent to someone as one HTML file, and survives the task being cleared.
//
// A report is made in the background after the task settles, one at a time. It never fails or
// holds up the task: every part has its own time limit and size cap, and a part that goes wrong is
// recorded as failed in report.json rather than left out. A report still being made when the
// service stops is made again on the next start.
import { appendFileSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { extname, join, relative } from "node:path";
import { TASK_DIR, HOME } from "./config";
import type { Hub } from "./hub";
import { canCapturePages, capturePage, imageDir, inside, previewTarget, shotPath, IMAGE_TYPES } from "./shots";
import { actionLine, type Action } from "./actionlog"; // policy
import { readJson, writeJson, writeText } from "./store";
import type { Task } from "./types";
import { guardedEnv } from "./gitguard";
import { worktreeDiff } from "./worktree";
import { causeFrom, commandKind, commandsFrom, deployFacts, detectKind, extractLinks, hunkLocations, keptChange, locationText, notableCommands, openFrom, redact, redactCut, secretFile, WORK_KINDS, type CommandRun, type DeployFacts, type NotableCommand, type ReportLink, type ReportLocation, type WorkKind } from "./reportkit";
import { autoShots, type ShotTools } from "./reportshots";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "./files";

export const REPORTS_DIR = join(HOME, "reports");
const FORMAT = 1;
/** Waited after a task settles, so a review loop has decided whether it goes on before the report is made. */
const SETTLE_DELAY_MS = 1500;
/** The longest a whole report may take; a part still running then is recorded as failed. */
const REPORT_TIMEOUT_MS = 5 * 60_000;
const SUMMARY_TIMEOUT_MS = 100_000;
const GIT_TIMEOUT_MS = 30_000;
/** Below what redact() reads at once (2 MB), so the few kilobytes past the cut are read too (redactCut). */
const MAX_DIFF_CHARS = 1_990_000;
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
  name: "summary" | "changes" | "checks" | "facts" | "pictures" | "log" | "export";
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
  /** Set for a report of a session started outside Switchyard (a Claude Code or Codex turn), not a task. */
  origin?: ReportOrigin;
  /** The kind of work, and why it was taken for that. */
  work?: { kind: WorkKind; why: string; visible: boolean };
  /** What the agent itself wrote when it finished, in full. */
  finalMessage?: string;
  /** Deployed sites, releases, pull requests and dev servers the work left, the live ones first. */
  links?: ReportLink[];
  /** The exact lines each file changed. */
  locations?: ReportLocation[];
  /** For a fix: what caused the bug, as the agent found it. */
  cause?: string;
  /** Anything left unfinished, risky or worth a second look. */
  open?: string[];
  /** policy: what the task did on the computer with Switchyard's tools, and what it was refused (src/actionlog.ts). */
  actions?: { at: number; what: string; ok: boolean; note?: string }[];
  /** For a deploy or release: what went where, and how to see it is live. */
  deploy?: DeployFacts;
  /** The commands that shipped, pushed or served something. */
  commands?: NotableCommand[];
  /** Work the task handed to helpers (its sub-tasks, or a session's sub-agents), each in a line. */
  helpers?: ReportHelper[];
  /** How the screenshots Switchyard takes itself went: taken, or why not. */
  shots?: { state: "taken" | "none"; note: string; url?: string };
}

/** Where a report of an outside session comes from. */
export interface ReportOrigin {
  kind: "session";
  provider: string;
  sessionId: string;
  /** The live agent's id ("claude:<session>"), as the map knows it. */
  liveId: string;
  project: string;
  cwd: string;
  source?: string;
}

export interface ReportHelper {
  id?: string;
  title: string;
  status: string;
  agent?: string;
  headline: string;
  files: number;
}

/** What the app lists about a report of an outside session. */
export interface SessionReportBrief {
  id: string;
  liveId: string;
  sessionId: string;
  provider: string;
  title: string;
  headline: string;
  state: Report["state"];
  kind?: WorkKind;
  at: number;
  project: string;
  links: ReportLink[];
  pictures: number;
  files: number;
}

/** What the task lists carry about a report. */
export interface ReportBrief {
  state: Report["state"];
  headline: string;
}

const PART_TITLES: Record<ReportPart["name"], string> = {
  summary: "Summary", changes: "Changes", checks: "Checks and tests", facts: "Links and facts", pictures: "Pictures", log: "Activity log", export: "Single-file report",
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

/**
 * The fields of report.json that carry text from elsewhere as it came: an error's message, a
 * part's note, commit subjects, the check's command, the helpers' lines, what is left open. The
 * report's own files are redacted as they are written (Reports.write); these are kept in
 * report.json and shown and sent to phones as they are, so they are redacted where they are kept.
 * Redacting twice changes nothing, so a report saved again and again is not worn down.
 */
function cleanFields(report: Report): void {
  const clean = (text: string | undefined) => (text ? redact(text) : text);
  report.error = clean(report.error);
  report.title = redact(report.title);
  report.headline = redact(report.headline);
  for (const part of report.parts ?? []) part.note = clean(part.note);
  for (const commit of report.commits ?? []) commit.subject = redact(commit.subject);
  if (report.check) report.check.command = redact(report.check.command);
  for (const helper of report.helpers ?? []) Object.assign(helper, { title: redact(helper.title), headline: redact(helper.headline) });
  if (report.open) report.open = report.open.map((item) => redact(item));
  report.cause = clean(report.cause);
  if (report.summary) report.summary = { ...report.summary, text: redact(report.summary.text), tryIt: (report.summary.tryIt ?? []).map((step) => redact(step)) };
  for (const test of report.tests ?? []) test.command = redact(test.command);
}

/** Runs `work`, giving up after `ms`. The work itself is not stopped; its result is simply not waited for. */
function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} took longer than ${Math.round(ms / 1000)} seconds`)), ms)))]).finally(() => clearTimeout(timer));
}

async function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  if (!existsSync(cwd)) return { ok: false, out: "" };
  try {
    // Never a prompt nobody would answer. Git is stopped after GIT_TIMEOUT_MS, and the answer is not
    // waited for much longer either: a program git started may keep its output open after it is gone.
    // Nor a program the repository's own config names (src/gitguard.ts).
    const env = await guardedEnv(cwd, args, { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" });
    const child = Bun.spawn(["git", ...args], { cwd, env, stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true, timeout: GIT_TIMEOUT_MS });
    const [out, code] = await within(GIT_TIMEOUT_MS + 5000, `git ${args[0]}`, Promise.all([new Response(child.stdout).text(), child.exited]));
    return { ok: code === 0 && !child.signalCode, out };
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

/**
 * A diff as a report keeps it: redacted, and cut at MAX_DIFF_CHARS (`cut` says so). Its files and
 * their lines are counted from the diff as it came, their names redacted: redact() reads only so
 * much of a text, so counted from what it gives back, the files past that would be missed.
 */
export function keptDiff(diff: string): { text: string; files: ReportFile[]; cut: boolean } {
  const files = filesInDiff(diff).map((file) => ({ ...file, path: redact(file.path) }));
  // Redacted with a little past the cut read, so a secret the cut splits is still known for one.
  const text = diff.length > MAX_DIFF_CHARS ? redactCut(diff, MAX_DIFF_CHARS, cut) : redact(diff);
  if (diff.length > MAX_DIFF_CHARS) return { text, files, cut: true };
  // Hiding can make a text a little longer.
  return text.length > MAX_DIFF_CHARS ? { text: cut(text, MAX_DIFF_CHARS), files, cut: true } : { text, files, cut: false };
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
      buffer.lines.push(JSON.stringify({ t: at, ev: "tool", id: update.toolCallId, title: redact(update.title), kind: update.kind, status: update.status, input: redactCut(asText(commandOf(update.rawInput, "") || update.rawInput), MAX_TOOL_IO, cut) || undefined } satisfies Activity));
      if (update.status === "completed" || update.status === "failed") this.end(buffer, update, at);
    } else if (kind === "tool_call_update") {
      if (update.status === "completed" || update.status === "failed") this.end(buffer, update, at);
      else if (update.rawInput !== undefined && !calls.get(update.toolCallId)?.title) {
        // Some agents send what a tool is given only after the call was announced.
        buffer.lines.push(JSON.stringify({ t: at, ev: "tool", id: update.toolCallId, title: redact(update.title), kind: update.kind, status: update.status ?? "in_progress", input: redactCut(asText(commandOf(update.rawInput, "") || update.rawInput), MAX_TOOL_IO, cut) || undefined } satisfies Activity));
        calls.set(update.toolCallId, { t: calls.get(update.toolCallId)?.t ?? at, title: update.title ?? "tool" });
      }
    } else if (kind === "plan") {
      buffer.lines.push(JSON.stringify({ t: at, ev: "plan", text: redact((update.entries ?? []).map((e: any) => `[${e.status}] ${e.content}`).join("\n")) } satisfies Activity));
    } else return;
    this.soon(task.id, buffer);
  }

  private end(buffer: { lines: string[] }, update: any, at: number): void {
    const { text, exitCode } = outputOf(update);
    buffer.lines.push(JSON.stringify({ t: at, ev: "tool_end", id: update.toolCallId, status: update.status, title: redact(update.title), output: redactCut(text, MAX_TOOL_IO, cut) || undefined, exitCode } satisfies Activity));
  }

  private closeText(buffer: { lines: string[]; text?: Activity }): void {
    // Secrets are taken out before anything is written: this record is kept in the report's folder.
    if (buffer.text?.text) buffer.lines.push(JSON.stringify({ ...buffer.text, text: redact(buffer.text.text) }));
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
  // Notifications and phones show this line: what it quotes (an error, the agent's words, the title) loses its secrets.
  if (task.status === "failed" || task.status === "interrupted") return oneLine(`Failed: ${redact(task.error) || firstSentence(redact(task.output)) || "it stopped before it finished."}`, 160);
  const facts = [
    task.filesChanged.length || task.worktree?.files?.length ? plural(task.worktree?.files?.length ?? task.filesChanged.length, "file") + " changed" : "",
    task.check && task.check.status !== "running" ? `check ${task.check.status}` : "",
    task.images?.length ? plural(task.images.length, "picture") : "",
  ].filter(Boolean);
  const said = firstSentence(redact(task.output)) || (task.status === "cancelled" ? "Stopped." : "");
  return oneLine([said, facts.join(", ")].filter(Boolean).join(" · ") || redact(task.title), 160);
}

/** What the helper agent wrote, taken apart. */
export interface WrittenSummary {
  headline: string;
  summary: string;
  tryIt: string[];
  kind?: WorkKind;
  cause?: string;
  open?: string[];
}

const LABELS = /^\W*(HEADLINE|KIND|SUMMARY|CAUSE|TRY|OPEN)\W*:\s*(.*)$/i;
const steps = (block: string) => block.split("\n").map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim()).filter(Boolean);
const nothing = (text: string) => /^(?:none|nothing|n\/a|-|unknown|not applicable|no)\.?$/i.test(text.trim());

/** Whatever the helper agent was told to write, taken apart. Missing pieces are left out. */
export function parseSummary(text: string): WrittenSummary {
  const clean = text.replace(/^```\w*\n?|\n?```$/g, "").trim();
  const blocks: Record<string, string[]> = {};
  let label = "";
  for (const line of clean.split("\n")) {
    const found = line.match(LABELS);
    if (found) {
      label = found[1]!.toUpperCase();
      blocks[label] = found[2] ? [found[2]] : [];
    } else if (label) blocks[label]!.push(line);
  }
  const block = (name: string) => (blocks[name] ?? []).join("\n").trim();
  const headline = block("HEADLINE").split("\n")[0]!.replace(/\*\*/g, "").trim();
  const summary = block("SUMMARY");
  const tryIt = steps(block("TRY")).slice(0, 6);
  // Not in the form asked for: used only when it says enough to stand as a summary.
  if (!headline && !summary) return clean.length >= 60 && !Object.keys(blocks).length ? { headline: firstSentence(clean), summary: clean, tryIt } : { headline: "", summary: "", tryIt: [] };
  const out: WrittenSummary = { headline: oneLine(headline, 140), summary, tryIt };
  const kind = block("KIND").toLowerCase().replace(/[^a-z]/g, "").replace(/^bug$|^fix$/, "bugfix") as WorkKind;
  if (WORK_KINDS.includes(kind)) out.kind = kind;
  const cause = block("CAUSE");
  if (cause && !nothing(cause)) out.cause = oneLine(cause, 600);
  const open = steps(block("OPEN")).filter((line) => !nothing(line)).slice(0, 6);
  if (blocks.OPEN) out.open = open;
  return out;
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
  const shipped = (report.commands ?? []).filter((c) => c.kind === "deploy" || c.kind === "release");
  if (shipped.length) sentences.push(`It ran ${plural(shipped.length, "deploy or release command")}${shipped.some((c) => c.outcome === "failed") ? ", not all of which succeeded" : ""}.`);
  if (report.deploy?.where.length) sentences.push(`The work went to ${report.deploy.where.join(", ")}${report.deploy.version ? ` as version ${report.deploy.version}` : ""}.`);
  if (task.worktree?.state === "active" && !task.worktree.pending) sentences.push("The work waits in an isolated copy until it is applied.");
  const own = task.output.trim();
  // The agent's own words are shown in full beside the summary; here they would only repeat.
  const text = `${sentences.join(" ")}${own && !report.finalMessage ? `\n\nIn its own words:\n${cut(own, 1200)}` : ""}`;
  const tryIt: string[] = [];
  const kind = report.work?.kind;
  const live = (report.links ?? []).find((link) => link.kind === "live");
  const local = (report.links ?? []).find((link) => link.kind === "preview");
  if (kind === "deploy") tryIt.push(...(report.deploy?.check ?? []).slice(0, 3));
  else if (live) tryIt.push(`Open ${live.url} and look at the change.`);
  if (preview) tryIt.push(`Open the preview page: ${preview}`);
  else if (local && kind !== "deploy") tryIt.push(`Open ${local.url} while its server runs.`);
  if (kind === "bugfix") {
    tryIt.push(`Do again what went wrong before (${oneLine(task.prompt, 120)}) and check it no longer does.`);
    const places = locationText(report.locations ?? []).slice(0, 2);
    if (places.length) tryIt.push(`Read the changed lines: ${places.join("; ")}.`);
  }
  if (task.worktree?.state === "active" && !task.worktree.pending) tryIt.push("Read the changes, then press Apply to bring them into the project.");
  if (report.check) tryIt.push(`Run the check: ${report.check.command}`);
  const test = report.tests.find((t) => !report.check || t.command !== report.check.command);
  if (test) tryIt.push(`Run the tests again: ${test.command}`);
  if (report.files[0] && kind !== "bugfix") tryIt.push(`Start reading at ${report.files[0].path}.`);
  return { text, tryIt: [...new Set(tryIt)].slice(0, 5) };
}

/** The question for the helper agent. Everything it needs is in it; it is told not to use tools. */
function summaryPrompt(task: Task, report: Report, diff: string): string {
  // Every quoted line starts with "| ", so nothing quoted can read as an instruction line of its own.
  const quote = (text: string, max: number) => cut(redact(text), max).split("\n").map((line) => `| ${line}`).join("\n");
  const tests = report.tests.map((t) => `- ${t.command}: ${t.outcome}`).join("\n");
  const files = report.files.slice(0, 60).map((f) => `- ${f.path} (${f.change}, +${f.added} −${f.removed})`).join("\n");
  const links = (report.links ?? []).map((link) => `- ${link.kind}: ${link.url}`).join("\n");
  const commands = (report.commands ?? []).map((c) => `- ${c.kind}, ${c.outcome}: ${oneLine(c.command, 200)}`).join("\n");
  const places = locationText(report.locations ?? []).slice(0, 30).map((line) => `- ${line}`).join("\n");
  const helpers = redact((report.helpers ?? []).map((h) => `- ${h.title} (${h.status}): ${h.headline}`).join("\n"));
  return [
    `You are writing the report a developer reads when a coding agent has finished ${report.origin ? "a turn of work" : "a task"}. They will trust it without reading the code, so it must say plainly what was done, what to check and anything left open or risky. Do not use any tools and do not read any files: everything you need is below.`,
    "Reply in exactly this form, in plain text:\n" +
      "HEADLINE: one sentence of at most 100 characters saying what changed (or why it failed), in the past tense\n" +
      "KIND: one word: feature, bugfix, deploy, refactor, docs or other\n" +
      "SUMMARY:\ntwo to six short sentences: what was done and how it fits together; for a deploy, what went where and which version\n" +
      "CAUSE: for a bug fix, one or two sentences on what caused the bug, as the agent found it; otherwise none\n" +
      "TRY:\n- two to five concrete steps a person can take to see or check the change: what to open, click or run, and what they should see\n" +
      "OPEN:\n- anything left unfinished, risky or worth a second look, one per line; none when nothing",
    `Switchyard takes this for ${report.work?.kind ?? "other"} work${report.work?.why ? ` (${report.work.why})` : ""}.`,
    `What was asked (it ended as: ${task.status}${task.error ? `, error: ${oneLine(redact(task.error), 400)}` : ""}):\n${quote(task.prompt, 3000)}`,
    `The agent's own report:\n${quote(task.output || "(it wrote none)", 5000)}`,
    report.check ? `The project's check: ${report.check.command} ${report.check.status}.` : "",
    tests ? `Test and check commands the agent ran:\n${tests}` : "",
    commands ? `Deploy, release and push commands it ran:\n${commands}` : "",
    links ? `Links found in its output:\n${links}` : "",
    report.deploy && (report.deploy.where.length || report.deploy.tags.length) ? `Deployed to: ${report.deploy.where.join(", ") || "unknown"}${report.deploy.version ? `; version ${report.deploy.version}` : ""}${report.deploy.tags.length ? `; tags ${report.deploy.tags.join(", ")}` : ""}.` : "",
    helpers ? `Helpers it used:\n${helpers}` : "",
    files ? `Files changed:\n${files}` : "No file changes were recorded.",
    places ? `Lines changed:\n${places}` : "",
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
  const out = [`# Activity log: ${redact(task.title)}`, "", `- Task: ${task.id}`, `- Agent: ${report.agent}${report.model ? ` (${report.model}${report.effort ? `, ${report.effort} effort` : ""})` : ""}`,
    `- Status: ${task.status}${task.error ? ` (${redact(task.error)})` : ""}`, `- Started: ${task.startedAt ? new Date(task.startedAt).toISOString() : "never"}`, `- Ended: ${task.endedAt ? new Date(task.endedAt).toISOString() : "-"}`,
    report.tokens ? `- Tokens: ${report.tokens.toLocaleString("en")}` : "", report.cost ? `- Cost (agent's estimate): $${report.cost.toFixed(3)}` : "", "", "## Prompt", "", fence(task.prompt), "", "## Timeline", ""].filter((line) => line !== undefined);
  for (const entry of lines) {
    const at = `\`${clock(entry.t)}\``;
    if (entry.ev === "tool") {
      const took = entry.durationMs !== undefined ? ` in ${(entry.durationMs / 1000).toFixed(1)} s` : "";
      out.push(`- ${at} **${redact(entry.title) ?? "tool"}** (${entry.status ?? "?"}${took}${entry.exitCode !== undefined ? `, exit ${entry.exitCode}` : ""})`);
      if (entry.input) out.push("", "  Input:", "", fence(cut(entry.input, 1500)).replace(/^/gm, "  "), "");
      if (entry.output) out.push("", "  Output:", "", fence(cut(entry.output, 1500)).replace(/^/gm, "  "), "");
    } else if (entry.ev === "message") out.push(`- ${at} Agent:`, "", cut(entry.text, MAX_LOG_TEXT)!.replace(/^/gm, "  > "), "");
    else if (entry.ev === "thought") out.push(`- ${at} Thinking: ${oneLine(entry.text ?? "", 400)}`);
    else if (entry.ev === "plan") out.push(`- ${at} Plan:`, "", (entry.text ?? "").replace(/^/gm, "  "), "");
    else out.push(`- ${at} ${entry.kind === "user" ? "**You / manager:**" : entry.status === "error" ? "**Error:**" : ""} ${cut(entry.text, 2000)}`);
  }
  return `${out.join("\n")}\n`;
}

const KIND_WORDS: Record<WorkKind, string> = { feature: "Feature", bugfix: "Bug fix", deploy: "Deploy", refactor: "Refactor", docs: "Documentation", other: "Other work" };
const LINK_WORDS: Record<ReportLink["kind"], string> = { live: "Live", release: "Release", pr: "Pull request", preview: "Local", other: "Link", commit: "Commit" };

function summaryMarkdown(report: Report): string {
  const out = [`# ${report.title}`, "", `**${report.headline}**`, ""];
  if (report.work) out.push(`_${KIND_WORDS[report.work.kind]}_`, "");
  if (report.links?.length) out.push("## Links", "", ...report.links.map((link) => `- ${LINK_WORDS[link.kind]}: [${link.label}](${link.url})`), "");
  out.push(report.summary?.text ?? "", "");
  if (report.cause) out.push("## Cause", "", report.cause, "");
  if (report.locations?.length) out.push("## Where it changed", "", ...locationText(report.locations).map((line) => `- ${line}`), "");
  if (report.deploy && (report.deploy.where.length || report.deploy.tags.length)) {
    out.push("## Where it runs", "");
    if (report.deploy.version) out.push(`- Version: ${report.deploy.version}`);
    if (report.deploy.tags.length) out.push(`- Tags: ${report.deploy.tags.join(", ")}`);
    if (report.deploy.where.length) out.push(`- Where: ${report.deploy.where.join(", ")}`);
    out.push(...report.deploy.check.map((step) => `- Check: ${step}`), "");
  }
  if (report.summary?.tryIt.length) out.push("## What to test", "", ...report.summary.tryIt.map((step) => `- ${step}`), "");
  if (report.open?.length) out.push("## Left open", "", ...report.open.map((item) => `- ${item}`), "");
  if (report.finalMessage) out.push("## The agent's own summary", "", report.finalMessage, "");
  out.push("## Facts", "", `- Agent: ${report.agent}${report.model ? ` (${report.model})` : ""}`, `- Ended as: ${report.taskStatus}`);
  if (report.durationMs) out.push(`- Took: ${minutes(report.durationMs)}`);
  if (report.tokens) out.push(`- Tokens: ${report.tokens.toLocaleString("en")}`);
  out.push(`- Files: ${report.totals.files} (+${report.totals.added} −${report.totals.removed})`);
  if (report.helpers?.length) out.push("", "## Helpers", "", ...report.helpers.map((h) => `- ${h.title} (${h.status}): ${h.headline}`));
  if (report.files.length) out.push("", "## Files", "", ...report.files.map((f) => `- ${f.path} (${f.change}, +${f.added} −${f.removed})`));
  if (report.check) out.push("", "## Check", "", `- ${report.check.command}: ${report.check.status}`);
  if (report.tests.length) out.push("", "## Tests the agent ran", "", ...report.tests.map((t) => `- ${t.command}: ${t.outcome}`));
  if (report.commands?.length) out.push("", "## Deploy, release and push commands", "", ...report.commands.map((c) => `- ${c.command}: ${c.outcome}`));
  if (report.commits.length) out.push("", "## Commits", "", ...report.commits.map((c) => `- ${c.sha} ${c.subject}`));
  if (report.images.length) out.push("", "## Pictures", "", ...report.images.map((i) => `- ${i.name}: ${i.caption}`));
  else if (report.shots?.note) out.push("", "## Pictures", "", report.shots.note);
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
  // Only web addresses are made into links; the file cannot run anything.
  const links = (report.links ?? []).filter((link) => /^https?:/i.test(link.url)).map((link) => `<li><span class="kind ${link.kind}">${e(LINK_WORDS[link.kind])}</span> <a href="${e(link.url)}" rel="noreferrer noopener">${e(link.label)}</a> <span class="meta">${e(link.url)}</span></li>`).join("");
  const d = report.deploy;
  const deploy = d && (d.where.length || d.tags.length || d.check.length) ? `<h2>Where it runs</h2><section><dl>${[["Version", d.version ?? ""], ["Tags", d.tags.join(", ")], ["Where", d.where.join(", ")]].filter(([, v]) => v).map(([k, v]) => `<dt>${e(k!)}</dt><dd>${e(v!)}</dd>`).join("")}</dl>${d.check.length ? `<p><b>How to check it is live</b></p><ul>${d.check.map((step) => `<li>${e(step)}</li>`).join("")}</ul>` : ""}</section>` : "";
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
.kind { display: inline-block; font-size: 11px; line-height: 16px; padding: 0 6px; border-radius: 4px; background: #ececee; color: #4f4f59; font-weight: 600; vertical-align: 2px; }
.kind.live { background: #dff3e6; color: #177a41; } .kind.release, .kind.pr { background: #e4ecfb; color: #2a54b5; }
.links { list-style: none; padding: 0; margin: 12px 0; } .links li { margin: 4px 0; } a { color: #2a54b5; }
.own { white-space: pre-wrap; word-break: break-word; } .open li { color: #8a5a00; }
</style></head><body><main>
<h1>${e(report.title)}</h1>
<div class="meta">Switchyard report · task ${e(report.taskId)} · ${report.taskEndedAt ? e(new Date(report.taskEndedAt).toLocaleString("en-GB")) : ""}</div>
<div class="headline">${report.work ? `<span class="kind">${e(KIND_WORDS[report.work.kind])}</span> ` : ""}${e(report.headline)}</div>
${links ? `<ul class="links">${links}</ul>` : ""}
${pictures ? `<div class="pictures">${pictures}</div>` : report.shots?.note ? `<p class="meta">${e(report.shots.note)}</p>` : ""}
<div class="summary">${e(report.summary?.text ?? "")}</div>
${report.cause ? `<h2>Cause</h2><p>${e(report.cause)}</p>` : ""}
${report.locations?.length ? `<h2>Where it changed</h2><ul>${locationText(report.locations).map((line) => `<li><code>${e(line)}</code></li>`).join("")}</ul>` : ""}
${deploy}
${report.summary?.tryIt.length ? `<h2>What to test</h2><ol>${report.summary.tryIt.map((step) => `<li>${e(step)}</li>`).join("")}</ol>` : ""}
${report.open?.length ? `<h2>Left open</h2><ul class="open">${report.open.map((item) => `<li>${e(item)}</li>`).join("")}</ul>` : ""}
${report.finalMessage ? `<h2>The agent's own summary</h2><section class="own">${e(report.finalMessage)}</section>` : ""}
<section><dl>${facts}</dl></section>
${report.helpers?.length ? `<h2>Helpers</h2><section><ul>${report.helpers.map((h) => `<li><b>${e(h.title)}</b> <span class="meta">${e(h.status)}</span><br>${e(h.headline)}</li>`).join("")}</ul></section>` : ""}
${report.commands?.length ? `<h2>Deploy, release and push commands</h2><section><ul class="tests">${report.commands.map((c) => `<li class="${c.outcome}"><code>${e(c.command)}</code>: ${c.outcome}</li>`).join("")}</ul></section>` : ""}
${report.actions?.length ? `<h2>Computer actions</h2><section><ul class="tests">${report.actions.map((a) => `<li class="${a.ok ? "" : "failed"}"><time>${clock(a.at)}</time><code>${e(a.what)}</code>${a.note ? ` <span class="meta">${e(a.note)}</span>` : ""}</li>`).join("")}</ul></section>` : ""}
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
  /** What the screenshots Switchyard takes itself are taken with; false for none. Set later by the daemon. */
  shots?: ShotTools | false;
}

/** A turn of a session started elsewhere, as kept with its report so it can be made again. */
interface TurnFile {
  task: Task;
  origin: ReportOrigin;
  /** Screenshots the agent took itself, found in its log. */
  pictures: { path: string; caption: string }[];
  helpers: ReportHelper[];
}

/** Reports of outside sessions have ids of their own, never a task's. */
export const SESSION_REPORT = /^out-[\w-]+$/;
/** Pictures an outside session took are only taken from these places: Switchyard's tool outputs and the session's own project. */
const TOOLS_OUTPUTS = join(HOME, "tools");

/** The most turns of outside sessions kept in memory, and the most characters of text among them. */
const MAX_TURNS = 200;
const MAX_TURN_CHARS = 16_000_000;

/** About how many characters of text a turn holds: what was asked and answered, and the files' texts. */
function turnChars(turn: TurnFile | null): number {
  if (!turn) return 0;
  const task = turn.task;
  let size = (task.prompt?.length ?? 0) + (task.output?.length ?? 0) + (task.title?.length ?? 0);
  for (const change of task.changes ?? []) size += (change.oldText?.length ?? 0) + (change.newText?.length ?? 0);
  for (const entry of task.log ?? []) size += entry.text?.length ?? 0;
  return size;
}

export class Reports {
  private journal = new Journal();
  private queue: { id: string; force: boolean }[] = [];
  private running?: string;
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** report.json files already read, so task lists do not read the disk every time. */
  private cache = new Map<string, Report | null>();
  /** Turns of outside sessions read or made lately, oldest first; capped by keepTurn. */
  private turns = new Map<string, TurnFile | null>();
  private turnSizes = new Map<string, number>();
  private turnChars = 0;
  private listed?: { at: number; ids: string[] };
  private summarize: (prompt: string, task: Task) => Promise<string>;
  private delayMs: number;
  /** The daemon's browser and server starter, for the screenshots Switchyard takes itself; false for none. */
  shots: ShotTools | false;
  /** Told when a report made by itself (not asked for again) is done: the daemon sends its notification. */
  onReady: (report: Report, task: Task) => void = () => {};
  /** policy: what a task did with Switchyard's tools, from the action log. Set by the daemon. */
  actions: (task: Task) => Promise<Action[]> = async () => [];

  constructor(private hub: Hub, options: ReportOptions = {}) {
    this.summarize = options.summarize ?? ((prompt, task) => this.askAgent(prompt, task));
    this.delayMs = options.delayMs ?? SETTLE_DELAY_MS;
    this.shots = options.shots ?? {};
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

  /** Reports of sessions started outside Switchyard, newest first: for the map, Today and the phone. */
  sessions(options: { since?: number; liveId?: string; limit?: number } = {}): SessionReportBrief[] {
    if (!this.listed || Date.now() - this.listed.at > 3000) {
      let names: string[] = [];
      try {
        names = readdirSync(REPORTS_DIR).filter((name) => SESSION_REPORT.test(name));
      } catch {
        // none yet
      }
      this.listed = { at: Date.now(), ids: names };
    }
    const out: SessionReportBrief[] = [];
    for (const id of this.listed.ids) {
      const report = this.get(id);
      const origin = report?.origin;
      if (!report || !origin) continue;
      const at = report.taskEndedAt ?? report.createdAt;
      if (options.since && at < options.since) continue;
      if (options.liveId && origin.liveId !== options.liveId) continue;
      out.push({
        id, liveId: origin.liveId, sessionId: origin.sessionId, provider: origin.provider, title: report.title, headline: report.headline, state: report.state,
        kind: report.work?.kind, at, project: origin.project, links: (report.links ?? []).slice(0, 3), pictures: report.images.length, files: report.totals.files,
      });
    }
    return out.sort((a, b) => b.at - a.at).slice(0, options.limit ?? 40);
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
    const title = redact(this.get(taskId)?.title ?? taskId).replace(/[^\w -]+/g, "").trim().slice(0, 60) || taskId;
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

  /**
   * Makes the report of a turn of a session started outside Switchyard: `task` stands for the turn
   * (what was asked, what it answered, the files it edited), `activity` for its tool calls. The turn
   * is kept with the report, so the report can be made again later.
   */
  fromTurn(task: Task, origin: ReportOrigin, activity: Activity[], extra: { pictures?: TurnFile["pictures"]; helpers?: ReportHelper[] } = {}): Report {
    if (!SESSION_REPORT.test(task.id)) throw new Error(`"${task.id}" is not the id of a session's report.`);
    const dir = reportDir(task.id);
    mkdirSync(dir, { recursive: true });
    // turn.json is kept with the report: what it quotes loses its secrets, and secret files keep no text.
    const kept: Task = { ...task, title: redact(task.title), prompt: redact(task.prompt), output: redact(task.output), error: redact(task.error), changes: task.changes.map(keptChange) };
    const turn: TurnFile = { task: kept, origin, pictures: (extra.pictures ?? []).slice(0, 12), helpers: (extra.helpers ?? []).slice(0, 20) };
    writeJson(join(dir, "turn.json"), turn);
    this.keepTurn(task.id, turn);
    const lines = activity.map((entry) => JSON.stringify({ ...entry, title: redact(entry.title), text: redact(entry.text), input: redact(entry.input), output: redact(entry.output) }));
    writeText(join(dir, "journal.jsonl"), lines.length ? `${lines.join("\n")}\n` : "");
    this.listed = undefined;
    const report = this.pending(turn.task, true);
    this.enqueue(task.id, false, 0);
    return report;
  }

  /** Resolves once every report asked for so far has been made. */
  async drain(): Promise<void> {
    while (this.queue.length || this.running || this.timers.size) await Bun.sleep(20);
  }

  private settled(task: Task): void {
    try {
      this.journal.flush(task.id);
      // Turned off in Settings: what the task did is on record, so a report can still be asked for.
      if (this.hub.getConfig().reports?.auto === false) return;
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
    const turn = this.turnOf(task.id);
    return {
      format: FORMAT, taskId: task.id, title: redact(task.title), state: "pending", taskStatus: task.status, taskEndedAt: task.endedAt, createdAt: now, updatedAt: now, attempts: 0,
      headline: reportLine(task), agent: this.hub.getConfig().agents[task.agent]?.label ?? (task.agent === "claude" ? "Claude" : task.agent === "codex" ? "Codex" : task.agent),
      model: task.settings?.model, effort: task.settings?.effort ?? task.settings?.reasoning_effort, prompt: redactCut(task.prompt, 20_000, cut),
      startedAt: task.startedAt, durationMs: task.startedAt && task.endedAt ? task.endedAt - task.startedAt : undefined,
      tokens: task.usage?.totalTokens, cost: task.usage?.cost, turns: task.turns, toolCalls: task.toolCalls,
      files: [], totals: { files: 0, added: 0, removed: 0 }, commits: [], tests: [], images: [],
      parts: (Object.keys(PART_TITLES) as ReportPart["name"][]).map((name) => ({ name, title: PART_TITLES[name], state: "pending", files: [] })),
      dir: reportDir(task.id),
      ...(turn ? { origin: turn.origin } : {}),
    };
  }

  private save(report: Report): void {
    report.updatedAt = Date.now();
    try {
      cleanFields(report);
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
      for (const old of dirs.slice(this.hub.getConfig().reports?.keep ?? KEEP_REPORTS)) rmSync(join(REPORTS_DIR, old.name), { recursive: true, force: true });
    } catch {
      // nothing to prune
    }
  }

  /** The turn an outside session's report was made from, kept in its folder. */
  private turnOf(id: string): TurnFile | undefined {
    if (!SESSION_REPORT.test(id) || !validId(id)) return undefined;
    if (!this.turns.has(id)) {
      const turn = readJson<TurnFile | null>(join(reportDir(id), "turn.json"), null, () => {});
      const valid = turn && turn.task?.id === id && turn.origin?.kind === "session" ? { ...turn, task: { ...turn.task, changes: turn.task.changes ?? [], filesChanged: turn.task.filesChanged ?? [], log: turn.task.log ?? [] } } : null;
      this.keepTurn(id, valid);
      if (!this.turns.has(id)) return valid ?? undefined;
    }
    return this.turns.get(id) ?? undefined;
  }

  /**
   * Keeps a turn in memory, within MAX_TURNS turns and MAX_TURN_CHARS characters of text among
   * them (a turn holds the files it edited, before and after): the oldest go first. A turn larger
   * than the whole allowance is not kept, and is read from its folder each time it is needed.
   */
  private keepTurn(id: string, turn: TurnFile | null): void {
    this.forgetTurn(id);
    const size = turnChars(turn);
    if (size > MAX_TURN_CHARS) return;
    this.turns.set(id, turn);
    this.turnSizes.set(id, size);
    this.turnChars += size;
    while (this.turns.size > MAX_TURNS || this.turnChars > MAX_TURN_CHARS) this.forgetTurn(this.turns.keys().next().value!);
  }

  private forgetTurn(id: string): void {
    if (!this.turns.has(id)) return;
    this.turnChars -= this.turnSizes.get(id) ?? 0;
    this.turns.delete(id);
    this.turnSizes.delete(id);
  }

  /** How many turns are kept in memory, and how many characters of text they hold. */
  turnCache(): { turns: number; chars: number } {
    return { turns: this.turns.size, chars: this.turnChars };
  }

  /** A task in memory, one only on disk (older history), or the turn of an outside session. */
  private findTask(id: string): Task | undefined {
    if (!validId(id)) return undefined;
    const turn = this.turnOf(id);
    if (turn) return turn.task;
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
    // Told once, for a report made by itself soon after the work ended; not for one asked for again, nor one a restart caught up on.
    if (!force && task.endedAt && Date.now() - task.endedAt < 30 * 60_000) {
      try {
        this.onReady(report, task);
      } catch (err) {
        console.error(`the notice of report ${id} could not be sent:`, err);
      }
    }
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

  /** Writes one text file of a report. Whatever it holds, secrets are taken out first. */
  private write(report: Report, part: ReportPart, name: string, text: string): void {
    const path = join(reportDir(report.taskId), name);
    const clean = redact(text);
    writeText(path, clean);
    part.files = [...part.files.filter((file) => file.name !== name), { name, type: typeOf(name), size: Buffer.byteLength(clean) }];
  }

  /** The tasks this one handed work to, and the reviews of it, each in a line. */
  private helpersOf(task: Task): ReportHelper[] {
    const label = (id: string) => this.hub.getConfig().agents[id]?.label ?? id;
    return this.hub.list().filter((other) => other.id !== task.id && (other.parentId === task.id || other.reviewOf === task.id)).slice(0, 20).map((other) => {
      const full = this.hub.get(other.id);
      const own = this.get(other.id);
      return {
        id: other.id, title: other.title, status: other.reviewOf === task.id ? `review, ${other.status}` : other.status, agent: label(other.agent),
        headline: own && (own.state === "ready" || own.state === "partial") ? own.headline : full ? reportLine(full) : "", files: other.worktree?.files?.length ?? other.filesChanged.length,
      };
    });
  }

  private async make(task: Task, report: Report): Promise<void> {
    const dir = reportDir(task.id);
    const turn = this.turnOf(task.id);
    const profile = this.hub.profile(task.projectRoot ?? task.worktree?.repo ?? task.cwd);
    // A task another task started is part of that one's work: its own report stays plain, and the parent's tells of it.
    const helper = Boolean(task.parentId) && !turn;
    let diff = "";
    let checkText = "";
    const activity = this.journal.read(task.id);
    const lines = timeline(task, activity);
    let runs: CommandRun[] = [];

    await this.part(report, "changes", async (part) => {
      const copy = task.worktree;
      if (copy && copy.state === "active" && !copy.pending && existsSync(copy.path)) {
        diff = await within(GIT_TIMEOUT_MS * 2, "Reading the isolated copy's diff", worktreeDiff(copy, { withoutSecrets: true }));
        const log = await git(copy.path, ["log", "--no-show-signature", "--format=%h%x09%s", "--max-count=40", `${copy.base}..HEAD`]);
        report.commits = log.out.split("\n").filter(Boolean).map((line) => {
          const [sha = "", ...subject] = line.split("\t");
          return { sha, subject: subject.join("\t") };
        }).filter((commit) => !commit.subject.startsWith("Switchyard: "));
      } else {
        const base = copy?.path && task.cwd.toLowerCase().startsWith(copy.path.toLowerCase()) ? copy.path : task.cwd;
        diff = task.changes.map((change) => {
          const name = relative(base, change.path).replace(/\\/g, "/") || change.path;
          if (change.secret || secretFile(change.path)) return `diff --git a/${name} b/${name}\n(not kept: the file holds secrets)\n`;
          if (change.truncated) return `diff --git a/${name} b/${name}\n(too large to keep)\n`;
          return unifiedDiff(name.startsWith("..") ? change.path : name, change.oldText, change.newText).text;
        }).join("");
        if (!task.changes.length && copy?.files?.length) part.note = `The isolated copy was ${copy.state}; ${plural(copy.files.length, "file")} changed (${copy.summary ?? ""}), but its diff is no longer available.`;
        // Commits made in the project while it worked, if it is a repository.
        if (task.startedAt && task.endedAt && !copy) {
          const log = await git(task.cwd, ["log", "--no-show-signature", "--format=%h%x09%at%x09%s", "--max-count=20", `--since=${new Date(task.startedAt - 1000).toISOString()}`]);
          report.commits = log.out.split("\n").filter(Boolean).map((line) => {
            const [sha = "", at = "0", ...subject] = line.split("\t");
            return { sha, at: Number(at) * 1000, subject: subject.join("\t") };
          }).filter((c) => c.at <= task.endedAt! + 60_000 && !c.subject.startsWith("Switchyard: ")).map(({ sha, subject }) => ({ sha, subject }));
        }
      }
      if (task.committed && !report.commits.some((c) => task.committed!.sha.startsWith(c.sha) || c.sha.startsWith(task.committed!.sha))) report.commits.push({ sha: task.committed.sha, subject: `Committed from Switchyard on ${task.committed.branch}` });
      const kept = keptDiff(diff);
      diff = kept.text;
      report.files = kept.files;
      if (!report.files.length && copy?.files?.length) report.files = copy.files.map((path) => ({ path, added: 0, removed: 0, change: "modified" as const }));
      report.totals = { files: report.files.length, added: report.files.reduce((n, f) => n + f.added, 0), removed: report.files.reduce((n, f) => n + f.removed, 0) };
      if (kept.cut) part.note = "The diff was cut short; it is very large.";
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
        part.note = turn ? "No test runs were seen in this turn." : profile?.check ? "The check did not run for this turn." : "The project has no check command, and no test runs were seen.";
      }
    });

    await this.part(report, "facts", (part) => {
      runs = commandsFrom(activity.length ? activity : lines);
      const final = redactCut(task.output.trim(), 20_000, cut);
      if (final) report.finalMessage = final;
      report.locations = hunkLocations(diff);
      report.commands = notableCommands(runs);
      const work = detectKind({
        prompt: task.prompt, finalMessage: final, files: report.files.map((f) => f.path),
        added: report.files.filter((f) => f.change === "added").map((f) => f.path), commands: runs.map((run) => run.command),
      });
      report.work = work;
      const from = (command: string) => {
        const kind = commandKind(command);
        return kind === "deploy" || kind === "release" || kind === "pr" ? "deploy" as const : kind === "server" ? "server" as const : "command" as const;
      };
      const sources = [
        { text: final, from: "message" as const },
        ...runs.map((run) => ({ text: `${run.command}\n${run.output}`, from: from(run.command) })),
        ...(task.committed?.pullRequest ? [{ text: task.committed.pullRequest, from: "deploy" as const }] : []),
      ];
      report.links = extractLinks(sources, { deploying: work.kind === "deploy" }).map((link) => ({ ...link, url: redact(link.url), label: redact(link.label) }));
      const deploy = deployFacts(runs, report.links, diff);
      if (deploy.tags.length || deploy.where.length || work.kind === "deploy") report.deploy = deploy;
      if (work.kind === "bugfix") report.cause = causeFrom(final);
      report.open = this.openItems(task, report, final);
      report.helpers = turn ? turn.helpers : this.helpersOf(task);
      this.write(report, part, "facts.json", JSON.stringify({ work, links: report.links, locations: report.locations, commands: report.commands, deploy: report.deploy, helpers: report.helpers }, null, 2));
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
      for (const image of task.images ?? []) {
        const file = image.file.replace(/[^\w.-]/g, "");
        if (file) keep(join(imageDir(task.id), image.file), file, image.caption || image.file, image.source);
      }
      // Screenshots an outside session took with Switchyard's tools, as its log names them.
      for (const [index, picture] of (turn?.pictures ?? []).entries()) {
        const allowed = [TOOLS_OUTPUTS, task.cwd].some((root) => root && inside(picture.path, root));
        const ext = extname(picture.path).toLowerCase();
        if (allowed && IMAGE_TYPES[ext]) keep(picture.path, `agent-${index + 1}${ext}`, picture.caption, "agent");
      }
      // Switchyard photographs the result itself when the work changed something people see and nobody else did.
      const fresh = task.endedAt && Date.now() - task.endedAt < FRESH_MS;
      const live = (report.links ?? []).some((link) => link.kind === "live");
      const own = report.images.some((image) => image.source !== "before");
      const visible = Boolean(report.work?.visible) || live;
      const wanted = this.hub.getConfig().reports?.screenshots !== false;
      if (this.shots !== false && wanted && visible && !own && !helper && !task.reviewOf && task.status === "done" && fresh) {
        const where = [task.cwd, task.worktree?.path, task.worktree?.repo, task.projectRoot].find((folder) => folder && existsSync(folder)) ?? tmpdir();
        const taken = await autoShots({
          id: task.id, taskId: turn ? undefined : task.id, links: report.links ?? [], cwd: where,
          preview: profile?.preview ? previewTarget(profile.preview, task.worktree?.repo ?? task.cwd) : undefined,
          files: report.files.map((f) => f.path),
          // A dev script is the repository's own code: run only where the task could run code unasked,
          // or inside a project the user registered (the editor trusts the same folders).
          mayStartServer: task.permissions === "allow" || this.hub.getProjects().some((project) => inside(where, project.path)),
        }, folder, this.shots);
        for (const image of taken.images) {
          if (total + image.size > MAX_IMAGES_BYTES) continue;
          total += image.size;
          report.images.push({ name: `pictures/${image.file}`, caption: image.caption, source: "auto", size: image.size });
        }
        report.shots = { state: taken.images.length ? "taken" : "none", note: taken.note, url: taken.url };
        if (!taken.images.length) part.note = taken.note;
      } else if (visible && !own) {
        const why = helper ? "it is part of a larger task, whose report shows the result" : task.status !== "done" ? "the work did not finish" : !fresh ? "the work ended too long ago to show the same result" : "screenshots are turned off here";
        report.shots = { state: "none", note: `No screenshot was taken: ${why}.` };
      }
      part.files = report.images.map((image) => ({ name: image.name, type: typeOf(image.name), size: image.size }));
      if (skipped.length) part.note = `${plural(skipped.length, "picture")} left out for size: ${skipped.join(", ")}.`;
      if (!report.images.length) rmSync(folder, { recursive: true, force: true });
      if (!report.images.length && part.state === "pending") {
        part.state = "skipped";
        part.note ??= report.shots?.note ?? (visible ? "No pictures were taken." : "Nothing people can see changed, so no pictures were taken.");
      }
    });

    await this.part(report, "log", (part) => {
      const header = { t: task.createdAt, ev: "task", id: task.id, title: report.title, prompt: report.prompt, agent: task.agent, model: report.model, effort: report.effort, kind: task.kind, cwd: task.cwd, manager: task.manager, routeReason: task.routeReason, options: task.options, settings: task.settings, origin: report.origin };
      const end = { t: task.endedAt ?? Date.now(), ev: "end", status: task.status, error: redact(task.error), stopReason: task.stopReason, turns: task.turns, toolCalls: task.toolCalls, usage: task.usage, durationMs: report.durationMs, filesChanged: task.filesChanged };
      const clean = lines.map((line) => ({ ...line, title: redact(line.title), text: redact(line.text), input: redact(line.input), output: redact(line.output) }));
      this.write(report, part, "log.jsonl", [header, ...clean, end].map((line) => JSON.stringify(line)).join("\n") + "\n");
      this.write(report, part, "log.md", logMarkdown({ ...task, prompt: report.prompt }, report, clean));
    });

    await this.part(report, "summary", async (part) => {
      const label = report.agent;
      const plain = plainSummary(task, report, label, profile?.preview ? previewTarget(profile.preview, task.worktree?.repo ?? task.cwd) : undefined);
      let written: WrittenSummary | undefined;
      let by = this.summaryAgent() ? "Switchyard, from the facts" : "Switchyard, from the facts (no helper agent was available)";
      // A task that changed nothing and wrote its own answer needs no second opinion; that saves a
      // helper's quota. So does a task another task started: its parent's report is the one read.
      const worthAsking = !helper && (report.totals.files > 0 || task.status !== "done" || (report.commands?.length ?? 0) > 0);
      if (worthAsking) {
        try {
          const answer = await within(SUMMARY_TIMEOUT_MS, "Writing the summary", this.summarize(summaryPrompt(task, report, diff), task));
          const parsed = parseSummary(redact(answer));
          if (parsed.summary || parsed.headline) {
            written = parsed;
            by = this.summaryAgent() ? `${this.hub.getConfig().agents[this.summaryAgent()!]?.label ?? this.summaryAgent()} (helper agent)` : "the helper agent";
          } else if (answer.trim()) part.note = "The helper agent's answer was too short to use; this summary is made from the facts.";
        } catch (err) {
          part.note = `The helper agent did not write it (${(err as Error).message}); this summary is made from the facts.`;
        }
      } else by = helper ? "Switchyard (a part of a larger task, so no helper agent was asked)" : "Switchyard (nothing changed, so no helper agent was asked)";
      report.headline = written?.headline || reportLine(task);
      if (written?.kind && report.work && written.kind !== report.work.kind) report.work = { ...report.work, kind: written.kind, why: "the helper agent read it so" };
      if (written?.cause) report.cause = written.cause;
      // What the helper saw as open, with the hard facts (a failed check, a failed deploy) always kept.
      if (written?.open) report.open = [...new Set([...this.hardOpen(task, report), ...written.open])].slice(0, 8);
      report.summary = { text: written?.summary || plain.text, tryIt: written?.tryIt.length ? written.tryIt : plain.tryIt, by };
      this.write(report, part, "summary.md", summaryMarkdown(report));
    });

    // ---- policy: the "Computer actions" part, from the action log (the newest 200) ----
    const done = await this.actions(task).catch(() => []);
    report.actions = done.length ? done.slice(-200).map((action) => ({ at: action.at, what: actionLine(action), ok: action.ok, ...(action.ok ? {} : { note: cut(action.outcome ?? "refused", 200) }) })) : undefined;
    // ---- end policy ----
    await this.part(report, "export", (part) => {
      this.write(report, part, "report.html", reportHtml(report, dir, diff, checkText, lines));
    });
  }

  /** What is certainly left open, whatever anyone wrote: a failed check, tests that still fail, a deploy that failed. */
  private hardOpen(task: Task, report: Report): string[] {
    const out: string[] = [];
    if (report.check?.status === "failed") out.push(`The project's check failed: ${report.check.command}`);
    // A test that failed and then passed on a later run was fixed; only the last run of each counts.
    const last = new Map(report.tests.map((test) => [test.command, test]));
    const failing = [...last.values()].filter((test) => test.outcome === "failed");
    if (failing.length) out.push(`${plural(failing.length, "test command")} still failed at its last run: ${failing.map((test) => test.command).slice(0, 2).join(", ")}`);
    for (const command of (report.commands ?? []).filter((c) => (c.kind === "deploy" || c.kind === "release") && c.outcome === "failed").slice(-2)) out.push(`This command failed: ${oneLine(command.command, 160)}`);
    if (task.worktree?.state === "active" && !task.worktree.pending) out.push("The work waits in an isolated copy; it reaches the project only when applied.");
    if (task.status === "failed" || task.status === "interrupted") out.push(`It did not finish${task.error ? `: ${oneLine(task.error, 200)}` : "."}`);
    return out;
  }

  private openItems(task: Task, report: Report, final: string): string[] {
    return [...new Set([...this.hardOpen(task, report), ...openFrom(final)])].slice(0, 8);
  }

  // ---- the helper agent ----

  /** Claude when it can take it (Codex's quota usually runs short first), else the configured helper, else nobody. */
  private summaryAgent(): string | undefined {
    const usable = this.hub.agents().filter((agent) => agent.available && (!agent.limit || agent.limit.used < 0.95));
    const helper = this.hub.getConfig().utility_agent;
    return usable.find((agent) => agent.id === "claude")?.id ?? usable.find((agent) => agent.id === helper)?.id;
  }

  private async askAgent(prompt: string, task: Task): Promise<string> {
    if (this.hub.getConfig().reports?.written === false) return "";
    const agent = this.summaryAgent();
    if (!agent) return "";
    const where = [task.projectRoot, task.worktree?.repo, task.cwd].find((folder) => folder && existsSync(folder)) ?? tmpdir();
    return this.hub.oneShot(agent, where, prompt, { timeoutMs: SUMMARY_TIMEOUT_MS - 5000 });
  }
}
