// What keeps a repository's own config from starting programs when Switchyard runs git in it.
//
// The daemon and the git tools run git in folders that agents and other people's repositories have
// written to. A `[filter "x"] smudge = <program>` in .git/config, with `a.txt filter=x` in
// .gitattributes, would start that program when a copy is checked out (smudge), when files are
// staged or their status is read (clean), and on many other commands. Such a program would run with
// the user's whole account, so every filter driver the repository's own config names is emptied for
// each git that may pass a file through one. Drivers from the user's own global and system config
// (Git LFS, as `git lfs install` sets it up) are the user's programs and stay.
//
// External diffs and diff drivers are kept out by --no-ext-diff and --no-textconv on every command
// that compares; hooks by an empty hooks folder (src/worktree.ts noHooks). The user's own commits
// (src/gitops.ts) keep the repository's filters and hooks, as a commit at the command line would.
import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { existsSync } from "./files";
import { awayGitDir, awaySaid, localPath } from "./ide/netlink";

/**
 * Commands that never pass a file of the working tree through its filters: they read commits and
 * the object store only (log and show compare commits; cat-file without --filters or --textconv
 * gives a blob as stored). Status, diff, blame, add, apply and anything else are guarded.
 */
const NO_FILTERS = new Set(["config", "rev-parse", "symbolic-ref", "check-ref-format", "remote", "for-each-ref", "rev-list", "ls-remote", "check-attr", "log", "show", "cat-file"]);

/** Options of git itself that take the next argument as their value. */
const WITH_VALUE = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);

/** The command in git's arguments: the first that is neither an option nor the value of one. */
export function commandOf(args: string[]): string | undefined {
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!;
    if (WITH_VALUE.has(arg)) at++;
    else if (!arg.startsWith("-")) return arg;
  }
  return undefined;
}

/** Whether git with these arguments may pass a file through the repository's filters: anything not known not to. */
export function touchesFiles(args: string[]): boolean {
  if (args.some((arg) => arg === "--filters" || arg === "--textconv" || arg.startsWith("--path="))) return true;
  const command = commandOf(args);
  return !command || !NO_FILTERS.has(command);
}

/** The repository's config could not be read, so it cannot be trusted to start nothing: git is not run. */
export class GitGuardError extends Error {}

const LIST = ["git", "--no-pager", "config", "-z", "--show-scope", "--get-regexp", "^filter\\."];
const LIST_TIMEOUT_MS = 10_000;

/**
 * The GIT_CONFIG_* settings that empty each driver named in `listed` (git config -z --show-scope
 * output), numbered after those `env` has already. The names go through GIT_CONFIG_KEY_n, not `-c`,
 * because a driver's name may hold "=", which `-c` would split on.
 */
function entriesFor(listed: string, env: Record<string, string | undefined>): Record<string, string> {
  const drivers = new Set<string>();
  const entries = listed.split("\0");
  for (let at = 0; at + 1 < entries.length; at += 2) {
    const scope = entries[at]!;
    const key = entries[at + 1]!.split("\n")[0]!;
    if (scope === "global" || scope === "system") continue;
    const name = /^filter\.(.+)\.[^.]+$/s.exec(key)?.[1];
    if (name !== undefined) drivers.add(name);
  }
  const extra: Record<string, string> = {};
  const first = Number(env.GIT_CONFIG_COUNT) || 0;
  let count = first;
  const set = (key: string, value: string) => {
    extra[`GIT_CONFIG_KEY_${count}`] = key;
    extra[`GIT_CONFIG_VALUE_${count}`] = value;
    count++;
  };
  // A program that watches the files is the repository's to name too; the daemon turns it off for
  // itself as well, but a caller's environment may not carry that.
  set("core.fsmonitor", "false");
  for (const name of drivers) for (const [key, value] of [["clean", ""], ["smudge", ""], ["process", ""], ["required", "false"]] as const) set(`filter.${name}.${key}`, value);
  extra.GIT_CONFIG_COUNT = String(count);
  return extra;
}

