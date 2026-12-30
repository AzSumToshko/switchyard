// Agents that are working on this computer right now, whoever started them.
//
// Switchyard knows the tasks it started itself. Everything else (a Claude Code session in
// Zed or in a terminal, the sub-agents such a session spawns, a Codex session) is found by
// reading the session logs those tools write as they go: a log that was written to in the
// last minutes belongs to a session that is alive, and its last lines say what it is doing.
// Only the ends of the files are read, without blocking, so this is cheap enough to repeat
// every few seconds. Nothing is written and nothing leaves the machine.
//
// A log only says a session was alive when it was last written to. Whether it still is comes from
// firmer signs where the tools leave them: Claude Code writes a file per running session
// (~/.claude/sessions/<pid>.json) that names its process and says whether it is busy; Zed records
// which of its agent threads were closed (archived); Codex records archived threads, and runs as
// a process of its own. A session whose process has ended, or whose thread was closed, leaves the
// map at once, and one that has waited for its user for a while leaves it too.
import { readdirSync } from "node:fs";
import { open, readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { basename, dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { codexRunning, sameProcess } from "./procs";
import { redact } from "./reportkit";
import { projectRoot } from "./roots";
import { claudeWait, codexWait, sortWaits, type Wait } from "./waits";
import { existsSync } from "./files";

/** A session with no activity for this long is not shown any more. */
const WINDOW_MS = 20 * 60_000;
/**
 * A session that has finished its turn and waits for its user leaves the map after this long. Ten
 * minutes is long enough to notice that it finished, and to read and answer it, when you are at the
 * computer; after that "waiting" mostly means a thread you have moved on from (Zed keeps the
 * session's process running after its thread is closed). The alert that it finished stays, and so
 * does the session in History, from where it can be resumed.
 */
export const IDLE_GRACE_MS = 10 * 60_000;
/**
 * Where Claude Code writes a file per running session, a session without one has ended. Its log is
 * still believed for this long after its last write, for a version or a mode that writes no such
 * file, and for the moment between a session starting and its file appearing.
 */
const PIDLESS_GRACE_MS = 2 * 60_000;
/** A tool call younger than this is not shown as a wait yet: most finish within it. */
const MIN_WAIT_MS = 3000;
/** A session in the middle of a turn that has written nothing for this long has probably died or is stuck. */
const STALLED_MS = 12 * 60_000;
/** A sub-agent that finished stays visible this long, so its result is not missed. */
const DONE_KEPT_MS = 10 * 60_000;
/** How long a command left running in the background keeps its session counted as working. A session that was closed never reports its commands back, so this cannot be forever. */
const BACKGROUND_KEPT_MS = 2 * 60 * 60_000;
const TAIL_BYTES = 256 * 1024;
const HEAD_BYTES = 96 * 1024;
const CACHE_MS = 3000;

export interface LiveAgent {
  /** Unique among live agents: "claude:<session>", "claude:<session>/<agent>", "codex:<session>". */
  id: string;
  provider: "claude" | "codex";
  kind: "session" | "subagent";
  /** The live agent that spawned this one. */
  parentId?: string;
  sessionId: string;
  /** Folder it works in. */
  cwd: string;
  /** Folder of the project it belongs to (a sub-agent's own copy is mapped to its session's folder). */
  project: string;
  title: string;
  /** What it was last asked. */
  prompt?: string;
  /** working: in the middle of a turn. waiting: its turn ended and it waits for its user or parent. done: a sub-agent that finished. stalled: mid-turn but silent for a long time. */
  /** limited: its subscription limit ran out in the middle of the work. */
  state: "working" | "waiting" | "done" | "stalled" | "limited";
  /** What the tool said when the limit stopped it, for example when it resets. */
  note?: string;
  /** The last thing it did, for example "Edit src/app.ts". */
  activity?: string;
  startedAt?: number;
  lastAt: number;
  model?: string;
  branch?: string;
  /** Where it runs: an editor's agent panel, a terminal, or a task Switchyard started. */
  source: "editor" | "terminal" | "switchyard" | "desktop";
  /** Kind of sub-agent, as the tool names it. */
  role?: string;
  /** The file the tool writes this agent's conversation to. Not sent to the windows. */
  log?: string;
  /** The Switchyard task this session belongs to, when Switchyard started it. */
  taskId?: string;
  /** The project's name as the user knows it. */
  projectName?: string;
  /** Tokens it has used so far, cache reads excluded. */
  tokens?: number;
  /** Files it edited in the last few minutes. */
  files?: string[];
  /** What it is waiting on right now: commands, checks and tool calls that have not come back yet. */
  waits?: Wait[];
  /** The process that runs it, when the tool says so (Claude Code's session files). A sub-agent has its session's. */
  pid?: number;
  /** When that process started (a Windows FILETIME, as the tool wrote it), so a reused pid is never taken for it. Not sent to the windows. */
  procStart?: string;
}

/** An edit counts as recent, for spotting two agents in the same file, for this long. */
const EDIT_WINDOW_MS = 10 * 60_000;
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/**
 * Tokens used per log file. A log only grows, so each look reads just what was added since the
 * last one; the first look at a long session reads it whole, once.
 */
const counted = new Map<string, { offset: number; tokens: number; messages: Map<string, number> }>();

/** Read in pieces of this size, and at most this much per look: a long log is caught up on over a few looks. */
const TOKEN_CHUNK = 4 * 1024 * 1024;
const TOKEN_BUDGET = 48 * 1024 * 1024;

export async function countClaudeTokens(path: string, size: number): Promise<number> {
  let entry = counted.get(path);
  if (!entry || entry.offset > size) counted.set(path, (entry = { offset: 0, tokens: 0, messages: new Map() }));
  const decoder = new TextDecoder();
  let left = new Uint8Array(0);
  let read = 0;
  // `entry.offset` always sits at the start of a line. Whole lines are counted as they are read;
  // the unfinished end of a piece is carried into the next one, and the last unfinished line is
  // left for the next look, when the tool has finished writing it.
  for (let at = entry.offset + left.length; at < size && read < TOKEN_BUDGET; ) {
    const piece = new Uint8Array(await Bun.file(path).slice(at, Math.min(size, at + TOKEN_CHUNK)).arrayBuffer());
    if (!piece.length) break;
    at += piece.length;
    read += piece.length;
    const bytes = new Uint8Array(left.length + piece.length);
    bytes.set(left);
    bytes.set(piece, left.length);
    const end = bytes.lastIndexOf(10);
    if (end < 0) {
      left = bytes;
      continue;
    }
    for (const line of decoder.decode(bytes.subarray(0, end)).split("\n")) {
      if (!line.includes('"usage"') || !line.includes('"type":"assistant"')) continue;
      const message = parse(line)?.message;
      const usage = message?.usage;
      if (!usage) continue;
      const fresh = (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.output_tokens ?? 0);
      // One answer is written as several lines that repeat or extend its usage: count its largest value once.
      const id = String(message.id ?? "");
      const previous = entry.messages.get(id) ?? 0;
      if (fresh > previous) {
        entry.tokens += fresh - previous;
        entry.messages.set(id, fresh);
      }
    }
    // Repeats of a message are next to each other, so only the latest few need remembering.
    if (entry.messages.size > 400) entry.messages = new Map([...entry.messages].slice(-100));
    entry.offset += end + 1;
    left = bytes.slice(end + 1);
  }
  if (counted.size > 300) for (const key of [...counted.keys()].slice(0, 100)) counted.delete(key);
  return entry.tokens;
}

interface Command { what: string; at: number; tool?: string; command?: string }
const commandLog = new Map<string, { offset: number; running: Map<string, Command>; calls: Map<string, { tool: string; command: string }> }>();
/** How far back a log is read the first time it is looked at for commands left running. */
const COMMAND_SCAN_BYTES = 8 * 1024 * 1024;

/**
 * A background command started on this line of a log, if any. `calls` remembers the commands of
 * recent calls, so one moved to the background later on (it outran its time limit) can be named.
 */
function startedOn(line: string, calls?: Map<string, { tool: string; command: string }>): ({ id: string } & Command)[] {
  const moved = line.includes("moved to the background");
  if (calls && line.includes('"tool_use"') && line.includes('"command"')) {
    const entry = parse(line);
    for (const part of Array.isArray(entry?.message?.content) ? entry.message.content : []) {
      if (part?.type === "tool_use" && typeof part.id === "string" && typeof part.input?.command === "string") calls.set(part.id, { tool: String(part.name), command: part.input.command });
    }
    if (calls.size > 60) for (const key of [...calls.keys()].slice(0, 20)) calls.delete(key);
  }
  if (!moved && !line.includes('"run_in_background":true')) return [];
  const entry = parse(line);
  const content = Array.isArray(entry?.message?.content) ? entry.message.content : [];
  const at = Date.parse(entry?.timestamp);
  const out: ({ id: string } & Command)[] = [];
  for (const part of content) {
    if (entry.type === "assistant" && part?.type === "tool_use" && part.input?.run_in_background === true && typeof part.id === "string") {
      out.push({ id: part.id, what: short(part.input.description, 80) || describeTool(part.name, part.input), at, tool: String(part.name), command: typeof part.input.command === "string" ? part.input.command : undefined });
    }
    // A command that ran past its time limit is moved to the background and keeps running.
    // The notice is the whole (short) result; a long result that merely contains the words, such
    // as a file that mentions them being printed, is not one.
    if (entry.type === "user" && moved && part?.type === "tool_result" && typeof part.tool_use_id === "string" && isMovedNotice(part.content)) {
      const known = calls?.get(part.tool_use_id);
      out.push({ id: part.tool_use_id, what: "a long-running command", at, tool: known?.tool, command: known?.command });
    }
  }
  return out;
}
/** True when a tool result is Claude Code's notice that the command was moved to the background. */
function isMovedNotice(content: unknown): boolean {
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n") : "";
  return text.length < 1500 && !text.includes("<persisted-output>") && /moved to the background/.test(text);
}
const reportedOn = (line: string) => (line.includes("tool-use-id>") ? [...line.matchAll(/tool-use-id>(toolu_\w+)/g)].map((match) => match[1]!) : []);

/**
 * The commands a session left running in the background that have not reported back. A busy
 * session writes megabytes between starting a command and ending its turn, so the end of the log
 * is not enough: the log is followed from where the last look stopped, and only its new part is read.
 */
async function runningCommands(path: string, size: number, now: number): Promise<({ id: string } & Command)[]> {
  let known = commandLog.get(path);
  if (!known || known.offset > size) known = { offset: Math.max(0, size - COMMAND_SCAN_BYTES), running: new Map(), calls: new Map() };
  if (size > known.offset) {
    const handle = await open(path, "r");
    try {
      const buffer = Buffer.alloc(size - known.offset);
      await handle.read(buffer, 0, buffer.length, known.offset);
      // A line still being written is left for the next look.
      const end = buffer.lastIndexOf(10);
      if (end >= 0) {
        for (const line of buffer.subarray(0, end).toString("utf8").split("\n")) {
          for (const id of reportedOn(line)) known.running.delete(id);
          for (const command of startedOn(line, known.calls)) known.running.set(command.id, command);
        }
        known.offset += end + 1;
      }
    } finally {
      await handle.close();
    }
  }
  if (commandLog.size > 300) for (const key of [...commandLog.keys()].slice(0, 100)) commandLog.delete(key);
  commandLog.set(path, known);
  return [...known.running.entries()].map(([id, command]) => ({ id, ...command })).filter((command) => now - command.at < BACKGROUND_KEPT_MS).sort((a, b) => b.at - a.at);
}

/** A turn that is over while something the session started is still running, and will bring it back, is not "waiting for you". */
function countBackground(out: ReturnType<typeof readClaudeTail>, running: ({ id: string } & Command)[]): void {
  if (!running.length) return;
  out.running = running;
  if (out.state !== "waiting") return;
  out.state = "working";
  out.background = running.length;
  out.activity = `In the background: ${running[0]!.what}${running.length > 1 ? ` and ${running.length - 1} more` : ""}`;
}

/** The commands left running in the background, as waits. */
const backgroundWaits = (running: ({ id: string } & Command)[] | undefined): Wait[] =>
  (running ?? []).flatMap((command) => {
    // An agent left running in the background is drawn as the sub-agent it is.
    if (command.tool === "Agent" || command.tool === "Task") return [];
    const wait = command.command ? claudeWait(command.id, command.tool ?? "Bash", { command: command.command, description: command.what === "a long-running command" ? undefined : command.what }, command.at, true) : undefined;
    return wait ? [wait] : [{ id: command.id, kind: "command" as const, label: command.what, since: command.at, background: true }];
  });

async function tail(path: string, size: number, bytes = TAIL_BYTES): Promise<string[]> {
  const handle = await open(path, "r");
  try {
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split("\n");
    // The first line is cut off unless the whole file was read.
    return (length < size ? lines.slice(1) : lines).filter((line) => line.trim());
  } finally {
    await handle.close();
  }
}

async function head(path: string, bytes = HEAD_BYTES): Promise<string> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

const parse = (line: string): any => {
  try {
    return JSON.parse(line);
  } catch {
    return undefined; // a line still being written
  }
};

// What a session shows (its title, its prompt, a tool call in a few words) is shown in the app and
// kept in reports, so secrets are taken out before the text is cut, while they are still whole.
const short = (text: unknown, max = 120) => redact(String(text ?? "").slice(0, 4000)).replace(/\s+/g, " ").trim().slice(0, max);
const fileName = (path: unknown) => (typeof path === "string" ? path.split(/[\\/]/).filter(Boolean).slice(-2).join("/") : "");

/** A tool call in a few words: the tool and what it was pointed at. */
export function describeTool(name: string, input: any): string {
  const target = fileName(input?.file_path ?? input?.path ?? input?.notebook_path) || short(input?.description ?? input?.command ?? input?.pattern ?? input?.query ?? input?.url ?? input?.prompt, 60);
  return target ? `${name} ${target}` : name;
}

/** What the end of a Claude Code log says about the session or sub-agent that writes it. */
export function readClaudeTail(lines: string[]): {
  state: "working" | "waiting" | "limited"; background?: number; note?: string; activity?: string; cwd?: string; branch?: string; model?: string; entrypoint?: string; lastAt?: number; title?: string; prompt?: string;
  edits: { file: string; at: number }[];
  /** Commands left running in the background that have not reported back. */
  running?: ({ id: string } & Command)[];
  /** Tool calls of the current turn that have no result yet: what the turn is blocked on. */
  pending?: { id: string; name: string; input: any; at: number }[];
} {
  const out: ReturnType<typeof readClaudeTail> = { state: "working", edits: [] };
  let decided = false;
  // Commands the session left running in the background, and the ones that have reported back since.
  const reported = new Set<string>();
  const started: ({ id: string } & Command)[] = [];
  // Read from the end, a call's result is met before the call itself.
  const answered = new Set<string>();
  const pending: NonNullable<typeof out.pending> = [];
  let inTurn = true;
  const calls = new Map<string, { tool: string; command: string }>();
  // The tail is read backwards, so calls are only known after the line that moved one to the background; read forwards once for them.
  for (const line of lines) if (line.includes('"tool_use"') && line.includes('"command"')) startedOn(line, calls);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    for (const id of reportedOn(line)) reported.add(id);
    started.push(...startedOn(line).map((command) => (command.command ? command : { ...command, ...calls.get(command.id) })));
    // Bookkeeping records are skipped cheaply; only conversation lines and two labels matter.
    if (!out.title && line.includes('"ai-title"')) out.title = short(parse(line)?.aiTitle, 90) || undefined;
    if (!out.prompt && line.includes('"last-prompt"')) out.prompt = short(parse(line)?.lastPrompt, 300) || undefined;
    if (!line.includes('"type":"assistant"') && !line.includes('"type":"user"')) continue;
    const entry = parse(line);
    if (!entry || (entry.type !== "assistant" && entry.type !== "user")) continue;
    out.cwd ??= entry.cwd;
    out.branch ??= entry.gitBranch;
    out.entrypoint ??= entry.entrypoint;
    const time = Date.parse(entry.timestamp);
    if (!out.lastAt && Number.isFinite(time)) out.lastAt = time;
    const content = Array.isArray(entry.message?.content) ? entry.message.content : [];
    if (entry.type === "assistant") {
      out.model ??= entry.message?.model;
      if (!decided) {
        // The newest line of the conversation decides: a finished answer means it waits; anything else is mid-turn.
        const stop = entry.message?.stop_reason;
        out.state = stop === "end_turn" || stop === "stop_sequence" || stop === "refusal" ? "waiting" : "working";
        // The tool writes its own notice in place of an answer when the limit runs out.
        if (entry.isApiErrorMessage && (entry.error === "rate_limit" || /limit/i.test(String(entry.error ?? "")))) {
          out.state = "limited";
          out.note = short(content.find((part: any) => part?.type === "text")?.text, 160) || undefined;
        }
        decided = true;
      }
      if (!out.activity) {
        const call = content.findLast((part: any) => part?.type === "tool_use");
        if (call) out.activity = describeTool(call.name, call.input);
      }
      for (const part of content) {
        const file = part?.type === "tool_use" && EDIT_TOOLS.has(part.name) ? part.input?.file_path ?? part.input?.notebook_path : undefined;
        if (typeof file === "string" && Number.isFinite(time)) out.edits.push({ file, at: time });
      }
      // An answer that ended a turn: the calls before it belong to a turn that is over.
      const stop = entry.message?.stop_reason;
      if (inTurn && (out.state !== "working" || stop === "end_turn" || stop === "stop_sequence")) inTurn = false;
      if (inTurn) {
        for (const part of content) {
          if (part?.type === "tool_use" && typeof part.id === "string" && !answered.has(part.id) && Number.isFinite(time)) pending.push({ id: part.id, name: String(part.name), input: part.input, at: time });
        }
      }
    } else {
      if (!decided) {
        // A prompt or a tool result was the last thing written: the model is working on it.
        out.state = "working";
        decided = true;
      }
      if (inTurn) {
        for (const part of content) if (part?.type === "tool_result" && typeof part.tool_use_id === "string") answered.add(part.tool_use_id);
        // The prompt that started this turn: nothing before it is in flight.
        const prompt = typeof entry.message?.content === "string" || (content.length > 0 && !content.some((part: any) => part?.type === "tool_result"));
        if (prompt && !entry.isMeta) inTurn = false;
      }
    }
    // Everything about its state is known; older lines only matter while they can hold a recent edit.
    if (decided && !inTurn && out.activity && out.cwd && out.model && Number.isFinite(time) && (out.lastAt ?? 0) - time > EDIT_WINDOW_MS) break;
  }
  if (out.state === "working" && pending.length) out.pending = pending.reverse();
  countBackground(out, started.filter((command) => !reported.has(command.id) && (out.lastAt ?? 0) - command.at < BACKGROUND_KEPT_MS));
  return out;
}

/** What the end of a Codex rollout says about its session. */
export function readCodexTail(lines: string[]): { state: "working" | "waiting" | "limited"; note?: string; activity?: string; lastAt?: number; model?: string; tokens?: number; pending?: Wait[] } {
  const out: ReturnType<typeof readCodexTail> = { state: "working" };
  let decided = false;
  // Tool calls of the turn in progress without their output yet. Read from the end, an output comes before its call.
  const answered = new Set<string>();
  const pending: Wait[] = [];
  let inTurn = true;
  for (let i = lines.length - 1; i >= 0; i--) {
    const entry = parse(lines[i]!);
    if (!entry) continue;
    const time = Date.parse(entry.timestamp);
    if (!out.lastAt && Number.isFinite(time)) out.lastAt = time;
    const type = entry.payload?.type;
    if (inTurn && entry.type === "event_msg" && (type === "task_started" || type === "task_complete" || type === "turn_aborted")) inTurn = false;
    if (inTurn && entry.type === "response_item" && typeof entry.payload?.call_id === "string") {
      if (/_output$/.test(String(type))) answered.add(entry.payload.call_id);
      else if ((type === "function_call" || type === "custom_tool_call" || type === "local_shell_call") && !answered.has(entry.payload.call_id) && Number.isFinite(time)) {
        const wait = codexWait(entry.payload.call_id, String(entry.payload.name ?? "shell"), entry.payload.input ?? entry.payload.arguments ?? entry.payload.action, time);
        if (wait) pending.push(wait);
      }
    }
    // Codex reports running totals, so the newest report is the session's total.
    const total = type === "token_count" ? entry.payload?.info?.total_token_usage : undefined;
    if (total && out.tokens === undefined) out.tokens = Math.max(0, (total.input_tokens ?? 0) - (total.cached_input_tokens ?? 0)) + (total.output_tokens ?? 0);
    if (!decided && entry.type === "event_msg" && (type === "error" || type === "stream_error") && /usage limit|rate limit/i.test(JSON.stringify(entry.payload).slice(0, 2000))) {
      out.state = "limited";
      out.note = short(entry.payload?.message ?? entry.payload?.error?.message ?? "Usage limit reached", 160);
      decided = true;
    }
    if (!decided && entry.type === "event_msg" && (type === "task_complete" || type === "turn_aborted" || type === "task_started" || type === "user_message")) {
      out.state = type === "task_complete" || type === "turn_aborted" ? "waiting" : "working";
      decided = true;
    }
    if (!out.activity && entry.type === "response_item" && (type === "custom_tool_call" || type === "function_call" || type === "local_shell_call")) {
      let input: any = entry.payload.input ?? entry.payload.arguments;
      if (typeof input === "string") input = parse(input) ?? { command: input };
      out.activity = describeTool(entry.payload.name ?? "shell", input);
      decided ||= true; // a tool call after the last marker still means work in progress
    }
    if (entry.type === "turn_context" && !out.model) out.model = entry.payload?.model;
    if (decided && !inTurn && out.activity && out.model && out.tokens !== undefined) break;
  }
  if (out.state === "working" && pending.length) out.pending = pending.reverse();
  return out;
}

/** How long after its last write a Claude session is still looked into for live sub-agents. */
const SESSION_SCAN_MS = 24 * 60 * 60_000;

const recentFiles = (edits: { file: string; at: number }[], now: number) => [...new Set(edits.filter((edit) => now - edit.at < EDIT_WINDOW_MS).map((edit) => edit.file))];

/** A turn that has been silent for long is stuck, unless it is waiting on a command that is still running. */
const settle = (state: "working" | "waiting" | "limited", lastAt: number, now: number, waits: Wait[] = []): LiveAgent["state"] =>
  state === "working" && now - lastAt > STALLED_MS && !waits.some((wait) => now - wait.since < BACKGROUND_KEPT_MS) ? "stalled" : state;

// ---- what says a session is still running ----

/** A running Claude Code session, as the file it writes for itself says. */
export interface SessionProcess {
  pid: number;
  sessionId: string;
  /** When the process started, a Windows FILETIME as text. */
  procStart?: string;
  /** "busy" while a turn is in progress, "idle" while it waits for its user. */
  status?: string;
  statusAt?: number;
  cwd?: string;
  kind?: string;
}

/**
 * The sessions Claude Code says are running, by session id; `undefined` when it keeps no such
 * folder (a version before it did). A file can outlive its process after a crash: whether the
 * process is still there is asked separately.
 */
export async function readSessionProcesses(dir: string): Promise<Map<string, SessionProcess[]> | undefined> {
  const names = await readdir(dir).catch(() => undefined);
  if (!names) return undefined;
  const out = new Map<string, SessionProcess[]>();
  await Promise.all(names.filter((name) => /^\d+\.json$/.test(name)).map(async (name) => {
    const data = parse(await readFile(join(dir, name), "utf8").catch(() => ""));
    if (!data || typeof data.sessionId !== "string" || !Number.isInteger(data.pid)) return;
    const found: SessionProcess = {
      pid: data.pid, sessionId: data.sessionId, procStart: typeof data.procStart === "string" ? data.procStart : undefined,
      status: typeof data.status === "string" ? data.status : undefined, statusAt: Number(data.statusUpdatedAt ?? data.updatedAt) || undefined,
      cwd: typeof data.cwd === "string" ? data.cwd : undefined, kind: typeof data.kind === "string" ? data.kind : undefined,
    };
    out.set(found.sessionId, [...(out.get(found.sessionId) ?? []), found]);
  }));
  return out;
}

/** Zed's databases, one per release channel. */
function zedDatabases(): string[] {
  const base = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Zed", "db") : "";
  if (!base || !existsSync(base)) return [];
  try {
    return readdirSync(base).filter((name) => name !== "0-global").map((name) => join(base, name, "db.sqlite")).filter((path) => existsSync(path));
  } catch {
    return [];
  }
}

/** Codex's state database; its name carries a version number. */
function codexDatabase(home = join(homedir(), ".codex")): string | undefined {
  try {
    return readdirSync(home).filter((name) => /^state_\d+\.sqlite$/.test(name)).sort((a, b) => Number(b.match(/\d+/)![0]) - Number(a.match(/\d+/)![0])).map((name) => join(home, name))[0];
  } catch {
    return undefined;
  }
}

/**
 * The ids among `ids` that a database marks as archived: Zed's agent threads (`sidebar_threads`) and
 * Codex's threads (`threads`) both keep such a mark, set when the user closes the thread. The
 * database is opened read-only, for one short query, so the program that owns it is not held up.
 * Anything unexpected (no database, an older layout) simply means nothing is known.
 */
export function archivedIn(path: string | undefined, table: "zed" | "codex", ids: string[]): Set<string> {
  const out = new Set<string>();
  if (!path || !ids.length || !existsSync(path)) return out;
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    const marks = ids.slice(0, 400).map(() => "?").join(",");
    const sql = table === "zed" ? `select session_id as id from sidebar_threads where archived = 1 and session_id in (${marks})` : `select id from threads where archived = 1 and id in (${marks})`;
    for (const row of db.query(sql).all(...ids.slice(0, 400)) as { id: string }[]) out.add(row.id);
  } catch {
    // busy, locked or laid out differently: nothing is known
  } finally {
    db?.close();
  }
  return out;
}

