// Reports for sessions Switchyard did not start (Claude Code or Codex in an editor or a terminal).
// Such a session has no task, so its report is made from its own log once a turn ends: what it was
// asked, its final answer, the files it edited (before and after), the commands it ran with their
// output, what its sub-agents did, and the screenshots it took. Only turns that changed files or
// shipped something get one; a turn that only answered a question does not.
//
// TurnWatch decides when a turn has ended: the session was seen busy, is now waiting for its user,
// and stays so (with no new lines in its log) for a little while, so a turn that pauses for a
// moment between tool calls is not taken for finished. Sub-agents never get a report of their own;
// what they did is part of their session's turn.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { describeTool, type LiveAgent } from "./live";
import type { Activity, ReportHelper, ReportOrigin } from "./report";
import { commandKind, keptChange, redact } from "./reportkit";
import type { FileChange, Task } from "./types";
import { existsSync } from "./files";
import { localPath } from "./ide/netlink";

/** How long a session must stay waiting, its log unchanged, before its turn counts as ended. */
export const SETTLE_MS = 20_000;
/** The end of a log read for the last turn; a turn longer than this is reported from what fits. */
const TURN_BYTES = 16 * 1024 * 1024;
/** Files larger than this are named in the report but their text is not kept. */
const MAX_FILE_CHARS = 1_000_000;
const MAX_OUTPUT = 8000;
const MAX_INPUT = 4000;
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const PICTURE = /(?:[A-Za-z]:[\\/]|\/)[^\s"'<>|*?]+?\.(?:png|jpe?g|webp|gif)\b/gi;

export interface Turn {
  provider: "claude" | "codex";
  prompt: string;
  finalMessage: string;
  startedAt: number;
  endedAt: number;
  cwd?: string;
  model?: string;
  tokens?: number;
  activity: Activity[];
  changes: FileChange[];
  pictures: { path: string; caption: string }[];
  helpers: ReportHelper[];
  toolCalls: number;
}

// ---------------- reading logs ----------------

/** The lines at the end of a file, the first (likely cut) one dropped unless the whole file was read. */
async function tailLines(path: string, bytes = TURN_BYTES): Promise<string[]> {
  const handle = await open(path, "r");
  try {
    const size = (await handle.stat()).size;
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.toString("utf8").split("\n");
    if (start > 0) lines.shift();
    return lines.filter((line) => line.trim());
  } finally {
    await handle.close();
  }
}

const parse = (line: string): any => {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
};

const time = (value: unknown): number => {
  const at = typeof value === "string" ? Date.parse(value) : typeof value === "number" ? value : NaN;
  return Number.isFinite(at) ? at : 0;
};

const cap = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n… (cut)` : text);

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block: any) => (block?.type === "text" ? String(block.text ?? "") : "")).filter(Boolean).join("\n");
};

/** A message the user typed, not a tool's result, a command's echo or something the tool added itself. */
function isPrompt(entry: any): boolean {
  if (entry?.type !== "user" || entry.isMeta || entry.isSidechain || entry.toolUseResult !== undefined) return false;
  const content = entry.message?.content;
  if (Array.isArray(content) && content.some((block: any) => block?.type === "tool_result")) return false;
  const text = textOf(content).trim();
  if (!text) return false;
  return !/^(?:<command-|<local-command|<bash-|Caveat: |\[Request interrupted)/.test(text);
}

/** The text of a file now, or undefined when it is gone or too large to keep. */
function readNow(path: string): string | undefined {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_FILE_CHARS) return undefined;
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** Collects each file's text before the turn's first edit; the text after is read from the disk. */
type Undo = { old: string; new: string; all?: boolean };

class Edits {
  readonly files = new Map<string, { before: string | null | undefined; undo: Undo[] }>();

  /** Edits are added in the order they were made; `before` counts only for a file's first. */
  add(path: string, before: string | null | undefined, undo?: Undo): void {
    if (!path) return;
    const known = this.files.get(path);
    if (!known) this.files.set(path, { before, undo: undo ? [undo] : [] });
    else if (undo) known.undo.push(undo);
  }

  changes(cwd?: string): FileChange[] {
    const out: FileChange[] = [];
    for (const [raw, file] of this.files) {
      const path = isAbsolute(raw) || !cwd ? raw : join(cwd, raw);
      const now = readNow(path);
      const exists = existsSync(path);
      let before = file.before;
      // Without the text from before the edits, it is worked back from the text now, edit by edit.
      if (before === undefined && now !== undefined && file.undo.length) {
        let text = now;
        for (const step of [...file.undo].reverse()) text = step.all ? text.split(step.new).join(step.old) : text.replace(step.new, () => step.old);
        before = text;
      }
      const after = now ?? "";
      if (before !== undefined && before !== null && before === after) continue;
      const truncated = (exists && now === undefined) || (before?.length ?? 0) > MAX_FILE_CHARS || before === undefined;
      // Kept in turn.json with the report: secret files are named only, the rest has its secrets taken out.
      out.push(keptChange(truncated ? { path, oldText: "", newText: "", truncated: true } : { path, oldText: before ?? null, newText: after }));
    }
    return out.slice(0, 200);
  }

  merge(other: Edits): void {
    for (const [path, file] of other.files) {
      const known = this.files.get(path);
      if (!known) this.files.set(path, { before: file.before, undo: [...file.undo] });
      else known.undo.push(...file.undo);
    }
  }
}

/** Picture files a tool's result names, for tools that take screenshots. */
function picturesIn(tool: string, text: string): string[] {
  if (!/screenshot|capture|snapshot|picture|image/i.test(tool)) return [];
  // A tool's result is anyone's text: a path that names another computer (//server/a.png) is not
  // looked at, since looking makes Windows sign in there (localPath).
  return [...new Set((text.match(PICTURE) ?? []).map((path) => path.replace(/[),.;:]+$/, "")))].filter((path) => localPath(path, 1024) && existsSync(path)).slice(0, 6);
}

function exitCodeOf(text: string): number | undefined {
  const match = text.match(/^Exit code (\d+)/) ?? text.match(/\b(?:exited with|exit code:?|Process exited with code)\s+(\d+)/i);
  return match ? Number(match[1]) : undefined;
}

/** The events of one Claude Code log from `from` on: tool calls, their results, edits and the answer. */
function readClaudeEntries(entries: any[], edits: Edits, pictures: Turn["pictures"]) {
  const activity: Activity[] = [];
  const calls = new Map<string, { name: string; input: any }>();
  let final = "";
  let model: string | undefined;
  let tokens = 0;
  let toolCalls = 0;
  for (const entry of entries) {
    const at = time(entry.timestamp);
    const content = entry.message?.content;
    if (entry.type === "assistant" && Array.isArray(content)) {
      model = entry.message?.model ?? model;
      const usage = entry.message?.usage;
      if (usage) tokens += (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
      const text = textOf(content).trim();
      if (text) {
        final = text;
        activity.push({ t: at, ev: "message", text: cap(redact(text), MAX_OUTPUT) });
      }
      for (const block of content) {
        if (block?.type !== "tool_use") continue;
        toolCalls++;
        calls.set(block.id, { name: block.name, input: block.input });
        const command = block.name === "Bash" || block.name === "PowerShell" ? String(block.input?.command ?? "") : "";
        // A command written in the answer replaces what was said before it: only the text after the last tool call is the answer.
        final = "";
        activity.push({
          t: at, ev: "tool", id: block.id, title: describeTool(block.name, block.input), kind: command ? "execute" : EDIT_TOOLS.has(block.name) ? "edit" : "other",
          input: cap(redact(command || JSON.stringify(block.input ?? {})), MAX_INPUT),
        });
      }
    } else if (entry.type === "user" && Array.isArray(content)) {
      for (const block of content) {
        if (block?.type !== "tool_result") continue;
        const call = calls.get(block.tool_use_id);
        const result = entry.toolUseResult;
        const raw = typeof block.content === "string" ? block.content : textOf(block.content);
        const output = result && typeof result === "object" && (result.stdout !== undefined || result.stderr !== undefined) ? [result.stdout, result.stderr].filter(Boolean).join("\n") || raw : raw;
        const exitCode = exitCodeOf(raw) ?? (call && (call.name === "Bash" || call.name === "PowerShell") ? (block.is_error ? 1 : 0) : undefined);
        activity.push({ t: at, ev: "tool_end", id: block.tool_use_id, status: block.is_error ? "failed" : "completed", output: cap(redact(output), MAX_OUTPUT), exitCode });
        if (!call) continue;
        if (EDIT_TOOLS.has(call.name) && !block.is_error) {
          const path = String(result?.filePath ?? call.input?.file_path ?? call.input?.notebook_path ?? "");
          if (call.name === "Write") edits.add(path, result?.type === "create" ? null : typeof result?.originalFile === "string" ? result.originalFile : undefined);
          else if (call.name === "Edit") edits.add(path, typeof result?.originalFile === "string" ? result.originalFile : undefined, { old: String(call.input?.old_string ?? ""), new: String(call.input?.new_string ?? ""), all: Boolean(call.input?.replace_all) });
          else edits.add(path, typeof result?.originalFile === "string" ? result.originalFile : typeof result?.originalFileContents === "string" ? result.originalFileContents : undefined);
        }
        for (const path of picturesIn(call.name, `${raw}\n${typeof result === "string" ? result : JSON.stringify(result ?? "")}`)) {
          if (!pictures.some((p) => p.path === path)) pictures.push({ path, caption: describeTool(call.name, call.input) });
        }
      }
    }
  }
  return { activity, final, model, tokens, toolCalls };
}

/** The last turn of a Claude Code session: from the user's last message to the end of its log. */
export async function readClaudeTurn(path: string, options: { subagents?: boolean } = {}): Promise<Turn | undefined> {
  const entries = (await tailLines(path)).map(parse).filter((entry) => entry && typeof entry === "object");
  let start = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (isPrompt(entries[i])) {
      start = i;
      break;
    }
  }
  if (start < 0) return undefined;
  const prompt = textOf(entries[start].message?.content).trim();
  const turn = entries.slice(start + 1).filter((entry) => !entry.isSidechain);
  const startedAt = time(entries[start].timestamp);
  const edits = new Edits();
  const pictures: Turn["pictures"] = [];
  const read = readClaudeEntries(turn, edits, pictures);
  const cwd = [...turn].reverse().find((entry) => typeof entry.cwd === "string")?.cwd ?? entries[start].cwd;
  const endedAt = Math.max(startedAt, ...turn.map((entry) => time(entry.timestamp)));
  const helpers: ReportHelper[] = [];
  // Sub-agents write to their own logs; what they did in this turn is part of it.
  if (options.subagents !== false) {
    const folder = join(dirname(path), basename(path, ".jsonl"), "subagents");
    let names: string[] = [];
    try {
      names = readdirSync(folder).filter((name) => name.endsWith(".jsonl"));
    } catch {
      // none
    }
    for (const name of names.slice(-40)) {
      const file = join(folder, name);
      try {
        if (statSync(file).mtimeMs < startedAt) continue;
        const sub = (await tailLines(file, 4 * 1024 * 1024)).map(parse).filter(Boolean);
        if (!sub.length || time(sub[0].timestamp) < startedAt - 1000) continue;
        const subEdits = new Edits();
        const seen = readClaudeEntries(sub, subEdits, pictures);
        for (const entry of seen.activity) read.activity.push(entry);
        const meta = parse(existsSync(file.replace(/\.jsonl$/, ".meta.json")) ? readFileSync(file.replace(/\.jsonl$/, ".meta.json"), "utf8") : "") ?? {};
        const changed = subEdits.changes(cwd);
        helpers.push({ title: redact(String(meta.description ?? "Sub-agent")).slice(0, 120), status: "done", agent: typeof meta.agentType === "string" ? meta.agentType : undefined, headline: redact(firstLine(seen.final)), files: changed.length });
        read.tokens += seen.tokens;
        read.toolCalls += seen.toolCalls;
        edits.merge(subEdits);
      } catch {
        // a sub-agent's log that cannot be read leaves it out
      }
    }
  }
  read.activity.sort((a, b) => a.t - b.t);
  return {
    provider: "claude", prompt, finalMessage: read.final, startedAt, endedAt, cwd, model: read.model, tokens: read.tokens || undefined,
    activity: read.activity, changes: edits.changes(cwd), pictures: pictures.slice(0, 12), helpers, toolCalls: read.toolCalls,
  };
}

function firstLine(text: string): string {
  const line = text.split("\n").map((l) => l.replace(/^[\s>#*\-•]+/, "").replace(/\*\*|`/g, "").trim()).find((l) => l.length > 3) ?? "";
  const sentence = line.match(/^.{10,220}?[.!?](?=\s|$)/)?.[0] ?? line;
  return sentence.slice(0, 220);
}

