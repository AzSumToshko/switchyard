// The phone's page served by a real daemon, in a home folder of its own and on this computer's own
// address: that what the phone gives and steers is really wired to the assistant, the schedules and
// the agents. No speech service is installed there, so there is no microphone and no sound.
import "./home";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

setDefaultTimeout(60_000);
const home = mkdtempSync(join(tmpdir(), "switchyard-phoned-"));
const work = realpathSync.native(mkdtempSync(join(tmpdir(), "switchyard-phonework-")));
const phonePort = 30000 + Math.floor(Math.random() * 9000);
mkdirSync(home, { recursive: true });
writeFileSync(join(home, "config.toml"), `port = ${40000 + Math.floor(Math.random() * 9000)}
default_agent = "alpha"
utility_agent = "alpha"
[remote]
enabled = true
port = ${phonePort}
[voice]
enabled = true
name = "Vera"
[agents.alpha]
label = "Alpha"
command = ${JSON.stringify([process.execPath, join(import.meta.dir, "fake-agent.ts")])}
permissions = "allow"
[agents.alpha.options]
`);
const env = { ...process.env, SWITCHYARD_HOME: home, SWITCHYARD_NO_TOOLCHAIN: "1", SWITCHYARD_TAILNET_ADDRESS: "127.0.0.1", FAKE_AGENT_STATE: home } as Record<string, string>;
let daemon: ReturnType<typeof Bun.spawn> | undefined;
let info: { port: number; token: string };
let cookie = "";
let key = "";

const owner = async (method: "GET" | "POST", path: string, body?: unknown) => (await fetch(`http://127.0.0.1:${info.port}${path}`, { method, headers: { "x-switchyard-token": info.token, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined })).json() as Promise<any>;
const phone = async (method: "GET" | "POST", path: string, body?: unknown) => {
  const res = await fetch(`http://127.0.0.1:${phonePort}/api${path}`, { method, headers: { cookie, "x-switchyard-key": key, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: (await res.json()) as any };
};
/** What the assistant answered to the last thing typed on the phone. */
const answered = async () => {
  for (let i = 0; i < 100; i++) {
    const { data } = await phone("GET", "/voice");
    if (!data.busy) return data;
    await Bun.sleep(50);
  }
  throw new Error("no answer");
};

beforeAll(async () => {
  daemon = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), "daemon"], { env, stdout: "ignore", stderr: "ignore" });
  const end = Date.now() + 40_000;
  for (;;) {
    try {
      info = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
      if ((await fetch(`http://127.0.0.1:${info.port}/health`)).ok) break;
    } catch {
      // not up yet
    }
    if (Date.now() > end) throw new Error("the daemon did not start");
    await Bun.sleep(100);
  }
  const { code } = await owner("POST", "/remote/pair", {});
  const paired = await fetch(`http://127.0.0.1:${phonePort}/api/pair`, { method: "POST", body: JSON.stringify({ code }) });
  cookie = paired.headers.get("set-cookie")!.split(";")[0]!;
  key = ((await paired.json()) as { key: string }).key;
});
afterAll(async () => {
  await owner("POST", "/shutdown").catch(() => {});
  await Promise.race([daemon?.exited, Bun.sleep(5000)]);
  daemon?.kill();
});

test("a sentence typed on the phone is answered there, and the computer is not told", async () => {
  expect((await owner("GET", "/voice")).installed).toBe(false);
  expect((await phone("GET", "/state")).data.voice).toMatchObject({ name: "Vera", enabled: true });
  expect((await phone("POST", "/voice/command", { text: "what time is it" })).status).toBe(200);
  expect((await answered()).exchanges.at(-1)).toMatchObject({ text: "what time is it", state: "answered", reply: expect.any(String) });
  await phone("POST", "/voice/command", { text: "go to sleep" });
  expect((await answered()).pending).toMatchObject({ action: "sleep" });
  expect((await phone("POST", "/voice/confirm", { yes: false })).data.pending).toBeNull();
  expect((await phone("POST", "/voice/confirm", { yes: true })).status).toBe(409);
  expect((await phone("POST", "/voice/command", { text: "remind me in 5 minutes to call" })).data.exchanges.at(-1).state).toBe("refused");
  expect((await owner("GET", "/voice/reminders")).reminders).toEqual([]);
  // Nothing popped up for any of it.
  expect((await owner("GET", "/state")).alerts.filter((alert: any) => alert.kind === "voice")).toEqual([]);
});