/** What the scan knows about which sessions are still running, beyond their logs. */
interface Signals {
  /** Claude Code's running sessions; undefined where it keeps no record of them. */
  claude?: Map<string, SessionProcess[]>;
  alive: (pid: number, procStart?: string) => boolean;
  /** Ids of sessions their editor shows as closed. */
  closed: (ids: string[]) => Set<string>;
  codexClosed: (ids: string[]) => Set<string>;
  /** Whether any Codex program is running; undefined when that cannot be told. */
  codexRunning?: boolean;
}

/** A pending tool call that is worth showing: old enough to be more than a quick step. */
const pendingWaits = (pending: ReturnType<typeof readClaudeTail>["pending"], now: number): Wait[] =>
  (pending ?? []).filter((call) => now - call.at >= MIN_WAIT_MS && now - call.at < BACKGROUND_KEPT_MS).flatMap((call) => claudeWait(call.id, call.name, call.input, call.at) ?? []);

async function claudeAgents(now: number, root: string, signals: Signals): Promise<LiveAgent[]> {
  const out: LiveAgent[] = [];
  /** Sessions that wait for their user, and may have had their thread closed. */
  const idleSessions = new Set<string>();
  const projects = await readdir(root, { withFileTypes: true }).catch(() => []);
  await Promise.all(projects.filter((dir) => dir.isDirectory()).map(async (dir) => {
    const folder = join(root, dir.name);
    const files = await readdir(folder).catch(() => [] as string[]);
    await Promise.all(files.filter((name) => name.endsWith(".jsonl")).map(async (name) => {
      const path = join(folder, name);
      const sessionId = basename(name, ".jsonl");
      const info = await stat(path).catch(() => undefined);
      // A session untouched for a day has no agent still working: its folder of sub-agents is not
      // read at all. With hundreds of old sessions this keeps each scan to the few that matter.
      if (!info || now - info.mtimeMs > SESSION_SCAN_MS) return;
      // Where Claude Code records its running sessions, the record decides: a session whose process
      // has ended is gone, with its sub-agents, however recently its log was written. One with no
      // record at all is believed only while its log is fresh (see PIDLESS_GRACE_MS).
      const records = signals.claude?.get(sessionId) ?? [];
      const proc = records.find((record) => signals.alive(record.pid, record.procStart));
      if (signals.claude && !proc && (records.length || now - info.mtimeMs > PIDLESS_GRACE_MS)) return;
      const busy = proc?.status === "busy";
      // Sub-agents write to their own files, so a session can look quiet while its agents work.
      const subDir = join(folder, sessionId, "subagents");
      const subFiles = (await readdir(subDir).catch(() => [] as string[])).filter((file) => file.endsWith(".jsonl"));
      const subs = (await Promise.all(subFiles.map(async (file) => ({ file, info: await stat(join(subDir, file)).catch(() => undefined) })))).filter((sub) => sub.info && now - sub.info.mtimeMs < WINDOW_MS);
      if (!info || (now - info.mtimeMs > BACKGROUND_KEPT_MS && !subs.length && !busy)) return;

      const seen = readClaudeTail(await tail(path, info.size).catch(() => []));
      if (!seen.background) countBackground(seen, await runningCommands(path, info.size, now).catch(() => []));
      // A quiet session stays listed only while a command it started is still running, or while its process says it is busy.
      if (now - info.mtimeMs > WINDOW_MS && !subs.length && !seen.background && !busy) return;
      // The process's own word on whether a turn is in progress beats the log's last lines, unless the log is newer.
      if (proc && (proc.statusAt ?? 0) >= (seen.lastAt ?? 0) - 1000) {
        if (proc.status === "busy" && seen.state === "waiting") seen.state = "working";
        // Idle while the log looks mid-turn: the turn was interrupted, or a tool never answered.
        if (proc.status === "idle" && seen.state === "working" && !seen.background) {
          seen.state = "waiting";
          seen.pending = undefined;
        }
      }
      const cwd = seen.cwd ?? proc?.cwd ?? "";
      const lastAt = Math.max(seen.lastAt ?? 0, info.mtimeMs);
      const id = `claude:${sessionId}`;
      const children: LiveAgent[] = [];
      for (const sub of subs) {
        const agentId = basename(sub.file, ".jsonl").replace(/^agent-/, "");
        const meta = parse(await readFile(join(subDir, sub.file.replace(/\.jsonl$/, ".meta.json")), "utf8").catch(() => "")) ?? {};
        const subPath = join(subDir, sub.file);
        const state = readClaudeTail(await tail(subPath, sub.info!.size, 96 * 1024).catch(() => []));
        const subLast = Math.max(state.lastAt ?? 0, sub.info!.mtimeMs);
        // A sub-agent has no user to wait for: once its answer is written, it is finished.
        const finished = state.state === "waiting";
        const limited = state.state === "limited";
        if (finished && now - subLast > DONE_KEPT_MS) continue;
        const waits = finished ? [] : sortWaits([...pendingWaits(state.pending, now), ...backgroundWaits(state.running)]);
        children.push({
          id: `${id}/${agentId}`, provider: "claude", kind: "subagent", parentId: id, sessionId, log: subPath,
          cwd: meta.worktreePath ?? state.cwd ?? cwd, project: projectRoot(cwd),
          title: short(meta.description, 90) || "Sub-agent",
          state: finished ? "done" : limited ? "limited" : settle("working", subLast, now, waits), note: state.note,
          activity: finished ? undefined : state.activity,
          startedAt: sub.info!.birthtimeMs || undefined, lastAt: subLast,
          model: meta.model ?? state.model, branch: meta.worktreeBranch ?? state.branch,
          source: "editor", role: typeof meta.agentType === "string" ? meta.agentType : undefined,
          tokens: await countClaudeTokens(subPath, sub.info!.size).catch(() => undefined),
          files: recentFiles(state.edits, now),
          ...(waits.length ? { waits } : {}), pid: proc?.pid, procStart: proc?.procStart,
        });
      }
      const waits = seen.state === "working" ? sortWaits([...pendingWaits(seen.pending, now), ...backgroundWaits(seen.running)]) : backgroundWaits(seen.running);
      const busyChildren = children.filter((child) => child.state === "working");
      const state = seen.background ? "working" : settle(seen.state, Math.max(lastAt, ...busyChildren.map((child) => child.lastAt)), now, waits);
      const everLast = Math.max(lastAt, ...children.map((child) => child.lastAt));
      // A session waiting for its user leaves the map after a while (and at once when its thread was
      // closed, see below). Not while agents it started are still at work: it waits for them, not for the user.
      const idle = state === "waiting" && !busyChildren.length;
      if (idle && now - everLast > IDLE_GRACE_MS) return;
      if (idle) idleSessions.add(sessionId);
      out.push({
        id, provider: "claude", kind: "session", sessionId, log: path, cwd, project: projectRoot(cwd),
        title: seen.title ?? seen.prompt ?? "Claude session", prompt: seen.prompt,
        // A session that is quiet because its sub-agents are busy is not stuck: their activity counts as its own.
        // Nor is one that is quiet because it waits for a command it left running.
        state,
        note: seen.note,
        activity: seen.state === "working" ? seen.activity : undefined,
        startedAt: info.birthtimeMs || undefined, lastAt: everLast,
        model: seen.model, branch: seen.branch,
        source: seen.entrypoint === "cli" ? "terminal" : "editor",
        tokens: await countClaudeTokens(path, info.size).catch(() => undefined),
        files: recentFiles(seen.edits, now),
        ...(waits.length ? { waits: sortWaits(waits) } : {}), pid: proc?.pid, procStart: proc?.procStart,
      }, ...children);
    }));
  }));
  // A waiting session whose thread the user closed in the editor is gone, with whatever finished under it. Asked once for all of them.
  const closed = signals.closed([...idleSessions]);
  return closed.size ? out.filter((agent) => !closed.has(agent.sessionId)) : out;
}

