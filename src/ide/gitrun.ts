// The one place where the editor starts git, and the rule it is held to: git is started only
// for an open folder that is trusted (src/ide/trust.ts).
//
// Git obeys the repository it runs in. Its .git/config and its hooks can name programs for git to
// start: core.fsmonitor, core.hooksPath and .git/hooks, filter.<name>.clean, smudge and process
// (run by a plain `git status` when .gitattributes names the filter), diff.<name>.textconv and
// command, merge drivers, core.sshCommand, core.gitProxy, credential helpers, gpg.program,
// core.editor, sequence.editor, core.pager, aliases, and include.path that pulls in more. In a
// folder whose .git came from a stranger (an unpacked archive, a copied folder) those are the
// stranger's programs. Turning such keys off one by one is a list that always misses one, so in
// a folder that is not trusted no git process is started at all: not to read the status, not to
// ask where the repository begins, not to ask which files are ignored.
//
// In a trusted folder, what the editor only reads (the status, a diff, blame, the files git knows)
// runs none of the repository's own filter drivers and no fsmonitor program (src/gitguard.ts): a
// repository a user trusted to work in may still have been changed by an agent or a tool since,
// and showing the changes should start nothing. The user's own commit, push and the like keep them,
// as at the command line: staging a file without its clean filter would commit what it keeps out.
//
// Everything under src/ide/ that needs git goes through GitRunner (git.ts, files.ts, finder.ts).
// Nothing else in this folder may start git; tests/ide-git-trust.test.ts reads the sources and
// fails when another place does.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { commandOf, guardedEnv } from "../gitguard";
import { awayGitDir, awaySaid, localPath } from "./netlink";
import { commandLines, deleteUnlessOpen, descendants, killTree, listProcesses, processCwd, processStartTime } from "../procs";
import { NotTrustedError, type Trust } from "./trust";
import { IdeError, within, type Workspace } from "./workspace";

/** What a git route answers (with 423) for a folder that is not trusted. The page shows the same words with its Trust button. */
export const GIT_OFF_TEXT = "Source control is off until you trust this folder.";

/**
 * `timedOut` is true when git was stopped because it ran longer than it was given
 * (RunOptions.timeoutMs). `lock` then says what became of the lock files a git that is stopped
 * can leave (see `freeStaleLocks`): "removed" when the stopped git had left them and they were
 * taken away, "left" when one is there that is not known to be ours to remove. `locks` names them.
 */
export interface Ran { ok: boolean; out: string; err: string; timedOut?: boolean; lock?: "removed" | "left"; locks?: { removed: string[]; left: string[] } }

/**
 * The git folder of the repository `cwd` is in, found on disk without starting git: the nearest
 * `.git` above it, a folder, or a file naming one (a linked worktree, a submodule).
 */
export function gitDirOf(cwd: string): string | undefined {
  for (let at = resolve(cwd); ; at = dirname(at)) {
    const dot = join(at, ".git");
    try {
      const facts = statSync(dot, { throwIfNoEntry: false });
      if (facts?.isDirectory()) return dot;
      if (facts?.isFile()) {
        const named = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dot, "utf8"))?.[1];
        // The file is the repository's own text: a git folder it names on another computer is not
        // taken, since looking there makes Windows sign in (localPath).
        if (named) {
          const dir = isAbsolute(named) ? named : resolve(at, named);
          return localPath(dir) ? dir : undefined;
        }
      }
    } catch {
      // not readable: look further up
    }
    if (dirname(at) === at) return undefined;
  }
}

/** The folder a linked worktree shares with the main one (its branches, its config); the git folder itself otherwise. */
export function commonDirOf(gitDir: string): string {
  try {
    const named = readFileSync(join(gitDir, "commondir"), "utf8").trim();
    if (named && localPath(resolve(gitDir, named))) return resolve(gitDir, named);
  } catch {
    // not a linked worktree
  }
  return gitDir;
}

/** What a lock file of git's guards: the index, HEAD and the branches, or the repository's settings. */
export type LockKind = "index" | "refs" | "config";

/**
 * Which locks each git command may take. A command not named here only reads (the status is read
 * with GIT_OPTIONAL_LOCKS=0), so nothing is ever cleaned up after it: a lock that appears while it
 * runs is another program's.
 */
