// Whole task flows against a fake agent (tests/fake-agent.ts): the same code paths a real
// agent takes, from the protocol handshake to isolated copies, review loops and plans.
import "./home";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHome, type AgentConfig, type Config } from "../src/config";
import { Hub } from "../src/hub";
import { Plans, type Plan } from "../src/plans";
import { Remote } from "../src/remote";
import type { Task } from "../src/types";

const FAKE = [process.execPath, join(import.meta.dir, "fake-agent.ts")];
process.env.FAKE_AGENT_STATE = mkdtempSync(join(tmpdir(), "switchyard-fake-"));

const agent = (over: Partial<AgentConfig>): AgentConfig => ({ enabled: true, label: "", description: "", kinds: [], never: [], options: {}, permissions: "allow", command: FAKE, ...over });
const config: Config = {
  port: 47997, default_agent: "alpha", max_depth: 2, max_concurrent: 4, idle_minutes: 1, usage_refresh_seconds: 30, read_usage: false, turn_timeout_minutes: 0, stuck_minutes: 0,
  wait_for_reset: true, notify_outside: true, auto_update: true, auto_resume: false, utility_agent: "alpha", notify_url: "", notify_token: "",
  budget: { enabled: false, protect: "alpha", keep_kinds: [], effort: "" },
  remote: { enabled: false, port: 47996, screen: false, roots: [], device_days: 30 },
  agents: {
    alpha: agent({ label: "Alpha", kinds: ["backend", "review"] }),
    beta: agent({ label: "Beta", kinds: ["ui"] }),
    careful: agent({ label: "Careful", permissions: "ask" }),
  },
};

setDefaultTimeout(300_000);
ensureHome();
const hub = new Hub(config, { command: "bun", args: [] });
const plans = new Plans(hub);
afterAll(() => hub.shutdown());

const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
};
function newRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "switchyard-e2e-"));
  git(repo, "init", "-q", "-b", "main");
  // Commits made by the code under test use the repository's identity, as they would for a user.
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@localhost");
  writeFileSync(join(repo, "README.md"), "# demo\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}
const read = (...parts: string[]) => readFileSync(join(...parts), "utf8").replace(/\r\n/g, "\n");
const worktrees = (repo: string) => git(repo, "worktree", "list").split("\n").length - 1;

async function until<T>(what: string, probe: () => T | undefined | false, ms = 90_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}
const finished = (task: Task) => until(`task ${task.title} to finish (now ${task.status})`, () => ["done", "failed", "cancelled", "interrupted"].includes(task.status) && task);
const planState = (plan: Plan, ...states: Plan["state"][]) => until(`plan to be ${states.join("/")} (now ${plan.state}: ${plan.steps.map((s) => `${s.state} ${s.note ?? ""}`).join(", ")})`, () => states.includes(plan.state) && plan, 180_000);

describe("tasks", () => {
  test("a task runs, reports its answer and the files it edited", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-e2e-"));
    const task = await finished(hub.create({ prompt: "FAKE write notes/a.txt hello\nFAKE say All done here.", cwd: dir, manager: "you" }));
    expect(task).toMatchObject({ status: "done", agent: "alpha", output: "All done here.", toolCalls: 1, turns: 1 });
    expect(read(dir, "notes", "a.txt")).toBe("hello\n");
    expect(task.changes).toHaveLength(1);
    expect(task.changes[0]).toMatchObject({ oldText: null, newText: "hello\n" });
    expect(task.sessionId).toStartWith("fake-");
  });

  test("a follow-up continues the same session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-e2e-"));
    const task = await finished(hub.create({ prompt: "FAKE say first", cwd: dir, manager: "you" }));
    const session = task.sessionId;
    hub.send(task.id, "FAKE say second");
    await until("the follow-up", () => task.turns === 2 && task.status === "done");
    expect(task.output).toBe("second");
    expect(task.sessionId).toBe(session);
  });

  test("an agent that dies fails the task with the reason", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-e2e-"));
    const task = await finished(hub.create({ prompt: "FAKE crash", cwd: dir, manager: "you" }));
    expect(task.status).toBe("failed");
    expect(task.error).toContain("crashing as told");
  });

  test("a running task can be cancelled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-e2e-"));
    const task = hub.create({ prompt: "FAKE sleep 30000", cwd: dir, manager: "you" });
    await until("it to run", () => task.status === "running" && task.sessionId);
    await hub.cancel(task.id);
    expect((await finished(task)).status).toBe("cancelled");
  });

  test("a helper job gives the agent's answer, and one that is stopped ends at once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-e2e-"));
    expect(await hub.oneShot("alpha", dir, "FAKE say Fix the cart total")).toBe("Fix the cart total");
    // Stopped while the agent is at work: the call fails there and then, not when the agent would have finished.
    const stop = new AbortController();
    const began = Date.now();
    const asked = hub.oneShot("alpha", dir, "FAKE sleep 60000\nFAKE say Too late", { signal: stop.signal }).then((answer) => `answered: ${answer}`, (err: Error) => err.message);
    setTimeout(() => stop.abort(), 2500);
    expect(await asked).toMatch(/^Stopped/);
    expect(Date.now() - began).toBeLessThan(30_000);
    // One that was stopped before it was asked never starts an agent.
    await expect(hub.oneShot("alpha", dir, "FAKE say Never", { signal: stop.signal })).rejects.toThrow(/^Stopped/);
  });

  test("an agent set to ask waits for the answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-e2e-"));
    const task = hub.create({ prompt: "FAKE ask Delete the cache", cwd: dir, manager: "you", agent: "careful" });
    await until("the question", () => task.status === "needs_approval");
    expect(task.pendingPermission?.title).toBe("Delete the cache");
    hub.resolvePermission(task.id, "no");
    expect((await finished(task)).output).toBe("refused");
  });

  test("isolated work stays out of the project until applied", async () => {
    const repo = newRepo();
    const task = await finished(hub.create({ prompt: "FAKE write src/new.txt isolated", cwd: repo, manager: "you", isolate: true }));
    expect(task.worktree).toMatchObject({ state: "active", filesChanged: 1, files: ["src/new.txt"] });
    expect(existsSync(join(repo, "src", "new.txt"))).toBe(false);
    expect(await hub.diff(task.id)).toContain("+isolated");
    await hub.apply(task.id);
    expect(read(repo, "src", "new.txt")).toBe("isolated\n");
    expect(task.worktree!.state).toBe("applied");
    expect(worktrees(repo)).toBe(0);
    expect(git(repo, "branch", "--list", "switchyard/*")).toBe("");
  });
});

