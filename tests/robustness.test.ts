// Stopping work for real: whole process trees end, a stop during start-up does not wait for the
// agent, waits do not spin, and a repeated request does not start the same work twice.
import "./home";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHome, type AgentConfig, type Config } from "../src/config";
import { Hub } from "../src/hub";
import type { Task } from "../src/types";

const FAKE = [process.execPath, join(import.meta.dir, "fake-agent.ts")];
const STATE = mkdtempSync(join(tmpdir(), "switchyard-fake-"));
process.env.FAKE_AGENT_STATE = STATE;

const agent = (over: Partial<AgentConfig>): AgentConfig => ({ enabled: true, label: "", description: "", kinds: [], never: [], options: {}, permissions: "allow", command: FAKE, ...over });
const config: Config = {
  port: 47995, default_agent: "alpha", max_depth: 2, max_concurrent: 4, idle_minutes: 1, usage_refresh_seconds: 30, read_usage: false, turn_timeout_minutes: 0, stuck_minutes: 0,
  wait_for_reset: true, notify_outside: true, auto_update: true, auto_resume: false, utility_agent: "alpha", notify_url: "", notify_token: "",
  budget: { enabled: false, protect: "alpha", keep_kinds: [], effort: "" },
  remote: { enabled: false, port: 47994, screen: false, roots: [], device_days: 30 },
  agents: {
    alpha: agent({ label: "Alpha", kinds: ["backend"] }),
    beta: agent({ label: "Beta", kinds: ["ui"] }),
    careful: agent({ label: "Careful", permissions: "ask" }),
    hanger: agent({ label: "Hanger", command: [...FAKE, "--hang-new"] }),
    off: agent({ label: "Off", enabled: false }),
  },
};

setDefaultTimeout(120_000);
ensureHome();
const hub = new Hub(config, { command: "bun", args: [] });
afterAll(() => hub.shutdown());

async function until<T>(what: string, probe: () => T | undefined | false, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}
const finished = (task: Task) => until(`task ${task.title} to finish (now ${task.status})`, () => ["done", "failed", "cancelled", "interrupted"].includes(task.status) && task, 60_000);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const pidOf = (name: string) => until(`${name}.pid`, () => existsSync(join(STATE, `${name}.pid`)) && Number(readFileSync(join(STATE, `${name}.pid`), "utf8")));
const folder = () => mkdtempSync(join(tmpdir(), "switchyard-robust-"));

describe("stopping a task ends everything it started", () => {
  test("killing it ends its child and a grandchild whose parent has already exited", async () => {
    const task = hub.create({ prompt: "FAKE spawn-child kill-child\nFAKE spawn-orphan kill-orphan\nFAKE sleep 30000", cwd: folder(), manager: "you" });
    const child = await pidOf("kill-child");
    const orphan = await pidOf("kill-orphan");
    expect({ child: alive(child), orphan: alive(orphan), status: task.status, error: task.error }).toEqual({ child: true, orphan: true, status: "running", error: undefined });
    hub.kill(task.id);
    expect((await finished(task)).status).toBe("cancelled");
    // The grandchild has no parent any more, so only the agent's own job can find it.
    await until("the child and the orphaned grandchild to end", () => !alive(child) && !alive(orphan), 10_000);
  });

  test("cancelling it ends them too, instead of keeping them alive with the idle agent", async () => {
    const task = hub.create({ prompt: "FAKE spawn-child cancel-child\nFAKE spawn-orphan cancel-orphan\nFAKE sleep 30000", cwd: folder(), manager: "you" });
    const child = await pidOf("cancel-child");
    const orphan = await pidOf("cancel-orphan");
    await hub.cancel(task.id);
    expect((await finished(task)).status).toBe("cancelled");
    expect(task.error).toBeUndefined();
    await until("the processes to end", () => !alive(child) && !alive(orphan), 10_000);
  });

  test("a follow-up after a cancel starts the agent again in the same session", async () => {
    const task = hub.create({ prompt: "FAKE sleep 30000", cwd: folder(), manager: "you" });
    await until("it to run", () => task.status === "running" && task.sessionId);
    const session = task.sessionId;
    await hub.cancel(task.id);
    await finished(task);
    hub.send(task.id, "FAKE say again");
    await until(`the follow-up (now ${task.status} ${task.error} ${task.turns})`, () => task.turns === 2 && task.status === "done");
    expect(task.output).toBe("again");
    expect(task.sessionId).toBe(session);
  });

  test("a stop while the agent is still starting ends the agent at once", async () => {
    for (const stop of ["cancel", "kill"] as const) {
      rmSync(join(STATE, "hang-new.pid"), { force: true });
      const task = hub.create({ prompt: "FAKE say never", cwd: folder(), manager: "you", agent: "hanger" });
      const pid = await pidOf("hang-new");
      const at = Date.now();
      if (stop === "cancel") await hub.cancel(task.id);
      else hub.kill(task.id);
      expect((await finished(task)).status).toBe("cancelled");
      // Not after the hard-cancel delay, and not after the agent's start-up timeout.
      expect(Date.now() - at).toBeLessThan(3000);
      expect(task.error).toBeUndefined();
      await until("the starting agent to end", () => !alive(pid), 5000);
    }
  });

  test("a task waiting for a slot is cancelled at once", async () => {
    const narrow = new Hub({ ...config, max_concurrent: 1 }, { command: "bun", args: [] });
    try {
      const busy = narrow.create({ prompt: "FAKE sleep 30000", cwd: folder(), manager: "you" });
      await until("the first to run", () => busy.status === "running");
      const waiting = narrow.create({ prompt: "FAKE say later", cwd: folder(), manager: "you" });
      expect(waiting.status).toBe("queued");
      await narrow.cancel(waiting.id);
      expect(waiting.status).toBe("cancelled");
      narrow.kill(busy.id);
    } finally {
      narrow.shutdown();
    }
  });

  test("a stop during the project's check ends the task as cancelled, not done", async () => {
    const dir = folder();
    hub.setProjects([{ name: "slow-check", path: dir, notes: "", check: `"${process.execPath}" -e "setTimeout(() => {}, 20000)"`, preview: "", agent: "", isolate: false }]);
    try {
      const task = hub.create({ prompt: "FAKE say built", cwd: dir, manager: "you" });
      await until("the check to run", () => task.phase === "checking");
      await hub.cancel(task.id);
      expect((await finished(task)).status).toBe("cancelled");
    } finally {
      hub.setProjects([]);
    }
  });
});

