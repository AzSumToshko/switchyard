// Isolated working copies for tasks, built on git worktrees.
// A task that runs isolated gets its own branch and folder, so parallel agents cannot
// overwrite each other and nothing reaches the user's working tree until they apply it.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { HOME } from "./config";

export const WORKTREE_DIR = join(HOME, "worktrees");

export interface Worktree {
  /** Root of the user's repository. */
  repo: string;
  /** Folder of the isolated copy. */
  path: string;
  branch: string;
  /** Commit the copy was created from. */
  base: string;
  state: "active" | "applied" | "discarded";
  /** One-line summary of the changes, filled in when the task finishes. */
  summary?: string;
  filesChanged?: number;
  /** The changed files, relative to the repository root. */
  files?: string[];
}

export class WorktreeError extends Error {}

function git(cwd: string, args: string[], input?: string): { ok: boolean; out: string; err: string } {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdin: input ? Buffer.from(input) : undefined, stdout: "pipe", stderr: "pipe", windowsHide: true });
  return { ok: result.exitCode === 0, out: result.stdout.toString().trim(), err: result.stderr.toString().trim() };
}

function mustGit(cwd: string, args: string[], what: string): string {
  const result = git(cwd, args);
  if (!result.ok) throw new WorktreeError(`${what}: ${result.err || result.out || "git failed"}`);
  return result.out;
}

/**
 * Creates an isolated copy of the repository that contains `cwd`.
 * Returns the worktree and the folder inside it that corresponds to `cwd`.
 */
export function createWorktree(taskId: string, cwd: string): { worktree: Worktree; cwd: string } {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) throw new WorktreeError("An isolated copy needs a git repository, and this folder is not inside one.");
  const repo = top.out.replace(/\//g, "\\");
  const base = git(repo, ["rev-parse", "HEAD"]);
  if (!base.ok) throw new WorktreeError("An isolated copy needs at least one commit in the repository.");

  if (!existsSync(WORKTREE_DIR)) mkdirSync(WORKTREE_DIR, { recursive: true });
  const path = join(WORKTREE_DIR, taskId);
  const branch = `switchyard/${taskId}`;
  mustGit(repo, ["worktree", "add", "-b", branch, path, base.out], "Could not create the isolated copy");
  const inside = relative(repo, cwd);
  return { worktree: { repo, path, branch, base: base.out, state: "active" }, cwd: inside ? join(path, inside) : path };
}

/** Commits whatever the agent left in the copy and records a summary of the changes. */
export function sealWorktree(worktree: Worktree, title: string): void {
  if (worktree.state !== "active" || !existsSync(worktree.path)) return;
  // Every step is checked: a commit that silently failed would make the work look like "no changes".
  mustGit(worktree.path, ["add", "-A"], "Could not stage the agent's changes");
  if (mustGit(worktree.path, ["status", "--porcelain"], "Could not read the copy's status")) {
    // An internal commit on a throwaway branch: the user's own hooks and signing apply when they commit the applied result.
    mustGit(
      worktree.path,
      ["-c", "user.name=Switchyard", "-c", "user.email=switchyard@localhost", "-c", "commit.gpgsign=false", "commit", "--no-verify", "-m", `Switchyard: ${title}`],
      "Could not record the agent's changes",
    );
  }
  const names = git(worktree.path, ["diff", "--name-only", worktree.base, "HEAD"]).out;
  worktree.files = names ? names.split("\n") : [];
  worktree.filesChanged = worktree.files.length;
  const stat = git(worktree.path, ["diff", "--shortstat", worktree.base, "HEAD"]).out;
  worktree.summary = stat || "No changes";
}

/** The copy's changes as a unified diff against the commit it started from. */
export function worktreeDiff(worktree: Worktree): string {
  if (!existsSync(worktree.path)) return "";
  return git(worktree.path, ["diff", worktree.base, "HEAD"]).out;
}

/**
 * Removes the copy's folder and branch. Best-effort: on Windows a process that still has
 * the folder open blocks its removal, and that must not undo or fail what was already decided.
 */
function remove(worktree: Worktree): void {
  git(worktree.repo, ["worktree", "remove", "--force", worktree.path]);
  try {
    if (existsSync(worktree.path)) rmSync(worktree.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch {
    // left behind; `git worktree prune` forgets it once the folder can be deleted
  }
  git(worktree.repo, ["worktree", "prune"]);
  git(worktree.repo, ["branch", "-D", worktree.branch]);
}

/**
 * Brings the copy's changes into the user's working tree as uncommitted edits, then removes the copy.
 * Refuses, changing nothing, when the changes do not apply cleanly.
 */
export function applyWorktree(worktree: Worktree): void {
  if (worktree.state !== "active") throw new WorktreeError(`These changes were already ${worktree.state}.`);
  // Work that never made it into a commit would be lost when the copy is removed, so refuse to go on.
  const loose = git(worktree.path, ["status", "--porcelain"]);
  if (!loose.ok || loose.out) {
    throw new WorktreeError(`The isolated copy has changes that could not be recorded, so nothing was applied. It is kept at ${worktree.path} so you can copy the files by hand.`);
  }
  const patch = Bun.spawnSync(["git", "diff", "--binary", worktree.base, "HEAD"], { cwd: worktree.path, stdout: "pipe", stderr: "pipe", windowsHide: true });
  if (patch.exitCode !== 0) throw new WorktreeError(`Could not read the changes: ${patch.stderr.toString().trim()}`);
  if (patch.stdout.length) {
    const file = join(WORKTREE_DIR, `${worktree.branch.replace(/\//g, "-")}.patch`);
    writeFileSync(file, patch.stdout);
    try {
      const check = git(worktree.repo, ["apply", "--check", "--whitespace=nowarn", file]);
      if (!check.ok) {
        throw new WorktreeError(
          `The changes do not apply cleanly to your working tree, so nothing was changed. This usually means the same files were edited since the task started. The isolated copy is kept at ${worktree.path} (branch ${worktree.branch}) so you can merge it by hand.`,
        );
      }
      mustGit(worktree.repo, ["apply", "--whitespace=nowarn", file], "Could not apply the changes");
    } finally {
      rmSync(file, { force: true });
    }
  }
  // The user's tree now has the changes: record that before cleaning up, whatever the cleanup does.
  worktree.state = "applied";
  remove(worktree);
}

export function discardWorktree(worktree: Worktree): void {
  if (worktree.state !== "active") return;
  worktree.state = "discarded";
  remove(worktree);
}