// ---- Codex ----

/** A Codex patch, worked backwards: each file's text before it, from its text now. */
function undoPatch(patch: string, edits: Edits, cwd?: string): void {
  const files = patch.split(/^\*\*\* (?=(?:Update|Add|Delete) File: )/m).slice(1);
  for (const block of files) {
    const header = block.match(/^(Update|Add|Delete) File: (.+)$/m);
    if (!header) continue;
    const action = header[1];
    const name = header[2] ?? "";
    const path = isAbsolute(name.trim()) || !cwd ? name.trim() : join(cwd, name.trim());
    if (action === "Add") {
      edits.add(path, null);
      continue;
    }
    if (action === "Delete") {
      edits.add(path, undefined);
      continue;
    }
    const hunks = block.split(/^@@.*$/m).slice(1);
    if (!hunks.length) {
      edits.add(path, undefined);
      continue;
    }
    for (const hunk of hunks) {
      const lines = hunk.split("\n").filter((line) => line !== "*** End Patch" && !line.startsWith("*** Move to:") && !line.startsWith("*** End of File"));
      const older = lines.filter((line) => line.startsWith(" ") || line.startsWith("-")).map((line) => line.slice(1)).join("\n");
      const newer = lines.filter((line) => line.startsWith(" ") || line.startsWith("+")).map((line) => line.slice(1)).join("\n");
      if (older === newer) continue;
      edits.add(path, undefined, { old: older, new: newer });
    }
  }
}

