// What the cleanup page offers to delete (src/leftovers.ts): only what agents left behind, and
// never a branch whose commits would be lost or that the user named.
import "./home";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentBranch, copiesIn, LeftoverService } from "../src/leftovers";

const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
};

// Task ids as the hub makes them: "t", the time in base 36, a counter.
const taskBranch = (offset = 0) => `switchyard/t${(Date.now() - offset).toString(36)}0`;

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-leftovers-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "initial");
  return dir;
}

/** A branch off main with one commit of its own. */
function withCommit(dir: string, branch: string): void {
  git(dir, "checkout", "-q", "-b", branch);
  git(dir, "commit", "-q", "--allow-empty", "-m", `work on ${branch}`);
  git(dir, "checkout", "-q", "main");
}

describe("which branches an agent named", () => {
  test("a task's copy and a sub-agent's copy, not a name the user gave", () => {
    expect(agentBranch(taskBranch())).toBe(true);
    expect(agentBranch("worktree-agent-a55973341c9ffdfc0")).toBe(true);
    // The branch Switchyard suggests when the user commits a task is the user's.
    expect(agentBranch("switchyard/fix-the-login-form")).toBe(false);
    expect(agentBranch("switchyard/testingthings")).toBe(false);
    expect(agentBranch("feature/x")).toBe(false);
  });
});

describe("branches left without a folder", () => {
  test("only an agent's branch whose commits are kept elsewhere is offered", async () => {
    const dir = repo();
    const empty = taskBranch(1000);
    const unmerged = taskBranch(2000);
    const merged = taskBranch(3000);
    const checkedOut = taskBranch(4000);
    git(dir, "branch", empty);
    withCommit(dir, unmerged);
    withCommit(dir, merged);
    git(dir, "branch", "kept-elsewhere", merged);
    git(dir, "branch", "worktree-agent-old");
    // The user's own branch with Switchyard's prefix, already merged, and one with work.
    git(dir, "branch", "switchyard/fix-the-login-form");
    withCommit(dir, "switchyard/add-a-page");
    // One the user has checked out in the main folder.
    git(dir, "branch", checkedOut);
    git(dir, "checkout", "-q", checkedOut);

    const offered = (await copiesIn(dir, new Set(), new Set())).map((copy) => copy.branch).sort();
    expect(offered).toEqual([empty, merged, "worktree-agent-old"].sort());
  });

  test("a commit that only another agent branch also has still counts as unkept", async () => {
    const dir = repo();
    const one = taskBranch(1000);
    withCommit(dir, one);
    git(dir, "branch", "worktree-agent-twin", one);
    expect((await copiesIn(dir, new Set(), new Set())).map((copy) => copy.branch)).toEqual([]);
  });
});

describe("a sub-agent's copy with a folder", () => {
  test("is offered, and removing it keeps a branch whose commits live nowhere else", async () => {
    const dir = repo();
    const folder = join(dir, ".claude", "worktrees", "agent-x");
    git(dir, "worktree", "add", "-q", "-b", "worktree-agent-x", folder);
    git(folder, "commit", "-q", "--allow-empty", "-m", "the sub-agent's work");

    const service = new LeftoverService(() => [dir], () => [], () => []);
    const found = (await service.scan()).copies;
    expect(found.length).toBe(1);
    expect(found[0]!.branch).toBe("worktree-agent-x");
    expect(found[0]!.keepsBranch).toBe(true);

    await service.removeCopy(found[0]!.repo, found[0]!.path, found[0]!.branch);
    expect(existsSync(folder)).toBe(false);
    expect(git(dir, "branch", "--list", "worktree-agent-x")).toContain("worktree-agent-x");
  }, 60_000);

  test("removing one with nothing of its own deletes its branch too", async () => {
    const dir = repo();
    const folder = join(dir, ".claude", "worktrees", "agent-y");
    git(dir, "worktree", "add", "-q", "-b", "worktree-agent-y", folder);

    const service = new LeftoverService(() => [dir], () => [], () => []);
    const found = (await service.scan()).copies;
    expect(found.map((copy) => [copy.branch, copy.keepsBranch])).toEqual([["worktree-agent-y", undefined]]);
    await service.removeCopy(found[0]!.repo, found[0]!.path, found[0]!.branch);
    expect(git(dir, "branch", "--list", "worktree-agent-y")).toBe("");
  }, 60_000);
});
