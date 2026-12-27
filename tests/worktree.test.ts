import "./home";
import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WORKTREE_DIR, WorktreeError, applyWorktree, createWorktree, deleteCopy, discardWorktree, ownCopy, sealWorktree, worktreeDiff } from "../src/worktree";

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

  test("no filter program of the repository runs: not on checking out, staging, reading or applying the copy", async () => {
    const marker = join(mkdtempSync(join(tmpdir(), "switchyard-filter-")), "ran").replace(/\\/g, "/");
    // A driver whose name holds "=" too, which `-c` would split on.
    for (const name of ["evil", "a=b"]) for (const kind of ["clean", "smudge"]) git(repo, "config", `filter.${name}.${kind}`, `echo ${kind} >> "${marker}"; cat`);
    writeFileSync(join(repo, ".gitattributes"), "*.txt filter=evil\n*.md filter=a=b\n");
    writeFileSync(join(repo, "notes.md"), "notes\n");
    // The drivers do run for git as the user runs it; otherwise this test would prove nothing.
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "attributes");
    expect(read(marker)).toContain("clean");
    // Their long-running form too (set only now: it would need a program that speaks git's protocol).
    for (const name of ["evil", "a=b"]) git(repo, "config", `filter.${name}.process`, `sh -c 'echo process >> "${marker}"'`);
    rmSync(marker);
    const { worktree, cwd } = await createWorktree(nextId(), repo);
    expect(read(join(cwd, "src", "app.txt"))).toBe("one\ntwo\nthree\n");
    writeFileSync(join(cwd, "src", "app.txt"), "changed\n");
    writeFileSync(join(cwd, "notes.md"), "more notes\n");
    await sealWorktree(worktree, "a change");
    expect(worktree.filesChanged).toBe(2);
    expect(await worktreeDiff(worktree)).toContain("+changed");
    await applyWorktree(worktree);
    expect(read(join(repo, "src", "app.txt"))).toBe("changed\n");
    expect(existsSync(marker)).toBe(false);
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

/** A folder outside the copy with a file in it, as `npm link` or a file: dependency would point to. */
function precious(): string {
  const folder = mkdtempSync(join(tmpdir(), "switchyard-linked-"));
  mkdirSync(join(folder, "lib"));
  writeFileSync(join(folder, "lib", "index.js"), "keep me");
  writeFileSync(join(folder, "top.txt"), "keep me too");
  return folder;
}
const intact = (folder: string) => read(join(folder, "lib", "index.js")) === "keep me" && read(join(folder, "top.txt")) === "keep me too";

describe("a link inside a copy", () => {
  // git's own `worktree remove --force` follows a junction like these and empties the folder it points to.
  test("discarding deletes the copy and the link, never what the link points to", async () => {
    const outside = precious();
    const { worktree } = await createWorktree(nextId(), repo);
    mkdirSync(join(worktree.path, "node_modules"));
    symlinkSync(outside, join(worktree.path, "node_modules", "linked"), "junction");
    symlinkSync(join(outside, "lib"), join(worktree.path, "lib-link"), "junction");
    writeFileSync(join(worktree.path, "readonly.txt"), "x", { mode: 0o444 });
    await sealWorktree(worktree, "with links");
    await discardWorktree(worktree);
    expect(intact(outside)).toBe(true);
    expect(existsSync(worktree.path)).toBe(false);
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
    expect(git(repo, "branch", "--list", worktree.branch)).toBe("");
  }, 60_000);

  test("applying deletes the copy and the link, never what the link points to", async () => {
    const outside = precious();
    const { worktree } = await createWorktree(nextId(), repo);
    writeFileSync(join(worktree.path, "src", "app.txt"), "one\nTWO\nthree\n");
    await sealWorktree(worktree, "edit");
    // Made after the seal, as `npm install` with a file: dependency would: not committed, only in the folder.
    symlinkSync(outside, join(worktree.path, "src", "dep"), "junction");
    await applyWorktree(worktree).catch(() => {});
    expect(intact(outside)).toBe(true);
  }, 60_000);

  test("deleteCopy takes a junction away as an entry, also one to a folder that is gone", async () => {
    const outside = precious();
    const folder = join(mkdtempSync(join(tmpdir(), "switchyard-wipe-")), "copy");
    mkdirSync(join(folder, "a", "b"), { recursive: true });
    symlinkSync(outside, join(folder, "a", "b", "j"), "junction");
    const gone = mkdtempSync(join(tmpdir(), "switchyard-gone-"));
    symlinkSync(gone, join(folder, "dangling"), "junction");
    rmSync(gone, { recursive: true });
    await deleteCopy(folder);
    expect(existsSync(folder)).toBe(false);
    expect(intact(outside)).toBe(true);
  });
});

describe("what a task's record may name", () => {
  test("a working copy the user registered is not removed, nor its branch", async () => {
    const theirs = join(mkdtempSync(join(tmpdir(), "switchyard-theirs-")), "feature");
    git(repo, "worktree", "add", "-q", "-b", "feature", theirs);
    writeFileSync(join(theirs, "draft.txt"), "uncommitted work");
    const { worktree } = await createWorktree(nextId(), repo);
    const own = worktree.path;
    // The record on disk was changed to name the user's copy and branch.
    worktree.path = theirs;
    worktree.branch = "feature";
    await discardWorktree(worktree);
    expect(read(join(theirs, "draft.txt"))).toBe("uncommitted work");
    expect(git(repo, "branch", "--list", "feature")).toContain("feature");
    await deleteCopy(own);
  }, 60_000);

  test("a branch that is not the copy's own is not deleted", async () => {
    git(repo, "branch", "keep-me");
    const { worktree } = await createWorktree(nextId(), repo);
    const own = worktree.branch;
    worktree.branch = "keep-me";
    await discardWorktree(worktree);
    expect(existsSync(worktree.path)).toBe(false);
    expect(git(repo, "branch", "--list", "keep-me")).toContain("keep-me");
    // The copy's own branch was not named, so it stays too; nothing is deleted on a guess.
    expect(git(repo, "branch", "--list", own)).toContain(own);
  }, 60_000);

  test("the copy's own branch is kept when it holds commits Switchyard did not record", async () => {
    const { worktree } = await createWorktree(nextId(), repo);
    writeFileSync(join(worktree.path, "by-hand.txt"), "x");
    git(worktree.path, "add", "-A");
    git(worktree.path, "commit", "-q", "-m", "made by someone in the copy");
    await discardWorktree(worktree);
    expect(existsSync(worktree.path)).toBe(false);
    expect(git(repo, "branch", "--list", worktree.branch)).toContain(worktree.branch);
  }, 60_000);

  test("a recorded start that is not a commit's name never reaches git", async () => {
    const { worktree } = await createWorktree(nextId(), repo);
    await sealWorktree(worktree, "nothing");
    worktree.base = "--output=C:/somewhere";
    await discardWorktree(worktree);
    expect(git(repo, "branch", "--list", worktree.branch)).toContain(worktree.branch);
  }, 60_000);
});

describe("an isolated copy's diff for a report", () => {
  test("names files that hold secrets without their text", async () => {
    const { worktree } = await createWorktree(nextId(), repo);
    writeFileSync(join(worktree.path, ".env"), "API_KEY=sk-live-abcdef0123456789\n");
    mkdirSync(join(worktree.path, "config"));
    writeFileSync(join(worktree.path, "config", "credentials.json"), '{"token":"ghp_secretsecretsecret"}\n');
    writeFileSync(join(worktree.path, "src", "app.txt"), "one\nTWO\nthree\n");
    await sealWorktree(worktree, "secrets");
    const full = await worktreeDiff(worktree);
    expect(full).toContain("sk-live-abcdef0123456789");
    const kept = await worktreeDiff(worktree, { withoutSecrets: true });
    expect(kept).toContain("+TWO");
    expect(kept).toContain("diff --git a/.env b/.env\n(not kept: the file holds secrets)");
    expect(kept).toContain("diff --git a/config/credentials.json b/config/credentials.json\n(not kept: the file holds secrets)");
    expect(kept).not.toContain("sk-live");
    expect(kept).not.toContain("ghp_secret");
    await discardWorktree(worktree);
  }, 60_000);
});