/** The last turn of a Codex session: from the user's last message to the end of its rollout. */
export async function readCodexTurn(path: string): Promise<Turn | undefined> {
  const entries = (await tailLines(path)).map(parse).filter((entry) => entry && typeof entry === "object");
  let start = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].type === "event_msg" && entries[i].payload?.type === "user_message") {
      start = i;
      break;
    }
  }
  if (start < 0) return undefined;
  const prompt = String(entries[start].payload?.message ?? "").trim();
  const startedAt = time(entries[start].timestamp);
  let cwd: string | undefined = [...entries.slice(0, start + 1)].reverse().find((entry) => entry.type === "turn_context" || entry.type === "session_meta")?.payload?.cwd;
  const edits = new Edits();
  const activity: Activity[] = [];
  const pictures: Turn["pictures"] = [];
  const names = new Map<string, string>();
  let final = "";
  let model: string | undefined;
  let tokensAtStart: number | undefined;
  let tokensAtEnd: number | undefined;
  let toolCalls = 0;
  for (const entry of entries.slice(0, start).reverse()) {
    const total = entry.type === "event_msg" && entry.payload?.type === "token_count" ? entry.payload.info?.total_token_usage?.total_tokens : undefined;
    if (typeof total === "number") {
      tokensAtStart = total;
      break;
    }
  }
  const patches: { at: number; patch: string }[] = [];
  for (const entry of entries.slice(start + 1)) {
    const at = time(entry.timestamp);
    const payload = entry.payload ?? {};
    if (entry.type === "turn_context") {
      cwd = payload.cwd ?? cwd;
      model = payload.model ?? model;
    } else if (entry.type === "event_msg") {
      if (payload.type === "agent_message" && payload.message) {
        final = String(payload.message);
        activity.push({ t: at, ev: "message", text: cap(redact(final), MAX_OUTPUT) });
      } else if (payload.type === "task_complete" && payload.last_agent_message) final = String(payload.last_agent_message);
      else if (payload.type === "token_count" && typeof payload.info?.total_token_usage?.total_tokens === "number") tokensAtEnd = payload.info.total_token_usage.total_tokens;
    } else if (entry.type === "response_item") {
      if (payload.type === "function_call") {
        toolCalls++;
        const args = parse(payload.arguments ?? "") ?? {};
        const raw = args.command ?? args.cmd ?? "";
        const command = Array.isArray(raw) ? (raw[0] === "bash" || raw[0] === "powershell" || raw[0] === "pwsh") && raw.length >= 3 ? String(raw.at(-1)) : raw.join(" ") : String(raw);
        names.set(payload.call_id, payload.name);
        activity.push({ t: at, ev: "tool", id: payload.call_id, title: command ? `Run ${redact(command.slice(0, 2000)).slice(0, 60)}` : String(payload.name), kind: command ? "execute" : "other", input: cap(redact(command || String(payload.arguments ?? "")), MAX_INPUT) });
      } else if (payload.type === "function_call_output") {
        const raw = typeof payload.output === "string" ? payload.output : JSON.stringify(payload.output ?? "");
        const wrapped = parse(raw);
        const output = wrapped && typeof wrapped === "object" && typeof wrapped.output === "string" ? wrapped.output : raw;
        const exitCode = typeof wrapped?.metadata?.exit_code === "number" ? wrapped.metadata.exit_code : exitCodeOf(output);
        activity.push({ t: at, ev: "tool_end", id: payload.call_id, status: exitCode && exitCode !== 0 ? "failed" : "completed", output: cap(redact(output), MAX_OUTPUT), exitCode });
        for (const path of picturesIn(names.get(payload.call_id) ?? "", output)) if (!pictures.some((p) => p.path === path)) pictures.push({ path, caption: "A screenshot Codex took" });
      } else if (payload.type === "custom_tool_call" && payload.name === "apply_patch") {
        toolCalls++;
        const patch = String(payload.input ?? "");
        patches.push({ at, patch });
        activity.push({ t: at, ev: "tool", id: payload.call_id, title: "Edit files", kind: "edit", input: cap(redact(patch), MAX_INPUT) });
      } else if (payload.type === "custom_tool_call_output") {
        activity.push({ t: at, ev: "tool_end", id: payload.call_id, status: "completed", output: cap(redact(String(payload.output ?? "")), 1000) });
      }
    }
  }
  // Added oldest first; they are worked back from the newest, so each undo meets the text it made.
  for (const { patch } of patches) undoPatch(patch, edits, cwd);
  const endedAt = Math.max(startedAt, ...entries.slice(start + 1).map((entry) => time(entry.timestamp)));
  return {
    provider: "codex", prompt, finalMessage: final, startedAt, endedAt, cwd, model,
    tokens: tokensAtEnd !== undefined ? tokensAtEnd - (tokensAtStart ?? 0) || undefined : undefined,
    activity, changes: edits.changes(cwd), pictures, helpers: [], toolCalls,
  };
}