async function codexAgents(now: number, root: string, signals: Signals): Promise<LiveAgent[]> {
  const out: LiveAgent[] = [];
  // With no Codex program running at all, no Codex session can be alive, whatever its log says.
  if (signals.codexRunning === false) return out;
  // Rollouts are filed by the day they started; a session rarely runs for more than two days.
  const days = [0, 1, 2].map((back) => {
    const day = new Date(now - back * 86_400_000);
    return join(root, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
  });
  await Promise.all(days.map(async (folder) => {
    const files = (await readdir(folder).catch(() => [] as string[])).filter((name) => name.startsWith("rollout-") && name.endsWith(".jsonl"));
    await Promise.all(files.map(async (name) => {
      const path = join(folder, name);
      const info = await stat(path).catch(() => undefined);
      if (!info || now - info.mtimeMs > WINDOW_MS) return;
      // The first line holds the session's identity. It also holds the whole system prompt, so it is long.
      const first = (await head(path).catch(() => "")).split("\n")[0] ?? "";
      const meta = parse(first)?.payload ?? {
        id: first.match(/"id":"([^"]+)"/)?.[1], cwd: parse(`"${first.match(/"cwd":"((?:[^"\\]|\\.)*)"/)?.[1] ?? ""}"`),
        originator: first.match(/"originator":"([^"]+)"/)?.[1],
      };
      if (!meta.id) return;
      const seen = readCodexTail(await tail(path, info.size).catch(() => []));
      const lastAt = Math.max(seen.lastAt ?? 0, info.mtimeMs);
      const cwd = typeof meta.cwd === "string" ? meta.cwd : "";
      // A session another Codex session spawned names its parent.
      const parent = meta.source?.subagent?.thread_spawn?.parent_thread_id ?? meta.forked_from_id;
      const originator = String(meta.originator ?? "").toLowerCase();
      const waits = sortWaits((seen.pending ?? []).filter((wait) => now - wait.since >= MIN_WAIT_MS));
      out.push({
        id: `codex:${meta.id}`, provider: "codex", kind: parent ? "subagent" : "session", parentId: parent ? `codex:${parent}` : undefined,
        sessionId: meta.id, log: path, cwd, project: projectRoot(cwd), title: short(meta.agent_nickname, 90) || "Codex session",
        state: settle(seen.state, lastAt, now, waits), note: seen.note, activity: seen.state === "working" ? seen.activity : undefined,
        startedAt: Date.parse(meta.timestamp) || info.birthtimeMs || undefined, lastAt, model: seen.model, branch: meta.git?.branch,
        source: originator === "switchyard" ? "switchyard" : originator.includes("desktop") ? "desktop" : originator.includes("cli") || originator.includes("tui") || originator.includes("exec") ? "terminal" : "editor",
        role: typeof meta.agent_role === "string" ? meta.agent_role : undefined,
        tokens: seen.tokens,
        ...(waits.length ? { waits } : {}),
      });
    }));
  }));
  // A thread closed in Codex is gone, unless it is in the middle of a turn; one that has waited for its user a while leaves too.
  const closed = signals.codexClosed(out.map((agent) => agent.sessionId));
  const kept = out.filter((agent) => agent.state === "working" || agent.state === "stalled" || agent.state === "limited" || (!closed.has(agent.sessionId) && !(agent.state === "waiting" && now - agent.lastAt > IDLE_GRACE_MS && !out.some((other) => other.parentId === agent.id && other.state === "working"))));
  // A parent that is no longer live cannot be drawn; such a session stands on its own.
  const ids = new Set(kept.map((agent) => agent.id));
  for (const agent of kept) if (agent.parentId && !ids.has(agent.parentId)) agent.parentId = undefined;
  return kept;
}

export interface LiveOptions {
  claudeRoot?: string;
  codexRoot?: string;
  now?: number;
  /**
   * Where Claude Code writes a file per running session. Defaults to ~/.claude/sessions with the
   * default roots; with a `claudeRoot` of its own, none (the logs alone decide), unless given.
   */
  sessionsRoot?: string | null;
  /** Whether the process `pid`, started at `procStart`, is still running. */
  alive?: (pid: number, procStart?: string) => boolean;
  /** Zed's databases, for threads the user closed. Defaults to Zed's own with the default roots. */
  zedDatabases?: string[];
  /** Codex's state database, for archived threads. Defaults to Codex's own with the default roots. */
  codexDatabase?: string | null;
  /** Whether any Codex program is running. Defaults to asking Windows with the default roots. */
  codexRunning?: () => boolean | undefined;
}

/** Listing every process takes a few hundredths of a second; whether Codex runs is asked again only this often. */
let codexLook = { at: 0, running: undefined as boolean | undefined };
const codexSeen = (now: number) => {
  if (Math.abs(now - codexLook.at) > 15_000) codexLook = { at: now, running: codexRunning() };
  return codexLook.running;
};

/** Every agent session found alive on this computer, newest activity first. */
export async function scanLive(options: LiveOptions = {}): Promise<LiveAgent[]> {
  const now = options.now ?? Date.now();
  const claudeRoot = options.claudeRoot ?? join(homedir(), ".claude", "projects");
  const codexRoot = options.codexRoot ?? join(homedir(), ".codex", "sessions");
  const sessionsRoot = options.sessionsRoot === null ? undefined : options.sessionsRoot ?? (options.claudeRoot ? undefined : join(dirname(claudeRoot), "sessions"));
  const zed = options.zedDatabases ?? (options.claudeRoot ? [] : zedDatabases());
  const codexDb = options.codexDatabase === null ? undefined : options.codexDatabase ?? (options.codexRoot ? undefined : codexDatabase(dirname(codexRoot)));
  const signals: Signals = {
    claude: sessionsRoot ? await readSessionProcesses(sessionsRoot) : undefined,
    alive: options.alive ?? sameProcess,
    closed: (ids) => {
      const out = new Set<string>();
      for (const db of zed) for (const id of archivedIn(db, "zed", ids)) out.add(id);
      return out;
    },
    codexClosed: (ids) => archivedIn(codexDb, "codex", ids),
    codexRunning: options.codexRunning ? options.codexRunning() : options.codexRoot ? undefined : codexSeen(now),
  };
  const [claude, codex] = await Promise.all([
    claudeAgents(now, claudeRoot, signals).catch(() => []),
    codexAgents(now, codexRoot, signals).catch(() => []),
  ]);
  return [...claude, ...codex].sort((a, b) => b.lastAt - a.lastAt);
}

/** Keeps a recent scan at hand, so many readers cost one scan. */
// ---- who delegated a task ----
// A task that an agent delegated through Switchyard's tools names the kind of agent, not which of
// its sessions. The session's own log does: it holds the call, and the answer with the task's id.

/** One call of Switchyard's "delegate" tool, as a conversation log records it. */
export interface Delegation {
  /** The tool's id for the call, which its answer refers to. */
  call: string;
  at: number;
  /** What the worker was asked. */
  prompt: string;
  /** What came back: it names the task that was made. Missing while the call is still waiting. */
  result?: string;
}

const DELEGATE = /(^|[_.:/-])delegate$/i;
const textOf = (content: any): string => (typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => (typeof part === "string" ? part : part?.text ?? "")).join("\n") : content?.text ?? "");

/** Adds to `into` the delegations these lines of a Claude or Codex log hold, and the answers to ones already known. */
export function readDelegations(lines: string[], into: Map<string, Delegation> = new Map()): Map<string, Delegation> {
  for (const line of lines) {
    // Most lines are neither; parsing only the ones that can be keeps a long log quick to read.
    if (!line.includes("delegate") && ![...into.values()].some((known) => known.result === undefined && line.includes(known.call))) continue;
    const entry = parse(line);
    if (!entry) continue;
    const at = Date.parse(entry.timestamp) || 0;
    for (const part of Array.isArray(entry.message?.content) ? entry.message.content : []) {
      if (part?.type === "tool_use" && typeof part.id === "string" && DELEGATE.test(String(part.name)) && typeof part.input?.task === "string") into.set(part.id, { call: part.id, at, prompt: part.input.task });
      else if (part?.type === "tool_result" && into.has(part.tool_use_id)) into.get(part.tool_use_id)!.result = textOf(part.content);
    }
    const payload = entry.payload;
    if (entry.type !== "response_item" || !payload) continue;
    const call = payload.call_id ?? payload.id;
    if (typeof call !== "string") continue;
    if ((payload.type === "function_call" || payload.type === "custom_tool_call" || payload.type === "mcp_tool_call") && DELEGATE.test(String(payload.name ?? payload.tool))) {
      let input: any = payload.arguments ?? payload.input;
      if (typeof input === "string") input = parse(input);
      if (typeof input?.task === "string") into.set(call, { call, at, prompt: input.task });
    } else if (/output|result/.test(String(payload.type)) && into.has(call)) {
      into.get(call)!.result = textOf(payload.output ?? payload.result ?? payload.content);
    }
  }
  return into;
}

/** Which of these delegations made the task: the one whose answer names it, or one still waiting that asked for exactly this. */
export function delegationOf(task: { id: string; prompt: string; createdAt: number }, found: Iterable<Delegation>): Delegation | undefined {
  let waiting: Delegation | undefined;
  for (const one of found) {
    if (one.result !== undefined) {
      if (new RegExp(`\\b${task.id}\\b`).test(one.result)) return one;
    } else if (one.prompt === task.prompt && one.at <= task.createdAt + 5000 && task.createdAt - one.at < 30 * 60_000 && (!waiting || one.at > waiting.at)) {
      waiting = one;
    }
  }
  return waiting;
}

/** Reads logs for delegations, each log only as far as it has grown since the last look. */
export class DelegationReader {
  private logs = new Map<string, { offset: number; rest: string; found: Map<string, Delegation> }>();

  async read(path: string): Promise<Delegation[]> {
    const info = await stat(path).catch(() => undefined);
    if (!info) return [];
    let log = this.logs.get(path);
    // A log that shrank was replaced: start over.
    if (!log || info.size < log.offset) this.logs.set(path, (log = { offset: 0, rest: "", found: new Map() }));
    if (info.size > log.offset) {
      const handle = await open(path, "r");
      try {
        const buffer = Buffer.alloc(Math.min(info.size - log.offset, 8 * 1024 * 1024));
        // A read can end in the middle of a character; the decoder holds the piece until the rest arrives.
        const decoder = new StringDecoder("utf8");
        while (log.offset < info.size) {
          const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, info.size - log.offset), log.offset);
          if (!bytesRead) break;
          log.offset += bytesRead;
          const lines = (log.rest + decoder.write(buffer.subarray(0, bytesRead))).split("\n");
          // The last piece is a line still being written, or one cut by the end of this read.
          log.rest = lines.pop() ?? "";
          readDelegations(lines, log.found);
        }
      } finally {
        await handle.close();
      }
    }
    return [...log.found.values()];
  }

  /** Forgets logs that are no longer of interest. */
  keep(paths: Set<string>): void {
    for (const path of this.logs.keys()) if (!paths.has(path)) this.logs.delete(path);
  }
}

export class LiveService {
  private cache: { at: number; agents: LiveAgent[] } = { at: 0, agents: [] };
  private running?: Promise<LiveAgent[]>;

  constructor(
    /** Better titles for sessions, from the history index: their first prompt. */
    private titleOf: (sessionId: string) => string | undefined = () => undefined,
  ) {}

  async agents(): Promise<LiveAgent[]> {
    if (Date.now() - this.cache.at < CACHE_MS) return this.cache.agents;
    this.running ??= scanLive()
      .then((agents) => {
        for (const agent of agents) {
          if (agent.kind !== "session") continue;
          // A session's first prompt says what it is about; the tool's own title is often vague.
          const first = this.titleOf(agent.sessionId);
          if (first) agent.title = first.slice(0, 90);
        }
        this.cache = { at: Date.now(), agents };
        return agents;
      })
      .finally(() => (this.running = undefined));
    return this.running;
  }

  /** The last scan, without waiting for a new one. Starts one if it has grown old. */
  peek(): LiveAgent[] {
    if (Date.now() - this.cache.at >= CACHE_MS) void this.agents().catch(() => {});
    return this.cache.agents;
  }
}