const failed = (code: number | null, err: string) => new GitGuardError(`Git could not read the repository's settings: ${err.trim().slice(0, 400) || `git ended with code ${code}`}`);

/** The settings that empty the repository's own filter drivers, for one git in `cwd`. */
export async function filterGuard(cwd: string, env: Record<string, string | undefined>): Promise<Record<string, string>> {
  return entriesFor(await filterList(cwd, env), env);
}

/** What git lists of the filter settings in `cwd` (git config -z --show-scope output). */
async function filterList(cwd: string, env: Record<string, string | undefined>): Promise<string> {
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn(LIST, { cwd, env: env as Record<string, string>, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, timeout: LIST_TIMEOUT_MS });
  } catch (err) {
    throw failed(null, (err as Error).message);
  }
  const [out, err, code] = await Promise.all([new Response(child.stdout as ReadableStream).text(), new Response(child.stderr as ReadableStream).text(), child.exited]);
  // Code 1 is "no such settings". Anything else means the config could not be read.
  if (code !== 0 && (code !== 1 || child.signalCode)) throw failed(code, err);
  return out;
}

/** filterGuard, for the daemon's few blocking git calls. */
export function filterGuardSync(cwd: string, env: Record<string, string | undefined>): Record<string, string> {
  let result: ReturnType<typeof Bun.spawnSync>;
  try {
    result = Bun.spawnSync(LIST, { cwd, env: env as Record<string, string>, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, timeout: LIST_TIMEOUT_MS });
  } catch (err) {
    throw failed(null, (err as Error).message);
  }
  const decode = (bytes: Uint8Array | undefined) => (bytes ? new TextDecoder().decode(bytes) : "");
  if (result.exitedDueToTimeout || (result.exitCode !== 0 && result.exitCode !== 1)) throw failed(result.exitCode, decode(result.stderr as Uint8Array));
  return entriesFor(decode(result.stdout as Uint8Array), env);
}

// ---------------- the list kept between calls ----------------
//
// The editor reads a repository many times a second (a file's text at HEAD, the status), and
// listing the filters doubled what each read cost. So the list may be kept, for as long as nothing
// git would read it from has changed: every config file a repository at or above the folder could
// have, compared by its whole text, the files the GIT_ settings of the environment name (GIT_DIR,
// GIT_COMMON_DIR, GIT_CONFIG), and those settings themselves. A config that pulls in another file
// (include, includeIf) is never kept, since that file could change unseen.

/** Lists kept, by what they were read from (configKey). */
const kept = new Map<string, string>();
const MAX_KEPT = 200;
/** A config file longer than this is not compared: the list is read anew. */
const MAX_CONFIG_BYTES = 1_000_000;