// ---------------- turning a turn into a report ----------------

/** Whether a turn did something worth a report: it changed files, or deployed, released, pushed or opened a pull request. */
export function worthReporting(turn: Turn): boolean {
  if (turn.changes.length) return true;
  return turn.activity.some((entry) => entry.ev === "tool" && entry.kind === "execute" && entry.input && commandKind(entry.input) && commandKind(entry.input) !== "server");
}

/** The id of a turn's report: the same turn always gets the same one, so making it again replaces it. */
export function turnReportId(agent: Pick<LiveAgent, "provider" | "sessionId">, turn: Pick<Turn, "startedAt">): string {
  return `out-${agent.provider === "codex" ? "x" : "c"}${createHash("sha1").update(`${agent.sessionId}:${turn.startedAt}`).digest("hex").slice(0, 14)}`;
}

/** A turn, dressed as a finished task, so the report is made the same way as a task's. */
export function turnTask(agent: Pick<LiveAgent, "provider" | "sessionId" | "cwd" | "project" | "title">, turn: Turn): Task {
  // The prompt is the title of the report, its notification and its file name: secrets go first.
  const prompt = redact(turn.prompt);
  const title = firstLine(prompt).replace(/[.!?]$/, "").slice(0, 100) || redact(agent.title) || "Session turn";
  return {
    id: turnReportId(agent, turn), title, prompt: cap(prompt, 20_000), agent: agent.provider, routeReason: "a session started outside Switchyard", status: "done",
    manager: "you", depth: 0, cwd: turn.cwd || agent.cwd, createdAt: turn.startedAt, startedAt: turn.startedAt, endedAt: turn.endedAt, turns: 1,
    output: turn.finalMessage, filesChanged: turn.changes.map((change) => change.path), toolCalls: turn.toolCalls,
    usage: turn.tokens ? { totalTokens: turn.tokens } : undefined, settings: turn.model ? { model: turn.model } : undefined,
    projectRoot: agent.project || undefined, log: [], changes: turn.changes,
  };
}

