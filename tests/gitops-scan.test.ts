// The desktop's commit dialog and the phone's commits (src/gitops.ts) and what a push looks
// through (src/toolbox/git/scan.ts), from the review of 0.23.2: a deleted file of secrets can be
// committed, ordinary binary files go in, what would be committed is looked through before any
// branch is made or hook runs, and a remote that cannot be asked does not make every commit count.
import { TEST_HOME } from "./home";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commit } from "../src/gitops";
import { scanOutgoing } from "../src/toolbox/git/scan";

setDefaultTimeout(60_000);
// Git as a fresh install has it: the user's own settings and hooks play no part.
const globalConfig = join(TEST_HOME, "gitconfig-gitops-scan");
writeFileSync(globalConfig, "");
process.env.GIT_CONFIG_GLOBAL = globalConfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";

// Made up, and put together here so that no scanner takes this file for one that holds a token.
const TOKEN = ["ghp", "_", "abcdefghijklmnopqrstuvwxyz0123456789"].join("");

function git(cwd: string, ...args: string[]): string {
  const ran = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (ran.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr.toString()}`);
  return ran.stdout.toString().trim();
}

function repo(): string {
  const dir = realpathSync.native(mkdtempSync(join(TEST_HOME, "gitops-scan-")));
  git(dir, "init", "-q", "-b", "main");
  for (const [key, value] of [["user.name", "Test"], ["user.email", "test@localhost"], ["core.autocrlf", "false"], ["commit.gpgsign", "false"]]) git(dir, "config", key!, value!);
  writeFileSync(join(dir, "a.txt"), "one\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

describe("committing from the dialog", () => {
  test("deleting a file of secrets can be committed", async () => {
    const dir = repo();
    writeFileSync(join(dir, ".env"), "PORT=1\n");
    git(dir, "add", "-f", ".env");
    git(dir, "commit", "-q", "-m", "by hand");
    // Gone from the disk: committing that takes it out of the repository.
    rmSync(join(dir, ".env"));
    const done = await commit(dir, [".env"], { message: "Remove the settings" });
    expect(done.branch).toBe("main");
    expect(git(dir, "ls-files", "--", ".env")).toBe("");
  });

  test("an ordinary binary file goes in", async () => {
    const dir = repo();
    writeFileSync(join(dir, "manual.pdf"), Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 1, 2, 0, 255]));
    expect((await commit(dir, ["manual.pdf"], { message: "Manual" })).branch).toBe("main");
  });

  test("a secret is found before the branch is made and before any hook runs", async () => {
    const dir = repo();
    const ran = join(dir, ".git", "hook-ran");
    writeFileSync(join(dir, ".git", "hooks", "pre-commit"), `#!/bin/sh\ntouch "${ran.replace(/\\/g, "/")}"\n`, { mode: 0o755 });
    writeFileSync(join(dir, "a.txt"), `const token = "${TOKEN}";\n`);
    await expect(commit(dir, ["a.txt"], { message: "Add it", newBranch: "feature/token" })).rejects.toThrow(/Nothing was committed.*a\.txt \(line 1\)/);
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(git(dir, "branch", "--list", "feature/token")).toBe("");
    expect(existsSync(ran)).toBe(false);
    expect(git(dir, "status", "--porcelain")).toBe("M a.txt");
  });

  test("what changes after the files were looked through is looked through again, and the commit taken back", async () => {
    const dir = repo();
    // A hook stands in for an agent still writing in the folder: the file changes between the look and the commit.
    writeFileSync(join(dir, ".git", "hooks", "pre-commit"), `#!/bin/sh\nprintf 'const token = "%s";\\n' "${TOKEN}" > a.txt\ngit add a.txt\n`, { mode: 0o755 });
    writeFileSync(join(dir, "a.txt"), "two\n");
    const before = git(dir, "rev-parse", "HEAD");
    await expect(commit(dir, ["a.txt"], { message: "Change it" })).rejects.toThrow(/Nothing was committed.*a\.txt \(line 1\).*taken back/);
    expect(git(dir, "rev-parse", "HEAD")).toBe(before);
    // As it was: changed on the disk, not staged.
    expect(git(dir, "status", "--porcelain")).toBe("M a.txt");
    expect(git(dir, "diff", "--cached", "--name-only")).toBe("");
  });

  // From the phone a new branch is committed in a temporary checkout beside the computer's, with the
  // repository's hooks: what a hook stages there is looked through too (14th review).
  test("from the phone, a commit on a new branch that a hook added a secret to is taken away, branch and all", async () => {
    const dir = repo();
    writeFileSync(join(dir, ".git", "hooks", "pre-commit"), `#!/bin/sh\nprintf 'const token = "%s";\\n' "${TOKEN}" > added.txt\ngit add added.txt\n`, { mode: 0o755 });
    writeFileSync(join(dir, "a.txt"), "two\n");
    const before = git(dir, "rev-parse", "HEAD");
    await expect(commit(dir, ["a.txt"], { message: "Beside", newBranch: "feature/hooked", fromPhone: true })).rejects.toThrow(/Nothing was committed.*added\.txt \(line 1\).*taken away again/);
    expect(git(dir, "branch", "--list", "feature/hooked")).toBe("");
    // The computer's branch and files are as they were.
    expect(git(dir, "rev-parse", "HEAD")).toBe(before);
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(git(dir, "status", "--porcelain")).toBe("M a.txt");
    expect(git(dir, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree "))).toHaveLength(1);
    // Without the hook the same commit is made.
    rmSync(join(dir, ".git", "hooks", "pre-commit"));
    expect(await commit(dir, ["a.txt"], { message: "Beside", newBranch: "feature/hooked", fromPhone: true })).toMatchObject({ branch: "feature/hooked", stayedOn: "main" });
  });

  test("a clean commit is kept", async () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), "two\n");
    const done = await commit(dir, ["a.txt"], { message: "Change it" });
    expect(git(dir, "log", "-1", "--format=%s")).toBe("Change it");
    expect(done.branch).toBe("main");
  });
});

describe("what a push looks through", () => {
  test("a remote that cannot be asked: only the commits since what was last fetched from it", async () => {
    const dir = repo();
    const bare = realpathSync.native(mkdtempSync(join(TEST_HOME, "gitops-scan-remote-")));
    git(bare, "init", "-q", "--bare", "-b", "main");
    git(dir, "remote", "add", "origin", bare);
    // An old commit, pushed long ago, holds a token: it is on the remote already.
    writeFileSync(join(dir, "old.txt"), `${TOKEN}\n`);
    git(dir, "add", "old.txt");
    git(dir, "commit", "-q", "-m", "old");
    git(dir, "push", "-q", "origin", "main");
    writeFileSync(join(dir, "new.txt"), "new\n");
    git(dir, "add", "new.txt");
    git(dir, "commit", "-q", "-m", "new");
    // The remote is not there any more.
    git(dir, "remote", "set-url", "origin", join(TEST_HOME, "no-such-remote.git"));
    const scan = await scanOutgoing(dir, "origin", ["HEAD"]);
    expect(scan.unasked).toBeString();
    expect(scan.commits).toBe(1);
    expect(scan.hits).toEqual([]);
  });
});
