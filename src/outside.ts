// Acting on agents Switchyard did not start: stopping a session, stopping one command it runs, and
// taking an idle one off the map.
//
// Stopping ends processes Switchyard did not start, so every step checks that the process is the
// session's own before anything is ended: Claude Code's file for the session must name it, and the
// process must have started exactly when that file says (a pid Windows has since handed to another
// program started later). When any of that cannot be confirmed, nothing is ended and the answer
// says why.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HOME } from "./config";
import type { LiveAgent } from "./live";
import { readSessionProcesses } from "./live";
import { commandLines, descendants, filetimeToMs, killTree, listProcesses, processStartTime, type ProcessEntry } from "./procs";
import { writeJson } from "./store";

export class OutsideError extends Error {}

// ---- going on with a session as a Switchyard task ----

/** A task as far as continuing a session goes: whether it holds that session, and is still at it. */
interface SessionTask {
  id: string;
  status: string;
  sessionId?: string;
}
const ENDED = new Set(["done", "failed", "cancelled", "interrupted"]);
const busy = (agent: Pick<LiveAgent, "state">) => agent.state === "working" || agent.state === "stalled";

/**
 * Refuses to continue a session that is at work right now (working, or working and quiet a while:
 * "stalled"): a second agent would write into the same conversation at the same moment. A task's
 * own session is continued with a message instead.
 */
export function refuseBusySession(sessionId: string, agents: Pick<LiveAgent, "sessionId" | "state">[], tasks: SessionTask[]): void {
  const task = tasks.find((one) => one.sessionId === sessionId && !ENDED.has(one.status));
  if (task) throw new OutsideError(`That session belongs to task ${task.id}, which is still ${task.status}. Send it a message instead.`);
  if (agents.some((agent) => agent.sessionId === sessionId && busy(agent))) {
    throw new OutsideError("That session is working right now. Wait until it stops, or ask it from where it runs.");
  }
}

/**
 * The session a live agent stands for, when it can be continued as a Switchyard task now: a
 * sub-agent stands for the session that owns it; one that belongs to a task, has no session to go
 * on with, or is at work (refuseBusySession) cannot be.
 */
export function sessionToContinue(liveId: string, agents: LiveAgent[], tasks: SessionTask[]): LiveAgent & { sessionId: string } {
  const found = agents.find((agent) => agent.id === liveId);
  const session = found?.kind === "subagent" ? agents.find((agent) => agent.id === found.parentId) : found;
  if (!session || session.taskId) throw new OutsideError("That session is no longer live, or it already belongs to a task.");
  if (!session.sessionId) throw new OutsideError("That session cannot be continued from here.");
  if (busy(session)) throw new OutsideError("That session is working right now. Wait until it stops, or ask it from where it runs.");
  refuseBusySession(session.sessionId, agents, tasks);
  return session;
}

// ---- taking an idle session off the map ----

const DISMISSED_PATH = join(HOME, "dismissed.json");
/** A dismissal nobody has needed for this long is forgotten, so the file stays small. */
const DISMISS_KEPT_MS = 3 * 86_400_000;
/** Activity this long after the dismissal counts as the session being used again. */
const NEW_ACTIVITY_MS = 30_000;

/**
 * Sessions the user took off the map while they waited for them. One comes back by itself as soon as
 * it is busy again, or has done anything since; the choice is kept in ~/.switchyard/dismissed.json.
 */
export class Dismissals {
  private hidden = new Map<string, number>();

  constructor(private path = DISMISSED_PATH) {
    try {
      const saved = JSON.parse(readFileSync(path, "utf8"));
      for (const [id, at] of Object.entries(saved ?? {})) if (typeof at === "number") this.hidden.set(id, at);
    } catch {
      // none yet
    }
  }

  list(): string[] {
    return [...this.hidden.keys()];
  }

  dismiss(id: string, now = Date.now()): void {
    if (!id) throw new OutsideError("Say which agent to dismiss.");
    this.hidden.set(id, now);
    this.save(now);
  }

  undismiss(id: string): boolean {
    const had = this.hidden.delete(id);
    if (had) this.save();
    return had;
  }

  /** The agents without the dismissed ones and what hangs under them. A dismissed one that is active again is shown, and forgotten. */
  filter(agents: LiveAgent[], now = Date.now()): LiveAgent[] {
    if (!this.hidden.size) return agents;
    let changed = false;
    const gone = new Set<string>();
    for (const agent of agents) {
      const at = this.hidden.get(agent.id);
      if (at === undefined) continue;
      const family = agents.filter((other) => other.id === agent.id || other.parentId === agent.id);
      const active = family.some((one) => one.state === "working" || one.state === "stalled" || one.lastAt > at + NEW_ACTIVITY_MS);
      if (active) {
        this.hidden.delete(agent.id);
        changed = true;
      } else gone.add(agent.id);
    }
    if (changed) this.save(now);
    return gone.size ? agents.filter((agent) => !gone.has(agent.id) && !(agent.parentId && gone.has(agent.parentId))) : agents;
  }

