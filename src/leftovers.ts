// What agents leave behind in the user's projects: working copies and branches nobody uses
// any more, and servers that are still running. Finding them is read-only; removing one is
// done only for an item this module itself has just listed, never for a path a caller names.
import { lstatSync, readFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { guardedEnv } from "./gitguard";
import { WORKTREE_DIR, deleteCopy, fullPath, noHooks } from "./worktree";
import { existsSync } from "./files";

export interface LeftoverCopy {
  /** Repository it belongs to. */
  repo: string;
  /** Folder of the copy; empty for a branch that has no folder any more. */
  path: string;
  branch: string;
  /** Who made it. */
  origin: "switchyard" | "claude";
  /** Files changed in the folder that are not committed anywhere. */
  uncommitted: number;
  /** Commits on its branch that are not in the repository's current branch. */
  unmerged: number;
  /**
   * Removing it deletes the folder only and keeps the branch: the branch has commits found on no
   * other branch, tag or remote, or it is not one an agent named. Only a copy with a folder can.
   */
  keepsBranch?: boolean;
  lastChange?: number;
  /**
   * A folder of Switchyard's own copies that git no longer knows: its removal was cut short (a
   * program held a file) after git had already let go of it. `repo` is then WORKTREE_DIR.
   */
  stray?: boolean;
}

export interface LeftoverServer {
  pid: number;
  name: string;
  /** Ports it listens on. */
  ports: number[];
  /** The project its command line points into. */
  project: string;
  command: string;
  startedAt?: number;
  /** What started it has ended, so nothing is watching over it. */
  orphan: boolean;
}

export interface Leftovers {
  copies: LeftoverCopy[];
  servers: LeftoverServer[];
  scannedAt: number;
}

const key = (path: string) => path.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();

/**
 * Who made a copy git lists, judged from where its folder really is: Switchyard's own copies sit
 * directly in WORKTREE_DIR, Claude Code's in <repository>\.claude\worktrees\agent-<id>. Anything
 * else is the user's. The paths come from git's records, which a program in the repository can
 * write; so they are written out in full first ("..", short names and links resolved), and a
 * folder that merely starts with the same letters, or a link, is not taken for one of them.
 */
export function copyOrigin(path: string, repo: string): "switchyard" | "claude" | undefined {
  try {
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) return undefined;
  } catch {
    return undefined;
  }
  const full = fullPath(path);
  if (!basename(full)) return undefined;
  if (dirname(full) === fullPath(WORKTREE_DIR)) return "switchyard";
  const home = fullPath(repo);
  if (/^agent-[\w-]+$/i.test(basename(full)) && /[\\/]\.claude[\\/]worktrees$/i.test(dirname(full)) && full.startsWith(`${home}${sep}`)) return "claude";
  return undefined;
}

/**
 * A look runs git a few times for every repository, and one that hangs (a repository on a network
 * drive that went away, a prompt nobody answers) must not keep Cleanup "looking" for ever: each
 * program is stopped after RUN_TIMEOUT_MS and counts as having failed.
 */
const RUN_TIMEOUT_MS = 2 * 60_000;
const RUN_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };

async function run(argv: string[], cwd?: string): Promise<{ ok: boolean; out: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A repository's own hooks (reference-transaction runs on a branch's deletion) never run here (worktree.ts noHooks).
  if (argv[0] === "git") argv = ["git", ...noHooks(), ...argv.slice(1)];
  try {
    // Nor do its filter programs, which reading a copy's status would start (src/gitguard.ts).
    const env = argv[0] === "git" && cwd ? await guardedEnv(cwd, argv.slice(1), RUN_ENV) : RUN_ENV;
    const child = Bun.spawn(argv, { cwd, env, stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true, timeout: RUN_TIMEOUT_MS });
    // A program it started may hold the output open after it was stopped; the answer is not waited for then.
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("timed out")), RUN_TIMEOUT_MS + 5000)));
    const [out, code] = await Promise.race([Promise.all([new Response(child.stdout).text(), child.exited]), late]);
    return { ok: code === 0 && !child.signalCode, out: out.trim() };
  } catch {
    return { ok: false, out: "" };
  } finally {
    clearTimeout(timer);
  }
}

/** The repository a folder belongs to, or nothing if it is not in one. */
async function repoOf(folder: string): Promise<string | undefined> {
  if (!existsSync(folder)) return undefined;
  // The main working tree, even when `folder` is itself a copy of it.
  const common = await run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], folder);
  if (!common.ok) return undefined;
  return common.out.replace(/[\\/]\.git$/, "").replace(/\//g, "\\");
}