describe("the build, review and fix loop", () => {
  test("findings go back to the builder until the reviewer is satisfied", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-e2e-"));
    const task = hub.create({ prompt: "FAKE write NEEDS_FIX x\nFAKE say built", cwd: dir, manager: "you", pipeline: { reviewer: "beta", maxRounds: 2 } });
    await until("the loop to end", () => task.pipeline && !["building", "reviewing", "fixing"].includes(task.pipeline.state));
    expect(task.pipeline).toMatchObject({ state: "ready", round: 1 });
    expect(existsSync(join(dir, "NEEDS_FIX"))).toBe(false);
    const review = hub.get(task.pipeline!.reviewId!)!;
    expect(review).toMatchObject({ agent: "beta", reviewOf: task.id, turns: 2 });
    expect(review.output).toStartWith("VERDICT: READY");
  });

  test("a failing check goes back to the builder, and the first result is remembered", async () => {
    const repo = newRepo();
    hub.setProjects([{ name: "checked", path: repo, notes: "", check: "node -e \"process.exit(require('fs').existsSync('fixed.txt')?0:1)\"", preview: "", agent: "", isolate: false }]);
    const task = hub.create({ prompt: "FAKE say built", cwd: repo, manager: "you", pipeline: { reviewer: "beta", maxRounds: 2 } });
    await until("the loop to end", () => task.pipeline && !["building", "reviewing", "fixing"].includes(task.pipeline.state));
    expect(task.pipeline).toMatchObject({ state: "ready", round: 1 });
    expect(task.firstCheck).toBe("failed");
    expect(task.check?.status).toBe("passed");
    hub.setProjects([]);
  });

  test("a conversation is reviewed turn by turn, and a turn that changed nothing is not", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-e2e-"));
    const running = () => task.pipeline !== undefined && ["building", "reviewing", "fixing"].includes(task.pipeline.state);
    // A question: answered, nothing changed, so no reviewer is started.
    const task = hub.create({ prompt: "FAKE say an answer", cwd: dir, manager: "you", pipeline: { reviewer: "beta", maxRounds: 2, everyTurn: true } });
    await until("the first turn to end", () => task.status === "done" && !running());
    expect(task.pipeline).toMatchObject({ state: "ready", round: 0, everyTurn: true });
    expect(task.pipeline!.reviewId).toBeUndefined();
    // The next message changes a file: the loop begins again and this turn is reviewed.
    hub.send(task.id, "FAKE write NEEDS_FIX x\nFAKE say built");
    expect(task.pipeline).toMatchObject({ state: "building", round: 0, edits: 0 });
    await until("the second turn's loop to end", () => task.turns >= 2 && task.status === "done" && !running());
    expect(task.pipeline).toMatchObject({ state: "ready", round: 1 });
    expect(hub.get(task.pipeline!.reviewId!)).toMatchObject({ agent: "beta", reviewOf: task.id });
    // The findings went to the agent as a message of the loop's own, and the log says so: only the
    // two messages the user wrote are the user's.
    expect(task.log.filter((entry) => entry.type === "user").map((entry) => entry.from)).toEqual([undefined, undefined, "review"]);
    // And a question after that is again left alone, with the reviewer kept for later.
    const reviewId = task.pipeline!.reviewId;
    const turns = task.turns;
    hub.send(task.id, "FAKE say another answer");
    await until("the last turn to end", () => task.turns > turns && task.status === "done" && !running());
    expect(task.pipeline).toMatchObject({ state: "ready", round: 0, reviewId });
    // A file edited before counts when it is edited again: that turn is reviewed too.
    const before = task.turns;
    hub.send(task.id, "FAKE write NEEDS_FIX y\nFAKE say built again");
    await until("the loop of the turn that edited the same file to end", () => task.turns > before && task.status === "done" && !running());
    expect(task.pipeline).toMatchObject({ state: "ready", round: 1, reviewId });
  });
});

