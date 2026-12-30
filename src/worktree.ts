// Isolated working copies for tasks, built on git worktrees.
// A task that runs isolated gets its own branch and folder, so parallel agents cannot
// overwrite each other and nothing reaches the user's working tree until they apply it.
//
// Git is run without blocking: checking out or diffing a large repository can take seconds,
// and the daemon has other tasks and the app to answer meanwhile. The two exceptions are
// noted where they occur.
import { lstatSync, realpathSync } from "node:fs";
import { chmod, lstat, readdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { HOME } from "./config";
import { guardedEnv, guardedEnvSync } from "./gitguard";
import { secretFile } from "./reportkit";
import { existsSync, mkdirSync, rmdir, rmSync } from "./files";

export const WORKTREE_DIR = join(HOME, "worktrees");

export interface Worktree {
  /** Root of the user's repository. */
  repo: string;
  /** The main repository, when `repo` is itself a copy (a plan's step is copied from the plan's copy). */
  root?: string;
  /** Folder of the isolated copy. */
  path: string;
  branch: string;
  /** Commit the copy was created from. */
  base: string;
  state: "active" | "applied" | "discarded";
  /** True until the folder has been checked out; a task that never started has none. */
  pending?: boolean;
  /** One-line summary of the changes, filled in when the task finishes. */
  summary?: string;
  filesChanged?: number;
  /** The changed files, relative to the repository root. */
  files?: string[];
}

export class WorktreeError extends Error {}

interface GitResult {
  ok: boolean;
  out: string;
  err: string;
  /** Standard output exactly as git wrote it. */
  raw: Uint8Array;
}

// Git must never wait for someone to type a password or answer a prompt: nobody is there to do
// it, and a task would stay "finishing" for ever. A command that still runs after GIT_TIMEOUT_MS
// (checking out a very large repository takes a while, so it is generous) is stopped.
const OPTIONS = { stdout: "pipe", stderr: "pipe", windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" } } as const;
const GIT_TIMEOUT_MS = 10 * 60_000;
/** The blocking calls are quick lookups, and one that hangs holds up the whole daemon while it does. */
const GIT_SYNC_TIMEOUT_MS = 30_000;
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes).trim();

/**
 * An empty folder that git is told to take its hooks from. A repository's own hooks are programs
 * that its files (or an agent that worked in it) put there; checking out a copy runs post-checkout,
 * and the seal's commit runs post-commit even with --no-verify. None of them may run inside the
 * daemon, which runs with the user's whole account. The user's own commits (src/gitops.ts) keep their hooks.
 */
export const NO_HOOKS = join(HOME, "no-hooks");
export function noHooks(): string[] {
  try {
    if (!existsSync(NO_HOOKS)) mkdirSync(NO_HOOKS, { recursive: true });
  } catch {
    // a folder that is not there holds no hooks either
  }
  return ["-c", `core.hooksPath=${NO_HOOKS}`];
}

async function git(cwd: string, args: string[]): Promise<GitResult> {
  try {
    // The repository's own filter drivers never run here (src/gitguard.ts): a copy's checkout would
    // start its smudge program, staging the agent's work its clean program.
    const env = await guardedEnv(cwd, args, OPTIONS.env);
    const child = Bun.spawn(["git", ...noHooks(), ...args], { cwd, ...OPTIONS, env, stdin: "ignore", timeout: GIT_TIMEOUT_MS });
    const [raw, err, code] = await Promise.all([new Response(child.stdout).bytes(), new Response(child.stderr).text(), child.exited]);
    if (child.signalCode && code !== 0) return { ok: false, out: decode(raw), err: `git ${args[0]} took longer than ${GIT_TIMEOUT_MS / 60_000} minutes and was stopped`, raw };
    return { ok: code === 0, out: decode(raw), err: err.trim(), raw };
  } catch (err) {
    return { ok: false, out: "", err: (err as Error).message, raw: new Uint8Array() };
  }
}

function gitSync(cwd: string, args: string[], timeoutMs = GIT_SYNC_TIMEOUT_MS): GitResult {
  try {
    const env = guardedEnvSync(cwd, args, OPTIONS.env);
    const result = Bun.spawnSync(["git", ...noHooks(), ...args], { cwd, ...OPTIONS, env, stdin: "ignore", timeout: timeoutMs });
    if (result.exitedDueToTimeout) return { ok: false, out: decode(result.stdout), err: `git ${args[0]} took longer than ${Math.round(timeoutMs / 1000)} seconds and was stopped`, raw: result.stdout };
    return { ok: result.exitCode === 0, out: decode(result.stdout), err: decode(result.stderr), raw: result.stdout };
  } catch (err) {
    return { ok: false, out: "", err: (err as Error).message, raw: new Uint8Array() };
  }
}

const must = (result: GitResult, what: string): string => {
  if (!result.ok) throw new WorktreeError(`${what}: ${result.err || result.out || "git failed"}`);
  return result.out;
};

/** Runs `work` after any other change to the same repository has finished: git does not like two at once. */
const queues = new Map<string, Promise<unknown>>();
function serial<T>(repo: string, work: () => Promise<T>): Promise<T> {
  const key = repo.toLowerCase();
  const run = (queues.get(key) ?? Promise.resolve()).then(work, work);
  const tail = run.catch(() => {});
  queues.set(key, tail);
  void tail.then(() => queues.get(key) === tail && queues.delete(key));
  return run;
}

/**
 * Works out where an isolated copy of the repository containing `cwd` will live, without
 * creating it yet. Returns the worktree and the folder inside it that corresponds to `cwd`.
 * Runs synchronously (two quick lookups) so a task in a folder that cannot be copied is
 * refused at once, with the reason.
 */
export function prepareWorktree(taskId: string, cwd: string): { worktree: Worktree; cwd: string } {
  const top = gitSync(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) throw new WorktreeError("An isolated copy needs a git repository, and this folder is not inside one.");
  const repo = top.out.replace(/\//g, "\\");
  const base = gitSync(repo, ["rev-parse", "HEAD"]);
  if (!base.ok) throw new WorktreeError("An isolated copy needs at least one commit in the repository.");
  const path = join(WORKTREE_DIR, taskId);
  // Copies of a copy are still registered with the main repository, and have to be removable when the copy in between is gone.
  const common = gitSync(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const root = common.ok ? common.out.replace(/[\\/]\.git$/, "").replace(/\//g, "\\") : repo;
  // Where `cwd` sits inside the repository, asked of git rather than worked out from the two
  // paths: the same folder can be spelled differently (a short 8.3 name, a junction, other case).
  const inside = gitSync(cwd, ["rev-parse", "--show-prefix"]).out.replace(/\/+$/, "").replace(/\//g, "\\");
  return { worktree: { repo, root: root.toLowerCase() === repo.toLowerCase() ? undefined : root, path, branch: `switchyard/${taskId}`, base: base.out, state: "active", pending: true }, cwd: inside ? join(path, inside) : path };
}

/** Checks out a prepared copy, from the repository as it stands now. */
export function materializeWorktree(worktree: Worktree): Promise<void> {
  return serial(worktree.repo, () => materialize(worktree));
}

async function materialize(worktree: Worktree): Promise<void> {
  if (!worktree.pending) return;
  // A task may start long after it was created (scheduled, or waiting for another plan step).
  worktree.base = must(await git(worktree.repo, ["rev-parse", "HEAD"]), "Could not read the repository's current commit");
  if (!existsSync(WORKTREE_DIR)) mkdirSync(WORKTREE_DIR, { recursive: true });
  must(await git(worktree.repo, ["worktree", "add", "-b", worktree.branch, worktree.path, worktree.base]), "Could not create the isolated copy");
  worktree.pending = undefined;
}

/** Prepares and checks out an isolated copy in one go. */
export async function createWorktree(taskId: string, cwd: string): Promise<{ worktree: Worktree; cwd: string }> {
  const prepared = prepareWorktree(taskId, cwd);
  await materializeWorktree(prepared.worktree);
  return prepared;
}

/** Makes a diff come out the same whatever the user's git settings are (external tools, prefixes, colour). */
const PLAIN = ["--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/"];
/** File names from `-z` output: separated by NUL and never quoted, so any name survives. */
const names = (raw: Uint8Array) => new TextDecoder().decode(raw).split("\0").filter(Boolean);

const COMMIT = (title: string) => ["-c", "user.name=Switchyard", "-c", "user.email=switchyard@localhost", "-c", "commit.gpgsign=false", "commit", "--no-verify", "-m", `Switchyard: ${title}`];

function record(worktree: Worktree, files: string[], stat: string): void {
  worktree.files = files;
  worktree.filesChanged = worktree.files.length;
  worktree.summary = stat || "No changes";
}

/** Commits whatever the agent left in the copy and records a summary of the changes. */
export async function sealWorktree(worktree: Worktree, title: string): Promise<void> {
  if (worktree.state !== "active" || worktree.pending || !existsSync(worktree.path)) return;
  // Every step is checked: a commit that silently failed would make the work look like "no changes".
  must(await git(worktree.path, ["add", "-A"]), "Could not stage the agent's changes");
  if (must(await git(worktree.path, ["status", "--porcelain"]), "Could not read the copy's status")) {
    // An internal commit on a throwaway branch: the user's own hooks and signing apply when they commit the applied result.
    must(await git(worktree.path, COMMIT(title)), "Could not record the agent's changes");
  }
  record(worktree, names((await git(worktree.path, ["diff", ...PLAIN, "--name-only", "-z", worktree.base, "HEAD"])).raw), (await git(worktree.path, ["diff", ...PLAIN, "--shortstat", worktree.base, "HEAD"])).out);
}

/** The same, blocking. Only for shutdown, when there is no later moment to finish in. */
export function sealWorktreeSync(worktree: Worktree, title: string): void {
  if (worktree.state !== "active" || worktree.pending || !existsSync(worktree.path)) return;
  // Staging a large copy takes a while; a shutdown still has to end.
  must(gitSync(worktree.path, ["add", "-A"], 2 * 60_000), "Could not stage the agent's changes");
  if (must(gitSync(worktree.path, ["status", "--porcelain"], 2 * 60_000), "Could not read the copy's status")) {
    must(gitSync(worktree.path, COMMIT(title), 2 * 60_000), "Could not record the agent's changes");
  }
  record(worktree, names(gitSync(worktree.path, ["diff", ...PLAIN, "--name-only", "-z", worktree.base, "HEAD"]).raw), gitSync(worktree.path, ["diff", ...PLAIN, "--shortstat", worktree.base, "HEAD"]).out);
}

/**
 * The copy's changes as a unified diff against the commit it started from. `withoutSecrets` leaves
 * out the text of files that hold secrets (.env, credentials.json, a key), naming them only: a
 * report travels further (the phone, a saved page) than the app's own review of the copy.
 */
export async function worktreeDiff(worktree: Worktree, options: { withoutSecrets?: boolean } = {}): Promise<string> {
  if (worktree.pending || !existsSync(worktree.path)) return "";
  if (!options.withoutSecrets) return (await git(worktree.path, ["diff", ...PLAIN, worktree.base, "HEAD"])).out;
  const secret = names((await git(worktree.path, ["diff", ...PLAIN, "--name-only", "-z", worktree.base, "HEAD"])).raw).filter(secretFile);
  // The names come from git exactly (-z), and literal pathspecs take them as they are, whatever characters they hold.
  const rest = await git(worktree.path, ["diff", ...PLAIN, worktree.base, "HEAD", "--", ".", ...secret.map((name) => `:(exclude,literal)${name}`)]);
  return [rest.out, ...secret.map((name) => `diff --git a/${name} b/${name}\n(not kept: the file holds secrets)`)].filter(Boolean).join("\n");
}

/**
 * Removes the copy's folder and branch. Best-effort: on Windows a process that still has
 * the folder open blocks its removal, and that must not undo or fail what was already decided.
 *
 * Nothing is deleted on the task record's word alone (a program can write it): the folder only when
 * it is one of Switchyard's own copies (ownCopy), and by Switchyard itself (deleteCopy), never by
 * `git worktree remove --force`, which follows a junction inside the copy (npm link, a file:
 * dependency, mklink /J) and empties the folder it points to. The branch only when it is this
 * copy's own and holds nothing but what Switchyard recorded (ownBranch).
 */
async function remove(worktree: Worktree): Promise<void> {
  if (worktree.pending) return;
  // Run from a folder that still exists: the copy this one was taken from may already be gone.
  const home = existsSync(worktree.repo) ? worktree.repo : worktree.root ?? worktree.repo;
  // The agent that worked in the copy has usually just been stopped, and Windows lets go of its
  // folder only once every process of it has gone. Until then the folder cannot be removed, the
  // copy stays registered and its branch cannot be deleted; so a failed attempt is tried again a
  // few times before the copy is left for Cleanup.
  if (ownCopy(worktree.path)) {
    for (let attempt = 0; ; attempt++) {
      try {
        if (existsSync(worktree.path)) await deleteCopy(worktree.path);
      } catch {
        // still held; tried again below
      }
      if (!existsSync(worktree.path) || attempt >= REMOVE_ATTEMPTS - 1) break;
      await Bun.sleep(400 * (attempt + 1));
    }
  }
  // Forgets a copy whose folder is gone; one that is still there is left for Cleanup.
  await git(home, ["worktree", "prune"]);
  if (await ownBranch(home, worktree)) await git(home, ["branch", "-D", "--", worktree.branch]);
}

/** Who Switchyard's own commits in a copy are made by (COMMIT). */
const SEAL_EMAIL = "switchyard@localhost";

/**
 * Whether the task's branch may be deleted: it is named for this copy (switchyard/<id>, the copy
 * being WORKTREE_DIR\<id>), the copy's folder is gone, and every commit on it that is on no other
 * branch, tag or remote is one Switchyard recorded (sealed). Commits anyone else made there are
 * kept with their branch.
 */
async function ownBranch(home: string, worktree: Worktree): Promise<boolean> {
  const id = basename(resolve(worktree.path));
  if (!ownCopy(worktree.path) || existsSync(worktree.path) || !/^[\w-]+$/.test(id) || worktree.branch !== `switchyard/${id}`) return false;
  // The commit comes from the record too; only a commit's name is let through to git's command line.
  if (!/^[0-9a-f]{40,64}$/i.test(worktree.base)) return false;
  const only = await git(home, ["log", "--format=%ae%x09%ce", `refs/heads/${worktree.branch}`, "--not", worktree.base, `--exclude=${worktree.branch}`, "--branches", "--tags", "--remotes", "--"]);
  return only.ok && only.out.split("\n").filter(Boolean).every((line) => line.split("\t").includes(SEAL_EMAIL));
}

/**
 * Deletes a copy's folder without ever following a link out of it. Links and junctions inside it
 * are taken away as entries; the folder they point to is not entered, so it keeps everything.
 * Throws when something could not be deleted (a program still holds it); the rest is gone by then.
 */
export async function deleteCopy(path: string): Promise<void> {
  await wipe(path, true);
}

const codeOf = (err: unknown) => (err as NodeJS.ErrnoException)?.code;

async function wipe(path: string, top = false): Promise<void> {
  let info;
  try {
    info = await lstat(path);
  } catch (err) {
    if (codeOf(err) === "ENOENT") return;
    throw err;
  }
  if (info.isSymbolicLink()) return dropLink(path);
  if (!info.isDirectory()) return dropFile(path);
  // A folder that is really somewhere else, by a kind of link lstat does not call one, is taken away
  // as an entry too, never emptied. The top folder was judged by the caller (ownCopy), and may be
  // named by a short 8.3 name that its real name would not match.
  if (!top && !inPlace(path)) return dropLink(path);
  const failed: unknown[] = [];
  const entries = await readdir(path);
  // A few at a time: a copy with installed packages holds many thousands of files.
  for (let i = 0; i < entries.length; i += 32) {
    for (const result of await Promise.allSettled(entries.slice(i, i + 32).map((name) => wipe(join(path, name))))) {
      if (result.status === "rejected") failed.push(result.reason);
    }
  }
  if (failed.length) throw failed[0];
  await rmdir(path);
}

/** Whether a folder is where its path says, and not reached through a link. */
function inPlace(path: string): boolean {
  try {
    return realpathSync.native(path).toLowerCase() === join(realpathSync.native(dirname(path)), basename(path)).toLowerCase();
  } catch {
    return false;
  }
}

/** Removes a link itself. rmdir, never recursive, is for a directory link unlink will not take. */
async function dropLink(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    await rmdir(path);
  }
}

/** A read-only file (installed packages have them) is made writable first, as Explorer would. */
async function dropFile(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (err) {
    if (codeOf(err) !== "EPERM" && codeOf(err) !== "EACCES") throw err;
    await chmod(path, 0o666);
    await unlink(path);
  }
}

const REMOVE_ATTEMPTS = 5;

/** A path written out in full and in one case: absolute, without "..", by its real name where it exists (a short 8.3 name, a junction). */
export function fullPath(path: string): string {
  return real(resolve(path)).replace(/[\\/]+$/, "").toLowerCase();
}

/**
 * The path as the file system spells it. A part that is not there (any more) keeps its name under
 * its folder's real spelling, so a short 8.3 name (RUNNER~1) and the long one still compare equal.
 */
function real(full: string): string {
  try {
    return realpathSync.native(full);
  } catch {
    const parent = dirname(full);
    return parent === full ? full : join(real(parent), basename(full));
  }
}

/**
 * Whether a folder is one of Switchyard's own copies: a folder (not a link) directly inside
 * WORKTREE_DIR. Nothing else is deleted from here, whatever a task's record on disk says.
 */
/**
 * Whether a task record's copy is the one Switchyard makes for that task (prepareWorktree): the
 * folder WORKTREE_DIR\<task id> exactly, and the branch switchyard/<task id>.
 */
export function ownTaskCopy(taskId: string, worktree: Pick<Worktree, "path" | "branch">): boolean {
  if (typeof worktree?.path !== "string" || typeof worktree.branch !== "string" || !/^[\w-]+$/.test(taskId)) return false;
  return ownCopy(worktree.path) && fullPath(worktree.path) === fullPath(join(WORKTREE_DIR, taskId)) && worktree.branch === `switchyard/${taskId}`;
}

export function ownCopy(path: string): boolean {
  const full = fullPath(path);
  try {
    if (lstatSync(path).isSymbolicLink()) return false;
  } catch {
    // gone: nothing to delete, and nothing outside to reach
  }
  return Boolean(basename(full)) && dirname(full) === fullPath(WORKTREE_DIR);
}

/** Removes a copy's folder and branch whatever its recorded state: for a copy that was created after its task had already ended. */
export function removeWorktree(worktree: Worktree): Promise<void> {
  return serial(worktree.repo, () => remove(worktree));
}

/**
 * Brings the copy's changes into the user's working tree as uncommitted edits, then removes the copy.
 * Refuses, changing nothing, when the changes do not apply cleanly.
 */
export function applyWorktree(worktree: Worktree): Promise<void> {
  return serial(worktree.repo, () => apply(worktree));
}

async function apply(worktree: Worktree): Promise<void> {
  if (worktree.state !== "active") throw new WorktreeError(`These changes were already ${worktree.state}.`);
  if (worktree.pending) throw new WorktreeError("The task never started, so there is nothing to apply.");
  // Work that never made it into a commit would be lost when the copy is removed, so refuse to go on.
  const loose = await git(worktree.path, ["status", "--porcelain"]);
  if (!loose.ok || loose.out) {
    throw new WorktreeError(`The isolated copy has changes that could not be recorded, so nothing was applied. It is kept at ${worktree.path} so you can copy the files by hand.`);
  }
  const patch = await git(worktree.path, ["diff", ...PLAIN, "--binary", worktree.base, "HEAD"]);
  if (!patch.ok) throw new WorktreeError(`Could not read the changes: ${patch.err}`);
  if (patch.raw.length) {
    const file = join(WORKTREE_DIR, `${worktree.branch.replace(/\//g, "-")}.patch`);
    await writeFile(file, patch.raw);
    try {
      const check = await git(worktree.repo, ["apply", "--check", "--whitespace=nowarn", file]);
      if (!check.ok) {
        throw new WorktreeError(
          `The changes do not apply cleanly to your working tree, so nothing was changed. This usually means the same files were edited since the task started. The isolated copy is kept at ${worktree.path} (branch ${worktree.branch}) so you can merge it by hand.`,
        );
      }
      must(await git(worktree.repo, ["apply", "--whitespace=nowarn", file]), "Could not apply the changes");
    } finally {
      rmSync(file, { force: true });
    }
  }
  // The user's tree now has the changes: record that before cleaning up, whatever the cleanup does.
  worktree.state = "applied";
  await remove(worktree);
}

export function discardWorktree(worktree: Worktree): Promise<void> {
  return serial(worktree.repo, async () => {
    if (worktree.state !== "active") return;
    worktree.state = "discarded";
    await remove(worktree);
  });
}