/** A file's text, "" when there is none; undefined when it is there but cannot be read, or is too long. */
function textOf(path: string): string | undefined {
  let facts: ReturnType<typeof statSync>;
  try {
    facts = statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
  if (!facts) return "";
  if (!facts.isFile()) return facts.isDirectory() ? "\0folder" : undefined;
  if (facts.size > MAX_CONFIG_BYTES) return undefined;
  try {
    return readFileSync(path, "latin1");
  } catch {
    return undefined;
  }
}

/**
 * What git's list of filter settings in `cwd` is read from, as one key; undefined when it cannot
 * all be told (a file that cannot be read, a config that includes another). Every folder from `cwd`
 * up to the drive's root is looked at, not only the first with a .git: git passes over a .git that
 * is not a repository, and a bare repository is found by its own files. More files than git reads
 * only make the key change more often.
 */
export function configKey(cwd: string, env: Record<string, string | undefined>): string | undefined {
  const parts: string[] = [];
  for (const [name, value] of Object.entries(env)) if (/^GIT_/i.test(name) && value !== undefined) parts.push(`${name}=${value}`);
  parts.sort();
  const add = (path: string): boolean => {
    const text = textOf(path);
    if (text === undefined || /include/i.test(text)) return false;
    parts.push(`${path}\0${text}`);
    return true;
  };
  /** A git folder's own config files, and those of the folder it shares its settings with. */
  const gitFolder = (dir: string): boolean => {
    // A git folder that a .git file or a commondir file names on another computer is not read:
    // reading it makes Windows sign in there (localPath). The key is then not known.
    if (!localPath(dir)) return false;
    if (!add(join(dir, "config")) || !add(join(dir, "config.worktree")) || !add(join(dir, "commondir"))) return false;
    const common = textOf(join(dir, "commondir"))?.trim();
    return !common || common === "\0folder" || (localPath(resolve(dir, common)) && add(join(resolve(dir, common), "config")) && add(join(resolve(dir, common), "config.worktree")));
  };
  // A git folder named in the environment is read instead of the one found from cwd, and a shared
  // one beside it; GIT_CONFIG names the file git config reads. Their text is in the key, not only
  // their names: what they hold can change while the names stay.
  const named = (name: string) => {
    const value = Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
    return value ? resolve(cwd, value) : undefined;
  };
  const gitDir = named("GIT_DIR");
  if (gitDir && !gitFolder(gitDir)) return undefined;
  const commonDir = named("GIT_COMMON_DIR");
  if (commonDir && !(add(join(commonDir, "config")) && add(join(commonDir, "config.worktree")))) return undefined;
  const configFile = named("GIT_CONFIG");
  if (configFile && !add(configFile)) return undefined;
  for (let at = resolve(cwd); ; at = dirname(at)) {
    // The folder itself as a bare repository: git takes it for one only with a HEAD.
    if (existsSync(join(at, "HEAD")) && !gitFolder(at)) return undefined;
    const dot = join(at, ".git");
    const text = textOf(dot);
    if (text === undefined) return undefined;
    if (text === "\0folder") {
      if (!gitFolder(dot)) return undefined;
    } else if (text) {
      parts.push(`${dot}\0${text}`);
      const named = /^gitdir:\s*(.+?)\s*$/m.exec(text)?.[1];
      if (named && !gitFolder(isAbsolute(named) ? named : resolve(at, named))) return undefined;
    }
    if (dirname(at) === at) break;
  }
  // SHA-256 of the whole: two different sets of configs must never share a key.
  return `${new Bun.CryptoHasher("sha256").update(parts.join("\0\0")).digest("hex")}:${parts.length}`;
}

/**
 * filterGuard, with the list kept between calls for as long as nothing it is read from has
 * changed (configKey). For the editor, which reads one repository many times.
 */
export async function filterGuardKept(cwd: string, env: Record<string, string | undefined>): Promise<Record<string, string>> {
  const key = configKey(cwd, env);
  const known = key === undefined ? undefined : kept.get(key);
  if (known !== undefined) return entriesFor(known, env);
  const listed = await filterList(cwd, env);
  if (key !== undefined) {
    if (kept.size >= MAX_KEPT) kept.clear();
    kept.set(key, listed);
  }
  return entriesFor(listed, env);
}

/**
 * Every git run that takes its settings from here is refused first when the folder's .git file
 * sends git to another computer (awayGitDir): git would follow it as it starts.
 */
function refuseAway(cwd: string): void {
  const away = awayGitDir(cwd);
  if (away) throw new GitGuardError(awaySaid(away));
}

/** `env` for running git with `args` in `cwd`: with the repository's filter drivers emptied when the command may use them. `keep`: filterGuardKept. */
export async function guardedEnv(cwd: string, args: string[], env: Record<string, string | undefined> = process.env, keep = false): Promise<Record<string, string | undefined>> {
  refuseAway(cwd);
  if (!touchesFiles(args)) return env;
  return { ...env, ...(await (keep ? filterGuardKept(cwd, env) : filterGuard(cwd, env))) };
}

/** guardedEnv, blocking. */
export function guardedEnvSync(cwd: string, args: string[], env: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  refuseAway(cwd);
  return touchesFiles(args) ? { ...env, ...filterGuardSync(cwd, env) } : env;
}