describe("plans", () => {
  const step = (title: string, prompt: string, dependsOn: string[] = []) => ({ title, prompt, kind: "", agent: "auto", dependsOn });

  test("independent steps run together, a dependent step builds on them, and applying brings it all to the project", async () => {
    const repo = newRepo();
    const plan = await plans.start({ goal: "three files", cwd: repo, steps: [
      step("A", "FAKE sleep 300\nFAKE write a.txt from-a"),
      step("B", "FAKE sleep 300\nFAKE write b.txt from-b"),
      step("C", "FAKE write c.txt after", ["s1", "s2"]),
    ] });
    await until("both independent steps to run at once", () => plan.steps[0]!.state === "running" && plan.steps[1]!.state === "running");
    expect(plan.steps[2]!.state).toBe("waiting");
    await planState(plan, "ready");
    // The dependent step started from a copy that already held the first two steps' work.
    const third = hub.get(plan.steps[2]!.taskId!)!;
    expect(third.worktree!.files).toEqual(["c.txt"]);
    expect(existsSync(join(repo, "a.txt"))).toBe(false);
    await plans.apply(plan.id);
    expect(plan.state).toBe("applied");
    expect([read(repo, "a.txt"), read(repo, "b.txt"), read(repo, "c.txt")]).toEqual(["from-a\n", "from-b\n", "after\n"]);
    expect(worktrees(repo)).toBe(0);
    expect(git(repo, "branch", "--list", "switchyard/*")).toBe("");
  });

  test("a failed step blocks the plan, and retrying it lets the plan finish", async () => {
    const repo = newRepo();
    const plan = await plans.start({ goal: "retry", cwd: repo, steps: [step("Flaky", "FAKE crash-once flaky\nFAKE write flaky.txt ok"), step("After", "FAKE write after.txt ok", ["s1"])] });
    await planState(plan, "blocked");
    expect(plan.steps.map((s) => s.state)).toEqual(["failed", "waiting"]);
    expect(plan.steps[0]!.note).toContain("crashing once");
    await plans.retry(plan.id, "s1");
    await planState(plan, "ready");
    await plans.apply(plan.id);
    expect(existsSync(join(repo, "flaky.txt")) && existsSync(join(repo, "after.txt"))).toBe(true);
    expect(worktrees(repo)).toBe(0);
  });

  test("two steps that edit the same file: the second does not merge, and its retry builds on the first", async () => {
    const repo = newRepo();
    const plan = await plans.start({ goal: "conflict", cwd: repo, steps: [step("One", "FAKE write README.md one"), step("Two", "FAKE sleep 400\nFAKE write README.md two")] });
    await planState(plan, "blocked");
    expect(plan.steps.map((s) => s.state)).toEqual(["done", "conflict"]);
    await plans.retry(plan.id, "s2");
    await planState(plan, "ready");
    await plans.apply(plan.id);
    expect(read(repo, "README.md")).toBe("two\n");
    expect(worktrees(repo)).toBe(0);
  });

  test("stopping cancels running steps, and discarding leaves nothing behind", async () => {
    const repo = newRepo();
    const plan = await plans.start({ goal: "stop", cwd: repo, steps: [step("Slow", "FAKE sleep 30000")] });
    await until("the step to run", () => hub.get(plan.steps[0]!.taskId!)?.status === "running");
    await plans.stop(plan.id);
    expect(plan.state).toBe("stopped");
    await finished(hub.get(plan.steps[0]!.taskId!)!);
    await plans.discard(plan.id);
    expect(plan.state).toBe("discarded");
    expect(worktrees(repo)).toBe(0);
    expect(git(repo, "branch", "--list", "switchyard/*")).toBe("");
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  test("applying a plan with a failed step brings in what merged and removes every copy", async () => {
    const repo = newRepo();
    const plan = await plans.start({ goal: "partial", cwd: repo, steps: [step("Good", "FAKE write good.txt ok"), step("Bad", "FAKE write bad.txt no\nFAKE crash")] });
    await planState(plan, "blocked");
    await plans.apply(plan.id);
    expect(plan.state).toBe("applied");
    expect(existsSync(join(repo, "good.txt"))).toBe(true);
    expect(existsSync(join(repo, "bad.txt"))).toBe(false);
    expect(worktrees(repo)).toBe(0);
    expect(git(repo, "branch", "--list", "switchyard/*")).toBe("");
  });

  test("discarding a plan while steps are still starting leaves no copies or branches", async () => {
    const repo = newRepo();
    const plan = await plans.start({ goal: "early discard", cwd: repo, steps: [step("A", "FAKE sleep 30000"), step("B", "FAKE sleep 30000"), step("C", "FAKE sleep 30000")] });
    await plans.discard(plan.id);
    expect(plan.state).toBe("discarded");
    expect(worktrees(repo)).toBe(0);
    expect(git(repo, "branch", "--list", "switchyard/*")).toBe("");
  });

  test("a plan started in a sub-folder runs its steps in that sub-folder", async () => {
    const repo = newRepo();
    mkdirSync(join(repo, "web"));
    writeFileSync(join(repo, "web", "index.html"), "<p>hi</p>\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "web");
    const plan = await plans.start({ goal: "sub", cwd: join(repo, "web"), steps: [step("A", "FAKE write here.txt x")] });
    await planState(plan, "ready");
    await plans.apply(plan.id);
    expect(existsSync(join(repo, "web", "here.txt"))).toBe(true);
    expect(existsSync(join(repo, "here.txt"))).toBe(false);
  });

  test("a task stopped while its agent is starting never gets the work", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-e2e-"));
    const task = hub.create({ prompt: "FAKE write started.txt x", cwd: dir, manager: "you" });
    await hub.cancel(task.id);
    expect((await finished(task)).status).toBe("cancelled");
    await Bun.sleep(300);
    expect(existsSync(join(dir, "started.txt"))).toBe(false);
  });

  test("a plan started without the app's proof asks before each step acts, and so does a retried step", async () => {
    const repo = newRepo();
    // What the daemon starts for a caller other than the app (POST /plans). Every agent here but
    // "careful" approves by itself, so without the plan's own "ask" the steps would not wait.
    const plan = await plans.start({ goal: "outside", cwd: repo, permissions: "ask", steps: [step("Asks", "FAKE ask risky\nFAKE crash-once outside-plan\nFAKE write asked.txt ok")] });
    expect(plan.permissions).toBe("ask");
    const waiting = async () => {
      const task = await until("the step to wait for approval", () => {
        const one = plan.steps[0]!.taskId ? hub.get(plan.steps[0]!.taskId) : undefined;
        return one?.status === "needs_approval" && one.pendingPermission && one;
      });
      expect(task.permissions).toBe("ask");
      expect(task.log.some((entry) => entry.type === "info" && entry.text.includes("auto-approved"))).toBe(false);
      const asked = task.pendingPermission!;
      hub.resolvePermission(task.id, asked.options.find((one) => one.kind === "allow_once")!.optionId, asked.id);
    };
    await waiting();
    await planState(plan, "blocked");
    await plans.retry(plan.id, "s1");
    await waiting();
    await planState(plan, "ready");
    await plans.discard(plan.id);
  });

  test("a plan needs a repository with a commit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-e2e-"));
    await expect(plans.start({ goal: "x", cwd: dir, steps: [step("A", "FAKE say hi")] })).rejects.toThrow(/git repository/);
  });
});

