import "./home";
import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorktreeError, applyWorktree, createWorktree, discardWorktree, sealWorktree, worktreeDiff } from "../src/worktree";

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
