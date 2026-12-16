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
import { basename, join } from "node:path";

/** A session with no activity for this long is not shown any more. */
const WINDOW_MS = 20 * 60_000;
/** A session in the middle of a turn that has written nothing for this long has probably died or is stuck. */
const STALLED_MS = 12 * 60_000;
/** A sub-agent that finished stays visible this long, so its result is not missed. */
const DONE_KEPT_MS = 10 * 60_000;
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
  state: "working" | "waiting" | "done" | "stalled";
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
  /** The Switchyard task this session belongs to, when Switchyard started it. */
  taskId?: string;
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
export function readClaudeTail(lines: string[]): { state: "working" | "waiting"; activity?: string; cwd?: string; branch?: string; model?: string; entrypoint?: string; lastAt?: number; title?: string; prompt?: string } {
  const out: ReturnType<typeof readClaudeTail> = { state: "working" };
  let decided = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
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
        decided = true;
      }
      if (!out.activity) {
        const call = content.findLast((part: any) => part?.type === "tool_use");
        if (call) out.activity = describeTool(call.name, call.input);
      }
    } else if (!decided) {
      // A prompt or a tool result was the last thing written: the model is working on it.
      out.state = "working";
      decided = true;
    }
    if (decided && out.activity && out.cwd && out.model) break;
  }
  return out;
}

/** What the end of a Codex rollout says about its session. */
export function readCodexTail(lines: string[]): { state: "working" | "waiting"; activity?: string; lastAt?: number; model?: string } {
  const out: ReturnType<typeof readCodexTail> = { state: "working" };
  let decided = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const entry = parse(lines[i]!);
    if (!entry) continue;
    const time = Date.parse(entry.timestamp);
    if (!out.lastAt && Number.isFinite(time)) out.lastAt = time;
    const type = entry.payload?.type;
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
    if (decided && out.activity && out.model) break;
  }
  return out;
}

const settle = (state: "working" | "waiting", lastAt: number, now: number): LiveAgent["state"] => (state === "working" && now - lastAt > STALLED_MS ? "stalled" : state);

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
      // Sub-agents write to their own files, so a session can look quiet while its agents work.
      const subDir = join(folder, sessionId, "subagents");
      const subFiles = (await readdir(subDir).catch(() => [] as string[])).filter((file) => file.endsWith(".jsonl"));
      const subs = (await Promise.all(subFiles.map(async (file) => ({ file, info: await stat(join(subDir, file)).catch(() => undefined) })))).filter((sub) => sub.info && now - sub.info.mtimeMs < WINDOW_MS);
      if (!info || (now - info.mtimeMs > WINDOW_MS && !subs.length)) return;

      const seen = readClaudeTail(await tail(path, info.size).catch(() => []));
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
        if (finished && now - subLast > DONE_KEPT_MS) continue;
        children.push({
          id: `${id}/${agentId}`, provider: "claude", kind: "subagent", parentId: id, sessionId,
          cwd: meta.worktreePath ?? state.cwd ?? cwd, project: cwd,
          title: short(meta.description, 90) || "Sub-agent",
          state: finished ? "done" : settle("working", subLast, now),
          activity: finished ? undefined : state.activity,
          startedAt: sub.info!.birthtimeMs || undefined, lastAt: subLast,
          model: meta.model ?? state.model, branch: meta.worktreeBranch ?? state.branch,
          source: "editor", role: typeof meta.agentType === "string" ? meta.agentType : undefined,
        });
      }
      out.push({
        id, provider: "claude", kind: "session", sessionId, cwd, project: cwd,
        title: seen.title ?? seen.prompt ?? "Claude session", prompt: seen.prompt,
        state: settle(seen.state, lastAt, now), activity: seen.state === "working" ? seen.activity : undefined,
        startedAt: info.birthtimeMs || undefined, lastAt: Math.max(lastAt, ...children.map((child) => child.lastAt)),
        model: seen.model, branch: seen.branch,
        source: seen.entrypoint === "cli" ? "terminal" : "editor",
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
        sessionId: meta.id, cwd, project: cwd, title: short(meta.agent_nickname, 90) || "Codex session",
        state: settle(seen.state, lastAt, now), activity: seen.state === "working" ? seen.activity : undefined,
        startedAt: Date.parse(meta.timestamp) || info.birthtimeMs || undefined, lastAt, model: seen.model, branch: meta.git?.branch,
        source: originator === "switchyard" ? "switchyard" : originator.includes("desktop") ? "desktop" : originator.includes("cli") || originator.includes("tui") ? "terminal" : "editor",
        role: typeof meta.agent_role === "string" ? meta.agent_role : undefined,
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