test("a schedule made on the phone is changed there and keeps running by its new rule", async () => {
  await owner("POST", "/tasks", { prompt: "FAKE say known", cwd: work, agent: "alpha", manager: "you" });
  const { data: made } = await phone("POST", "/schedules", { prompt: "Review the day", cwd: work, every: "day", time: "09:00", isolate: true });
  expect((await phone("GET", `/schedules/${made.id}`)).data).toMatchObject({ prompt: "Review the day", isolate: true, mine: true });
  expect((await phone("POST", `/schedules/${made.id}`, { prompt: "Review the week", cwd: work, every: "hours", hours: 5, agent: "alpha" })).status).toBe(200);
  const kept = (await owner("GET", "/schedules")).find((schedule: any) => schedule.id === made.id);
  expect(kept).toMatchObject({ prompt: "Review the week", every: "hours", hours: 5, agent: "alpha", enabled: true, isolate: false });
  expect((await phone("POST", `/schedules/${made.id}`, { prompt: "x", cwd: "C:\\Windows", every: "day", time: "09:00" })).status).toBe(400);
});

test("a picture sent from the phone is shown with the task it came with", async () => {
  const { data } = await phone("POST", "/pictures", { data: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(300)]).toString("base64"), last: true });
  const { data: task } = await phone("POST", "/tasks", { prompt: "FAKE say seen", cwd: work, agent: "alpha", pictures: [data.id] });
  const detail = (await phone("GET", `/tasks/${task.id}`)).data;
  expect(detail.images).toMatchObject([{ caption: "Sent from the phone", source: "file" }]);
  expect(detail.prompt).toContain("phone-pictures");
});

test("a setting changed on the phone is in force and in the history, and freedom is not granted there", async () => {
  const of = (view: any, key: string) => view.settings.find((one: any) => one.key === key);
  const { data: view } = await phone("GET", "/settings");
  expect(view.editable).toBe(true);
  expect(of(view, "remote.settings")).toBeUndefined();
  const { status, data: after } = await phone("POST", "/settings", { changes: [{ key: "tasks.review", value: true }, { key: "notifications.warn_percent", value: 60 }, { key: "voice.volume", value: 35 }] });
  expect(status).toBe(200);
  expect(of(after, "tasks.review").value).toBe(true);
  const state = (await phone("GET", "/state")).data;
  expect([state.defaults.review, state.marks.warn]).toEqual([true, 0.6]);
  expect(readFileSync(join(home, "config.toml"), "utf8")).toMatch(/volume = 35/);
  const [latest] = await owner("GET", "/settings/history");
  expect(latest.by).not.toBe("This computer");
  expect(latest.changes).toContain("Loudness: 100 % → 35 %");
  // One that may not be granted takes the ones beside it with it.
  const refused = await phone("POST", "/settings", { changes: [{ key: "tasks.capture", value: true }, { key: "remote.screen", value: true }] });
  expect(refused.status).toBeGreaterThanOrEqual(400);
  expect(refused.data.error).toContain("at the computer");
  expect(of((await phone("GET", "/settings")).data, "tasks.capture").value).toBe(false);
});

test("a tool's request reaches the phone with what it will do, and the id to allow it with only when that is shown whole", async () => {
  await owner("POST", "/policy/set", { capability: "mcp:switchyard-tools:free_port", value: "ask" });
  const stream = await fetch(`http://127.0.0.1:${phonePort}/api/events?after=${Number.MAX_SAFE_INTEGER}`, { headers: { cookie, "x-switchyard-key": key } });
  const reader = stream.body!.getReader();
  try {
    const task = await owner("POST", "/tasks", { prompt: "FAKE use free_port {\"preferred\":45123}", cwd: work, agent: "alpha", manager: "you" });
    let text = "";
    const end = Date.now() + 40_000;
    let approval: any;
    while (!approval && Date.now() < end) {
      text += new TextDecoder().decode((await reader.read()).value);
      approval = text.split("\n\n").filter((block) => block.startsWith("event: notify")).map((block) => JSON.parse(block.match(/^data: (.+)$/m)![1]!)).find((event) => event.kind === "approval" && event.taskId === task.id);
    }
    expect(approval).toBeDefined();
    // What the call will do is in the event; Allow may be offered for it only with the words whole.
    expect(approval.command).toContain("45123");
    expect(approval.request).toEqual(expect.any(String));
    expect(approval.askId === undefined || (approval.whole === true && approval.askId === approval.request)).toBe(true);
    const ask = (await owner("GET", "/tools/view")).asks.find((one: any) => one.taskId === task.id);
    await owner("POST", "/tools/asks/answer", { id: ask.id, answer: "Deny" });
  } finally {
    await reader.cancel();
    await owner("POST", "/policy/reset", {});
  }
});