export function turnOrigin(agent: Pick<LiveAgent, "id" | "provider" | "sessionId" | "project" | "cwd" | "source">): ReportOrigin {
  return { kind: "session", provider: agent.provider, sessionId: agent.sessionId, liveId: agent.id, project: agent.project, cwd: agent.cwd, source: agent.source };
}

// ---------------- noticing that a turn ended ----------------

interface Watched {
  busy: boolean;
  pending?: { since: number; lastAt: number };
  /** When the last reported turn ended, so the same turn is not reported twice. */
  reported?: number;
  agent: LiveAgent;
}

export interface TurnWatchOptions {
  settleMs?: number;
  /** Reads a session's last turn. Replaced in tests. */
  read?: (agent: LiveAgent) => Promise<Turn | undefined>;
  /** Given each turn worth a report. */
  onTurn: (agent: LiveAgent, turn: Turn) => void | Promise<void>;
}

export class TurnWatch {
  private watched = new Map<string, Watched>();
  private chain: Promise<void> = Promise.resolve();
  private settleMs: number;
  private read: (agent: LiveAgent) => Promise<Turn | undefined>;

  constructor(private options: TurnWatchOptions) {
    this.settleMs = options.settleMs ?? SETTLE_MS;
    this.read = options.read ?? ((agent) => (agent.provider === "codex" ? readCodexTurn(agent.log!) : readClaudeTurn(agent.log!)));
  }

