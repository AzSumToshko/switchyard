// Committing a task's work, and optionally pushing it and opening a pull request.
// Only the files the task changed are committed; anything else in the working tree is left alone.
import { randomBytes } from "node:crypto";
import { lstatSync, readdirSync, readlinkSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import { commandOf, guardedEnv } from "./gitguard";
import { awayGitDir, awaySaid, reachesNetwork } from "./ide/netlink";
import { secretLookingFile } from "./toolbox/git/secretnames";
import type { Scan } from "./toolbox/git/scan";
import { deleteCopy } from "./worktree";
import { copyFileSync, existsSync, mkdirSync, rmdirSync, rmSync, which } from "./files";

// The secret scan runs git through the tools' runner, which reaches the editor's modules; the editor
// imports this file, so the scan is loaded when it is first needed, not when this file is.
const scanner = () => import("./toolbox/git/scan");

/**
 * A path that is not a plain path on a drive of this computer: a share on another computer
 * (\\host\share, //host/share, any mix of the two slashes), a device or long path (\\?\UNC\host,
 * \\.\pipe), an NT path (\??\), a stream of a file (`C:\work\name:stream`), or anything else that
 * does not come out as a drive letter. Looking
 * at one on another computer, even whether it exists, connects to that computer and offers it the
 * user's Windows sign-in, so such a path is judged by how it is spelled and never looked at.
 */
export function remotePath(path: string): boolean {
  const text = String(path ?? "").trim();
  if (/^[\\/]{2}/.test(text) || /^[\\/]\?\?[\\/]/.test(text)) return true;
  if (process.platform !== "win32") return false;
  // A colon past the drive's names a stream of a file (`name:stream`); opening one follows a link
  // at `name`, which no check that reads links without following them sees.
  const full = resolve(text);
  return !/^[A-Za-z]:[\\/]/.test(full) || full.includes(":", 2);
}

/**
 * A path as the file system spells it. The same file can be named in several ways (a short 8.3
 * name, a junction, different case), and two spellings must not make a file look outside its
 * repository. A path that is not on a drive of this computer (remotePath), or that a link or
 * junction on the way leads to another computer from (reachesNetwork), is only resolved: the file
 * system is not asked to follow it.
 */
export function canonical(path: string): string {
  const full = resolve(path);
  if (remotePath(path) || remotePath(full) || reachesNetwork(full)) return full;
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
    // What is only read or tidied up here runs none of the repository's own filter programs
    // (src/gitguard.ts). The user's commit itself keeps them, as it keeps the hooks: staging a file
    // without its clean filter would commit what the filter keeps out (an encrypted file in plain text).
    if (argv[0] === "git") {
      // Refused for the user's own commands too: git follows a .git file to another computer as it starts.
      const away = awayGitDir(cwd);
      if (away) return { ok: false, out: "", err: awaySaid(away), raw: "" };
      if (!USERS_OWN.has(commandOf(argv.slice(1)) ?? "")) env = await guardedEnv(cwd, argv.slice(1), env ?? process.env);
    }
    const child = Bun.spawn(argv, { cwd, env, stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true, timeout: timeoutMs });
    const [raw, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { ok: code === 0, out: raw.trim(), err: err.trim(), raw };
  } catch (err) {
    return { ok: false, out: "", err: (err as Error).message, raw: "" };
  }
}

/** The commands of the user's own commit, which keep the repository's filters. */
const USERS_OWN = new Set(["add", "commit", "switch", "push"]);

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

/**
 * The shared branches of a repository working with dev, uat and prod (or develop, staging,
 * production), by name. The one list for the phone's commits here and for the agents' git tools
 * (src/toolbox/git/change.ts), so the two cannot disagree about which branch is shared.
 */
export const FLOW = /^(?:dev|develop|development|uat|qa|staging|stage|prod|production|release)$/i;

/** Shared branches by their usual names: work lands there through review, not straight from a phone. */
export const SHARED_BRANCH = new RegExp(`${FLOW.source}|^(?:trunk|releases?[/-].+|release\\d.*|stable)$`, "i");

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
    gh: which("gh") !== null,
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

  // Whoever asks, the desktop's commit dialog or the phone, nothing that looks like a secret is
  // committed or pushed: the same checks an agent's git_commit and git_push make (src/toolbox/git).
  // Deleting such a file is not refused: that takes it out of the repository.
  const named = info.files.filter((file) => secretLookingFile(file) && lstatSync(join(info.root, file), { throwIfNoEntry: false }) !== undefined);
  if (named.length) throw new GitError(`Nothing was committed: ${named.slice(0, 10).join(", ")} ${named.length === 1 ? "looks like a file" : "look like files"} of secrets (.env, a key or certificate, credentials). Keep ${named.length === 1 ? "it" : "them"} out of the repository with .gitignore; a template without values can be named .env.example.`);
  const { textHolds, scanOutgoing } = await scanner();
  if (await textHolds(message)) throw new GitError("Nothing was committed: the message looks like it holds a secret (a token, a key or a password). Write it without that.");

  const name = request.newBranch?.trim();
  if (name && (!/^[\w./-]+$/.test(name) || name.startsWith("-") || !(await run(info.root, ["git", "check-ref-format", "--branch", name])).ok)) throw new GitError("That branch name is not valid.");
  let result: CommitResult;
  if (request.fromPhone) {
    if (!name && info.onDefault) throw new GitError(`From the phone, work is not committed onto ${info.branch === "HEAD" ? "a commit with no branch" : `${info.branch}, a main or shared branch`}. Name a new branch for it.`);
    // A push from the phone goes only to a branch it makes now: a branch checked out at the computer
    // may be shared with others under any name, and pushing it would put this work on top of theirs.
    if (!name && request.push) throw new GitError("From the phone, work is pushed only on a new branch. Name one for it.");
    // A new branch named like the main one or a shared one would be pushed onto the remote's branch of that name.
    if (name && protectedBranch(name, await mainBranches(info.root, info.remote, { askRemote: true }))) throw new GitError(`From the phone, work is not committed onto ${name}, a main or shared branch. Choose another name.`);
    // A new branch is pushed only where the remote has no branch of that name yet: never on top of someone's work, or a release.
    if (name && request.push) await mustBeNewOnRemote(info.root, info.remote!, name);
    if (!name) {
      const found = await secretsFound(await scanAside(info), true);
      if (found) throw new GitError(`Nothing was committed: the changes ${found}`);
    }
    result = name ? await commitBeside(info, name, message) : await commitHere(info, message, info.branch);
    if (!name && !request.push) await checkMade(info, true);
  } else {
    // What the commit would hold is looked through before anything happens: before the branch is
    // made and the user switched to it, and before any hook runs.
    const found = await secretsFound(await scanAside(info), false);
    if (found) throw new GitError(`Nothing was committed: the changes ${found}`);
    if (name) await must(info.root, ["git", "switch", "-c", name], "Could not create the branch");
    result = await commitHere(info, message, name || info.branch);
    // A push looks through what it sends (below); a commit kept here is looked through now.
    if (!request.push) await checkMade(info, false);
  }
  const branch = result.branch;

  if (request.push) {
    // What the push sends, as the remote itself says it lacks, is looked through first: a hook may
    // have added to the commit, and the branch may carry earlier commits that were never pushed.
    const outgoing = await scanOutgoing(info.root, info.remote!, [branch === "HEAD" ? "HEAD" : `refs/heads/${branch}`]);
    const found = await secretsFound(outgoing, request.fromPhone === true);
    if (found) throw new GitError(`The commit was made, but it was not pushed: the commits the push would send ${found}`);
    // From the phone the branch goes to the remote's branch of the same name, said in full: a push
    // setting of the repository (remote.<name>.push) cannot send it anywhere else.
    const target = request.fromPhone ? `refs/heads/${branch}:refs/heads/${branch}` : branch;
    await must(info.root, ["git", "push", "--set-upstream", info.remote!, target], "The commit was made, but the push failed");
    result.pushed = true;
  }
  if (request.pullRequest) {
    const [title, ...rest] = message.split("\n");
    result.pullRequest = (await must(info.root, ["gh", "pr", "create", "--title", title!, "--body", rest.join("\n").trim() || title!, "--head", branch], "The branch was pushed, but the pull request could not be opened"))
      .split("\n").findLast((line) => line.startsWith("http")) ?? "";
  }
  return result;
}

