// Committing a task's work, and optionally pushing it and opening a pull request.
// Only the files the task changed are committed; anything else in the working tree is left alone.
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import { deleteCopy } from "./worktree";

/**
 * A path as the file system spells it. The same file can be named in several ways (a short 8.3
 * name, a junction, different case), and two spellings must not make a file look outside its repository.
 */
export function canonical(path: string): string {
  const full = resolve(path);
  try {
    return realpathSync.native(full);
  } catch {
    // The file itself may be gone (a deleted file is still a change); its folder usually is not.
    const parent = dirname(full);
    return parent === full ? full : join(canonical(parent), basename(full));
  }
}

export class GitError extends Error {}

/** Every command ends at some point; generous, since the repository's own hooks (tests, linters) run inside a commit, and a push waits on the network. */
const LOCAL_TIMEOUT_MS = 10 * 60_000;

/**
 * Runs a command without blocking the daemon: a push or a pull request waits on the network. `raw`
 * is its untrimmed output. `timeoutMs` stops one that hangs (a remote that does not answer).
 */
async function run(cwd: string, argv: string[], env?: Record<string, string | undefined>, timeoutMs = LOCAL_TIMEOUT_MS): Promise<{ ok: boolean; out: string; err: string; raw: string }> {
  try {
    const child = Bun.spawn(argv, { cwd, env, stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true, timeout: timeoutMs });
    const [raw, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { ok: code === 0, out: raw.trim(), err: err.trim(), raw };
  } catch (err) {
    return { ok: false, out: "", err: (err as Error).message, raw: "" };
  }
}

/** The uncommitted changes to `files`, as a diff against the last commit. */
export async function diffOf(root: string, files: string[]): Promise<string> {
  return (await run(root, ["git", "--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-color", "HEAD", "--", ...files])).raw;
}

async function must(cwd: string, argv: string[], what: string, env?: Record<string, string | undefined>): Promise<string> {
  const result = await run(cwd, argv, env);
  if (!result.ok) throw new GitError(`${what}: ${result.err || result.out || "the command failed"}`);
  return result.out;
}

export interface RepoInfo {
  root: string;
  branch: string;
  /** Name of the remote to push to, if the repository has one. */
  remote: string | null;
  /** True when the GitHub CLI is installed, so a pull request can be opened. */
  gh: boolean;
  /** The task's files that currently differ from HEAD, relative to the root. */
  files: string[];
  /**
   * True when what is checked out is a branch the phone does not commit onto: the main branch (main,
   * master, init.defaultBranch, or the one the remote names), a shared one (develop, trunk,
   * release...), or no branch at all.
   */
  onDefault: boolean;
}

/** Shared branches by their usual names: work lands there through review, not straight from a phone. */
export const SHARED_BRANCH = /^(develop|development|dev|trunk|release|releases?[/-].+|release\d.*|production|prod|stable)$/i;

/** What the remote said its HEAD is, kept a while per repository: asking it goes over the network. */
const remoteHeads = new Map<string, { at: number; name?: string }>();
const REMOTE_HEAD_MS = 10 * 60_000;
const REMOTE_HEAD_TIMEOUT_MS = 5000;

/** The branch the remote itself names as its HEAD (git ls-remote --symref), or undefined when it does not say in time. */
async function remoteHead(root: string, remote: string): Promise<string | undefined> {
  const key = `${root}\0${remote}`;
  const kept = remoteHeads.get(key);
  if (kept && Date.now() - kept.at < REMOTE_HEAD_MS) return kept.name;
  // Never a prompt for a password: nobody would see it, and the timeout ends it anyway.
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_ASKPASS: "", SSH_ASKPASS: "" };
  const asked = await run(root, ["git", "-c", "credential.interactive=never", "ls-remote", "--symref", "--", remote, "HEAD"], env, REMOTE_HEAD_TIMEOUT_MS);
  const name = asked.ok ? asked.out.match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m)?.[1] : undefined;
  if (remoteHeads.size > 200) remoteHeads.clear();
  remoteHeads.set(key, { at: Date.now(), name });
  return name;
}

/**
 * The names the repository's main branch goes by: main and master, the one init.defaultBranch
 * names, the one origin/HEAD points at here, and the one the remote itself names as its HEAD.
 */