/**
 * Whether a branch carries a name an agent gives its copy: "switchyard/<task id>" (src/worktree.ts)
 * or Claude Code's "worktree-agent-<id>". A branch the user named, also one Switchyard suggested
 * when committing a task ("switchyard/fix-the-login-form", src/gitops.ts), is theirs. A task id is
 * "t", the time it was made in base 36 (eight letters until 2059), and a counter; a name whose
 * "time" is not a plausible one is a word, not an id.
 */
export function agentBranch(branch: string, now = Date.now()): boolean {
  if (/^worktree-agent-[\w-]+$/.test(branch)) return true;
  const time = branch.match(/^switchyard\/t([0-9a-z]{8})[0-9a-z]+$/)?.[1];
  if (!time) return false;
  const at = parseInt(time, 36);
  return at >= Date.UTC(2024, 0, 1) && at <= now + 86_400_000;
}

/**
 * How many commits of a branch are on no other branch, tag or remote: what deleting it would
 * lose. Other agent branches do not count as a home for them, since they are leftovers too and
 * may be removed in the same sitting. An answer git cannot give counts as "some".
 */
async function onlyOn(repo: string, branch: string): Promise<number> {
  const counted = await run(["git", "rev-list", "--count", `refs/heads/${branch}`, "--not", "--exclude=switchyard/*", "--exclude=worktree-agent-*", "--branches", "--tags", "--remotes"], repo);
  const count = Number(counted.out);
  return counted.ok && Number.isInteger(count) ? count : Infinity;
}

