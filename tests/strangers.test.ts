// What a program holding the daemon's token, but not the app, may do: through a real daemon run from
// source and told to take every caller without the owner's proof for such a program
// (SWITCHYARD_TEST_STRANGERS). Each case is something the 0.23.1 review found open.
import "./home";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

setDefaultTimeout(90_000);
const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const home = mkdtempSync(join(tmpdir(), "switchyard-strangers-"));
const work = mkdtempSync(join(tmpdir(), "switchyard-strangers-work-"));
const SECRET = "hook-secret-0123456789abcdef";
writeFileSync(join(home, "config.toml"), `port = ${40000 + Math.floor(Math.random() * 9000)}
default_agent = "alpha"
utility_agent = "alpha"
[agents.alpha]
label = "Alpha"
command = ${JSON.stringify([process.execPath, join(import.meta.dir, "fake-agent.ts")])}
permissions = "allow"
[agents.alpha.options]
mode = "bypassPermissions"
`);
// Saved in the app before: a schedule started by a web request, and one run at its time.
writeFileSync(join(home, "schedules.json"), JSON.stringify([
  { id: "shook", name: "On a request", prompt: "FAKE say hooked", cwd: work, agent: "alpha", kind: "", isolate: false, every: "day", time: "09:00", weekday: 1, hours: 6, enabled: true, trigger: { type: "webhook", secret: SECRET }, nextRunAt: 0 },
  { id: "stimed", name: "Every day", prompt: "FAKE say timed", cwd: work, agent: "alpha", kind: "", isolate: false, every: "day", time: "09:00", weekday: 1, hours: 6, enabled: true, nextRunAt: 0 },
]));
// Scheduled in the app for tomorrow, with the agent's "allow"; and one a program scheduled, which asks.
mkdirSync(join(home, "tasks"), { recursive: true });
const scheduled = (id: string, outside: boolean, permissions = outside ? "ask" : "allow") => ({
  id, title: id, prompt: "FAKE say early", agent: "alpha", routeReason: "", status: "scheduled", manager: "you", depth: 0, cwd: work,
  createdAt: Date.now(), runAt: Date.now() + 86_400_000, turns: 0, output: "", filesChanged: [], toolCalls: 0, log: [], permissions, ...(outside ? { outside: true } : {}),
});
writeFileSync(join(home, "tasks", "20260101-tfree.json"), JSON.stringify(scheduled("tfree", false)));
writeFileSync(join(home, "tasks", "20260101-tasked.json"), JSON.stringify(scheduled("tasked", true)));
// Scheduled in the app to ask, but its agent's usual mode bypasses prompts: it would act unasked too.
writeFileSync(join(home, "tasks", "20260101-tbold.json"), JSON.stringify(scheduled("tbold", false, "ask")));
const env = { ...process.env, SWITCHYARD_HOME: home, SWITCHYARD_NO_TOOLCHAIN: "1", FAKE_AGENT_STATE: home, SWITCHYARD_TEST_STRANGERS: "1" } as Record<string, string>;
let daemon: ReturnType<typeof Bun.spawn> | undefined;
let info: { port: number; token: string };