export async function mainBranches(root: string, remote: string | null, options: { askRemote?: boolean } = {}): Promise<Set<string>> {
  const names = new Set(["main", "master"]);
  const configured = await run(root, ["git", "config", "--get", "init.defaultBranch"]);
  if (configured.ok && configured.out) names.add(configured.out);
  if (remote) {
    const head = await run(root, ["git", "symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`]);
    if (head.ok && head.out.startsWith(`${remote}/`)) names.add(head.out.slice(remote.length + 1));
    if (options.askRemote !== false) {
      const named = await remoteHead(root, remote);
      if (named) names.add(named);
    }
  }
  return names;
}

/** True when the phone does not commit onto this branch: the main one, a shared one, or none. */
export function protectedBranch(branch: string, main: Set<string>): boolean {
  return branch === "HEAD" || main.has(branch) || SHARED_BRANCH.test(branch);
}

/** Describes what committing a task would do. `paths` are the files the task changed (absolute or relative to `cwd`). */
export async function inspect(cwd: string, paths: string[], options: { askRemote?: boolean } = {}): Promise<RepoInfo> {
  const top = await run(cwd, ["git", "rev-parse", "--show-toplevel"]);
  if (!top.ok) throw new GitError("This folder is not inside a git repository.");
  const root = canonical(top.out);
  const inside = [...new Set(paths.map((p) => relative(root, canonical(resolve(cwd, p))).replace(/\\/g, "/")).filter((p) => p && !p.startsWith("..")))];
  // Keep only the task's files that actually differ from HEAD (modified, added, deleted or untracked).
  // Read untrimmed: each line is two status columns, a space, then the path, and the first column may be a space.
  const status = inside.length
    ? (await run(root, ["git", "--literal-pathspecs", "status", "--porcelain", "-z", "--untracked-files=all", "--", ...inside])).raw
    : "";
  // With -z, entries end in NUL and names are never quoted. A rename is followed by its old name as an entry of its own.
  const changed: string[] = [];
  const entries = status.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.length <= 3) continue;
    changed.push(entry.slice(3));
    if (entry[0] === "R" || entry[0] === "C") i++;
  }
  const remotes = (await run(root, ["git", "remote"])).out.split("\n").filter(Boolean);
  const remote = remotes.includes("origin") ? "origin" : remotes[0] ?? null;
  const branch = (await run(root, ["git", "rev-parse", "--abbrev-ref", "HEAD"])).out || "HEAD";
  return {
    root,
    branch,
    remote,
    gh: Bun.which("gh") !== null,
    files: changed,
    onDefault: branch === "HEAD" || protectedBranch(branch, await mainBranches(root, remote, options)),
  };
}

export interface CommitRequest {
  message: string;
  /** Create this branch from the current commit and commit there. */
  newBranch?: string;
  push?: boolean;
  /** Open a pull request with the GitHub CLI after pushing. */
  pullRequest?: boolean;
  /**
   * Asked from the phone, away from the computer. Then nothing lands on the main branch (or a shared
   * one), and a new branch is made beside the one checked out, without switching: whoever sits at
   * the computer, an editor open there included, keeps the branch and the files they have. Either
   * way it is a plain `git commit`, so the repository's hooks and signing apply: on the branch
   * checked out, or in a temporary checkout of the new branch.
   */
  fromPhone?: boolean;
}

export interface CommitResult {
  sha: string;
  branch: string;
  pushed: boolean;
  /** URL of the pull request, when one was opened. */
  pullRequest?: string;
  /** The branch the computer stayed on, when the commit was made on a new branch beside it. */
  stayedOn?: string;
}

export async function commit(cwd: string, paths: string[], request: CommitRequest): Promise<CommitResult> {
  const message = request.message.trim();
  if (!message) throw new GitError("The commit message is empty.");
  // Only the phone cares which branches are protected; asking the remote is for it alone.
  const info = await inspect(cwd, paths, { askRemote: request.fromPhone === true });
  if (!info.files.length) throw new GitError("None of this task's files differ from the last commit, so there is nothing to commit.");
  if (request.pullRequest && !request.push) throw new GitError("A pull request needs the branch to be pushed.");
  if (request.push && !info.remote) throw new GitError("This repository has no remote to push to.");
  if (request.pullRequest && !info.gh) throw new GitError("Opening a pull request needs the GitHub CLI (gh).");

  const name = request.newBranch?.trim();
  if (name && (!/^[\w./-]+$/.test(name) || name.startsWith("-") || !(await run(info.root, ["git", "check-ref-format", "--branch", name])).ok)) throw new GitError("That branch name is not valid.");
  let result: CommitResult;
  if (request.fromPhone) {
    if (!name && info.onDefault) throw new GitError(`From the phone, work is not committed onto ${info.branch === "HEAD" ? "a commit with no branch" : `${info.branch}, a main or shared branch`}. Name a new branch for it.`);
    result = name ? await commitBeside(info, name, message) : await commitHere(info, message, info.branch);
  } else {
    if (name) await must(info.root, ["git", "switch", "-c", name], "Could not create the branch");
    result = await commitHere(info, message, name || info.branch);
  }
  const branch = result.branch;

  if (request.push) {
    await must(info.root, ["git", "push", "--set-upstream", info.remote!, branch], "The commit was made, but the push failed");
    result.pushed = true;
  }
  if (request.pullRequest) {
    const [title, ...rest] = message.split("\n");
    result.pullRequest = (await must(info.root, ["gh", "pr", "create", "--title", title!, "--body", rest.join("\n").trim() || title!, "--head", branch], "The branch was pushed, but the pull request could not be opened"))
      .split("\n").findLast((line) => line.startsWith("http")) ?? "";
  }
  return result;
}

