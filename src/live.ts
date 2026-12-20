// Agents that are working on this computer right now, whoever started them.
//
// Switchyard knows the tasks it started itself. Everything else (a Claude Code session in
// Zed or in a terminal, the sub-agents such a session spawns, a Codex session) is found by
// reading the session logs those tools write as they go: a log that was written to in the
// last minutes belongs to a session that is alive, and its last lines say what it is doing.
// Only the ends of the files are read, without blocking, so this is cheap enough to repeat
// every few seconds. Nothing is written and nothing leaves the machine.
import { open, readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { basename, join } from "node:path";
import { projectRoot } from "./roots";

/** A session with no activity for this long is not shown any more. */
const WINDOW_MS = 20 * 60_000;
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

interface Command { what: string; at: number }
const commandLog = new Map<string, { offset: number; running: Map<string, Command> }>();
/** How far back a log is read the first time it is looked at for commands left running. */
const COMMAND_SCAN_BYTES = 8 * 1024 * 1024;

/** A background command started on this line of a log, if any. */
function startedOn(line: string): ({ id: string } & Command)[] {
  const moved = line.includes("moved to the background");
  if (!moved && !line.includes('"run_in_background":true')) return [];
  const entry = parse(line);
  const content = Array.isArray(entry?.message?.content) ? entry.message.content : [];
  const at = Date.parse(entry?.timestamp);
  const out: ({ id: string } & Command)[] = [];
  for (const part of content) {
    if (entry.type === "assistant" && part?.type === "tool_use" && part.input?.run_in_background === true && typeof part.id === "string") out.push({ id: part.id, what: short(part.input.description, 80) || describeTool(part.name, part.input), at });
    // A command that ran past its time limit is moved to the background and keeps running.
    if (entry.type === "user" && moved && part?.type === "tool_result" && typeof part.tool_use_id === "string") out.push({ id: part.tool_use_id, what: "a long-running command", at });
  }
  return out;
}
const reportedOn = (line: string) => (line.includes("tool-use-id>") ? [...line.matchAll(/tool-use-id>(toolu_\w+)/g)].map((match) => match[1]!) : []);

/**
 * The commands a session left running in the background that have not reported back. A busy
 * session writes megabytes between starting a command and ending its turn, so the end of the log
 * is not enough: the log is followed from where the last look stopped, and only its new part is read.
 */
async function runningCommands(path: string, size: number, now: number): Promise<Command[]> {
  let known = commandLog.get(path);
  if (!known || known.offset > size) known = { offset: Math.max(0, size - COMMAND_SCAN_BYTES), running: new Map() };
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
          for (const command of startedOn(line)) known.running.set(command.id, command);
        }
        known.offset += end + 1;
      }
    } finally {
      await handle.close();
    }
  }
  if (commandLog.size > 300) for (const key of [...commandLog.keys()].slice(0, 100)) commandLog.delete(key);
  commandLog.set(path, known);
  return [...known.running.values()].filter((command) => now - command.at < BACKGROUND_KEPT_MS).sort((a, b) => b.at - a.at);
}

/** A turn that is over while something the session started is still running, and will bring it back, is not "waiting for you". */
function countBackground(out: ReturnType<typeof readClaudeTail>, running: Command[]): void {
  if (!running.length || out.state !== "waiting") return;
  out.state = "working";
  out.background = running.length;
  out.activity = `In the background: ${running[0]!.what}${running.length > 1 ? ` and ${running.length - 1} more` : ""}`;
}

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

const short = (text: unknown, max = 120) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const fileName = (path: unknown) => (typeof path === "string" ? path.split(/[\\/]/).filter(Boolean).slice(-2).join("/") : "");

/** A tool call in a few words: the tool and what it was pointed at. */
export function describeTool(name: string, input: any): string {
  const target = fileName(input?.file_path ?? input?.path ?? input?.notebook_path) || short(input?.description ?? input?.command ?? input?.pattern ?? input?.query ?? input?.url ?? input?.prompt, 60);
  return target ? `${name} ${target}` : name;
}

/** What the end of a Claude Code log says about the session or sub-agent that writes it. */
export function readClaudeTail(lines: string[]): { state: "working" | "waiting" | "limited"; background?: number; note?: string; activity?: string; cwd?: string; branch?: string; model?: string; entrypoint?: string; lastAt?: number; title?: string; prompt?: string; edits: { file: string; at: number }[] } {
  const out: ReturnType<typeof readClaudeTail> = { state: "working", edits: [] };
  let decided = false;
  // Commands the session left running in the background, and the ones that have reported back since.
  const reported = new Set<string>();
  const started: ({ id: string } & Command)[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    for (const id of reportedOn(line)) reported.add(id);
    started.push(...startedOn(line));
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
    } else if (!decided) {
      // A prompt or a tool result was the last thing written: the model is working on it.
      out.state = "working";
      decided = true;
    }
    // Everything about its state is known; older lines only matter while they can hold a recent edit.
    if (decided && out.activity && out.cwd && out.model && Number.isFinite(time) && (out.lastAt ?? 0) - time > EDIT_WINDOW_MS) break;
  }
  countBackground(out, started.filter((command) => !reported.has(command.id) && (out.lastAt ?? 0) - command.at < BACKGROUND_KEPT_MS));
  return out;
}

/** What the end of a Codex rollout says about its session. */
export function readCodexTail(lines: string[]): { state: "working" | "waiting" | "limited"; note?: string; activity?: string; lastAt?: number; model?: string; tokens?: number } {
  const out: ReturnType<typeof readCodexTail> = { state: "working" };
  let decided = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const entry = parse(lines[i]!);
    if (!entry) continue;
    const time = Date.parse(entry.timestamp);
    if (!out.lastAt && Number.isFinite(time)) out.lastAt = time;
    const type = entry.payload?.type;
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
    if (decided && out.activity && out.model && out.tokens !== undefined) break;
  }
  return out;
}

