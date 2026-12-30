// Usage by project and by day, and a searchable history of agent sessions, both read from the
// session logs Claude Code and Codex keep on this machine.
// The logs are large (hundreds of MB a week), so scanning runs in its own process, reads files as
// streams, and remembers each file's result until the file changes. Nothing leaves the machine.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { HOME, TASK_DIR } from "./config";
import { writeJson } from "./store";
import { guard, release } from "./procguard";
import { existsSync } from "./files";

const SCAN_TIMEOUT_MS = 10 * 60_000;

export const INSIGHTS_PATH = join(HOME, "insights.json");
export const SESSIONS_PATH = join(HOME, "sessions.json");
const CACHE_PATH = join(HOME, "insights-cache.json");
// 4: helper jobs are marked (a log read before that is read again once).
const CACHE_VERSION = 4;
/** Usage is charted for a week; sessions stay searchable for a month. */
const USAGE_DAYS = 7;
const HISTORY_DAYS = 30;
const RESCAN_MS = 15 * 60_000;
const MAX_PROMPTS = 60;
const MAX_PROMPT_CHARS = 500;
const MAX_SESSIONS = 600;

/** Tokens a provider counted for one bucket. `fresh` excludes cache reads, which are far cheaper against a limit. */
interface Count {
  fresh: number;
  cached: number;
  turns: number;
}

type Buckets = Record<string, Count>; // "YYYY-MM-DD|provider|project path"

/** One conversation with an agent, as far as its log tells. */
export interface Session {
  id: string;
  provider: "claude" | "codex";
  /** Folder the session ran in; an isolated copy is mapped back to its repository. */
  cwd: string;
  project: string;
  startedAt: number;
  lastAt: number;
  /** What the user typed, oldest first, shortened. */
  prompts: { t: number; text: string }[];
  /** Tokens used, cache reads excluded. */
  tokens: number;
  /** Started by Switchyard rather than by the user directly. */
  delegated: boolean;
  /** One of Switchyard's own helper jobs: never shown as a session of the user's. */
  helper?: boolean;
}

interface FileEntry {
  size: number;
  mtime: number;
  buckets: Buckets;
  session?: Omit<Session, "project">;
}

export interface Insights {
  scannedAt: number;
  /** Problems reading the tools' own logs, in words for the user. */
  warnings?: string[];
  days: { date: string; claude: Count; codex: Count }[];
  projects: { path: string; name: string; claude: Count; codex: Count; lastActive: string }[];
}

const emptyCount = (): Count => ({ fresh: 0, cached: 0, turns: 0 });
const dayOf = (time: number) => {
  const d = new Date(time);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

function add(buckets: Buckets, time: number, provider: string, project: string, fresh: number, cached: number): void {
  if (!Number.isFinite(time) || fresh + cached <= 0) return;
  const count = (buckets[`${dayOf(time)}|${provider}|${project}`] ??= emptyCount());
  count.fresh += fresh;
  count.cached += cached;
  count.turns++;
}

async function* lines(path: string): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of Bun.file(path).stream()) {
    const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = parts.pop() ?? "";
    yield* parts;
  }
  if (rest) yield rest;
}

/** Text a person typed, or nothing for the wrappers and tool results the tools log as "user" lines. */
export function promptText(content: unknown): string {
  const text = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.filter((part: any) => part?.type === "text" || part?.type === "input_text").map((part: any) => part.text ?? "").join("\n")
      : "";
  const trimmed = text.trim();
  // Command wrappers, environment blocks and system reminders start with a tag; a typed prompt does not.
  // Codex also logs the project's AGENTS.md as a "user" message at the start of a session.
  if (!trimmed || trimmed.startsWith("<") || trimmed.startsWith("[Request interrupted") || trimmed.startsWith("# AGENTS.md instructions")) return "";
  return trimmed.replace(/\s+/g, " ").slice(0, MAX_PROMPT_CHARS);
}

const DELEGATED_MARK = "delegated to you by";

/**
 * The first line of every question Switchyard's own helper jobs ask (Hub.oneShot: a commit
 * message, a report's summary, a plan). Their sessions are Switchyard's, not the user's: they are
 * left out of the live view and of the session history.
 */
export const HELPER_MARK = "(A Switchyard helper job; this session is Switchyard's own, not the user's.)";
export const isHelperPrompt = (text: string | undefined): boolean => Boolean(text?.trimStart().startsWith(HELPER_MARK));

