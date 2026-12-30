// What happened on one day, per project: what agents were asked, what Switchyard's tasks did,
// what was committed, and what is still open. Built from data Switchyard already has.
import { guardedEnv } from "./gitguard";
import type { Session } from "./insights";
import type { LiveAgent } from "./live";
import { localFolder, projectName, projectRoot } from "./roots";
import type { Task } from "./types";
import { existsSync } from "./files";

export interface DigestProject {
  name: string;
  path: string;
  /** Conversations with agents that had activity that day. */
  sessions: { provider: string; title: string; prompts: number; tokens: number; lastAt: number }[];
  /** Switchyard tasks that ended that day. */
  tasks: { id: string; title: string; agent: string; status: string; endedAt: number }[];
  commits: { hash: string; subject: string; author: string; at: number }[];
  /** Things that still need the user: unapplied work, agents waiting for an answer. */
  open: string[];
  tokens: number;
}

export interface Digest {
  /** Local date, YYYY-MM-DD. */
  date: string;
  projects: DigestProject[];
  totals: { sessions: number; tasks: number; commits: number; tokens: number };
}

const OWN_COPIES = /[\\/]\.switchyard[\\/]worktrees[\\/]/i;
const key = (path: string) => path.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
const nameOf = projectName;

/** The start and end of a local day given as YYYY-MM-DD (today when missing or malformed). */
export function dayRange(date?: string): { date: string; from: number; to: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date ?? "");
  const start = match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : new Date();
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  const pad = (n: number) => String(n).padStart(2, "0");
  return { date: `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`, from: start.getTime(), to: end.getTime() };
}

/** A repository whose log takes longer than this (a network drive, a huge history) is left out of the digest. */
const GIT_TIMEOUT_MS = 15_000;

export async function commitsIn(repo: string, from: number, to: number, timeoutMs = GIT_TIMEOUT_MS): Promise<DigestProject["commits"]> {
  // The folder comes from the sessions' own records, which any program can write: one named any
  // other way than on a drive of this computer is not looked at, since asking whether it exists
  // would sign in to the computer it names (localFolder, as roots.ts does).
  if (!localFolder(repo) || !existsSync(repo)) return [];
  try {
    const args = ["log", "--no-show-signature", "--all", `--since=${new Date(from).toISOString()}`, `--until=${new Date(to).toISOString()}`, "--format=%h%x09%at%x09%an%x09%s", "--max-count=60"];
    // A log reads commits only, but whatever it runs is guarded the same way (src/gitguard.ts).
    const env = await guardedEnv(repo, args, { ...process.env, GIT_TERMINAL_PROMPT: "0" });
    const child = Bun.spawn(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true, env });
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      child.kill();
    }, timeoutMs);
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]).finally(() => clearTimeout(timer));
    if (code !== 0 || late) return [];
    return out.split("\n").filter(Boolean).map((line) => {
      const [hash = "", at = "0", author = "", ...subject] = line.split("\t");
      return { hash, at: Number(at) * 1000, author, subject: subject.join("\t") };
    // Commits agents make inside their own copies are bookkeeping, not the user's history.
    }).filter((commit) => !commit.subject.startsWith("Switchyard: ") && commit.author !== "Switchyard");
  } catch {
    return [];
  }
}

export interface DigestInput {
  sessions: Session[];
  tasks: Task[];
  live: LiveAgent[];
  /** Reads a repository's commits; replaced in tests. */
  commits?: typeof commitsIn;
}

export async function buildDigest(input: DigestInput, date?: string): Promise<Digest> {
  const { date: day, from, to } = dayRange(date);
  const projects = new Map<string, DigestProject>();
  const project = (folder: string) => {
    // Work in a sub-folder or in a copy of the repository belongs to the repository.
    const path = folder ? projectRoot(folder) : folder;
    const id = key(path || "(unknown folder)");
    if (!projects.has(id)) projects.set(id, { name: nameOf(path || "Unknown folder"), path, sessions: [], tasks: [], commits: [], open: [], tokens: 0 });
    return projects.get(id)!;
  };

  for (const session of input.sessions) {
    // Sessions Switchyard started are counted as tasks below.
    if (session.delegated || session.helper || session.lastAt < from || session.startedAt >= to) continue;
    // A conversation in one of Switchyard's own working copies (the planner's, say) is its plumbing, not the user's day.
    if (OWN_COPIES.test(session.cwd)) continue;
    const asked = session.prompts.filter((prompt) => prompt.t >= from && prompt.t < to);
    if (!asked.length) continue;
    const entry = project(session.cwd);
    entry.sessions.push({ provider: session.provider, title: asked[0]!.text.slice(0, 140), prompts: asked.length, tokens: session.tokens, lastAt: session.lastAt });
    entry.tokens += session.tokens;
  }
  for (const task of input.tasks) {
    const root = task.projectRoot ?? task.worktree?.repo ?? task.cwd;
    const ended = task.endedAt ?? 0;
    if (ended >= from && ended < to && !task.reviewOf) {
      project(root).tasks.push({ id: task.id, title: task.title, agent: task.agent, status: task.status, endedAt: ended });
    }
    // Open items are about now, so they are listed on today's digest only.
    if (Date.now() >= from && Date.now() < to) {
      if (task.worktree?.state === "active" && !task.worktree.pending && ["done", "failed", "cancelled", "interrupted"].includes(task.status) && !task.planId) {
        project(root).open.push(`"${task.title}" has work that is not applied yet.`);
      }
      if (task.status === "needs_approval") project(root).open.push(`"${task.title}" is waiting for your approval.`);
    }
  }
  if (Date.now() >= from && Date.now() < to) {
    for (const agent of input.live) {
      if (agent.taskId || agent.kind !== "session") continue;
      if (agent.state === "waiting") project(agent.project).open.push(`${agent.provider === "claude" ? "Claude" : "Codex"} is waiting for you: "${agent.title}".`);
      if (agent.state === "stalled") project(agent.project).open.push(`${agent.provider === "claude" ? "Claude" : "Codex"} may be stuck: "${agent.title}".`);
    }
  }
  const read = input.commits ?? commitsIn;
  await Promise.all([...projects.values()].map(async (entry) => {
    entry.commits = entry.path ? await read(entry.path, from, to) : [];
    entry.sessions.sort((a, b) => b.lastAt - a.lastAt);
    entry.tasks.sort((a, b) => b.endedAt - a.endedAt);
  }));
  const list = [...projects.values()]
    .filter((entry) => entry.sessions.length || entry.tasks.length || entry.commits.length || entry.open.length)
    .sort((a, b) => b.sessions.length + b.tasks.length + b.commits.length - (a.sessions.length + a.tasks.length + a.commits.length));
  return {
    date: day,
    projects: list,
    totals: {
      sessions: list.reduce((sum, p) => sum + p.sessions.length, 0),
      tasks: list.reduce((sum, p) => sum + p.tasks.length, 0),
      commits: list.reduce((sum, p) => sum + p.commits.length, 0),
      tokens: list.reduce((sum, p) => sum + p.tokens, 0),
    },
  };
}