const TAKES: Record<string, LockKind[]> = {
  add: ["index"], "update-index": ["index"], rm: ["index"], mv: ["index"], restore: ["index"], apply: ["index"],
  commit: ["index", "refs"], reset: ["index", "refs"], stash: ["index", "refs"], merge: ["index", "refs"], rebase: ["index", "refs"],
  "cherry-pick": ["index", "refs"], revert: ["index", "refs"],
  switch: ["index", "refs", "config"], checkout: ["index", "refs", "config"], pull: ["index", "refs", "config"],
  fetch: ["refs"], tag: ["refs"], "update-ref": ["refs"], push: ["refs", "config"], branch: ["refs", "config"], remote: ["refs", "config"], config: ["config"],
};

/** The git command in an argument list: the first word that is not one of git's own options. */
export function subcommand(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--config-env", "--exec-path"].includes(arg)) i++;
    else if (!arg.startsWith("-")) return arg;
  }
  return undefined;
}

/** The kinds of lock `args` may take. */
export function locksTaken(args: string[]): LockKind[] {
  const command = subcommand(args);
  return command && Object.hasOwn(TAKES, command) ? TAKES[command]! : [];
}

/**
 * The lock files of the given kinds there are now in the repository whose git folder is `gitDir`,
 * with when each was last written. A linked worktree has its own index and HEAD, and shares the
 * branches and the settings with the main one.
 */
