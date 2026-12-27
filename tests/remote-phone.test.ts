// What a phone's access holds to: its cookie lives as long as the phone is used, two phones asking
// for the screen at once get the same picture, and a commit from the phone never lands on the
// main branch nor moves the branch the computer has checked out.
import "./home";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ensureHome, type AgentConfig, type Config } from "../src/config";
import { commit, inspect } from "../src/gitops";
import { Hub } from "../src/hub";
import { Remote } from "../src/remote";

setDefaultTimeout(120_000);
ensureHome();
const agent = (over: Partial<AgentConfig>): AgentConfig => ({ enabled: true, label: "", description: "", kinds: [], never: [], options: {}, permissions: "ask", command: [process.execPath, join(import.meta.dir, "fake-agent.ts")], ...over });
const config: Config = {
  port: 47984, default_agent: "alpha", max_depth: 2, max_concurrent: 4, idle_minutes: 1, usage_refresh_seconds: 30, read_usage: false, turn_timeout_minutes: 0, stuck_minutes: 0,
  wait_for_reset: true, notify_outside: true, auto_update: true, auto_resume: false, utility_agent: "alpha", notify_url: "", notify_token: "",
  budget: { enabled: false, protect: "alpha", keep_kinds: [], effort: "" },
  remote: { enabled: false, port: 47983, screen: true, roots: [], device_days: 30 },
  agents: { alpha: agent({ label: "Alpha" }) },
};
const hub = new Hub(config, { command: "bun", args: [] });
afterAll(() => hub.shutdown());
const none = { live: () => [], usage: () => [], alerts: () => [], digest: async () => ({ date: "", projects: [], totals: { sessions: 0, tasks: 0, commits: 0, tokens: 0 } }) } as any;

describe("a phone's cookie", () => {
  test("is given again with a fresh lifetime once it is a day old, and not on every request", async () => {
    process.env.SWITCHYARD_TAILNET_ADDRESS = "127.0.0.1";
    const port = 47982;
    const phone = new Remote(hub, none);
    try {
      phone.apply({ ...config, remote: { ...config.remote, enabled: true, port } });
      const base = phone.status.url!;
      const paired = await fetch(`${base}/api/pair`, { method: "POST", body: JSON.stringify({ code: phone.pair().code }) });
      const cookie = paired.headers.get("set-cookie")!.split(";")[0]!;
      const { key } = (await paired.json()) as { key: string };
      const headers = { cookie, "x-switchyard-key": key };
      expect(paired.headers.get("set-cookie")).toContain(`Max-Age=${30 * 86400}`);
      // Fresh: nothing to renew.
      expect((await fetch(`${base}/api/state`, { headers })).headers.get("set-cookie")).toBeNull();
      // Two days later the same token comes back with the whole lifetime counted from now.
      // The newest pairing is this one; others may be on file from earlier tests in the same run.
      const session = (phone as any).sessions.at(-1);
      session.cookieAt = Date.now() - 2 * 86_400_000;
      const renewed = await fetch(`${base}/api/state`, { headers });
      expect(renewed.status).toBe(200);
      expect(renewed.headers.get("set-cookie")).toBe(`${cookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${30 * 86400}`);
      expect(Date.now() - session.cookieAt).toBeLessThan(60_000);
      expect((await fetch(`${base}/api/state`, { headers })).headers.get("set-cookie")).toBeNull();
      // The page itself renews it too; a stranger gets nothing.
      session.cookieAt = Date.now() - 2 * 86_400_000;
      expect((await fetch(`${base}/`, { headers: { cookie } })).headers.get("set-cookie")).toContain("Max-Age=");
      expect((await fetch(`${base}/api/state`, { headers: { cookie: "switchyard_session=made-up" } })).headers.get("set-cookie")).toBeNull();
    } finally {
      phone.unpair();
      phone.stop();
      delete process.env.SWITCHYARD_TAILNET_ADDRESS;
    }
  });
});

