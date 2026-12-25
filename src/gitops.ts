// Committing a task's work, and optionally pushing it and opening a pull request.
// Only the files the task changed are committed; anything else in the working tree is left alone.
import { randomBytes } from "node:crypto";
import { realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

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

/** Runs a command without blocking the daemon: a push or a pull request waits on the network. `raw` is its untrimmed output. */
async function run(cwd: string, argv: string[], env?: Record<string, string | undefined>): Promise<{ ok: boolean; out: string; err: string; raw: string }> {
  try {
    const child = Bun.spawn(argv, { cwd, env, stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true });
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
  /** True when what is checked out is the repository's main branch (main, master, or the one its remote names), or no branch at all. */
  onDefault: boolean;
}

/** The names the repository's main branch goes by: main and master, and the one origin/HEAD points at. */
async function mainBranches(root: string, remote: string | null): Promise<Set<string>> {
  const names = new Set(["main", "master"]);
  if (remote) {
    const head = await run(root, ["git", "symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`]);
    if (head.ok && head.out.startsWith(`${remote}/`)) names.add(head.out.slice(remote.length + 1));
  }
  return names;
}

/** Describes what committing a task would do. `paths` are the files the task changed (absolute or relative to `cwd`). */
export async function inspect(cwd: string, paths: string[]): Promise<RepoInfo> {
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
    onDefault: branch === "HEAD" || (await mainBranches(root, remote)).has(branch),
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
   * Asked from the phone, away from the computer. Then nothing lands on the main branch, and a new
   * branch is made beside the one checked out, without switching: whoever sits at the computer,
   * an editor open there included, keeps the branch and the files they have.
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
  const info = await inspect(cwd, paths);
  if (!info.files.length) throw new GitError("None of this task's files differ from the last commit, so there is nothing to commit.");
  if (request.pullRequest && !request.push) throw new GitError("A pull request needs the branch to be pushed.");
  if (request.push && !info.remote) throw new GitError("This repository has no remote to push to.");
  if (request.pullRequest && !info.gh) throw new GitError("Opening a pull request needs the GitHub CLI (gh).");

  const name = request.newBranch?.trim();
  if (name && (!/^[\w./-]+$/.test(name) || name.startsWith("-") || !(await run(info.root, ["git", "check-ref-format", "--branch", name])).ok)) throw new GitError("That branch name is not valid.");
  let result: CommitResult;
  if (request.fromPhone) {
    if (!name && info.onDefault) throw new GitError(`From the phone, work is not committed onto ${info.branch === "HEAD" ? "a commit with no branch" : info.branch}, the main branch. Name a new branch for it.`);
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
  // --only commits exactly these paths, even if the user has other changes staged.
  await must(info.root, ["git", "--literal-pathspecs", "commit", "--only", "-m", message, "--", ...info.files], "The commit failed");
  return { sha: await must(info.root, ["git", "rev-parse", "--short", "HEAD"], "Could not read the new commit"), branch, pushed: false };
}

/**
 * Commits the task's files on a new branch made from HEAD, without checking it out: the commit is
 * built in an index of its own, so the checked-out branch, the user's index and the files on disk
 * stay exactly as they were. The task's changes are then still uncommitted on the computer's branch.
 */
async function commitBeside(info: RepoInfo, name: string, message: string): Promise<CommitResult> {
  if ((await run(info.root, ["git", "rev-parse", "--verify", "--quiet", `refs/heads/${name}`])).ok) throw new GitError(`A branch named ${name} exists already. Choose another name.`);
  const index = join(tmpdir(), `switchyard-index-${randomBytes(6).toString("hex")}`);
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    await must(info.root, ["git", "read-tree", "HEAD"], "Could not read the last commit", env);
    // -A takes deleted files out as well; only the task's files are added to what HEAD holds.
    await must(info.root, ["git", "--literal-pathspecs", "add", "-A", "--", ...info.files], "Could not stage the files", env);
    const tree = await must(info.root, ["git", "write-tree"], "Could not write the commit's files", env);
    const sha = await must(info.root, ["git", "commit-tree", tree, "-p", "HEAD", "-m", message], "The commit failed");
    // The empty old value makes git refuse if the branch appeared in the meantime.
    await must(info.root, ["git", "update-ref", "-m", "switchyard: commit from the phone", `refs/heads/${name}`, sha, ""], "Could not create the branch");
    return { sha: sha.slice(0, 7), branch: name, pushed: false, stayedOn: info.branch };
  } finally {
    rmSync(index, { force: true });
  }
}

/** A branch name derived from a task title: "Fix the login form" -> "switchyard/fix-the-login-form". */
export function branchName(title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return `switchyard/${slug || "task"}`;
}