describe("usage limits", () => {
  test("a task the limit stopped is marked, and resuming it continues the same session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-e2e-"));
    const task = await finished(hub.create({ prompt: "FAKE limit-once a\nFAKE write later.txt x", cwd: dir, manager: "you" }));
    expect(task).toMatchObject({ status: "done", limitHit: true });
    expect(existsSync(join(dir, "later.txt"))).toBe(false);
    const session = task.sessionId;
    hub.resume(task.id);
    await until("the resumed turn", () => task.turns === 2 && task.status === "done");
    expect(task.limitHit).toBeUndefined();
    expect(task.sessionId).toBe(session);
    expect(task.log.some((entry) => entry.type === "user" && entry.text.startsWith("Continue where you left off"))).toBe(true);
  });

  test("with the limit still used up, resuming waits for the reset; and it happens by itself when that is switched on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-e2e-"));
    const reset = Date.now() + 3_600_000;
    const limited = new Hub({ ...config, auto_resume: true }, { command: "bun", args: [] }, () => [{ provider: "alpha", status: "ok", fetchedAt: Date.now(), note: "", windows: [{ id: "session", label: "Session (5h)", used: 1, resetsAt: reset }] }]);
    // The hub would hold a new task for an agent with no quota, so this one starts on another agent's quota and is then resumed.
    const task = limited.create({ prompt: "FAKE limit-once b\nFAKE say never", cwd: dir, manager: "you", agent: "alpha" });
    await until("it to be held for the limit", () => task.status === "scheduled");
    limited.startNow(task.id);
    await until("the automatic resume to be scheduled", () => task.limitHit === true && task.status === "scheduled" && Boolean(task.resumePrompt));
    expect(task.runAt).toBeGreaterThan(reset);
    expect(task.scheduledReason).toContain("limit has reset");
    expect(task.autoResumes).toBe(1);
    limited.shutdown();
  });

  test("a session started elsewhere can be continued as a task", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-e2e-"));
    const first = await finished(hub.create({ prompt: "FAKE say first", cwd: dir, manager: "you" }));
    const again = await finished(hub.create({ prompt: "FAKE say picked up", cwd: dir, manager: "you", agent: "alpha", resumeSession: first.sessionId }));
    expect(again).toMatchObject({ status: "done", output: "picked up", sessionId: first.sessionId, resumedSession: first.sessionId });
    // It was sent as it is, without the brief a new worker gets.
    expect(again.log.find((entry) => entry.type === "user")!.text).toBe("FAKE say picked up");
  });
});

