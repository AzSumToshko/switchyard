// Committing a task's work, and optionally pushing it and opening a pull request.
// Only the files the task changed are committed; anything else in the working tree is left alone.
import { realpathSync } from "node:fs";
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
async function run(cwd: string, argv: string[]): Promise<{ ok: boolean; out: string; err: string; raw: string }> {
  try {
    const child = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true });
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

async function must(cwd: string, argv: string[], what: string): Promise<string> {
  const result = await run(cwd, argv);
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
  return {
    root,
    branch: (await run(root, ["git", "rev-parse", "--abbrev-ref", "HEAD"])).out || "HEAD",
    remote: remotes.includes("origin") ? "origin" : remotes[0] ?? null,
    gh: Bun.which("gh") !== null,
    files: changed,
  };
}

export interface CommitRequest {
  message: string;
  /** Create this branch from the current commit and commit there. */
  newBranch?: string;
  push?: boolean;
  /** Open a pull request with the GitHub CLI after pushing. */
  pullRequest?: boolean;
}

export interface CommitResult {
  sha: string;
  branch: string;
  pushed: boolean;
  /** URL of the pull request, when one was opened. */
  pullRequest?: string;
}

export async function commit(cwd: string, paths: string[], request: CommitRequest): Promise<CommitResult> {
  const message = request.message.trim();
  if (!message) throw new GitError("The commit message is empty.");
  const info = await inspect(cwd, paths);
  if (!info.files.length) throw new GitError("None of this task's files differ from the last commit, so there is nothing to commit.");
  if (request.pullRequest && !request.push) throw new GitError("A pull request needs the branch to be pushed.");
  if (request.push && !info.remote) throw new GitError("This repository has no remote to push to.");
  if (request.pullRequest && !info.gh) throw new GitError("Opening a pull request needs the GitHub CLI (gh).");

  let branch = info.branch;
  if (request.newBranch) {
    const name = request.newBranch.trim();
    if (!/^[\w./-]+$/.test(name) || name.startsWith("-")) throw new GitError("That branch name is not valid.");
    await must(info.root, ["git", "switch", "-c", name], "Could not create the branch");
    branch = name;
  }
  await must(info.root, ["git", "--literal-pathspecs", "add", "--", ...info.files], "Could not stage the files");
  // --only commits exactly these paths, even if the user has other changes staged.
  await must(info.root, ["git", "--literal-pathspecs", "commit", "--only", "-m", message, "--", ...info.files], "The commit failed");
  const result: CommitResult = { sha: await must(info.root, ["git", "rev-parse", "--short", "HEAD"], "Could not read the new commit"), branch, pushed: false };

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

/** A branch name derived from a task title: "Fix the login form" -> "switchyard/fix-the-login-form". */
export function branchName(title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return `switchyard/${slug || "task"}`;
}
