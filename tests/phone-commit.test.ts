// A commit from the phone on a new branch, made in a temporary checkout beside the computer's (0.22
// audit): the checkout borrows nothing of the computer's node_modules, is removed without following
// a link inside it, leaves no branch behind when it could not be made, and one an interrupted commit
// left is swept away when the service starts.
import "./home";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commit, sweepCommitCheckouts, underModules } from "../src/gitops";

setDefaultTimeout(60_000);

const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
};
const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-phone-commit-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@localhost");
  git(dir, "config", "core.autocrlf", "false");
  writeFileSync(join(dir, "a.txt"), "one\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  writeFileSync(join(dir, "a.txt"), "two\n");
  return dir;
};
const branchExists = (dir: string, name: string) => Bun.spawnSync(["git", "rev-parse", "--verify", "-q", `refs/heads/${name}`], { cwd: dir }).exitCode === 0;
const slashes = (path: string) => path.replace(/\\/g, "/");

describe("a commit from the phone beside the computer's branch", () => {
  test("a husky hook that calls a tool installed in the project finds it, with no node_modules in the checkout", async () => {
    const dir = repo();
    const log = slashes(join(dir, "seen.txt"));
    writeFileSync(join(dir, ".git", "info", "exclude"), ".husky/_/\nnode_modules/\nseen.txt\n");
    // husky 9: core.hooksPath is .husky/_ (not committed), whose hooks run the committed .husky/<hook>
    // with node_modules/.bin, relative, put first on PATH.
    mkdirSync(join(dir, ".husky", "_"), { recursive: true });
    writeFileSync(join(dir, ".husky", "_", "h"), '#!/usr/bin/env sh\nn=$(basename "$0")\ns=$(dirname "$(dirname "$0")")/$n\n[ ! -f "$s" ] && exit 0\nexport PATH="node_modules/.bin:$PATH"\nsh -e "$s" "$@"\n', { mode: 0o755 });
    writeFileSync(join(dir, ".husky", "_", "pre-commit"), '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n', { mode: 0o755 });
    writeFileSync(join(dir, ".husky", "pre-commit"), "lint-tool\n");
    git(dir, "add", ".husky/pre-commit");
    git(dir, "commit", "-q", "-m", "hooks");
    git(dir, "config", "core.hooksPath", ".husky/_");
    mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(dir, "node_modules", ".bin", "lint-tool"), `#!/bin/sh\necho "ran $(git rev-parse --abbrev-ref HEAD) $(test -e node_modules && echo linked || echo own)" >> "${log}"\n`, { mode: 0o755 });
    const done = await commit(dir, ["a.txt"], { message: "Beside", newBranch: "feature/husky", fromPhone: true });
    expect(done).toMatchObject({ branch: "feature/husky", stayedOn: "main" });
    expect(readFileSync(log, "utf8").trim()).toBe("ran feature/husky own");
    expect(git(dir, "show", "feature/husky:a.txt")).toBe("two");
    expect(existsSync(join(dir, "node_modules", ".bin", "lint-tool"))).toBe(true);
  });

  test("files under node_modules are not copied into the checkout or committed", async () => {
    expect(["node_modules/x.js", "packages/a/node_modules/b/c.js", "src\\Node_Modules\\d.js"].every(underModules)).toBe(true);
    expect(["src/node_modules_list.ts", "a.txt"].some(underModules)).toBe(false);
    const dir = repo();
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "// installed\n");
    await commit(dir, ["a.txt", "node_modules/pkg/index.js"], { message: "Beside", newBranch: "feature/no-modules", fromPhone: true });
    expect(git(dir, "ls-tree", "-r", "--name-only", "feature/no-modules").split("\n")).toEqual(["a.txt"]);
    expect(readFileSync(join(dir, "node_modules", "pkg", "index.js"), "utf8")).toBe("// installed\n");
    git(dir, "checkout", "-q", "--", "a.txt");
    await expect(commit(dir, ["node_modules/pkg/index.js"], { message: "Only", newBranch: "feature/only-modules", fromPhone: true })).rejects.toThrow(/only files under node_modules/);
    expect(branchExists(dir, "feature/only-modules")).toBe(false);
  });

  test("removing the checkout takes a link inside it away as a link, never what it points to", async () => {
    const dir = repo();
    const outside = mkdtempSync(join(tmpdir(), "switchyard-phone-outside-"));
    writeFileSync(join(outside, "keep.txt"), "the user's\n");
    const hooks = mkdtempSync(join(tmpdir(), "switchyard-phone-hooks-"));
    git(dir, "config", "core.hooksPath", slashes(hooks));
    // A hook that leaves a junction in the checkout, as a package manager's install would.
    const script = `require("fs").symlinkSync(${JSON.stringify(outside)}, "linked", "junction")`;
    writeFileSync(join(hooks, "pre-commit"), `#!/bin/sh\n"${slashes(process.execPath)}" -e '${script}'\n`, { mode: 0o755 });
    await commit(dir, ["a.txt"], { message: "Beside", newBranch: "feature/linked", fromPhone: true });
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("the user's\n");
    expect(git(dir, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree "))).toHaveLength(1);
  });

  test("a branch git made before the checkout failed is taken away again", async () => {
    const dir = repo();
    // The system's temporary folder is a file: git makes the branch, then cannot make the checkout's folder.
    const blocked = join(mkdtempSync(join(tmpdir(), "switchyard-phone-blocked-")), "not-a-folder");
    writeFileSync(blocked, "");
    const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
    process.env.TEMP = process.env.TMP = process.env.TMPDIR = blocked;
    try {
      await expect(commit(dir, ["a.txt"], { message: "Beside", newBranch: "feature/blocked", fromPhone: true })).rejects.toThrow(/Could not make the branch feature\/blocked/);
    } finally {
      Object.assign(process.env, saved);
    }
    expect(branchExists(dir, "feature/blocked")).toBe(false);
    // The computer's branch and files are as they were.
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("two\n");
  });
});