/** Commits the task's files on the branch that is checked out. */
async function commitHere(info: RepoInfo, message: string, branch: string): Promise<CommitResult> {
  await must(info.root, ["git", "--literal-pathspecs", "add", "--", ...info.files], "Could not stage the files");
  // --only commits exactly these paths, even if the user has other changes staged. The repository's hooks run, never skipped.
  await must(info.root, ["git", "--literal-pathspecs", "commit", "--only", "-m", message, "--", ...info.files], "The commit failed");
  return { sha: await must(info.root, ["git", "rev-parse", "--short", "HEAD"], "Could not read the new commit"), branch, pushed: false };
}

/** How long making the temporary checkout and the commit itself (hooks, signing) may take. */
const CHECKOUT_MS = 180_000;
const COMMIT_MS = 300_000;

/** What the temporary checkouts are called, in the system's temporary folder. */
const CHECKOUT_PREFIX = "switchyard-commit-";
const CHECKOUT_NAME = /^switchyard-commit-[0-9a-f]{12}$/;

/** True for a path inside a node_modules folder: installed packages, never the task's own work. */
export function underModules(file: string): boolean {
  return file.split(/[\\/]/).some((part) => part.toLowerCase() === "node_modules");
}

/**
 * Copies the task's files, as they are on disk at the computer, into the temporary checkout: a
 * changed or new file is copied, a deleted one is removed there too.
 */
function copyChanges(root: string, into: string, files: string[]): void {
  for (const file of files) {
    const from = join(root, file);
    const to = join(into, file);
    // Every path came from git status inside the repository; a name that climbs out of it is not copied.
    if (relative(into, to).startsWith("..") || relative(root, from).startsWith("..")) throw new GitError(`The path ${file} is outside the repository.`);
    let found: ReturnType<typeof lstatSync> | undefined;
    try {
      found = lstatSync(from);
    } catch {
      found = undefined;
    }
    rmSync(to, { force: true });
    if (!found) continue;
    mkdirSync(dirname(to), { recursive: true });
    if (found.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
    else copyFileSync(from, to);
  }
}

/**
 * The environment a hook runs in inside the temporary checkout. Tools a hook calls by name
 * (lint-staged, prettier, eslint, as husky's hooks do) are found in the repository's
 * node_modules/.bin, which is put on PATH; the checkout itself has no node_modules, and is never
 * given a link to the computer's, so nothing done there can reach the packages installed at the
 * computer.
 */
function hookEnv(root: string): Record<string, string | undefined> | undefined {
  const modules = join(root, "node_modules");
  if (!existsSync(join(modules, ".bin"))) return undefined;
  const env: Record<string, string | undefined> = { ...process.env };
  // Windows spells it Path; a second PATH beside it would leave which one counts to chance.
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  env[key] = [join(modules, ".bin"), env[key]].filter(Boolean).join(delimiter);
  env.NODE_PATH = [modules, env.NODE_PATH].filter(Boolean).join(delimiter);
  return env;
}

/** Takes a branch away again, but only while it is still the commit it was made from: then nothing but its name is lost. */
async function dropNewBranch(root: string, name: string, from: string): Promise<void> {
  const at = await run(root, ["git", "rev-parse", "--verify", "--quiet", `refs/heads/${name}`]);
  if (!at.ok || !from || at.out !== from) return;
  await run(root, ["git", "branch", "-D", "--", name]);
}

/**
 * Removes a temporary checkout. Its folder is walked and emptied entry by entry, and a link found
 * anywhere in it (a junction, a symbolic link) is taken away as a link and never followed, so the
 * removal cannot reach into anything outside it; `git worktree remove --force` gives no such
 * promise on Windows. Git's own record of the checkout is then pruned.
 */
async function removeCheckout(root: string, place: string): Promise<void> {
  try {
    await deleteCopy(place);
  } catch {
    // what is left is found by the sweep when the service starts next
  }
  await run(root, ["git", "worktree", "prune"]);
}

/**
 * Removes temporary checkouts left behind by a commit cut off half way (the service was stopped,
 * the computer went down). Called when the service starts, when no commit of its own is running;
 * one touched in the last quarter of an hour is left alone all the same. Link-safe like
 * removeCheckout: a checkout that is itself a link is taken away as a link. Git's record of it is
 * pruned by the next commit from the phone in that repository; the repository is not looked up
 * here, since what the folder says about it could have been written by anyone.
 */
export async function sweepCommitCheckouts(dir = tmpdir(), now = Date.now()): Promise<number> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!CHECKOUT_NAME.test(name)) continue;
    const path = join(dir, name);
    try {
      const info = lstatSync(path);
      if (now - info.mtimeMs < 15 * 60_000) continue;
      if (info.isSymbolicLink() || !samePlace(path)) {
        try {
          unlinkSync(path);
        } catch {
          rmdirSync(path);
        }
      } else if (info.isDirectory()) {
        await deleteCopy(path);
      } else continue;
      removed++;
    } catch {
      // in use, or not ours to remove: tried again at the next start
    }
  }
  return removed;
}

