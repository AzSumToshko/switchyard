// Committing a task's work, and optionally pushing it and opening a pull request.
// Only the files the task changed are committed; anything else in the working tree is left alone.
import { relative, resolve } from "node:path";

export class GitError extends Error {}

function run(cwd: string, argv: string[]): { ok: boolean; out: string; err: string } {
  const result = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe", windowsHide: true });
  return { ok: result.exitCode === 0, out: result.stdout.toString().trim(), err: result.stderr.toString().trim() };
}

function must(cwd: string, argv: string[], what: string): string {
  const result = run(cwd, argv);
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
export function inspect(cwd: string, paths: string[]): RepoInfo {
  const top = run(cwd, ["git", "rev-parse", "--show-toplevel"]);
  if (!top.ok) throw new GitError("This folder is not inside a git repository.");
  const root = resolve(top.out);
  const inside = [...new Set(paths.map((p) => relative(root, resolve(cwd, p)).replace(/\\/g, "/")).filter((p) => p && !p.startsWith("..")))];
  // Keep only the task's files that actually differ from HEAD (modified, added, deleted or untracked).
  // Read untrimmed: each line is two status columns, a space, then the path, and the first column may be a space.
  const status = inside.length
    ? Bun.spawnSync(["git", "status", "--porcelain", "--untracked-files=all", "--", ...inside], { cwd: root, stdout: "pipe", stderr: "pipe", windowsHide: true }).stdout.toString()
    : "";
  const changed = status.split("\n").filter((line) => line.length > 3).map((line) => line.slice(3).trim().replace(/^"|"$/g, ""));
  const remotes = run(root, ["git", "remote"]).out.split("\n").filter(Boolean);
  return {
    root,
    branch: run(root, ["git", "rev-parse", "--abbrev-ref", "HEAD"]).out || "HEAD",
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

export function commit(cwd: string, paths: string[], request: CommitRequest): CommitResult {
  const message = request.message.trim();
  if (!message) throw new GitError("The commit message is empty.");
  const info = inspect(cwd, paths);
  if (!info.files.length) throw new GitError("None of this task's files differ from the last commit, so there is nothing to commit.");
  if (request.pullRequest && !request.push) throw new GitError("A pull request needs the branch to be pushed.");
  if (request.push && !info.remote) throw new GitError("This repository has no remote to push to.");
  if (request.pullRequest && !info.gh) throw new GitError("Opening a pull request needs the GitHub CLI (gh).");

  let branch = info.branch;
  if (request.newBranch) {
    const name = request.newBranch.trim();
    if (!/^[\w./-]+$/.test(name) || name.startsWith("-")) throw new GitError("That branch name is not valid.");
    must(info.root, ["git", "switch", "-c", name], "Could not create the branch");
    branch = name;
  }
  must(info.root, ["git", "add", "--", ...info.files], "Could not stage the files");
  // --only commits exactly these paths, even if the user has other changes staged.
  must(info.root, ["git", "commit", "--only", "-m", message, "--", ...info.files], "The commit failed");
  const result: CommitResult = { sha: must(info.root, ["git", "rev-parse", "--short", "HEAD"], "Could not read the new commit"), branch, pushed: false };

  if (request.push) {
    must(info.root, ["git", "push", "--set-upstream", info.remote!, branch], "The commit was made, but the push failed");
    result.pushed = true;
  }
  if (request.pullRequest) {
    const [title, ...rest] = message.split("\n");
    result.pullRequest = must(info.root, ["gh", "pr", "create", "--title", title!, "--body", rest.join("\n").trim() || title!, "--head", branch], "The branch was pushed, but the pull request could not be opened")
      .split("\n").findLast((line) => line.startsWith("http")) ?? "";
  }
  return result;
}

/** A branch name derived from a task title: "Fix the login form" -> "switchyard/fix-the-login-form". */
export function branchName(title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return `switchyard/${slug || "task"}`;
}
