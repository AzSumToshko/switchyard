import "./home";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCheck } from "../src/checks";
import { ensureHome, type AgentConfig, type Config } from "../src/config";
import { GitError, branchName, commit, inspect } from "../src/gitops";
import { Hub } from "../src/hub";
import { profileFor, saveProjects, type ProjectProfile } from "../src/projects";
import type { UsageSnapshot } from "../src/usage";

ensureHome();

const agent = (over: Partial<AgentConfig>): AgentConfig => ({
  enabled: true, label: "", description: "", kinds: [], never: [], options: {}, permissions: "allow", command: ["node"], ...over,
});

const config: Config = {
  port: 47999, default_agent: "claude", max_depth: 2, max_concurrent: 2, idle_minutes: 1, usage_refresh_seconds: 30, read_usage: false, turn_timeout_minutes: 0, stuck_minutes: 0,
  wait_for_reset: true, notify_outside: true, auto_update: true, auto_resume: false, utility_agent: "codex", notify_url: "", notify_token: "",
  budget: { enabled: true, protect: "claude", keep_kinds: ["review", "architecture"], effort: "medium" },
  remote: { enabled: false, port: 47998, screen: false, roots: [], device_days: 30 },
  agents: {
    claude: agent({ label: "Claude", kinds: ["backend", "review", "architecture"], never: ["image"] }),
    codex: agent({ label: "Codex", kinds: ["ui", "image"] }),
  },
};

const exhausted = (provider: string, resetsAt: number): UsageSnapshot => ({
  provider, status: "ok", fetchedAt: Date.now(), note: "", windows: [{ id: "session", label: "Session (5h)", used: 1, resetsAt }],
});
const hub = (limits: UsageSnapshot[] = [], over: Partial<Config> = {}) => new Hub({ ...config, ...over }, { command: "bun", args: [] }, () => limits);

const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
};
function newRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "switchyard-feat-"));
  git(repo, "init", "-q", "-b", "main");
  // Commits made by the code under test use the repository's identity, as they would for a user.
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@localhost");
  writeFileSync(join(repo, "a.txt"), "a\n");
  writeFileSync(join(repo, "b.txt"), "b\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "initial");
  return repo;
}

describe("budget mode", () => {
  test("work the protected agent would get goes elsewhere, with the reason stated", () => {
    const routed = hub().route({ kind: "backend", manager: "you" });
    expect(routed.agent).toBe("codex");
    expect(routed.reason).toContain("budget mode");
  });

  test("the kinds reserved for the protected agent still reach it", () => {
    expect(hub().route({ kind: "review", manager: "you" }).agent).toBe("claude");
  });

  test("naming the protected agent yourself is always honoured", () => {
    expect(hub().route({ agent: "claude", kind: "backend", manager: "you" }).agent).toBe("claude");
  });

  test("turned off, routing is unchanged", () => {
    expect(hub([], { budget: { ...config.budget, enabled: false } }).route({ kind: "backend", manager: "you" }).agent).toBe("claude");
  });
});

describe("waiting for a limit to reset", () => {
  test("a task for an agent with no quota left is scheduled for just after the reset, and can be cancelled", async () => {
    const reset = Date.now() + 3_600_000;
    const h = hub([exhausted("codex", reset)]);
    const task = h.create({ prompt: "draw a logo", kind: "image", cwd: process.cwd(), manager: "you" });
    expect(task.status).toBe("scheduled");
    expect(task.runAt).toBeGreaterThan(reset);
    expect(task.scheduledReason).toContain("Codex");
    // Waiters are answered at once instead of hanging for an hour.
    expect((await h.wait(task.id, 5000)).status).toBe("scheduled");
    expect((await h.cancel(task.id)).status).toBe("cancelled");
  });

  test("with waiting turned off the task starts as usual", async () => {
    const h = hub([exhausted("codex", Date.now() + 3_600_000)], { wait_for_reset: false });
    const task = h.create({ prompt: "draw a logo", kind: "image", cwd: process.cwd(), manager: "you" });
    expect(task.status).not.toBe("scheduled");
    await h.cancel(task.id);
    h.shutdown();
  });

  test("a start time in the future schedules the task", async () => {
    const h = hub();
    const task = h.create({ prompt: "later", agent: "codex", cwd: process.cwd(), manager: "you", runAt: Date.now() + 600_000 });
    expect(task.status).toBe("scheduled");
    await h.cancel(task.id);
  });
});

describe("running a task again", () => {
  test("a rerun the app did not ask for asks before it acts, whatever the first run was given", async () => {
    // Codex has no quota left, so nothing here starts a program.
    const h = hub([exhausted("codex", Date.now() + 3_600_000)]);
    const first = h.create({ prompt: "draw a logo", agent: "codex", cwd: process.cwd(), manager: "you", permissions: "allow", options: { mode: "full-auto", model: "x" } });
    const asking = h.rerun(first.id, { ask: true });
    expect(asking.permissions).toBe("ask");
    expect(asking.options?.mode).toBeUndefined();
    expect(asking.options?.model).toBe("x");
    // The app's own rerun keeps what the user chose for the first run.
    const same = h.rerun(first.id);
    expect(same.permissions).toBe("allow");
    expect(same.options?.mode).toBe("full-auto");
    for (const task of [first, asking, same]) await h.cancel(task.id);
  });
});