/** One Claude Code session file: assistant messages carry `usage`; a message can span several lines, counted once. */
export async function scanClaude(path: string): Promise<{ buckets: Buckets; session?: FileEntry["session"] }> {
  const messages = new Map<string, { time: number; cwd: string; fresh: number; cached: number }>();
  const prompts: Session["prompts"] = [];
  let cwd = "";
  let first = 0;
  let last = 0;
  let delegated = false;
  let helper = false;
  for await (const line of lines(path)) {
    const isUser = line.includes('"type":"user"');
    if (!isUser && !(line.includes('"usage"') && line.includes('"assistant"'))) continue;
    try {
      const entry = JSON.parse(line);
      const time = Date.parse(entry.timestamp);
      if (Number.isFinite(time)) {
        first ||= time;
        last = Math.max(last, time);
      }
      cwd ||= entry.cwd ?? "";
      if (entry.type === "user" && !entry.isMeta && !entry.isSidechain) {
        const text = promptText(entry.message?.content);
        if (text) {
          helper ||= prompts.length === 0 && isHelperPrompt(text);
          delegated ||= prompts.length === 0 && (text.includes(DELEGATED_MARK) || helper);
          if (prompts.length < MAX_PROMPTS) prompts.push({ t: time, text });
        }
        continue;
      }
      const usage = entry?.message?.usage;
      if (entry.type !== "assistant" || !usage) continue;
      const fresh = (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.output_tokens ?? 0);
      const id = entry.message.id ?? entry.uuid;
      const previous = messages.get(id);
      // Later lines of the same message repeat or extend its usage; keep the largest.
      if (!previous || fresh >= previous.fresh) messages.set(id, { time, cwd: entry.cwd ?? cwd, fresh, cached: usage.cache_read_input_tokens ?? 0 });
    } catch {
      // a truncated last line while the session is still being written
    }
  }
  const buckets: Buckets = {};
  let tokens = 0;
  for (const m of messages.values()) {
    add(buckets, m.time, "claude", m.cwd, m.fresh, m.cached);
    tokens += m.fresh;
  }
  // Sub-agent logs count towards usage but are not conversations of their own.
  const isMain = !/[\\/]subagents[\\/]/.test(path) && prompts.length > 0;
  return { buckets, session: isMain ? { id: basename(path, ".jsonl"), provider: "claude", cwd, startedAt: first, lastAt: last, prompts, tokens, delegated, ...(helper ? { helper } : {}) } : undefined };
}

/** One Codex rollout: `token_count` events carry running totals; the growth between events is what was used. */
export async function scanCodex(path: string): Promise<{ buckets: Buckets; session?: FileEntry["session"] }> {
  const buckets: Buckets = {};
  const prompts: Session["prompts"] = [];
  let cwd = "";
  let id = "";
  let delegated = false;
  let helper = false;
  let first = 0;
  let lastAt = 0;
  let tokens = 0;
  let last = { input: 0, cached: 0, output: 0 };
  for await (const line of lines(path)) {
    const isMeta = !id && line.includes('"session_meta"');
    const isUser = line.includes('"role":"user"');
    if (!isMeta && !isUser && !line.includes('"token_count"')) continue;
    try {
      const entry = JSON.parse(line);
      const time = Date.parse(entry.timestamp);
      if (Number.isFinite(time)) {
        first ||= time;
        lastAt = Math.max(lastAt, time);
      }
      if (isMeta) {
        cwd = entry.payload?.cwd ?? "";
        id = entry.payload?.id ?? "";
        delegated = entry.payload?.originator === "switchyard";
        continue;
      }
      if (entry.type === "response_item" && entry.payload?.role === "user") {
        const text = promptText(entry.payload.content);
        if (text && prompts.length < MAX_PROMPTS) {
          helper ||= prompts.length === 0 && isHelperPrompt(text);
          delegated ||= prompts.length === 0 && (text.includes(DELEGATED_MARK) || helper);
          prompts.push({ t: time, text });
        }
        continue;
      }
      const total = entry?.payload?.info?.total_token_usage;
      if (!total) continue;
      const now = { input: total.input_tokens ?? 0, cached: total.cached_input_tokens ?? 0, output: total.output_tokens ?? 0 };
      const cached = Math.max(0, now.cached - last.cached);
      const fresh = Math.max(0, now.input - last.input - cached) + Math.max(0, now.output - last.output);
      last = now;
      tokens += fresh;
      add(buckets, time, "codex", cwd, fresh, cached);
    } catch {
      // ignore
    }
  }
  return { buckets, session: id && prompts.length ? { id, provider: "codex", cwd, startedAt: first, lastAt, prompts, tokens, delegated, ...(helper ? { helper } : {}) } : undefined };
}

function recentFiles(root: string, match: (name: string) => boolean, since: number, out: string[] = []): string[] {
  if (!existsSync(root)) return out;
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return out; // a folder that cannot be read (permissions, removed meanwhile) is skipped, not fatal
  }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) recentFiles(path, match, since, out);
    else if (match(entry.name) && (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0) >= since) out.push(path);
  }
  return out;
}

