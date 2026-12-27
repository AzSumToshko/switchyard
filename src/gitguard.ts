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
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn(LIST, { cwd, env: env as Record<string, string>, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, timeout: LIST_TIMEOUT_MS });
  } catch (err) {
    throw failed(null, (err as Error).message);
  }
  const [out, err, code] = await Promise.all([new Response(child.stdout as ReadableStream).text(), new Response(child.stderr as ReadableStream).text(), child.exited]);
  // Code 1 is "no such settings". Anything else means the config could not be read.
  if (code !== 0 && (code !== 1 || child.signalCode)) throw failed(code, err);
  return entriesFor(out, env);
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

/** `env` for running git with `args` in `cwd`: with the repository's filter drivers emptied when the command may use them. */
export async function guardedEnv(cwd: string, args: string[], env: Record<string, string | undefined> = process.env): Promise<Record<string, string | undefined>> {
  return touchesFiles(args) ? { ...env, ...(await filterGuard(cwd, env)) } : env;
}

/** guardedEnv, blocking. */
export function guardedEnvSync(cwd: string, args: string[], env: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  return touchesFiles(args) ? { ...env, ...filterGuardSync(cwd, env) } : env;
}