const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
  const res = await fetch(`http://127.0.0.1:${info.port}${path}`, { method, headers: { "x-switchyard-token": info.token, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: (await res.json()) as any };
};
const ended = async (id: string) => {
  const end = Date.now() + 60_000;
  for (;;) {
    const task = (await call("GET", `/tasks/${id}`)).data;
    if (["done", "failed", "cancelled", "interrupted"].includes(task.status)) return task;
    if (Date.now() > end) throw new Error(`task ${id} did not end (${task.status})`);
    await Bun.sleep(50);
  }
};

beforeAll(async () => {
  daemon = Bun.spawn([process.execPath, CLI, "daemon"], { env, stdout: "ignore", stderr: "ignore" });
  const end = Date.now() + 40_000;
  while (Date.now() < end) {
    try {
      info = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
      if ((await fetch(`http://127.0.0.1:${info.port}/health`)).ok) return;
    } catch {
      // not up yet
    }
    await Bun.sleep(100);
  }
  throw new Error("the daemon did not start");
});
afterAll(async () => {
  await call("POST", "/shutdown").catch(() => {});
  await Promise.race([daemon?.exited, Bun.sleep(5000)]);
  daemon?.kill();
});

describe("a program holding the token", () => {
  test("starts a task that asks, and that goes without the agent's usual mode, whatever it says", async () => {
    const started = await call("POST", "/tasks", { prompt: "FAKE say hi", cwd: work, manager: "you", permissions: "ask", outside: false });
    expect(started.status).toBe(200);
    expect(started.data).toMatchObject({ permissions: "ask", outside: true });
    const task = await ended(started.data.id);
    expect(task.log.some((entry: any) => entry.type === "info" && entry.text.includes('option "mode"'))).toBe(false);
    expect(task.log.some((entry: any) => entry.type === "info" && entry.text.includes("Started outside the app"))).toBe(true);
  });

  test("may fill in the app's New Task form, which then says a program did", async () => {
    expect((await call("POST", "/draft", { prompt: "FAKE say drafted", cwd: work })).status).toBe(200);
    expect((await call("GET", "/state")).data.draft).toMatchObject({ prompt: "FAKE say drafted", cwd: work, byProgram: true });
    await call("POST", "/draft/clear");
  });

  test("may fill it in once in ten seconds, not again and again (round 10)", async () => {
    await call("POST", "/draft", { prompt: "FAKE say first draft", cwd: work });
    const again = await call("POST", "/draft", { prompt: "FAKE say swapped", cwd: work });
    expect(again.status).toBe(429);
    expect((await call("GET", "/state")).data.draft?.prompt).not.toBe("FAKE say swapped");
    await call("POST", "/draft/clear");
  });

  test("may not take a picture of the screen, now or when a task finishes", async () => {
    const started = await call("POST", "/tasks", { prompt: "FAKE say hi", cwd: work, manager: "you" });
    const capture = await call("POST", `/tasks/${started.data.id}/capture`, { kind: "screen" });
    expect(capture.status).toBe(403);
    expect(capture.data.error).toContain("screen");
    const later = await call("POST", "/tasks", { prompt: "FAKE say hi", cwd: work, manager: "you", screenOnFinish: true });
    expect(later.status).toBe(403);
    await ended(started.data.id);
    expect((await call("GET", `/tasks/${started.data.id}`)).data.images ?? []).toEqual([]);
  });

  test("does not see a schedule's secret, and may not run a schedule now", async () => {
    const listed = await call("GET", "/schedules");
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.data)).not.toContain(SECRET);
    expect(listed.data.find((one: any) => one.id === "shook").trigger.type).toBe("webhook");
    expect((await call("POST", "/schedules/stimed/run")).status).toBe(403);
    expect((await call("POST", "/schedules/shook/run")).status).toBe(403);
  });

  test("a schedule started by a web request makes a task that asks", async () => {
    const res = await fetch(`http://127.0.0.1:${info.port}/hooks/shook/${SECRET}`, { method: "POST", body: "something broke", headers: { "x-switchyard-token": info.token } });
    const answer = (await res.json()) as any;
    expect(answer.started).toBe(true);
    const task = (await call("GET", `/tasks/${answer.task}`)).data;
    expect({ permissions: task.permissions, outside: task.outside, manager: task.manager }).toEqual({ permissions: "ask", outside: true, manager: "schedule" });
    await ended(answer.task);
  });

  test("may not have the helper agent write a commit message, nor start early a task the app let act unasked", async () => {
    const started = await call("POST", "/tasks", { prompt: "FAKE say hi", cwd: work, manager: "you" });
    await ended(started.data.id);
    expect((await call("POST", `/tasks/${started.data.id}/commit-message`)).status).toBe(403);
    const early = await call("POST", "/tasks/tfree/start");
    expect(early.status).toBe(403);
    expect(early.data.error).toContain("without asking");
    expect((await call("GET", "/tasks/tfree")).data.status).toBe("scheduled");
    const bold = await call("POST", "/tasks/tbold/start");
    expect(bold.status).toBe(403);
    expect((await call("GET", "/tasks/tbold")).data.status).toBe("scheduled");
    // One that asks anyway may be started early by whoever holds the token.
    expect((await call("POST", "/tasks/tasked/start")).status).toBe(200);
    await ended("tasked");
  });

  test("a folder on another computer is refused at once, by its spelling", async () => {
    for (const cwd of ["\\\\h\\s", "//h/s", "\\/h/s", "\\??\\UNC\\h\\s", "\\\\?\\UNC\\h\\s"]) {
      for (const path of ["/tasks", "/plans", "/plans/draft"]) {
        const started = performance.now();
        const answer = await call("POST", path, { prompt: "FAKE say x", goal: "x", steps: [{ title: "a", prompt: "b" }], cwd, manager: "you" });
        expect([cwd, path, answer.status]).toEqual([cwd, path, 400]);
        expect(answer.data.error).toContain("this computer's drives");
        expect(performance.now() - started, `${path} ${cwd}`).toBeLessThan(500);
      }
    }
  });
});