  private save(now = Date.now()): void {
    for (const [id, at] of this.hidden) if (now - at > DISMISS_KEPT_MS) this.hidden.delete(id);
    try {
      writeJson(this.path, Object.fromEntries(this.hidden));
    } catch {
      // kept for this run at least
    }
  }
}

// ---- stopping ----

/** What stopping needs from the system. Tests give their own. */
export interface ProcessAccess {
  /** Claude Code's folder of running sessions. */
  sessionsRoot: string;
  /** When a process started (a Windows FILETIME); null when it is not running, undefined when this cannot be told. */
  startTime: (pid: number) => bigint | null | undefined;
  list: () => ProcessEntry[] | undefined;
  commandLines: (pids: number[]) => Promise<Map<number, string>>;
  kill: (pid: number) => boolean;
}

export const systemAccess = (): ProcessAccess => ({
  sessionsRoot: join(homedir(), ".claude", "sessions"),
  startTime: processStartTime,
  list: listProcesses,
  commandLines,
  kill: killTree,
});

const SAME_START = 10_000_000n; // one second, in FILETIME steps

/** The session an agent belongs to: itself, or for a sub-agent the session that started it. */
function sessionOf(id: string, agents: LiveAgent[]): { agent: LiveAgent; session: LiveAgent } {
  const agent = agents.find((one) => one.id === id);
  if (!agent) throw new OutsideError("That agent is no longer running.");
  if (agent.taskId) throw new OutsideError("Switchyard started that one: stop it as a task.");
  const session = agent.kind === "subagent" && agent.parentId ? agents.find((one) => one.id === agent.parentId) ?? agent : agent;
  return { agent, session };
}

/**
 * The process that runs a session, confirmed: for Claude Code, the pid its session file names, and
 * only if that process started when the file says. For Codex, the command-line program running that
 * conversation, when exactly one can be told apart.
 */
async function sessionProcess(session: LiveAgent, access: ProcessAccess): Promise<number> {
  if (session.provider === "claude") {
    const records = (await readSessionProcesses(access.sessionsRoot))?.get(session.sessionId) ?? [];
    if (!records.length) throw new OutsideError("Claude Code has no record of a running process for that session. It may have ended already.");
    let ended = false;
    for (const record of records) {
      const started = access.startTime(record.pid);
      if (started === null) {
        ended = true;
        continue;
      }
      // Without its start time a pid cannot be told from a reused one: then nothing is ended.
      if (started === undefined || !record.procStart || !/^\d+$/.test(record.procStart)) continue;
      const expected = BigInt(record.procStart);
      if ((started > expected ? started - expected : expected - started) >= SAME_START) continue;
      const entry = access.list()?.find((one) => one.pid === record.pid);
      if (entry && !/claude|node|bun/i.test(entry.name)) continue;
      return record.pid;
    }
    throw new OutsideError(ended ? "Its process has already ended." : "Could not confirm which process runs that session, so nothing was stopped.");
  }
  if (session.provider === "codex") {
    if (session.source !== "terminal") throw new OutsideError("That Codex conversation runs inside the Codex app or an editor, together with others. Stop it there.");
    const programs = (access.list() ?? []).filter((entry) => /^codex(?:[-.]|$)/i.test(entry.name));
    const lines = await access.commandLines(programs.map((entry) => entry.pid));
    const own = programs.filter((entry) => !/\b(app-server|mcp-server|acp)\b/i.test(lines.get(entry.pid) ?? ""));
    // Only a program whose command line names the conversation is known to run it. One Codex program
    // that merely started before the conversation may be another conversation of the user's,
    // started with a plain "codex" and switched since: guessing could end the wrong one.
    const named = own.filter((entry) => (lines.get(entry.pid) ?? "").includes(session.sessionId));
    if (named.length !== 1) throw new OutsideError("Could not tell which Codex program runs that conversation, so nothing was stopped. Stop it in its terminal.");
    return named[0]!.pid;
  }
  throw new OutsideError("That agent cannot be stopped from here.");
}

/** Stops a session Switchyard did not start, by ending its process and everything it started. A sub-agent is stopped with its session. */
export async function stopOutside(id: string, agents: LiveAgent[], access: ProcessAccess = systemAccess()): Promise<{ stopped: true; id: string; session: string }> {
  const { session } = sessionOf(id, agents);
  const pid = await sessionProcess(session, access);
  if (!access.kill(pid)) throw new OutsideError("Windows did not end the process. It may need to be stopped where it runs.");
  return { stopped: true, id, session: session.id };
}

