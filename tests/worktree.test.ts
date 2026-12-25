import "./home";
import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WORKTREE_DIR, WorktreeError, applyWorktree, createWorktree, discardWorktree, ownCopy, sealWorktree, worktreeDiff } from "../src/worktree";

const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
};

// Git on Windows may check files out with CRLF; the content is what matters here.
const read = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");

let repo: string;
let counter = 0;
const nextId = () => `test${Date.now().toString(36)}${counter++}`;

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "switchyard-repo-"));
  git(repo, "init", "-q", "-b", "main");
  // Commits made by the code under test use the repository's identity, as they would for a user.
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@localhost");
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src", "app.txt"), "one\ntwo\nthree\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "initial");
});

describe("isolated copies", () => {
  test("the copy starts from HEAD and maps a sub-folder to the same sub-folder", async () => {
    const { worktree, cwd } = await createWorktree(nextId(), join(repo, "src"));
    expect(cwd).toBe(join(worktree.path, "src"));
    expect(read(join(cwd, "app.txt"))).toBe("one\ntwo\nthree\n");
    expect(git(repo, "branch", "--list", worktree.branch)).toContain(worktree.branch);
    await discardWorktree(worktree);
  });

  test("applying brings edits and new files into the working tree, uncommitted, and removes the copy", async () => {
    const { worktree } = await createWorktree(nextId(), repo);
    writeFileSync(join(worktree.path, "src", "app.txt"), "one\nTWO\nthree\n");
    writeFileSync(join(worktree.path, "new.txt"), "hello\n");
    await sealWorktree(worktree, "edit");
    expect(worktree.filesChanged).toBe(2);
    expect(await worktreeDiff(worktree)).toContain("+TWO");

    await applyWorktree(worktree);
    expect(worktree.state).toBe("applied");
    expect(read(join(repo, "src", "app.txt"))).toBe("one\nTWO\nthree\n");
    expect(read(join(repo, "new.txt"))).toBe("hello\n");
    expect(git(repo, "log", "--oneline").split("\n")).toHaveLength(1); // nothing was committed for the user
    expect(existsSync(worktree.path)).toBe(false);
    expect(git(repo, "branch", "--list", worktree.branch)).toBe("");
  });

  test("a conflicting change is refused and leaves both sides untouched", async () => {
    const { worktree } = await createWorktree(nextId(), repo);
    writeFileSync(join(worktree.path, "src", "app.txt"), "one\nfrom the agent\nthree\n");
    await sealWorktree(worktree, "edit");
    writeFileSync(join(repo, "src", "app.txt"), "one\nfrom the user\nthree\n");

    expect(applyWorktree(worktree)).rejects.toThrow(WorktreeError);
    expect(worktree.state).toBe("active");
    expect(read(join(repo, "src", "app.txt"))).toBe("one\nfrom the user\nthree\n");
    expect(existsSync(worktree.path)).toBe(true);
    await discardWorktree(worktree);
  });

  test("work that was never recorded is not thrown away by applying", async () => {
    const { worktree } = await createWorktree(nextId(), repo);
    writeFileSync(join(worktree.path, "unsaved.txt"), "agent output\n");
    // sealWorktree was never run, as after a crash: the file exists only in the copy.
    expect(applyWorktree(worktree)).rejects.toThrow(/could not be recorded/);
    expect(worktree.state).toBe("active");
    expect(existsSync(join(worktree.path, "unsaved.txt"))).toBe(true);
    await discardWorktree(worktree);
  });

  test("a task that changed nothing reports that and applies as a no-op", async () => {
    const { worktree } = await createWorktree(nextId(), repo);
    await sealWorktree(worktree, "nothing");
    expect(worktree.summary).toBe("No changes");
    await applyWorktree(worktree);
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  test("discarding removes the folder and the branch and changes nothing else", async () => {
    const { worktree } = await createWorktree(nextId(), repo);
    writeFileSync(join(worktree.path, "junk.txt"), "x");
    await sealWorktree(worktree, "junk");
    await discardWorktree(worktree);
    expect(worktree.state).toBe("discarded");
    expect(existsSync(worktree.path)).toBe(false);
    expect(existsSync(join(repo, "junk.txt"))).toBe(false);
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  test("a copy still held by a process that is ending (an agent just stopped) is removed once it lets go", async () => {
    const { worktree } = await createWorktree(nextId(), repo);
    // A process working inside the copy holds its folder on Windows, as a stopped agent does for a moment.
    const holder = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 900)"], { cwd: join(worktree.path, "src"), stdout: "ignore", stderr: "ignore" });
    await discardWorktree(worktree);
    await holder.exited;
    expect(worktree.state).toBe("discarded");
    expect(existsSync(worktree.path)).toBe(false);
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
    expect(git(repo, "branch", "--list", worktree.branch)).toBe("");
  });

  test("a folder outside any repository is refused with a clear reason", async () => {
    const plain = mkdtempSync(join(tmpdir(), "switchyard-plain-"));
    expect(createWorktree(nextId(), plain)).rejects.toThrow(/git repository/);
  });
});

describe("what the daemon's git does not do", () => {
  test("no hook of the repository runs: not on checking out the copy, not on recording it", async () => {
    const marker = join(mkdtempSync(join(tmpdir(), "switchyard-hook-")), "ran");
    for (const hook of ["post-checkout", "post-commit", "pre-commit"]) {
      writeFileSync(join(repo, ".git", "hooks", hook), `#!/bin/sh\necho ${hook} >> "${marker.replace(/\\/g, "/")}"\n`, { mode: 0o755 });
    }
    // The hooks do run for git as the user runs it; otherwise this test would prove nothing.
    writeFileSync(join(repo, "b.txt"), "b\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "by hand");
    expect(read(marker)).toContain("post-commit");
    rmSync(marker);
    const { worktree, cwd } = await createWorktree(nextId(), repo);
    writeFileSync(join(cwd, "src", "app.txt"), "changed\n");
    await sealWorktree(worktree, "a change");
    expect(worktree.filesChanged).toBe(1);
    expect(existsSync(marker)).toBe(false);
    await discardWorktree(worktree);
  });

  test("a copy's folder is deleted only where Switchyard keeps its copies, whatever the record says", async () => {
    expect(ownCopy(join(WORKTREE_DIR, "t123"))).toBe(true);
    for (const path of [WORKTREE_DIR, `${WORKTREE_DIR}-other\\t123`, join(WORKTREE_DIR, "..", "t123"), join(WORKTREE_DIR, "t123", "inner"), repo]) expect([path, ownCopy(path)]).toEqual([path, false]);
    const { worktree } = await createWorktree(nextId(), repo);
    const elsewhere = mkdtempSync(join(tmpdir(), "switchyard-keep-"));
    writeFileSync(join(elsewhere, "precious.txt"), "keep me");
    // A task's record on disk names another folder (written by hand, or by a program).
    const real = worktree.path;
    worktree.path = elsewhere;
    await discardWorktree(worktree);
    expect(read(join(elsewhere, "precious.txt"))).toBe("keep me");
    rmSync(real, { recursive: true, force: true });
  });
});