  /** Called with the live agents every few seconds. Sessions Switchyard started (with a task) are reported as tasks, not here. */
  look(agents: LiveAgent[], now = Date.now()): void {
    const present = new Set<string>();
    for (const agent of agents) {
      if (agent.kind !== "session" || agent.taskId || !agent.log || (agent.provider !== "claude" && agent.provider !== "codex")) continue;
      present.add(agent.id);
      const entry = this.watched.get(agent.id) ?? { busy: false, agent };
      entry.agent = agent;
      this.watched.set(agent.id, entry);
      const helpersBusy = agents.some((other) => other.parentId === agent.id && other.state === "working");
      if (agent.state === "working" || agent.state === "stalled" || helpersBusy) {
        entry.busy = true;
        entry.pending = undefined;
        continue;
      }
      if (agent.state !== "waiting") {
        entry.busy = false;
        entry.pending = undefined;
        continue;
      }
      // Only a turn seen in progress counts: a session already waiting when first seen was reported before, or never needed it.
      if (entry.busy) {
        entry.busy = false;
        entry.pending = { since: now, lastAt: agent.lastAt };
      }
      if (!entry.pending) continue;
      if (agent.lastAt !== entry.pending.lastAt) entry.pending = { since: now, lastAt: agent.lastAt };
      else if (now - entry.pending.since >= this.settleMs) {
        entry.pending = undefined;
        this.fire(entry);
      }
    }
    // A session that closed right after its turn still gets its report.
    for (const [id, entry] of this.watched) {
      if (present.has(id)) continue;
      if (entry.pending) this.fire(entry);
      this.watched.delete(id);
    }
  }

  /** Resolves once every turn taken so far has been handed on. */
  settled(): Promise<void> {
    return this.chain;
  }

  private fire(entry: Watched): void {
    const agent = entry.agent;
    this.chain = this.chain.then(async () => {
      try {
        const turn = await this.read(agent);
        if (!turn || (entry.reported !== undefined && turn.endedAt <= entry.reported) || !worthReporting(turn)) return;
        entry.reported = turn.endedAt;
        await this.options.onTurn(agent, turn);
      } catch (err) {
        console.error(`the turn of ${agent.id} could not be reported:`, err);
      }
    });
  }
}