const SHELLS = /^(bash|sh|zsh|dash|pwsh|powershell|cmd)(\.exe)?$/i;
const IGNORED = /^(conhost|bash|sh|zsh|dash|pwsh|powershell|cmd)$/i;

const words = (text: string) => text.toLowerCase().replace(/["'`]/g, " ").replace(/\\+/g, "/").replace(/\s+/g, " ").trim();

/** A process's command line as the words someone would have typed: the program's bare name, then its arguments. */
export function typedForm(commandLine: string): { program: string; text: string } {
  const match = /^\s*(?:"([^"]+)"|(\S+))(.*)$/s.exec(commandLine);
  if (!match) return { program: "", text: "" };
  const program = (match[1] ?? match[2] ?? "").split(/[\\/]/).pop()!.replace(/\.(exe|cmd|bat|com)$/i, "").toLowerCase();
  let rest = match[3] ?? "";
  // PowerShell's -EncodedCommand carries the command as base64 UTF-16.
  const encoded = /\s-e(?:nc(?:odedcommand)?)?\s+([A-Za-z0-9+/=]{8,})/i.exec(rest);
  if (encoded) {
    try {
      rest = Buffer.from(encoded[1]!, "base64").toString("utf16le");
    } catch {
      // left as it was
    }
  }
  return { program, text: words(`${program} ${rest}`) };
}

/** True when this process is (part of) the command: what it was started with appears in the command's text. */
export function runsCommand(commandLine: string, command: string): boolean {
  const { program, text } = typedForm(commandLine);
  const wanted = words(command);
  if (!program || !wanted) return false;
  if (IGNORED.test(program)) {
    // A shell counts only by what it was told to run.
    const told = text.slice(program.length).replace(/^\s*(?:-\w+\s+)*/, "").trim();
    return told.length >= 6 && wanted.includes(told.slice(0, 200));
  }
  return text.length >= 4 && wanted.includes(text.slice(0, 200));
}

/**
 * Stops one command a session is running: the shell that runs it, and whatever that started. The
 * shell is found among the session's own processes only, by the command's text in what it runs or,
 * when that cannot be read, by having started when the command did. Returns how many were stopped.
 */
export async function stopWait(id: string, waitId: string, agents: LiveAgent[], access: ProcessAccess = systemAccess()): Promise<{ stopped: number }> {
  const { agent, session } = sessionOf(id, agents);
  const wait = [...(agent.waits ?? []), ...(session.waits ?? [])].find((one) => one.id === waitId);
  if (!wait) throw new OutsideError("That command is no longer running.");
  if (!wait.detail && wait.kind !== "command") throw new OutsideError("That is not a command it runs, so there is nothing to stop.");
  const pid = await sessionProcess(session, access);
  const all = access.list();
  if (!all) throw new OutsideError("The running processes could not be listed, so nothing was stopped.");
  const shells = all.filter((entry) => entry.ppid === pid && SHELLS.test(entry.name));
  if (!shells.length) throw new OutsideError("No running command was found under that session.");
  const trees = new Map(shells.map((shell) => [shell.pid, descendants(shell.pid, all, access.startTime).filter((entry) => !/^conhost(\.exe)?$/i.test(entry.name))]));
  const lines = await access.commandLines([...shells.map((shell) => shell.pid), ...[...trees.values()].flat().map((entry) => entry.pid)]);
  const startOf = (shell: ProcessEntry) => {
    const at = access.startTime(shell.pid);
    return typeof at === "bigint" ? filetimeToMs(at) : undefined;
  };
  const near = (shell: ProcessEntry) => {
    const at = startOf(shell);
    return at !== undefined && at >= wait.since - 5000 && at <= wait.since + 60_000;
  };
  const byText = wait.detail ? shells.filter((shell) => [shell, ...trees.get(shell.pid)!].some((entry) => runsCommand(lines.get(entry.pid) ?? "", wait.detail!))) : [];
  let chosen: ProcessEntry[];
  if (byText.length === 1) chosen = byText;
  else if (byText.length > 1) {
    // The same command twice: the one that started when this call did.
    const timed = byText.filter(near);
    chosen = timed.length ? [timed.sort((a, b) => Math.abs((startOf(a) ?? 0) - wait.since) - Math.abs((startOf(b) ?? 0) - wait.since))[0]!] : [];
  } else {
    const timed = shells.filter(near);
    chosen = timed.length === 1 ? timed : [];
  }
  if (!chosen.length) throw new OutsideError("Could not tell which process runs that command, so nothing was stopped.");
  let stopped = 0;
  for (const shell of chosen) if (access.kill(shell.pid)) stopped++;
  return { stopped };
}