describe("project profiles", () => {
  const profile = (path: string, over: Partial<ProjectProfile> = {}): ProjectProfile => ({ path, name: "", notes: "", check: "", agent: "", isolate: false, preview: "", ...over });

  test("a folder belongs to the deepest profile that contains it", () => {
    const profiles = [profile("C:\\work\\shop", { name: "shop" }), profile("C:\\work\\shop\\admin", { name: "admin" }), profile("C:\\work\\shopping", { name: "other" })];
    expect(profileFor("C:\\work\\shop\\admin\\src", profiles)?.name).toBe("admin");
    expect(profileFor("C:\\WORK\\Shop\\web", profiles)?.name).toBe("shop");
    expect(profileFor("C:\\work\\shopping", profiles)?.name).toBe("other");
    expect(profileFor("C:\\elsewhere", profiles)).toBeUndefined();
  });

  test("saving rejects a missing folder and a folder listed twice", () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-proj-"));
    expect(saveProjects([{ path: dir, notes: "x" }])[0]!.name).toBe(dir.split(/[\\/]/).pop()!);
    expect(() => saveProjects([{ path: dir }, { path: dir }])).toThrow(/twice/);
    expect(() => saveProjects([{ path: join(dir, "nope") }])).toThrow(/does not exist/);
    saveProjects([]);
  });

  test("a project's default agent is used when the caller names none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-proj-"));
    const h = hub([], { budget: { ...config.budget, enabled: false } });
    h.setProjects([{ path: dir, name: "Demo", agent: "codex" }]);
    const task = h.create({ prompt: "anything", kind: "backend", cwd: dir, manager: "you", runAt: Date.now() + 600_000 });
    expect(task.agent).toBe("codex");
    expect(task.routeReason).toContain("Demo");
    await h.cancel(task.id);
    h.setProjects([]);
  });
});

describe("check command", () => {
  test("exit code 0 passes and the output is kept", async () => {
    const result = await runCheck("echo all good", process.cwd());
    expect(result.status).toBe("passed");
    expect(result.output).toContain("all good");
  });

  test("a non-zero exit fails, and a command that does not exist fails too", async () => {
    expect((await runCheck("exit 3", process.cwd())).exitCode).toBe(3);
    expect((await runCheck("definitely-not-a-command-xyz", process.cwd())).status).toBe("failed");
  });

  test("a command that runs too long is stopped and reported as failed", async () => {
    const result = await runCheck("ping -n 30 127.0.0.1", process.cwd(), 1500);
    expect(result.status).toBe("failed");
    expect(result.output).toContain("stopped after");
  }, 20_000);
});

describe("committing a task's work", () => {
  test("only the task's files are committed; other edits stay uncommitted", async () => {
    const repo = newRepo();
    writeFileSync(join(repo, "a.txt"), "a changed by the task\n");
    writeFileSync(join(repo, "b.txt"), "b changed by the user\n");
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "new.txt"), "new from the task\n");

    const info = await inspect(repo, [join(repo, "a.txt"), join(repo, "src", "new.txt")]);
    expect(info.files.sort()).toEqual(["a.txt", "src/new.txt"]);
    expect(info.remote).toBeNull();

    const result = await commit(repo, [join(repo, "a.txt"), join(repo, "src", "new.txt")], { message: "Change a and add new" });
    expect(result.branch).toBe("main");
    expect(git(repo, "show", "--name-only", "--format=", "HEAD").split("\n").sort()).toEqual(["a.txt", "src/new.txt"]);
    expect(git(repo, "status", "--porcelain")).toBe("M b.txt");
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toContain("user");
  });

  test("a new branch can be created for the commit", async () => {
    const repo = newRepo();
    writeFileSync(join(repo, "a.txt"), "changed\n");
    const result = await commit(repo, ["a.txt"], { message: "Change a", newBranch: branchName("Fix the Login form!") });
    expect(result.branch).toBe("switchyard/fix-the-login-form");
    expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("switchyard/fix-the-login-form");
  });

  test("refuses when there is nothing to commit, no remote to push to, or a bad branch name", async () => {
    const repo = newRepo();
    await expect(commit(repo, ["a.txt"], { message: "Nothing" })).rejects.toThrow(/nothing to commit/);
    writeFileSync(join(repo, "a.txt"), "changed\n");
    await expect(commit(repo, ["a.txt"], { message: "Push", push: true })).rejects.toThrow(/no remote/);
    await expect(commit(repo, ["a.txt"], { message: "Bad", newBranch: "--force" })).rejects.toThrow(GitError);
    await expect(commit(repo, ["a.txt"], { message: "  " })).rejects.toThrow(/empty/);
    expect(git(repo, "log", "--oneline").split("\n")).toHaveLength(1);
  });

  test("pushing reaches the remote", async () => {
    const repo = newRepo();
    const remote = mkdtempSync(join(tmpdir(), "switchyard-remote-"));
    git(remote, "init", "-q", "--bare");
    git(repo, "remote", "add", "origin", remote);
    writeFileSync(join(repo, "a.txt"), "changed\n");
    const result = await commit(repo, ["a.txt"], { message: "Change a", newBranch: "switchyard/push-test", push: true });
    expect(result.pushed).toBe(true);
    expect(git(remote, "branch", "--list")).toContain("switchyard/push-test");
  });
});