describe("the screen from the phone", () => {
  test("two requests at once get the same picture, taken once", async () => {
    const phone = new Remote(hub, none);
    phone.configure({ ...config });
    let taken = 0;
    (phone as any).capture = async (out: string) => {
      taken++;
      await Bun.sleep(50);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, "jpeg");
      return true;
    };
    const ask = () => phone.api(new URL("http://phone/api/screen"), false, {}) as Promise<Response>;
    const [a, b] = await Promise.all([ask(), ask()]);
    expect([a.status, b.status, taken]).toEqual([200, 200, 1]);
    expect([await a.text(), await b.text()]).toEqual(["jpeg", "jpeg"]);
    // A failed picture is said to both, and the next request tries again.
    (phone as any).capture = async () => { taken++; await Bun.sleep(20); return false; };
    const failed = await Promise.allSettled([ask(), ask()]);
    expect(failed.map((one) => one.status)).toEqual(["rejected", "rejected"]);
    expect(taken).toBe(2);
  });
});

describe("a commit from the phone", () => {
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const repo = (branch = "main") => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-phone-commit-"));
    git(dir, "init", "-q", "-b", branch);
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "user.email", "test@localhost");
    git(dir, "config", "core.autocrlf", "false");
    writeFileSync(join(dir, "a.txt"), "one\n");
    writeFileSync(join(dir, "gone.txt"), "bye\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "init");
    return dir;
  };

  test("is refused on the main branch without a new one, and names it", async () => {
    const dir = repo("main");
    writeFileSync(join(dir, "a.txt"), "two\n");
    expect((await inspect(dir, ["a.txt"])).onDefault).toBe(true);
    await expect(commit(dir, ["a.txt"], { message: "Change", fromPhone: true })).rejects.toThrow(/not committed onto main/);
    // With a remote whose main branch has another name, that one counts as main too.
    const bare = mkdtempSync(join(tmpdir(), "switchyard-phone-remote-"));
    git(bare, "init", "-q", "--bare");
    git(dir, "remote", "add", "origin", bare);
    git(dir, "switch", "-q", "-c", "trunk");
    git(dir, "push", "-q", "origin", "trunk");
    git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    await expect(commit(dir, ["a.txt"], { message: "Change", fromPhone: true, push: true })).rejects.toThrow(/not committed onto trunk/);
    expect(git(dir, "log", "--oneline").split("\n")).toHaveLength(1);
    expect(git(bare, "log", "--oneline", "trunk").split("\n")).toHaveLength(1);
    // A new branch is pushed on its own; the remote's main branch is untouched.
    expect(await commit(dir, ["a.txt"], { message: "Pushed aside", newBranch: "switchyard/aside", fromPhone: true, push: true })).toMatchObject({ branch: "switchyard/aside", pushed: true, stayedOn: "trunk" });
    expect(git(bare, "log", "-1", "--format=%s", "switchyard/aside")).toBe("Pushed aside");
    expect(git(bare, "log", "--oneline", "trunk").split("\n")).toHaveLength(1);
    git(dir, "switch", "-q", "main");
    // The desktop keeps its own way: at the computer, main is the user's choice.
    expect((await commit(dir, ["a.txt"], { message: "At the desk" })).branch).toBe("main");
  });

  test("goes on a new branch made beside the checked-out one, which stays as it was", async () => {
    const dir = repo("master");
    writeFileSync(join(dir, "a.txt"), "two\n");
    writeFileSync(join(dir, "other.txt"), "not the task's\n");
    Bun.spawnSync(["git", "rm", "-q", "gone.txt"], { cwd: dir });
    const head = git(dir, "rev-parse", "HEAD");
    const done = await commit(dir, ["a.txt", "gone.txt"], { message: "From the phone\n\nWith a body.", newBranch: "switchyard/from-phone", fromPhone: true });
    expect(done).toMatchObject({ branch: "switchyard/from-phone", stayedOn: "master", pushed: false });
    // The computer: same branch, same commit, same files on disk, the task's changes still there.
    expect([git(dir, "rev-parse", "--abbrev-ref", "HEAD"), git(dir, "rev-parse", "HEAD")]).toEqual(["master", head]);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("two\n");
    expect(existsSync(join(dir, "gone.txt"))).toBe(false);
    // The new branch: exactly the task's files on top of HEAD.
    expect(git(dir, "show", "switchyard/from-phone:a.txt")).toBe("two");
    expect(git(dir, "ls-tree", "--name-only", "switchyard/from-phone").split("\n")).toEqual(["a.txt"]);
    expect(git(dir, "log", "-1", "--format=%P%n%B", "switchyard/from-phone")).toBe(`${head}\nFrom the phone\n\nWith a body.`);
    // A name that is taken already, or not a branch name, is refused.
    await expect(commit(dir, ["a.txt"], { message: "Again", newBranch: "switchyard/from-phone", fromPhone: true })).rejects.toThrow(/exists already/);
    await expect(commit(dir, ["a.txt"], { message: "Again", newBranch: "bad..name", fromPhone: true })).rejects.toThrow(/not valid/);
  });

  test("may go on a branch of the user's own that is checked out", async () => {
    const dir = repo("main");
    git(dir, "switch", "-q", "-c", "feature");
    writeFileSync(join(dir, "a.txt"), "two\n");
    expect((await inspect(dir, ["a.txt"])).onDefault).toBe(false);
    expect(await commit(dir, ["a.txt"], { message: "On the feature", fromPhone: true })).toMatchObject({ branch: "feature" });
    expect(git(dir, "log", "-1", "--format=%s")).toBe("On the feature");
  });

  test("the desktop's dialog does not wait on the remote; the phone's asks it", async () => {
    const bare = mkdtempSync(join(tmpdir(), "switchyard-phone-head-"));
    git(bare, "init", "-q", "--bare", "-b", "production-line");
    const dir = repo("production-line");
    git(dir, "remote", "add", "origin", bare);
    git(dir, "push", "-q", "origin", "production-line");
    writeFileSync(join(dir, "a.txt"), "two\n");
    const task = { id: "commit-info-1", title: "Change a", status: "done", agent: "alpha", cwd: dir, filesChanged: [join(dir, "a.txt")], createdAt: Date.now(), log: [] } as any;
    (hub as any).tasks.set(task.id, task);
    try {
      // Only the remote names production-line as its main branch: the desktop does not ask it, the phone does.
      expect((await hub.commitInfo(task.id)).onDefault).toBe(false);
      expect((await hub.commitInfo(task.id, { askRemote: true })).onDefault).toBe(true);
      const asked: object[] = [];
      const phone = new Remote({ list: () => [], get: () => undefined, getProjects: () => [], getConfig: () => config, agents: () => [], commitInfo: async (_id: string, options: object) => { asked.push(options); return {}; } } as any, none);
      await phone.api(new URL(`http://phone/api/tasks/${task.id}/commit`), false, {});
      expect(asked).toEqual([{ askRemote: true }]);
    } finally {
      (hub as any).tasks.delete(task.id);
    }
  });

  test("is sent by the phone's route as a phone's", async () => {
    const asked: object[] = [];
    const task = { id: "t1", status: "done", filesChanged: [] } as any;
    const phone = new Remote({ list: () => [task], get: () => task, getProjects: () => [], getConfig: () => config, agents: () => [], commitTask: async (_id: string, request: object) => { asked.push(request); return { committed: { sha: "1", branch: "b", pushed: false } }; } } as any, none);
    await phone.api(new URL("http://phone/api/tasks/t1/commit"), true, { message: "x", newBranch: "b" });
    expect(asked).toEqual([expect.objectContaining({ fromPhone: true, newBranch: "b" })]);
  });
});