/** True when a folder is where its path says, and not reached through a link of a kind lstat does not report. */
function samePlace(path: string): boolean {
  try {
    return realpathSync.native(path).toLowerCase() === join(realpathSync.native(dirname(path)), basename(path)).toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Commits the task's files on a new branch made from HEAD, without touching the computer's checkout:
 * a temporary checkout of the new branch is made beside it (git worktree), the task's files are
 * copied there, and `git commit` runs in it as it would at the computer. So every hook runs
 * (pre-commit, prepare-commit-msg, commit-msg, post-commit), a branch-name check sees the new branch,
 * lint-staged stashes nothing of the user's, and commit.gpgSign is honoured. The checked-out branch,
 * the user's index and the files on disk stay exactly as they were; the task's changes are then still
 * uncommitted on the computer's branch. The temporary checkout is removed afterwards; the branch stays.
 * Files under node_modules are never copied there: they are installed packages, not the task's work.
 */
async function commitBeside(info: RepoInfo, name: string, message: string): Promise<CommitResult> {
  if ((await run(info.root, ["git", "rev-parse", "--verify", "--quiet", `refs/heads/${name}`])).ok) throw new GitError(`A branch named ${name} exists already. Choose another name.`);
  const files = info.files.filter((file) => !underModules(file));
  if (!files.length) throw new GitError("This task changed only files under node_modules, which are not committed from the phone.");
  const head = (await run(info.root, ["git", "rev-parse", "--verify", "--quiet", "HEAD"])).out;
  // The hooks the repository uses, as an absolute path: a relative core.hooksPath (husky's .husky/_,
  // which is not committed) would otherwise be looked for inside the temporary checkout.
  const hooks = (await run(info.root, ["git", "rev-parse", "--git-path", "hooks"])).out;
  const withHooks = hooks ? ["-c", `core.hooksPath=${resolve(info.root, hooks)}`] : [];
  const place = join(tmpdir(), `${CHECKOUT_PREFIX}${randomBytes(6).toString("hex")}`);
  const made = await run(info.root, ["git", "worktree", "add", "--quiet", "-b", name, "--", place, "HEAD"], undefined, CHECKOUT_MS);
  if (!made.ok) {
    await removeCheckout(info.root, place);
    // git may have made the branch before the checkout failed: it goes again, while it is still only a name for HEAD.
    await dropNewBranch(info.root, name, head);
    throw new GitError(`Could not make the branch ${name}: ${made.err || made.out || "git worktree failed"}`);
  }
  let committed = false;
  try {
    copyChanges(info.root, place, files);
    await must(place, ["git", "--literal-pathspecs", "add", "-A", "--", ...files], "Could not stage the files");
    // A plain git commit: the repository's hooks and signing apply, never skipped.
    const done = await run(place, ["git", ...withHooks, "commit", "--quiet", "-m", message], hookEnv(info.root), COMMIT_MS);
    if (!done.ok) throw new GitError(`The commit on ${name} was refused: ${done.err || done.out || "git commit failed"}`);
    const sha = await must(place, ["git", "rev-parse", "--short", "HEAD"], "Could not read the new commit");
    committed = true;
    return { sha, branch: name, pushed: false, stayedOn: info.branch };
  } finally {
    await removeCheckout(info.root, place);
    // A branch that did not get its commit is taken away again: it was made here, a moment ago.
    if (!committed) await dropNewBranch(info.root, name, head);
  }
}

/** A branch name derived from a task title: "Fix the login form" -> "switchyard/fix-the-login-form". */
export function branchName(title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return `switchyard/${slug || "task"}`;
}