/**
 * Throws unless the remote has no branch of this name: neither the copy of it kept here nor the
 * remote itself, asked now. A remote that cannot be asked counts as having one, since the push
 * would land on whatever is there.
 */
async function mustBeNewOnRemote(root: string, remote: string, name: string): Promise<void> {
  const taken = `The remote ${remote} has a branch named ${name} already. From the phone a new branch is pushed only under a new name; choose another.`;
  if ((await run(root, ["git", "rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${name}`])).ok) throw new GitError(taken);
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_ASKPASS: "", SSH_ASKPASS: "" };
  const asked = await run(root, ["git", "-c", "credential.interactive=never", "ls-remote", "--heads", "--", remote, `refs/heads/${name}`], env, 15_000);
  if (!asked.ok) throw new GitError(`Could not ask ${remote} whether a branch named ${name} exists, so nothing was committed: ${asked.err || "no answer"}`);
  if (asked.out.trim()) throw new GitError(taken);
}

/**
 * What a scan found, said as the end of a sentence; undefined when it found nothing to refuse.
 * Binary files are refused only when their names say they hold secrets. `fromPhone`: the user is
 * away from the computer, so what is too large is for them to commit there.
 */
async function secretsFound(scan: Scan, fromPhone: boolean): Promise<string | undefined> {
  const { unreadableList, whereFound } = await scanner();
  if (scan.tooLarge) return `are too large to look through for secrets (over 16 MB). ${fromPhone ? "Commit and push them at the computer in smaller parts." : "Commit them in smaller parts."}`;
  if (scan.hits.length) return `look like they hold a secret (a token, a key or a password) in ${whereFound(scan)}. Keep the value out of the repository, in an environment variable or Switchyard's secret store.`;
  if (scan.unreadable.length) return `hold files that cannot be looked through for secrets: ${unreadableList(scan)}. A key store, a certificate or a password database stays out of the repository.`;
  return undefined;
}

/**
 * What committing the task's files would hold, looked through without committing: they are staged
 * in an index of its own, made from the last commit (as `git commit --only` makes its own), so the
 * user's index, branch and files stay as they are and no hook runs.
 */
async function scanAside(info: RepoInfo): Promise<Scan> {
  const index = join(tmpdir(), `${CHECKOUT_PREFIX}index-${randomBytes(6).toString("hex")}`);
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    const head = (await run(info.root, ["git", "rev-parse", "--verify", "--quiet", "HEAD"])).ok;
    await must(info.root, ["git", "read-tree", ...(head ? ["HEAD"] : ["--empty"])], "Could not read the last commit", env);
    await must(info.root, ["git", "--literal-pathspecs", "add", "-A", "--", ...info.files], "Could not stage the files", env);
    return await (await scanner()).scanStaged(info.root, undefined, index);
  } finally {
    rmSync(index, { force: true });
    rmSync(`${index}.lock`, { force: true });
  }
}

/**
 * Commits the task's files on the branch that is checked out. What it holds was looked through
 * before (scanAside); a push looks through what it sends again, hooks' changes included.
 */
async function commitHere(info: RepoInfo, message: string, branch: string): Promise<CommitResult> {
  await must(info.root, ["git", "--literal-pathspecs", "add", "--", ...info.files], "Could not stage the files");
  // --only commits exactly these paths, even if the user has other changes staged. The repository's hooks run, never skipped.
  await must(info.root, ["git", "--literal-pathspecs", "commit", "--only", "-m", message, "--", ...info.files], "The commit failed");
  return { sha: await must(info.root, ["git", "rev-parse", "--short", "HEAD"], "Could not read the new commit"), branch, pushed: false };
}

/**
 * Looks through the commit commitHere just made, and takes it back when it holds a secret or could
 * not be looked through. The files were looked through before (scanAside) and then staged again
 * from the disk: an agent still at work in the folder may have changed them in between, and a hook
 * may have added to them. Taken back, the files are as they were: changed on the disk, not staged.
 */
async function checkMade(info: RepoInfo, fromPhone: boolean): Promise<void> {
  let found: string | undefined;
  try {
    found = await secretsFound(await (await scanner()).scanCommits(info.root, ["-1", "HEAD"]), fromPhone);
  } catch (error) {
    found = `could not be looked through for secrets (${String((error as Error)?.message ?? error)}).`;
  }
  if (!found) return;
  const first = !(await run(info.root, ["git", "rev-parse", "--verify", "--quiet", "HEAD~1"])).ok;
  const undone = await run(info.root, ["git", ...(first ? ["update-ref", "-d", "HEAD"] : ["reset", "-q", "--soft", "HEAD~1"])]);
  if (undone.ok) await run(info.root, ["git", "--literal-pathspecs", "reset", "-q", "--", ...info.files]);
  throw new GitError(undone.ok
    ? `Nothing was committed: as they were committed, the changes ${found} The files changed after they were looked through; the commit was taken back.`
    : `The commit was made, but as it was made the changes ${found} Taking it back failed: look at the last commit before it is pushed.`);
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
 *
 * When something still holds a file there (a hook left a program running), the folder stays, and
 * while git still counts it as a checkout of the new branch, that branch cannot be deleted. So git's
 * link to it (its .git file) goes on its own, which lets the record be pruned; and should the record
 * stay all the same, `git worktree remove --force` drops it, but only once nothing left in the
 * folder is a link it could follow. What is left of the folder is found by the sweep at the next start.
 */
async function removeCheckout(root: string, place: string): Promise<void> {
  try {
    await deleteCopy(place);
  } catch {
    try {
      const link = join(place, ".git");
      if (lstatSync(link).isFile()) unlinkSync(link);
    } catch {
      // held as well, or gone
    }
  }
  await run(root, ["git", "worktree", "prune"]);
  if ((await checkoutsOf(root)).some((one) => basename(one.path) === basename(place)) && !linkInside(place)) {
    await run(root, ["git", "worktree", "remove", "--force", "--force", "--", place]);
  }
}

/** The checkouts git keeps for a repository, besides its own folder: where each is, and the branch it has. */
async function checkoutsOf(root: string): Promise<{ path: string; branch?: string }[]> {
  const listed = await run(root, ["git", "worktree", "list", "--porcelain"]);
  if (!listed.ok) return [];
  return listed.out.split(/\n\s*\n/).slice(1).map((block) => ({
    path: block.match(/^worktree (.+)$/m)?.[1]?.trim() ?? "",
    branch: block.match(/^branch refs\/heads\/(.+)$/m)?.[1]?.trim(),
  })).filter((one) => one.path);
}

/** True when a link, or a folder that is really elsewhere, is anywhere inside this folder (or it cannot be told). */
function linkInside(path: string): boolean {
  let names: string[];
  try {
    names = readdirSync(path);
  } catch {
    return existsSync(path);
  }
  for (const name of names) {
    const entry = join(path, name);
    try {
      const info = lstatSync(entry);
      if (info.isSymbolicLink() || (info.isDirectory() && (!samePlace(entry) || linkInside(entry)))) return true;
    } catch {
      return true;
    }
  }
  return false;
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

/**
 * Forgets, in these repositories, the temporary checkouts of a phone's commit whose folders are gone
 * (sweepCommitCheckouts removed them, or a commit cut off half way left only git's record), and
 * deletes the branch each one had when that branch holds no commit of its own: a commit that never
 * happened leaves only a name for a commit other branches have. A branch with its commit stays. The
 * repositories are the ones Switchyard knows (its projects, its tasks' folders), never one a left
 * folder names. Returns how many branches went.
 */
export async function pruneCommitCheckouts(repos: string[], dir = tmpdir()): Promise<number> {
  const temp = canonical(dir).toLowerCase();
  let dropped = 0;
  for (const repo of [...new Set(repos.filter((one) => one && existsSync(one)))]) {
    const left = (await checkoutsOf(repo)).filter((one) => CHECKOUT_NAME.test(basename(one.path)) && canonical(dirname(one.path)).toLowerCase() === temp && !existsSync(one.path));
    if (!left.length) continue;
    await run(repo, ["git", "worktree", "prune"]);
    const still = new Set((await checkoutsOf(repo)).map((one) => basename(one.path)));
    for (const one of left) {
      if (!one.branch || still.has(basename(one.path))) continue;
      // Its own commits: on this branch and on no other branch, tag or remote.
      const own = await run(repo, ["git", "rev-list", "--max-count=1", `refs/heads/${one.branch}`, "--not", `--exclude=${one.branch}`, "--branches", "--tags", "--remotes", "--"]);
      if (!own.ok || own.out) continue;
      if ((await run(repo, ["git", "branch", "-D", "--", one.branch])).ok) dropped++;
    }
  }
  return dropped;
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
    // The temporary checkout's index holds only these files, so what is staged there is exactly what would be committed.
    const found = await secretsFound(await (await scanner()).scanStaged(place), true);
    if (found) throw new GitError(`Nothing was committed: the changes ${found}`);
    // A plain git commit: the repository's hooks and signing apply, never skipped.
    const done = await run(place, ["git", ...withHooks, "commit", "--quiet", "-m", message], hookEnv(info.root), COMMIT_MS);
    if (!done.ok) throw new GitError(`The commit on ${name} was refused: ${done.err || done.out || "git commit failed"}`);
    // A hook may have staged more than was looked through above (a formatter, lint-staged with git
    // add), so the commit itself is looked through too, as checkMade does at the computer. With a
    // secret in it, or when it cannot be looked through, the branch is put back where it was made
    // and then taken away below, as one that did not get its commit.
    let added: string | undefined;
    try {
      added = await secretsFound(await (await scanner()).scanCommits(place, ["-1", "HEAD"]), true);
    } catch (error) {
      added = `could not be looked through for secrets (${String((error as Error)?.message ?? error)}).`;
    }
    if (added) {
      const made = (await run(place, ["git", "rev-parse", "--verify", "--quiet", "HEAD"])).out;
      const undone = Boolean(made && head) && (await run(info.root, ["git", "update-ref", `refs/heads/${name}`, head, made])).ok;
      if (!undone) committed = true; // the branch keeps its commit: it is not taken away unseen
      throw new GitError(undone
        ? `Nothing was committed: as they were committed, the changes ${added} A hook added to them after they were looked through; the branch ${name} was taken away again.`
        : `The commit on ${name} was made, but as it was made the changes ${added} Taking it back failed: delete the branch ${name} before it is pushed.`);
    }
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