describe("the phone", () => {
  const phone = new Remote(hub);
  const call = (method: "GET" | "POST", path: string, body: object = {}) => phone.api(new URL(`http://phone${path}`), method === "POST", body) as Promise<any>;

  test("a task can be started only in a project the computer already knows", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "switchyard-e2e-")));
    await finished(hub.create({ prompt: "FAKE say known", cwd: dir, manager: "you" }));
    const state = await call("GET", "/api/state");
    expect(state.projects.some((p: any) => p.path === dir)).toBe(true);
    expect(state.agents.map((a: any) => a.id)).toContain("alpha");
    await expect(call("POST", "/api/tasks", { prompt: "FAKE say x", cwd: "C:\\Windows" })).rejects.toThrow(/Choose one of the projects/);
    await expect(call("POST", "/api/tasks", { prompt: "  ", cwd: dir })).rejects.toThrow(/Write what/);
    const { id } = await call("POST", "/api/tasks", { prompt: "FAKE write from-phone.txt hi\nFAKE say Done from the phone.", cwd: dir, agent: "alpha" });
    await finished(hub.get(id)!);
    expect(existsSync(join(dir, "from-phone.txt"))).toBe(true);
    const detail = await call("GET", `/api/tasks/${id}`);
    expect(detail).toMatchObject({ status: "done", output: "Done from the phone.", canMessage: true });
    expect((await call("GET", "/api/state")).tasks.find((t: any) => t.id === id)).toMatchObject({ active: false, title: expect.any(String) });
  });

  test("it follows plans and schedules, searches history, and one phone can remove itself", async () => {
    const calls: string[] = [];
    const schedule = { id: "s1", name: "Nightly review", enabled: true, prompt: "x", cwd: tmpdir(), agent: "auto", kind: "", isolate: false, every: "weekdays", time: "18:30", weekday: 1, hours: 4, nextRunAt: Date.now() + 3_600_000 } as any;
    const step = (id: string, state: string) => ({ id, title: `Step ${id}`, prompt: "", kind: "", agent: "auto", dependsOn: [], state });
    const plan = (id: string, state: string, createdAt = Date.now()) => ({ id, goal: "Ship it", projectRoot: tmpdir(), cwd: tmpdir(), createdAt, state, worktree: {}, steps: [step("a", "done"), step("b", "waiting")] }) as any;
    const other = new Remote(hub, {
      live: () => [], usage: () => [], alerts: () => [], digest: async () => ({ date: "", projects: [], totals: { sessions: 0, tasks: 0, commits: 0, tokens: 0 } }),
      plans: () => [plan("p1", "ready"), plan("p2", "discarded"), plan("p3", "applied", Date.now() - 3 * 86_400_000)],
      planAction: async (id, action) => void calls.push(`${action} ${id}`),
      schedules: () => [schedule],
      runSchedule: (id) => { calls.push(`run ${id}`); return { id: "t-run" } as any; },
      setSchedule: (id, enabled) => void calls.push(`${enabled ? "resume" : "pause"} ${id}`),
      sessions: (query) => [{ id: "a", provider: "claude", title: `found ${query}`, project: "p", turns: 2, lastAt: 1 }],
    });
    // The schedule's folder is open to the phone: one elsewhere is not run from it (tests/phone-hold.test.ts).
    other.configure({ ...config, remote: { ...config.remote, enabled: false, roots: [tmpdir()] } });
    const ask = (method: "GET" | "POST", path: string, body: object = {}) => other.api(new URL(`http://phone${path}`), method === "POST", body) as Promise<any>;
    const state = await ask("GET", "/api/state");
    // A discarded plan and one applied days ago are no longer the phone's business.
    expect(state.plans.map((p: any) => p.id)).toEqual(["p1"]);
    expect(state.plans[0]).toMatchObject({ state: "ready", merged: 1, steps: [{ title: "Step a", state: "done" }, { title: "Step b", state: "waiting" }] });
    expect(state.schedules[0]).toMatchObject({ name: "Nightly review", when: "Monday to Friday at 18:30", enabled: true });
    expect(await ask("POST", "/api/schedules/s1/run")).toEqual({ id: "t-run" });
    await ask("POST", "/api/schedules/s1/pause");
    await ask("POST", "/api/schedules/s1/resume");
    await expect(ask("POST", "/api/schedules/nope/run")).rejects.toThrow(/no longer exists/);
    await ask("POST", "/api/plans/p1/apply");
    expect(calls).toEqual(["run s1", "pause s1", "resume s1", "apply p1"]);
    expect((await ask("GET", "/api/sessions?q=cart%20bug")).sessions[0].title).toBe("found cart bug");

    // Two phones are paired; one removes itself and the other stays.
    other.status = { url: "http://phone" };
    const before = other.paired;
    const first = other.redeem(other.pair().code) as { token: string };
    const second = other.redeem(other.pair().code) as { token: string };
    expect(other.paired).toBe(before + 2);
    other.forget(first.token);
    expect(other.paired).toBe(before + 1);
    other.forget(second.token);
    expect(other.paired).toBe(before);
  });

  test("it makes a plan and a schedule, only in a project the computer knows", async () => {
    const known = realpathSync.native((await finished(hub.create({ prompt: "FAKE say seed", cwd: newRepo(), manager: "you" }))).cwd);
    const calls: string[] = [];
    const saved: any[] = [];
    let finish: (steps: any[]) => void = () => {};
    const other = new Remote(hub, {
      live: () => [], usage: () => [], alerts: () => [], digest: async () => ({ date: "", projects: [], totals: { sessions: 0, tasks: 0, commits: 0, tokens: 0 } }),
      draftPlan: (goal, cwd) => { calls.push(`draft ${goal}`); expect(realpathSync.native(cwd)).toBe(known); return new Promise((resolve) => (finish = resolve)); },
      startPlan: async (input) => { calls.push(`start ${input.steps.length} steps: ${input.steps[0]!.prompt}`); return { id: "p-new" } as any; },
      schedules: () => saved,
      addSchedule: (schedule) => { const made = { ...schedule, id: "s-new" }; saved.push(made); return made as any; },
      removeSchedule: (id) => void saved.splice(saved.findIndex((s) => s.id === id), 1),
    });
    const ask = (method: "GET" | "POST", path: string, body: object = {}) => other.api(new URL(`http://phone${path}`), method === "POST", body) as Promise<any>;

    await expect(ask("POST", "/api/plans/draft", { goal: "Ship it", cwd: tmpdir() })).rejects.toThrow(/projects in the list/);
    await expect(ask("POST", "/api/plans/draft", { goal: " ", cwd: known })).rejects.toThrow(/Describe/);
    // Writing the plan takes longer than a phone keeps a request open, so it asks until it is there.
    const { id } = await ask("POST", "/api/plans/draft", { goal: "Ship it", cwd: known });
    expect(await ask("GET", `/api/plans/draft/${id}`)).toMatchObject({ state: "working" });
    await expect(ask("POST", "/api/plans", { draft: id })).rejects.toThrow(/gone/);
    finish([{ title: "Build", prompt: "The whole brief", kind: "backend", agent: "codex", dependsOn: [] }, { title: "Check", prompt: "Review it", kind: "review", agent: "auto", dependsOn: [0] }]);
    await Bun.sleep(5);
    expect(await ask("GET", `/api/plans/draft/${id}`)).toMatchObject({ state: "ready", steps: [{ title: "Build", agent: "codex", after: [] }, { title: "Check", after: [0] }] });
    // The plan that starts is the one that was drafted on the computer, not something the phone sends back.
    expect(await ask("POST", "/api/plans", { draft: id, steps: [{ title: "x", prompt: "something else" }] })).toEqual({ id: "p-new" });
    expect(calls).toEqual(["draft Ship it", "start 2 steps: The whole brief"]);
    await expect(ask("GET", `/api/plans/draft/${id}`)).rejects.toThrow(/gone/);

    await expect(ask("POST", "/api/schedules", { prompt: "Review", cwd: tmpdir() })).rejects.toThrow(/projects in the list/);
    expect(await ask("POST", "/api/schedules", { id: "mine", prompt: "Review the day", cwd: known, every: "weekdays", time: "18:30", lastRunAt: 5 })).toEqual({ id: "s-new" });
    // Neither an id nor the scheduler's own bookkeeping is taken from the phone.
    expect(saved[0]).toMatchObject({ prompt: "Review the day", every: "weekdays", time: "18:30", agent: "auto", enabled: true });
    expect(saved[0].lastRunAt).toBeUndefined();
    expect(realpathSync.native(saved[0].cwd)).toBe(known);
    await ask("POST", "/api/schedules/s-new/delete");
    expect(saved).toEqual([]);
    await expect(ask("POST", "/api/schedules/s-new/delete")).rejects.toThrow(/no longer exists/);
  });

  test("its map knows the files, the clashes and what is being watched, and can ask to be told", async () => {
    const dir = newRepo();
    const task = await finished(hub.create({ prompt: "FAKE write a.txt hi\nFAKE say ok", cwd: dir, manager: "you" }));
    const watched = new Set<string>();
    const session = { id: "claude:s9", provider: "claude", kind: "session", sessionId: "s9", cwd: dir, project: dir, title: "Outside work", state: "working", startedAt: 1, lastAt: 2, files: [join(dir, "src", "deep", "cart.ts")] } as any;
    const other = new Remote(hub, {
      live: () => [session], usage: () => [], alerts: () => [], digest: async () => ({ date: "", projects: [], totals: { sessions: 0, tasks: 0, commits: 0, tokens: 0 } }),
      collisions: () => [{ file: join(dir, "src", "deep", "cart.ts"), agents: ["claude:s9", `task:${task.id}`], titles: ["Outside work", task.title] }],
      watches: () => [...watched],
      setWatch: (id, on) => { if (id !== "claude:s9") throw new Error("That agent is no longer running."); on ? watched.add(id) : watched.delete(id); },
    });
    const ask = (method: "GET" | "POST", path: string, body: object = {}) => other.api(new URL(`http://phone${path}`), method === "POST", body) as Promise<any>;

    const state = await ask("GET", "/api/state");
    const mine = state.tasks.find((t: any) => t.id === task.id);
    expect(mine).toMatchObject({ isolated: false });
    expect(Array.isArray(mine.files)).toBe(true);
    expect(mine.startedAt).toBeGreaterThan(0);
    expect(mine.lastAt).toBeGreaterThan(0);
    // Paths are cut to what a phone can show: the last two parts, never the whole path of the computer.
    expect(state.live[0]).toMatchObject({ id: "claude:s9", startedAt: 1, files: ["deep/cart.ts"] });
    expect(state.collisions).toEqual([{ file: "deep/cart.ts", agents: ["claude:s9", `task:${task.id}`] }]);
    expect(state.watches).toEqual([]);

    await ask("POST", "/api/watch", { id: "claude:s9", on: true });
    expect((await ask("GET", "/api/state")).watches).toEqual(["claude:s9"]);
    await ask("POST", "/api/watch", { id: "claude:s9", on: false });
    expect(watched.size).toBe(0);
    await expect(ask("POST", "/api/watch", { id: "claude:gone", on: true })).rejects.toThrow(/no longer running/);
  });

  test("it can follow up, answer the question being shown, and apply isolated work", async () => {
    const repo = newRepo();
    const { id } = await call("POST", "/api/tasks", { prompt: "FAKE say first", cwd: (await finished(hub.create({ prompt: "FAKE say seed", cwd: repo, manager: "you" }))).cwd, isolate: true });
    await finished(hub.get(id)!);
    await call("POST", `/api/tasks/${id}/message`, { text: "FAKE write later.txt more" });
    await until("the follow-up", () => hub.get(id)!.turns === 2 && hub.get(id)!.status === "done");
    expect((await call("GET", `/api/tasks/${id}`)).worktree).toMatchObject({ state: "active" });
    await call("POST", `/api/tasks/${id}/apply`);
    expect(existsSync(join(repo, "later.txt"))).toBe(true);

    const asking = hub.create({ prompt: "FAKE ask Delete the cache", cwd: repo, manager: "you", agent: "careful" });
    await until("the question", () => asking.status === "needs_approval");
    const shown = (await call("GET", "/api/state")).tasks.find((t: any) => t.id === asking.id);
    expect(shown.ask).toBe("Delete the cache");
    await expect(call("POST", `/api/tasks/${asking.id}/permission`, { allow: true, ask: "stale" })).rejects.toThrow(/already answered/);
    await call("POST", `/api/tasks/${asking.id}/permission`, { allow: true, ask: shown.askId });
    expect((await finished(asking)).output).toBe("allowed");
  });

  test("its glance shows what needs the user, and the app hears events as they happen and those it missed", async () => {
    const repo = newRepo();
    const asking = hub.create({ prompt: "FAKE ask Push to main", cwd: repo, manager: "you", agent: "careful" });
    await until("the question", () => asking.status === "needs_approval");
    const glance = await call("GET", "/api/glance");
    const need = glance.needs.find((n: any) => n.type === "ask" && n.id === asking.id);
    expect(need).toMatchObject({ title: "Push to main", askId: asking.pendingPermission!.id });
    expect(glance.counts.asks).toBeGreaterThanOrEqual(1);
    expect(glance.working.some((w: any) => w.id === asking.id)).toBe(true);
    expect(glance.today).toMatchObject({ tasks: expect.any(Number), projects: expect.any(Array) });

    // One event reached the phone through ntfy while the app was away; one did not.
    const before = phone.announce({ kind: "finished", title: "earlier", body: "" }).seq - 1;
    phone.announce({ kind: "finished", title: "pushed already", body: "", pushed: true } as any);
    const missed = phone.announce({ kind: "failed", title: "missed", body: "x".repeat(2000), taskId: "t1" });
    expect(missed.body.length).toBeLessThanOrEqual(1000);
    expect(phone.listening).toBe(false);

    // One paired phone, listening: its own word is what keeps ntfy out of it.
    phone.unpair();
    phone.status = { url: "http://100.64.0.1:47617" };
    phone.redeem(phone.pair().code);
    const me = (phone as any).sessions[0].id as string;
    const response: Response = (phone as any).listen("token-a", before + 1, me);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    let text = "";
    const readUntil = async (needle: string) => {
      while (!text.includes(needle)) text += new TextDecoder().decode((await reader.read()).value);
    };
    await readUntil("missed");
    expect(phone.listening).toBe(true);
    expect(text).toContain("event: hello");
    expect(text).not.toContain("pushed already");
    expect(text).not.toContain("\"earlier\"");

    // A new event goes straight to the open stream.
    const shown = phone.announce({ kind: "approval", title: "Allow this?", body: "", taskId: asking.id, askId: "a1" });
    await readUntil("Allow this?");
    expect(text).toMatch(/event: notify\ndata: \{[^\n]*"kind":"approval"/);
    // The app says it showed it, so ntfy stays out of it; one it never confirms falls back to ntfy.
    const waiting = phone.delivered(shown.seq, 2_000);
    await phone.api(new URL("http://phone/api/events/ack"), true, { seq: shown.seq }, "A phone", me);
    expect(await waiting).toBe(true);
    expect(await phone.delivered(phone.announce({ kind: "test", title: "lost", body: "" }).seq, 20)).toBe(false);

    await call("POST", `/api/tasks/${asking.id}/permission`, { allow: true, ask: asking.pendingPermission!.id });
    await finished(asking);
    await reader.cancel();
    expect(phone.listening).toBe(false);
    phone.unpair();
    phone.status = { reason: "Turned off." };
  });

  test("anything that is not one of its calls is not answered", async () => {
    expect(await call("GET", "/api/config")).toBeUndefined();
    expect(await call("POST", "/api/leftovers/remove", {})).toBeUndefined();
  });
});