/** Copies and branches in one repository that agents made and nothing uses now. */
export async function copiesIn(repo: string, inUse: Set<string>, ownedBySwitchyard: Set<string>): Promise<LeftoverCopy[]> {
  const listed = await run(["git", "worktree", "list", "--porcelain"], repo);
  if (!listed.ok) return [];
  const blocks = listed.out.split(/\n\s*\n/);
  const branchOf = (block: string) => block.match(/^branch refs\/heads\/(.+)$/m)?.[1] ?? "";
  // Every checked-out branch, the main folder's included: a branch someone has checked out is in use.
  const checkedOut = new Set(blocks.map(branchOf).filter(Boolean));
  const found = await Promise.all(blocks.slice(1).map(async (block): Promise<LeftoverCopy | undefined> => {
    const path = block.match(/^worktree (.+)$/m)?.[1]?.replace(/\//g, "\\");
    const branch = branchOf(block);
    if (!path) return undefined;
    const origin = copyOrigin(path, repo);
    // Anything else is a working copy the user made themselves.
    if (!origin || inUse.has(key(path))) return undefined;
    // A copy Switchyard still has a task for is that task's unapplied work, handled in the task list.
    if (origin === "switchyard" && ownedBySwitchyard.has(key(path))) return undefined;
    // Untracked folders are counted as one entry each, so a copy full of installed packages is still quick to check.
    const status = existsSync(path) ? await run(["git", "status", "--porcelain", "--untracked-files=normal"], path) : { ok: false, out: "" };
    const ahead = branch ? await run(["git", "rev-list", "--count", `HEAD..${branch}`], repo) : { ok: false, out: "0" };
    // The folder may go; committed work that lives nowhere else, or a branch the user named, stays.
    const keepsBranch = Boolean(branch) && (!agentBranch(branch) || (await onlyOn(repo, branch)) > 0);
    return {
      repo, path, branch, origin,
      uncommitted: status.ok && status.out ? status.out.split("\n").length : 0,
      unmerged: Number(ahead.out) || 0,
      ...(keepsBranch ? { keepsBranch } : {}),
      lastChange: (await stat(path).catch(() => undefined))?.mtimeMs,
    };
  }));
  const out = found.filter((copy): copy is LeftoverCopy => Boolean(copy));
  // Branches whose folder is already gone. Only an agent's own, checked out nowhere, and holding
  // nothing that is not also somewhere else: deleting one of them loses no work.
  const branches = await run(["git", "for-each-ref", "--format=%(refname:short)", "refs/heads/switchyard/", "refs/heads/worktree-agent-*"], repo);
  for (const branch of branches.out.split("\n").filter(Boolean)) {
    if (checkedOut.has(branch) || !agentBranch(branch) || (await onlyOn(repo, branch)) > 0) continue;
    const ahead = await run(["git", "rev-list", "--count", `HEAD..${branch}`], repo);
    out.push({ repo, path: "", branch, origin: branch.startsWith("switchyard/") ? "switchyard" : "claude", uncommitted: 0, unmerged: Number(ahead.out) || 0 });
  }
  return out;
}

/**
 * Whether a folder is still a working copy git knows: its ".git" file names a folder that is there.
 * A folder whose ".git" is gone, or names nothing, was let go of by git (pruned) and is no copy now.
 * A ".git" folder (a whole repository), or one that cannot be read, is taken as alive: not ours to judge.
 */
function liveCopy(folder: string): boolean {
  const marker = join(folder, ".git");
  try {
    const entry = lstatSync(marker);
    if (!entry.isFile()) return true;
    const named = readFileSync(marker, "utf8").match(/^gitdir:\s*(.+?)\s*$/m)?.[1];
    if (!named) return false;
    return existsSync(isAbsolute(named) ? named : resolve(folder, named));
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== "ENOENT";
  }
}

/**
 * Folders in WORKTREE_DIR that git no longer knows as a copy and no task or agent uses: what is
 * left when a copy's removal was cut short (EBUSY) after its ".git" file had gone, so git pruned
 * it and no repository lists it any more. Links are not followed, and files are not folders.
 */
export async function strayCopies(inUse: Set<string>, owned: Set<string>, root = WORKTREE_DIR): Promise<LeftoverCopy[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const out: LeftoverCopy[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const path = join(root, entry.name);
    if (inUse.has(key(path)) || owned.has(key(path)) || dirname(fullPath(path)) !== fullPath(root) || liveCopy(path)) continue;
    out.push({ repo: root, path, branch: "", origin: "switchyard", uncommitted: 0, unmerged: 0, stray: true, lastChange: (await stat(path).catch(() => undefined))?.mtimeMs });
  }
  return out;
}

/** Programs that are not something an agent left running, whatever folder they mention. */
const NOT_SERVERS = /^(zed|code|cursor|switchyard|switchyardd|claude|codex|chrome|msedge|msedgewebview2|firefox|explorer|chatgpt|devenv|idea64|rider64|webstorm64)(\.exe)?$/i;

const PROCESS_QUERY =
  "$p = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine, @{n='Started';e={[DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds()}}; " +
  "$l = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Select-Object LocalPort, OwningProcess; " +
  "@{ processes = $p; listening = $l } | ConvertTo-Json -Depth 3 -Compress";

/** Servers listening on a port whose command line points into one of the projects. */
export async function serversIn(projects: string[]): Promise<LeftoverServer[]> {
  if (process.platform !== "win32" || !projects.length) return [];
  const result = await run(["powershell", "-NoProfile", "-NonInteractive", "-Command", PROCESS_QUERY]);
  if (!result.ok) return [];
  let data: any;
  try {
    data = JSON.parse(result.out);
  } catch {
    return [];
  }
  return pickServers([data.processes ?? []].flat(), [data.listening ?? []].flat(), projects);
}

/** Separated from the query so the choice can be tested without real processes. */
export function pickServers(processes: any[], listening: any[], projects: string[]): LeftoverServer[] {
  const alive = new Set(processes.map((p) => p.ProcessId));
  const ports = new Map<number, number[]>();
  for (const row of listening) ports.set(row.OwningProcess, [...new Set([...(ports.get(row.OwningProcess) ?? []), row.LocalPort])]);
  const roots = projects.map((path) => ({ path, key: key(path) })).sort((a, b) => b.key.length - a.key.length);
  const out: LeftoverServer[] = [];
  for (const proc of processes) {
    const own = ports.get(proc.ProcessId);
    const command = String(proc.CommandLine ?? "");
    if (!own?.length || !command || NOT_SERVERS.test(String(proc.Name ?? ""))) continue;
    const normal = command.replace(/\//g, "\\").toLowerCase();
    const project = roots.find((root) => normal.includes(root.key));
    if (!project) continue;
    out.push({
      pid: proc.ProcessId, name: String(proc.Name), ports: own.sort((a, b) => a - b), project: project.path,
      command: command.replace(/\s+/g, " ").slice(0, 240), startedAt: Number(proc.Started) || undefined,
      orphan: !alive.has(proc.ParentProcessId),
    });
  }
  return out.sort((a, b) => Number(b.orphan) - Number(a.orphan) || (a.startedAt ?? 0) - (b.startedAt ?? 0));
}

export class LeftoverError extends Error {}

export class LeftoverService {
  private last: Leftovers = { copies: [], servers: [], scannedAt: 0 };
  private running?: Promise<Leftovers>;

  constructor(
    /** Folders agents have worked in. */
    private folders: () => string[],
    /** Folders of copies an agent is working in right now. */
    private inUse: () => string[],
    /** Folders of copies that still belong to a Switchyard task. */
    private owned: () => string[],
  ) {}

  /**
   * The last look, at once, and a new look started in the background when that one is older
   * than `maxAgeMs`. Looking means starting several programs, which takes a while on a busy
   * machine, so nobody is made to wait for it.
   */
  peek(maxAgeMs = 60_000): Leftovers & { scanning: boolean } {
    if (!this.running && Date.now() - this.last.scannedAt > maxAgeMs) void this.scan().catch(() => {});
    return { ...this.last, scanning: Boolean(this.running) };
  }

  scan(): Promise<Leftovers> {
    this.running ??= this.look().finally(() => (this.running = undefined));
    return this.running;
  }

  private async look(): Promise<Leftovers> {
    // The same folder is named many times over (every task and session in it); look at each once, all at the same time.
    const folders = [...new Map(this.folders().map((folder) => [key(folder), folder])).values()].slice(0, 80);
    const repos = new Map<string, string>();
    for (const repo of await Promise.all(folders.map(repoOf))) if (repo) repos.set(key(repo), repo);
    const inUse = new Set(this.inUse().map(key));
    const owned = new Set(this.owned().map(key));
    const [copies, servers, strays] = await Promise.all([
      Promise.all([...repos.values()].map((repo) => copiesIn(repo, inUse, owned))).then((lists) => lists.flat()),
      serversIn([...repos.values()]),
      strayCopies(inUse, owned),
    ]);
    // A folder a repository still lists is shown with that repository, not again on its own.
    const listed = new Set(copies.map((copy) => key(copy.path)).filter(Boolean));
    copies.push(...strays.filter((copy) => !listed.has(key(copy.path))));
    this.last = { copies, servers, scannedAt: Date.now() };
    return this.last;
  }

  /**
   * Removes a copy (folder and branch) that is on the list. Uncommitted files in its folder are
   * lost; a branch it keeps (keepsBranch) is left where it is.
   */
  async removeCopy(repo: string, path: string, branch: string): Promise<void> {
    const same = (copy: LeftoverCopy) => key(copy.repo) === key(repo) && key(copy.path) === key(path) && copy.branch === branch;
    const known = this.last.copies.find(same);
    if (!known) throw new LeftoverError("That copy is not on the list. Look again first.");
    if (known.stray) {
      // Judged again right now: still a folder of Switchyard's copies that git and every task have let go of.
      const still = (await strayCopies(new Set(this.inUse().map(key)), new Set(this.owned().map(key)))).find(same);
      if (!still) throw new LeftoverError("That folder is in use again, or already removed.");
      await deleteCopy(still.path).catch(() => {});
      if (existsSync(still.path)) throw new LeftoverError(`The folder could not be removed; a program still has it open: ${still.path}`);
      this.last = { ...this.last, copies: this.last.copies.filter((copy) => !same(copy)) };
      return;
    }
    // Checked again right now, for this repository only: an agent may have started using it since the list was made.
    const listed = (await copiesIn(known.repo, new Set(this.inUse().map(key)), new Set(this.owned().map(key)))).find(same);
    if (!listed) throw new LeftoverError("That copy is in use again, or already removed.");
    if (listed.path) {
      // Judged again just before anything is deleted, and nothing outside an agent's copy folder is.
      if (copyOrigin(listed.path, listed.repo) !== listed.origin) throw new LeftoverError("That folder is not an agent's copy, so it was left alone.");
      // Deleted by Switchyard, never by `git worktree remove --force`: git follows a junction inside
      // the copy (npm link, a file: dependency, mklink /J) and empties the folder it points to.
      // deleteCopy takes links away as entries and enters only the copy's own folders.
      if (existsSync(listed.path)) await deleteCopy(listed.path).catch(() => {});
      await run(["git", "worktree", "prune"], listed.repo);
      if (existsSync(listed.path)) throw new LeftoverError(`The folder could not be removed; a program still has it open: ${listed.path}`);
    }
    // Judged again now that the folder is gone: the branch is deleted only when it holds nothing
    // that lives nowhere else, and when an agent named it.
    if (listed.branch && !listed.keepsBranch && agentBranch(listed.branch) && (await onlyOn(listed.repo, listed.branch)) === 0) {
      await run(["git", "branch", "-D", listed.branch], listed.repo);
    }
    this.last = { ...this.last, copies: this.last.copies.filter((copy) => !same(copy)) };
  }

  /** Stops a server that is on the list, with everything it started. */
  async stopServer(pid: number): Promise<void> {
    const listed = this.last.servers.find((server) => server.pid === pid);
    if (!listed || Date.now() - this.last.scannedAt > 15 * 60_000) throw new LeftoverError("That program is not on a recent list. Look again first.");
    // The number may belong to another program by now; it has to be the same program still.
    const now = await run(["tasklist", "/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
    if (!now.out.toLowerCase().includes(`"${listed.name.toLowerCase()}"`)) {
      this.last = { ...this.last, servers: this.last.servers.filter((server) => server.pid !== pid) };
      throw new LeftoverError("That program has already ended.");
    }
    const result = await run(["taskkill", "/PID", String(pid), "/T", "/F"]);
    if (!result.ok) throw new LeftoverError("The program could not be stopped.");
    this.last = { ...this.last, servers: this.last.servers.filter((server) => server.pid !== pid) };
  }
}

/** The copy folders Switchyard itself keeps, for callers that list what is owned. */
export const switchyardCopy = (taskId: string) => join(WORKTREE_DIR, taskId);