/** How long after its last write a Claude session is still looked into for live sub-agents. */
const SESSION_SCAN_MS = 24 * 60 * 60_000;

const recentFiles = (edits: { file: string; at: number }[], now: number) => [...new Set(edits.filter((edit) => now - edit.at < EDIT_WINDOW_MS).map((edit) => edit.file))];

const settle = (state: "working" | "waiting" | "limited", lastAt: number, now: number): LiveAgent["state"] => (state === "working" && now - lastAt > STALLED_MS ? "stalled" : state);

async function claudeAgents(now: number, root: string): Promise<LiveAgent[]> {
  const out: LiveAgent[] = [];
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
      // Sub-agents write to their own files, so a session can look quiet while its agents work.
      const subDir = join(folder, sessionId, "subagents");
      const subFiles = (await readdir(subDir).catch(() => [] as string[])).filter((file) => file.endsWith(".jsonl"));
      const subs = (await Promise.all(subFiles.map(async (file) => ({ file, info: await stat(join(subDir, file)).catch(() => undefined) })))).filter((sub) => sub.info && now - sub.info.mtimeMs < WINDOW_MS);
      if (!info || (now - info.mtimeMs > BACKGROUND_KEPT_MS && !subs.length)) return;

      const seen = readClaudeTail(await tail(path, info.size).catch(() => []));
      if (!seen.background) countBackground(seen, await runningCommands(path, info.size, now).catch(() => []));
      // A quiet session stays listed only while a command it started is still running.
      if (now - info.mtimeMs > WINDOW_MS && !subs.length && !seen.background) return;
      const cwd = seen.cwd ?? "";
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
        children.push({
          id: `${id}/${agentId}`, provider: "claude", kind: "subagent", parentId: id, sessionId, log: subPath,
          cwd: meta.worktreePath ?? state.cwd ?? cwd, project: projectRoot(cwd),
          title: short(meta.description, 90) || "Sub-agent",
          state: finished ? "done" : limited ? "limited" : settle("working", subLast, now), note: state.note,
          activity: finished ? undefined : state.activity,
          startedAt: sub.info!.birthtimeMs || undefined, lastAt: subLast,
          model: meta.model ?? state.model, branch: meta.worktreeBranch ?? state.branch,
          source: "editor", role: typeof meta.agentType === "string" ? meta.agentType : undefined,
          tokens: await countClaudeTokens(subPath, sub.info!.size).catch(() => undefined),
          files: recentFiles(state.edits, now),
        });
      }
      out.push({
        id, provider: "claude", kind: "session", sessionId, log: path, cwd, project: projectRoot(cwd),
        title: seen.title ?? seen.prompt ?? "Claude session", prompt: seen.prompt,
        // A session that is quiet because its sub-agents are busy is not stuck: their activity counts as its own.
        // Nor is one that is quiet because it waits for a command it left running.
        state: seen.background ? "working" : settle(seen.state, Math.max(lastAt, ...children.filter((child) => child.state === "working").map((child) => child.lastAt)), now),
        note: seen.note,
        activity: seen.state === "working" ? seen.activity : undefined,
        startedAt: info.birthtimeMs || undefined, lastAt: Math.max(lastAt, ...children.map((child) => child.lastAt)),
        model: seen.model, branch: seen.branch,
        source: seen.entrypoint === "cli" ? "terminal" : "editor",
        tokens: await countClaudeTokens(path, info.size).catch(() => undefined),
        files: recentFiles(seen.edits, now),
      }, ...children);
    }));
  }));
  return out;
}

async function codexAgents(now: number, root: string): Promise<LiveAgent[]> {
  const out: LiveAgent[] = [];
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
      out.push({
        id: `codex:${meta.id}`, provider: "codex", kind: parent ? "subagent" : "session", parentId: parent ? `codex:${parent}` : undefined,
        sessionId: meta.id, log: path, cwd, project: projectRoot(cwd), title: short(meta.agent_nickname, 90) || "Codex session",
        state: settle(seen.state, lastAt, now), note: seen.note, activity: seen.state === "working" ? seen.activity : undefined,
        startedAt: Date.parse(meta.timestamp) || info.birthtimeMs || undefined, lastAt, model: seen.model, branch: meta.git?.branch,
        source: originator === "switchyard" ? "switchyard" : originator.includes("desktop") ? "desktop" : originator.includes("cli") || originator.includes("tui") ? "terminal" : "editor",
        role: typeof meta.agent_role === "string" ? meta.agent_role : undefined,
        tokens: seen.tokens,
      });
    }));
  }));
  // A parent that is no longer live cannot be drawn; such a session stands on its own.
  const ids = new Set(out.map((agent) => agent.id));
  for (const agent of out) if (agent.parentId && !ids.has(agent.parentId)) agent.parentId = undefined;
  return out;
}

export interface LiveOptions {
  claudeRoot?: string;
  codexRoot?: string;
  now?: number;
}

/** Every agent session found alive on this computer, newest activity first. */
export async function scanLive(options: LiveOptions = {}): Promise<LiveAgent[]> {
  const now = options.now ?? Date.now();
  const [claude, codex] = await Promise.all([
    claudeAgents(now, options.claudeRoot ?? join(homedir(), ".claude", "projects")).catch(() => []),
    codexAgents(now, options.codexRoot ?? join(homedir(), ".codex", "sessions")).catch(() => []),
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