/** A task's isolated copy belongs to the repository it was copied from. */
function projectOf(cwd: string, memo: Map<string, string>): string {
  const marker = `${join(HOME, "worktrees")}\\`.toLowerCase();
  if (!cwd.toLowerCase().startsWith(marker)) return cwd;
  const id = cwd.slice(marker.length).split(/[\\/]/)[0]!;
  if (!memo.has(id)) {
    let repo = cwd;
    try {
      const task = JSON.parse(readFileSync(join(TASK_DIR, `${id}.json`), "utf8"));
      repo = task?.projectRoot ?? task?.worktree?.repo ?? cwd;
    } catch {
      // the task's history is gone; show the copy's own path
    }
    memo.set(id, repo);
  }
  return memo.get(id)!;
}

const HOME_DIR = homedir().replace(/[\\/]+$/, "").toLowerCase();
/** A folder's name; a session started in the home folder itself would otherwise be listed under the user's account name. */
const nameOf = (path: string) => (path.replace(/[\\/]+$/, "").toLowerCase() === HOME_DIR ? "Home folder" : (path.split(/[\\/]/).filter(Boolean).pop() ?? path));

/** Scans the logs and writes insights.json and sessions.json. Run as a separate process: `switchyard scan-usage`. */
export async function scan(): Promise<Insights> {
  const since = Date.now() - HISTORY_DAYS * 86_400_000;
  let cache: Record<string, FileEntry> = {};
  try {
    const stored = JSON.parse(readFileSync(CACHE_PATH, "utf8"));
    if (stored.version === CACHE_VERSION) cache = stored.files;
  } catch {
    // first run
  }
  const files = [
    ...recentFiles(join(homedir(), ".claude", "projects"), (name) => name.endsWith(".jsonl"), since).map((path) => ({ path, read: scanClaude })),
    ...recentFiles(join(homedir(), ".codex", "sessions"), (name) => name.startsWith("rollout-") && name.endsWith(".jsonl"), since).map((path) => ({ path, read: scanCodex })),
  ];
  const next: Record<string, FileEntry> = {};
  for (const { path, read } of files) {
    // One log that is locked, deleted mid-read or malformed must not cost every other one.
    try {
      const stat = statSync(path, { throwIfNoEntry: false });
      if (!stat) continue; // deleted since it was listed
      const known = cache[path];
      next[path] = known && known.size === stat.size && known.mtime === stat.mtimeMs ? known : { size: stat.size, mtime: stat.mtimeMs, ...(await read(path)) };
    } catch {
      if (cache[path]) next[path] = cache[path]!;
    }
  }
  writeJson(CACHE_PATH, { version: CACHE_VERSION, files: next });

  const firstDay = dayOf(Date.now() - (USAGE_DAYS - 1) * 86_400_000);
  const days = new Map<string, { date: string; claude: Count; codex: Count }>();
  for (let i = USAGE_DAYS - 1; i >= 0; i--) {
    const date = dayOf(Date.now() - i * 86_400_000);
    days.set(date, { date, claude: emptyCount(), codex: emptyCount() });
  }
  const projects = new Map<string, Insights["projects"][number]>();
  const memo = new Map<string, string>();
  const sessions: Session[] = [];
  for (const entry of Object.values(next)) {
    if (entry.session && !entry.session.helper) {
      const cwd = projectOf(entry.session.cwd, memo);
      sessions.push({ ...entry.session, cwd, project: nameOf(cwd) });
    }
    for (const [key, count] of Object.entries(entry.buckets)) {
      const [date, provider, cwd] = key.split("|") as [string, "claude" | "codex", string];
      if (date < firstDay) continue;
      const day = days.get(date);
      const path = projectOf(cwd, memo) || "(unknown folder)";
      const project = projects.get(path.toLowerCase()) ?? { path, name: nameOf(path), claude: emptyCount(), codex: emptyCount(), lastActive: date };
      projects.set(path.toLowerCase(), project);
      for (const target of [day?.[provider], project[provider]]) {
        if (!target) continue;
        target.fresh += count.fresh;
        target.cached += count.cached;
        target.turns += count.turns;
      }
      if (date > project.lastActive) project.lastActive = date;
    }
  }
  // These logs are the tools' private formats and can change with any update. Files that are
  // there but yield nothing mean exactly that, and the user should hear it rather than see zeros.
  const warnings: string[] = [];
  for (const [provider, label, read] of [["claude", "Claude Code", scanClaude], ["codex", "Codex", scanCodex]] as const) {
    const own = files.filter((file) => file.read === read).map((file) => next[file.path]).filter(Boolean) as FileEntry[];
    const large = own.filter((entry) => entry.size > 20_000);
    if (large.length >= 3 && !large.some((entry) => entry.session || Object.keys(entry.buckets).length)) {
      warnings.push(`${label}'s session logs could not be understood (${large.length} files, nothing readable). Its log format has probably changed; usage by project and history for ${label} are incomplete until Switchyard is updated.`);
    }
    void provider;
  }
  const insights: Insights = {
    scannedAt: Date.now(),
    warnings,
    days: [...days.values()],
    projects: [...projects.values()].sort((a, b) => b.claude.fresh + b.codex.fresh - (a.claude.fresh + a.codex.fresh)).slice(0, 40),
  };
  writeJson(INSIGHTS_PATH, insights);
  writeJson(SESSIONS_PATH, sessions.sort((a, b) => b.lastAt - a.lastAt).slice(0, MAX_SESSIONS));
  return insights;
}