describe("waiting", () => {
  test("a question already shown does not end the next wait; its answer does", async () => {
    const task = hub.create({ prompt: "FAKE ask Delete the cache\nFAKE sleep 400", cwd: folder(), manager: "you", agent: "careful" });
    expect((await hub.wait(task.id, 20_000)).status).toBe("needs_approval");
    // Asked again while the same question waits: held until the time is up, not answered at once.
    let at = Date.now();
    await hub.wait(task.id, 600);
    expect(Date.now() - at).toBeGreaterThanOrEqual(550);
    // Answered meanwhile: the wait goes on to the end of the task.
    at = Date.now();
    const waiting = hub.wait(task.id, 20_000);
    setTimeout(() => hub.resolvePermission(task.id, "yes"), 100);
    expect((await waiting).status).toBe("done");
    expect(task.output).toBe("allowed");
  });

  test("a paused task does not end every wait at once", async () => {
    const task = hub.create({ prompt: "FAKE sleep 30000", cwd: folder(), manager: "you" });
    await until("it to run", () => task.status === "running" && task.sessionId);
    hub.pause(task.id);
    await until("it to be paused", () => task.status === "paused" && !(hub as any).runtime.get(task.id).pauseRequested);
    const at = Date.now();
    expect((await hub.wait(task.id, 500)).status).toBe("paused");
    expect(Date.now() - at).toBeGreaterThanOrEqual(450);
    await hub.cancel(task.id);
  });
});

describe("requests", () => {
  test("the same request key gets the task the first request started", async () => {
    const dir = folder();
    const first = hub.create({ prompt: "FAKE say once", cwd: dir, manager: "codex", key: "k-1" });
    const again = hub.create({ prompt: "FAKE say once", cwd: dir, manager: "codex", key: "k-1" });
    expect(again.id).toBe(first.id);
    const other = hub.create({ prompt: "FAKE say once", cwd: dir, manager: "codex", key: "k-2" });
    expect(other.id).not.toBe(first.id);
    await finished(first);
    await finished(other);
    expect(hub.list().filter((t) => t.key === "k-1")).toHaveLength(1);
  });

  test("an agent is found whatever case it is written in, and a disabled reviewer is refused before anything starts", () => {
    expect(hub.route({ agent: " Beta ", manager: "you" }).agent).toBe("beta");
    expect(hub.route({ agent: "ALPHA", manager: "you" }).agent).toBe("alpha");
    expect(() => hub.create({ prompt: "x", cwd: folder(), manager: "you", pipeline: { reviewer: "off" } })).toThrow(/reviewer "off" is unavailable/);
  });

  test("with no limit reading, an agent that has just run into its limit is passed over", async () => {
    const dir = folder();
    const local = new Hub(config, { command: "bun", args: [] });
    try {
      const limited = await finished(local.create({ prompt: "FAKE limit-once robust-route\nFAKE say x", cwd: dir, manager: "you", agent: "alpha" }));
      expect(limited.limitHit).toBe(true);
      const routed = local.route({ kind: "backend", manager: "you" });
      expect(routed.agent).not.toBe("alpha");
      expect(routed.reason).toContain("Alpha skipped, limit reached");
      // Named explicitly, it is still used: the manager may know better.
      expect(local.route({ agent: "alpha", manager: "you" }).agent).toBe("alpha");
    } finally {
      local.shutdown();
    }
  });
});