describe("temporary checkouts left by an interrupted commit", () => {
  test("are swept when the service starts, links taken away as links, fresh ones and others left alone", async () => {
    const temp = mkdtempSync(join(tmpdir(), "switchyard-sweep-"));
    const outside = mkdtempSync(join(tmpdir(), "switchyard-sweep-outside-"));
    writeFileSync(join(outside, "keep.txt"), "the user's\n");
    const old = new Date(Date.now() - 60 * 60_000);
    // A left checkout with a junction to the user's files inside it.
    const left = join(temp, "switchyard-commit-0123456789ab");
    mkdirSync(join(left, "src"), { recursive: true });
    writeFileSync(join(left, "src", "a.txt"), "x\n");
    symlinkSync(outside, join(left, "node_modules"), "junction");
    utimesSync(left, old, old);
    // A checkout that is itself a link.
    const linked = join(temp, "switchyard-commit-ba9876543210");
    symlinkSync(outside, linked, "junction");
    // One a commit may be using right now, and a folder of some other name.
    const fresh = join(temp, "switchyard-commit-aaaaaaaaaaaa");
    mkdirSync(fresh);
    const other = join(temp, "switchyard-commit-notours");
    mkdirSync(other);
    utimesSync(other, old, old);
    const swept = await sweepCommitCheckouts(temp, Date.now() + 0);
    // The link to the user's folder counts as old by its own time only when lstat says so; either way nothing behind it is touched.
    expect(swept).toBeGreaterThanOrEqual(1);
    expect(existsSync(left)).toBe(false);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("the user's\n");
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(other)).toBe(true);
    // Later, the fresh one and the link are old as well.
    expect(await sweepCommitCheckouts(temp, Date.now() + 60 * 60_000)).toBeGreaterThanOrEqual(1);
    expect(existsSync(fresh)).toBe(false);
    expect(existsSync(linked)).toBe(false);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("the user's\n");
    try { unlinkSync(linked); } catch { /* gone */ }
  });
});