/** A session as the list shows it: no prompt list, just its first prompt and where the search matched. */
export type SessionSummary = Omit<Session, "prompts"> & { title: string; turns: number; match?: string };

/**
 * Finds sessions whose prompts or project contain every word of `query`.
 * Sessions Switchyard started itself are left out unless asked for: those are in the task list.
 */
export function searchSessions(sessions: Session[], query: string, options: { project?: string; delegated?: boolean; limit?: number } = {}): SessionSummary[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const out: SessionSummary[] = [];
  for (const session of sessions) {
    if (session.helper || (!options.delegated && session.delegated)) continue;
    if (options.project && session.project !== options.project) continue;
    let match: string | undefined;
    if (words.length) {
      const haystack = `${session.project} ${session.prompts.map((p) => p.text).join(" \n ")}`.toLowerCase();
      if (!words.every((word) => haystack.includes(word))) continue;
      // Show the prompt that holds the first word, so the result explains itself.
      match = session.prompts.find((p) => p.text.toLowerCase().includes(words[0]!))?.text;
    }
    const { prompts, ...rest } = session;
    out.push({ ...rest, title: prompts[0]?.text ?? "(no prompt)", turns: prompts.length, match: match !== prompts[0]?.text ? match : undefined });
    if (out.length >= (options.limit ?? 100)) break;
  }
  return out;
}

/** Keeps the scan results fresh from inside the daemon without ever scanning on the daemon's own thread. */
export class InsightsService {
  private running = false;
  private timer?: ReturnType<typeof setInterval>;
  private sessionsCache: { mtime: number; sessions: Session[] } = { mtime: 0, sessions: [] };

  constructor(private scanCommand: string[]) {}

  start(): void {
    this.refresh();
    this.timer = setInterval(() => this.refresh(), RESCAN_MS);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** Why the last scan did not finish, if it did not. Shown instead of an endless "scanning". */
  lastError: string | undefined;

  /** Starts a scan unless one is already running. A scan that hangs is stopped after ten minutes. */
  refresh(): void {
    if (this.running) return;
    this.running = true;
    try {
      const child = Bun.spawn(this.scanCommand, { stdout: "ignore", stderr: "pipe", stdin: "ignore", windowsHide: true });
      guard(child.pid, "usage scan");
      const timer = setTimeout(() => child.kill(), SCAN_TIMEOUT_MS);
      void Promise.all([child.exited, new Response(child.stderr).text().catch(() => "")]).then(([code, err]) => {
        this.lastError = code === 0 ? undefined : child.signalCode ? "The scan took too long and was stopped." : (err.trim().split(/\r?\n/).pop() || `The scan failed (exit code ${code}).`).slice(0, 300);
      }).finally(() => {
        clearTimeout(timer);
        release(child.pid);
        this.running = false;
      });
    } catch (err) {
      this.lastError = (err as Error).message;
      this.running = false;
    }
  }

  get scanning(): boolean {
    return this.running;
  }

  read(): (Insights & { scanning: boolean; error?: string }) | { scanning: boolean; scannedAt: 0; days: []; projects: []; error?: string } {
    try {
      return { ...(JSON.parse(readFileSync(INSIGHTS_PATH, "utf8")) as Insights), scanning: this.running, error: this.lastError };
    } catch {
      return { scanning: this.running, scannedAt: 0, days: [], projects: [], error: this.lastError };
    }
  }

  /** All known sessions, newest first. Re-read only when the scanner has written a new file. */
  sessions(): Session[] {
    try {
      const mtime = statSync(SESSIONS_PATH).mtimeMs;
      if (mtime !== this.sessionsCache.mtime) this.sessionsCache = { mtime, sessions: JSON.parse(readFileSync(SESSIONS_PATH, "utf8")) };
    } catch {
      // not scanned yet
    }
    return this.sessionsCache.sessions;
  }
}
