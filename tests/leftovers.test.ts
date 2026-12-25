// What the cleanup page offers to delete (src/leftovers.ts): only what agents left behind, and
// never a branch whose commits would be lost or that the user named.
import "./home";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentBranch, copiesIn, copyOrigin, LeftoverService } from "../src/leftovers";
import { WORKTREE_DIR } from "../src/worktree";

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

describe("a link inside a copy that is removed", () => {
  // git's own `worktree remove --force` follows a junction like this one and empties the folder it points to.
  test("is taken away itself; the folder it points to keeps everything", async () => {
    const dir = repo();
    const outside = mkdtempSync(join(tmpdir(), "switchyard-linked-"));
    writeFileSync(join(outside, "precious.txt"), "keep me");
    const folder = join(dir, ".claude", "worktrees", "agent-z");
    git(dir, "worktree", "add", "-q", "-b", "worktree-agent-z", folder);
    mkdirSync(join(folder, "node_modules"));
    symlinkSync(outside, join(folder, "node_modules", "linked"), "junction");

    const service = new LeftoverService(() => [dir], () => [], () => []);
    const found = (await service.scan()).copies;
    expect(found.map((copy) => copy.branch)).toEqual(["worktree-agent-z"]);
    await service.removeCopy(found[0]!.repo, found[0]!.path, found[0]!.branch);
    expect(existsSync(folder)).toBe(false);
    expect(readFileSync(join(outside, "precious.txt"), "utf8")).toBe("keep me");
    expect(git(dir, "worktree", "list").split("\n")).toHaveLength(1);
  }, 60_000);
});

describe("where a copy's folder really is", () => {
  test("decides who made it: a name that merely starts the same, a step back or another repository is the user's", () => {
    const dir = repo();
    expect(copyOrigin(join(WORKTREE_DIR, "t1"), dir)).toBe("switchyard");
    expect(copyOrigin(join(dir, ".claude", "worktrees", "agent-x"), dir)).toBe("claude");
    for (const path of [`${WORKTREE_DIR}-mine\\t1`, join(WORKTREE_DIR, "t1", "..", "..", "projects"), join(WORKTREE_DIR, "t1", "deeper"), join(dir, ".claude", "worktrees", "agent-x", "..", "..", ".."),
      join(dir, "src", "not-.claude", "worktrees", "agent-x"), join(tmpdir(), "elsewhere", ".claude", "worktrees", "agent-x")]) {
      expect([path, copyOrigin(path, dir)]).toEqual([path, undefined]);
    }
  });

  test("a copy git lists in a folder of the user's is never offered, so never deleted", async () => {
    const dir = repo();
    // A worktree of the user's own whose folder name begins like Switchyard's copies folder.
    const mine = `${WORKTREE_DIR}-mine`;
    mkdirSync(mine, { recursive: true });
    const folder = join(mine, "t1");
    git(dir, "worktree", "add", "-q", "-b", taskBranch(), folder);
    writeFileSync(join(folder, "notes.txt"), "mine");
    const service = new LeftoverService(() => [dir], () => [], () => []);
    expect((await service.scan()).copies.filter((copy) => copy.path)).toEqual([]);
    await expect(service.removeCopy(dir, folder, taskBranch())).rejects.toThrow("not on the list");
    expect(existsSync(join(folder, "notes.txt"))).toBe(true);
  }, 60_000);
});