export function locksIn(gitDir: string, kinds: readonly LockKind[]): Map<string, number> {
  const common = commonDirOf(gitDir);
  const paths: string[] = [];
  if (kinds.includes("index")) paths.push(join(gitDir, "index.lock"));
  if (kinds.includes("refs")) {
    paths.push(join(gitDir, "HEAD.lock"), join(gitDir, "ORIG_HEAD.lock"), join(common, "packed-refs.lock"));
    let seen = 0;
    for (const queue = [...new Set([join(common, "refs"), join(gitDir, "refs")])]; queue.length && seen < 20_000; ) {
      const folder = queue.pop()!;
      let entries;
      try {
        entries = readdirSync(folder, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        seen++;
        if (entry.isDirectory()) queue.push(join(folder, entry.name));
        else if (entry.name.endsWith(".lock")) paths.push(join(folder, entry.name));
      }
    }
  }
  if (kinds.includes("config")) paths.push(join(common, "config.lock"), join(gitDir, "config.worktree.lock"));
  const found = new Map<string, number>();
  for (const path of new Set(paths)) {
    const facts = statSync(path, { throwIfNoEntry: false });
    if (facts?.isFile()) found.set(path, facts.mtimeMs);
  }
  return found;
}

/** Splits a Windows command line into its words, quotes taken off. */
function words(line: string): string[] {
  return [...line.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((match) => (match[1] ?? match[2] ?? "").replace(/\\"/g, '"'));
}

/**
 * Where a git process works, from its command line (`-C`, `--git-dir`) and the folder it was
 * started in: the git folder it names, or the folder to look for one from. `undefined` when
 * neither is known.
 */
export function gitPlace(commandLine: string | undefined, cwd: string | undefined): { gitDir?: string; folder?: string } | undefined {
  let folder = cwd;
  let gitDir: string | undefined;
  const given = commandLine ? words(commandLine).slice(1) : [];
  for (let i = 0; i < given.length; i++) {
    const arg = given[i]!;
    if (arg === "-C" && given[i + 1] !== undefined) folder = folder ? resolve(folder, given[++i]!) : isAbsolute(given[++i]!) ? given[i] : undefined;
    else if (arg.startsWith("--git-dir=")) gitDir = arg.slice(10);
    else if (arg === "--git-dir" && given[i + 1] !== undefined) gitDir = given[++i];
    else if (arg === "-c" || arg === "--work-tree" || arg === "--namespace") i++;
    else if (!arg.startsWith("-")) break;
  }
  if (gitDir) gitDir = folder ? resolve(folder, gitDir) : isAbsolute(gitDir) ? gitDir : undefined;
  if (!gitDir && !folder) return undefined;
  return { gitDir, folder };
}

const same = (a: string, b: string): boolean => resolve(a).toLowerCase() === resolve(b).toLowerCase();

/** What `otherGitRunning` reads about the processes on this computer; the tests hand it made-up ones. */
export interface ProcessView {
  list: typeof listProcesses;
  commandLines: typeof commandLines;
  startTime: typeof processStartTime;
  cwd: typeof processCwd;
}

export const thisComputer: ProcessView = { list: listProcesses, commandLines, startTime: processStartTime, cwd: processCwd };

/**
 * Programs through which a git this side cannot see may work in the repository: WSL (a git inside
 * a Linux distribution, on the folder under /mnt) and Docker's virtual machine (one in a container
 * the folder is mounted in). Their gits are not Windows processes, so while one of these runs, any
 * git may be at work.
 */
export const HIDDEN_GITS = /^(wsl|wslhost|vmmem|vmmemwsl|com\.docker\.backend)(\.exe)?$/i;

/**
 * Whether a git program other than the ones in `exclude` is running in the repository whose git
 * folder is `gitDir` (or in another worktree of it, which shares its branches and settings). A
 * git whose command line or folder cannot be read (one running elevated, say) is taken to be
 * there: what it may hold is not touched. So is any git while WSL or Docker's virtual machine
 * runs, since a git in there is not seen at all (HIDDEN_GITS).
 */
export async function otherGitRunning(gitDir: string, exclude: ReadonlySet<number>, look: ProcessView = thisComputer): Promise<boolean> {
  const all = look.list();
  if (!all) return true;
  if (all.some((entry) => HIDDEN_GITS.test(entry.name))) return true;
  const gits = all.filter((entry) => /^git(\.exe)?$/i.test(entry.name) && !exclude.has(entry.pid) && entry.pid !== process.pid);
  if (!gits.length) return false;
  const lines = await look.commandLines(gits.map((entry) => entry.pid));
  const ours = commonDirOf(gitDir);
  for (const entry of gits) {
    // The program may have ended meanwhile; then it holds nothing.
    if (look.startTime(entry.pid) === null) continue;
    // Without its command line, where it works is not known (`-C` and `--git-dir` name another place than its folder).
    const line = lines.get(entry.pid);
    if (line === undefined) return true;
    const place = gitPlace(line, look.cwd(entry.pid));
    if (!place) return true;
    const its = place.gitDir ?? (place.folder ? gitDirOf(place.folder) : undefined);
    if (its && same(commonDirOf(its), ours)) return true;
  }
  return false;
}

/** How a lock file is named to the person: from the repository's folder, `.git/index.lock`. */
const shown = (gitDir: string, path: string): string => relative(dirname(commonDirOf(gitDir)), path).split(sep).join("/");

/**
 * After git was stopped: the lock files it may have left (`kinds`, for the command it ran) are
 * taken away when this git left them. A git killed while it held a lock leaves it, and every
 * later git command in the repository that needs the same lock then fails until it goes.
 *
 * A lock counts as this git's only when it was not there before git started (`before`), was
 * written after it started (the time it was last written, not made: Windows gives a file made
 * again under a name just deleted the old file's creation time), no other git program is at work
 * in the repository (`others`), and no process has the file open. Anything else is left, and
 * named, for the person to judge.
 */
export async function freeStaleLocks(gitDir: string | undefined, kinds: readonly LockKind[], before: ReadonlyMap<string, number>, startedAt: number, others: () => Promise<boolean>): Promise<Pick<Ran, "lock" | "locks">> {
  if (!gitDir || !kinds.length) return {};
  const now = locksIn(gitDir, kinds);
  if (!now.size) return {};
  const left: string[] = [];
  const removed: string[] = [];
  // The file system's clock may be a little behind this one's.
  const fresh = [...now].filter(([path, written]) => !before.has(path) && written >= startedAt - 2000).map(([path]) => path);
  for (const [path] of now) if (!fresh.includes(path)) left.push(path);
  if (fresh.length && (await others())) left.push(...fresh);
  else for (const path of fresh) (deleteUnlessOpen(path) === "gone" ? removed : left).push(path);
  return { lock: left.length ? "left" : "removed", locks: { removed: removed.map((path) => shown(gitDir, path)), left: left.map((path) => shown(gitDir, path)) } };
}

const listed = (names: string[]): string => (names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** What to tell the person when one of git's lock files is in the way, or was cleared after a stop; "" when neither. */
export function lockAdvice(ran: Ran): string {
  const removed = ran.locks?.removed ?? [];
  const left = ran.locks?.left ?? [];
  const parts: string[] = [];
  if (removed.length) parts.push(` The lock file${removed.length === 1 ? "" : "s"} git left behind (${listed(removed)}) ${removed.length === 1 ? "was" : "were"} removed, so the repository can be used again.`);
  if (left.length) parts.push(` Git's lock file${left.length === 1 ? "" : "s"} (${listed(left)}) ${left.length === 1 ? "is" : "are"} still there. If no other git program is running in this repository, delete ${left.length === 1 ? "that file" : "them"} and try again.`);
  else if (!removed.length) {
    const named = /'([^']*?(?:index|HEAD|config|packed-refs|refs[\\/][^']*?)\.lock)'?:? File exists/i.exec(ran.err)?.[1];
    if (ran.lock === "left" || named) parts.push(` Git's lock file (${named ? shownFromMessage(named) : ".git/index.lock"}) is still there. If no other git program is running in this repository, delete that file and try again.`);
  }
  return parts.join("");
}

/** A lock file named in git's message, from its `.git` folder on. */
function shownFromMessage(path: string): string {
  const at = path.replace(/\\/g, "/").search(/(^|\/)\.git\//);
  return at < 0 ? path : path.replace(/\\/g, "/").slice(at).replace(/^\//, "");
}

/**
 * The commands the user starts with a button (stage, unstage, discard, commit, switch, sync, stash),
 * which keep the repository's filters and fsmonitor as git at the command line would. Everything
 * else the editor runs only reads, with them emptied.
 */
const USERS_OWN = new Set(["add", "restore", "rm", "commit", "switch", "fetch", "pull", "push", "stash", "update-index"]);

/**
 * `env` with the repository's fsmonitor program turned off. gitguard does it only for a command
 * that may pass files through filters, but reading a blob from the index (`git show :a.txt`) asks
 * the fsmonitor too.
 */
function noFsmonitor(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const at = Number(env.GIT_CONFIG_COUNT) || 0;
  return { ...env, [`GIT_CONFIG_KEY_${at}`]: "core.fsmonitor", [`GIT_CONFIG_VALUE_${at}`]: "false", GIT_CONFIG_COUNT: String(at + 1) };
}

export interface RunOptions {
  env?: Record<string, string>;
  /** Text for git's standard input. */
  input?: string;
  timeoutMs?: number;
}

export class GitRunner {
  /** `others` says whether another git is at work in a repository (otherGitRunning); tests give their own. */
  constructor(private readonly workspace: Workspace, private readonly trust: Trust, private readonly others: (gitDir: string, exclude: ReadonlySet<number>) => Promise<boolean> = otherGitRunning) {}

  /** Whether git may be started for an open folder. False for anything that is not one of the open folders. */
  allowed(root: string): boolean {
    return this.workspace.paths().includes(root) && this.trust.of(root).trusted;
  }

  /**
   * Refuses unless git may be started for `root`: 403 when it is not one of the open folders as
   * the workspace spells them (Workspace.root or Workspace.resolve gave it), 423 when it is not
   * trusted. Called by the routes before they look at anything else, and again by every start.
   */
  require(root: string): void {
    if (!this.workspace.paths().includes(root)) throw new IdeError("That folder is not open.", 403);
    if (!this.trust.of(root).trusted) throw new NotTrustedError(GIT_OFF_TEXT);
  }

  /**
   * Starts git. `root` is the open folder it is started for, whose trust decides; `cwd` is where
   * git runs: that folder, a folder inside it, or the top of the repository the folder is in.
   * This is the only call to Bun.spawn with git in src/ide/.
   */
  private async start(root: string, cwd: string, args: string[], options: RunOptions, stderr: "pipe" | "ignore") {
    this.require(root);
    if (!within(root, cwd) && !within(cwd, root)) throw new IdeError("That path is not inside an open folder.", 403);
    // Git follows a .git file to another computer as it starts, so it is not started there at all.
    const away = awayGitDir(cwd);
    if (away) throw new IdeError(awaySaid(away), 403);
    // Never a prompt in a window nobody sees: a command that needs a password fails and says so.
    // Nor a write nobody asked for: reading the status may not refresh the index file, which the watcher would
    // report as a change in git and the interface would answer by reading the status again.
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_OPTIONAL_LOCKS: "0", ...options.env };
    // The list of filters is kept while the repository's config files stay as they were (configKey):
    // the editor reads often, and listing them each time doubled what a read cost.
    const guarded = USERS_OWN.has(commandOf(args) ?? "") ? env : await guardedEnv(cwd, args, noFsmonitor(env), true);
    // The trust may have been taken back while the settings were read.
    this.require(root);
    return Bun.spawn(["git", "-C", cwd, ...args], { stdout: "pipe", stderr, stdin: options.input === undefined ? "ignore" : "pipe", windowsHide: true, env: guarded });
  }

  /** Runs git and gives what it printed. A refusal for want of trust is thrown; git failing to start, or failing, is an answer with `ok` false. */
  async run(root: string, cwd: string, args: string[], options: RunOptions = {}): Promise<Ran> {
    // A git that may be stopped may leave its locks behind. Only a command that takes locks can,
    // and what is there already is noted before git starts, so that nothing it makes is taken for
    // somebody else's.
    const kinds = options.timeoutMs === undefined ? [] : locksTaken(args);
    const gitDir = kinds.length ? gitDirOf(cwd) : undefined;
    const before = gitDir ? locksIn(gitDir, kinds) : new Map<string, number>();
    const startedAt = Date.now();
    const child = await this.spawned(() => this.start(root, cwd, args, options, "pipe"));
    if ("failed" in child) return { ok: false, out: "", err: child.failed };
    let timedOut = false;
    // The processes of the git that was stopped: they are not "another git" when the locks are looked at.
    const stopped = new Set<number>([child.pid]);
    // Git that runs too long is ended with what it started (ssh, a credential helper, the
    // server's side of a local fetch): those hold its output open, and would otherwise keep the
    // answer waiting after git itself is gone.
    const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true;
      for (const entry of descendants(child.pid, listProcesses() ?? [])) stopped.add(entry.pid);
      // While git still runs, so that what it started can be found by it: on Windows a process's children outlive it.
      killTree(child.pid);
      child.kill();
    }, options.timeoutMs);
    try {
      if (options.input !== undefined && child.stdin) {
        child.stdin.write(options.input);
        await child.stdin.end();
      }
      const read = Promise.all([new Response(child.stdout).text(), new Response(child.stderr as ReadableStream).text()]);
      const code = await child.exited;
      if (timedOut) {
        const locks = await freeStaleLocks(gitDir, kinds, before, startedAt, () => this.others(gitDir!, stopped));
        return { ok: false, out: "", err: "", timedOut: true, ...locks };
      }
      const [out, err] = await read;
      return { ok: code === 0, out, err: err.trim() };
    } catch (err) {
      return { ok: false, out: "", err: (err as Error).message, ...(timedOut ? { timedOut } : {}) };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Runs git and gives what it printed byte for byte; null when git failed. */
  async bytes(root: string, cwd: string, args: string[]): Promise<Uint8Array | null> {
    const child = await this.spawned(() => this.start(root, cwd, args, {}, "ignore"));
    if ("failed" in child) return null;
    try {
      const [bytes, code] = await Promise.all([new Response(child.stdout).arrayBuffer(), child.exited]);
      return code === 0 ? new Uint8Array(bytes) : null;
    } catch {
      return null;
    }
  }

  /**
   * A refusal goes on to the caller as it is; git that cannot be started (it is not installed), or
   * a repository whose settings cannot be read to empty its filters (GitGuardError), is a failure to report.
   */
  private async spawned<T>(start: () => Promise<T>): Promise<T | { failed: string }> {
    try {
      return await start();
    } catch (err) {
      if (err instanceof IdeError) throw err;
      return { failed: (err as Error).message };
    }
  }
}
