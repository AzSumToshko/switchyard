// Jarvis's routes through a real daemon in a home folder of its own, with voice turned off: no
// speech service, no microphone, no sound. What an agent's token gets is a refusal.
import "./home";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

setDefaultTimeout(60_000);
const home = mkdtempSync(join(tmpdir(), "switchyard-jarvisd-"));
const work = mkdtempSync(join(tmpdir(), "switchyard-jarviswork-"));
writeFileSync(join(home, "config.toml"), `port = ${40000 + Math.floor(Math.random() * 9000)}
default_agent = "alpha"
utility_agent = "alpha"
[agents.alpha]
label = "Alpha"
command = ${JSON.stringify([process.execPath, join(import.meta.dir, "fake-agent.ts")])}
permissions = "allow"
[agents.alpha.options]
`);
const env = { ...process.env, SWITCHYARD_HOME: home, SWITCHYARD_NO_TOOLCHAIN: "1", FAKE_AGENT_STATE: home } as Record<string, string>;
let daemon: ReturnType<typeof Bun.spawn> | undefined;
let info: { port: number; token: string };

const call = async (method: "GET" | "POST", path: string, body?: unknown, headers: Record<string, string> = { "x-switchyard-token": info.token }) => {
  const res = await fetch(`http://127.0.0.1:${info.port}${path}`, { method, headers: { ...headers, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: (await res.json()) as any };
};

beforeAll(async () => {
  daemon = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), "daemon"], { env, stdout: "ignore", stderr: "ignore" });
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

test("stop answers whether anything was being said", async () => {
  expect(await call("POST", "/voice/stop", {})).toEqual({ status: 200, data: { stopped: false } });
  expect((await call("GET", "/voice")).data).toMatchObject({ speaking: false, interrupted: null });
});

test("what Jarvis remembers is listed, changed and forgotten; secrets are refused", async () => {
  expect((await call("GET", "/voice/memory")).data).toEqual({ enabled: false, max: 200, sent: 40, facts: [] });
  const added = await call("POST", "/voice/memory", { text: "The demo is on Friday" });
  expect(added.data.facts.map((fact: any) => fact.text)).toEqual(["The demo is on Friday"]);
  const id = added.data.facts[0].id;
  expect((await call("POST", "/voice/memory", { id, text: "The demo is on Monday" })).data.facts[0].text).toBe("The demo is on Monday");
  expect((await call("POST", "/voice/memory", { text: "the password is banana" })).status).toBe(400);
  expect((await call("POST", "/voice/memory/forget", { id: "nope" })).status).toBe(400);
  expect((await call("POST", "/voice/memory/forget", { id })).data.facts).toEqual([]);
});

test("reminders are set only once they are turned on, and can be cancelled", async () => {
  const at = Date.now() + 3_600_000;
  const off = await call("POST", "/voice/reminders", { text: "call Ivan", at });
  expect([off.status, off.data.error]).toEqual([400, expect.stringContaining("Reminders are off")]);
  const settings = (await call("GET", "/config")).data;
  await call("POST", "/config", { ...settings, voice: { ...settings.voice, reminders: true } });
  const made = (await call("POST", "/voice/reminders", { text: "call Ivan", at })).data;
  expect(made.say).toContain("call Ivan");
  expect((await call("POST", "/voice/reminders", { text: "call Ivan", at: "2020-01-01T10:00" })).data.error).toContain("passed");
  const listed = (await call("GET", "/voice/reminders")).data;
  expect(listed).toEqual({ enabled: true, reminders: [{ id: expect.any(String), text: "call Ivan", at, lang: "en" }] });
  expect((await call("POST", "/voice/reminders/cancel", { id: listed.reminders[0].id })).data.reminders).toEqual([]);
});

test("learning a voice needs Jarvis on, and says so", async () => {
  expect((await call("GET", "/voice/owner")).data).toMatchObject({ enabled: false, enrolled: false, enrolling: null, phrases: { en: expect.any(Array), bg: expect.any(Array) } });
  const refused = await call("POST", "/voice/owner/enrol", { lang: "bg" });
  expect([refused.status, refused.data.error]).toEqual([400, expect.stringContaining("not running")]);
  expect((await call("POST", "/voice/owner/forget", {})).data.enrolled).toBe(false);
});

test("her voices are listed; what cannot be fetched or tried out is refused with the reason", async () => {
  const { status, data } = await call("GET", "/voice/voices");
  expect([status, data.installing, data.error]).toEqual([200, null, undefined]);
  expect(data.voices.find((voice: any) => voice.id === "bg-BG-KalinaNeural")).toEqual({ id: "bg-BG-KalinaNeural", engine: "edge", lang: "bg", name: "Kalina", gender: "female", accent: "Bulgarian", online: true, installed: true });
  expect(data.voices.find((voice: any) => voice.id === "en_US-amy-medium")).toMatchObject({ online: false, installed: false, sizeMb: 63 });
  expect([data.models.map((model: any) => [model.id, model.installed])[0], data.downloads]).toEqual([["govorbg", false], []]);
  // The program is not installed in this home, so what is asked for properly ends there.
  const refusals: [string, unknown, number, RegExp][] = [
    ["/voice/voices/install", { id: "../../evil" }, 400, /no such voice/],
    ["/voice/voices/install", { id: "en-US-AvaNeural" }, 400, /no such voice/],
    ["/voice/voices/install", { id: "en_US-amy-medium" }, 409, /not installed/],
    ["/voice/voices/install", { id: "govorbg" }, 409, /not installed/],
    ["/voice/voices/remove", { id: "../../evil" }, 400, /no such voice/],
    ["/voice/voices/remove", {}, 400, /no such voice/],
    ["/voice/preview", { lang: "en", engine: "edge", voice: "en-US-NobodyNeural" }, 400, /no such voice/],
    ["/voice/preview", { lang: "bg", engine: "edge", voice: "en-US-AvaNeural" }, 400, /for that language/],
    ["/voice/preview", { lang: "en", engine: "edge", voice: "en-US-AvaNeural", text: "a".repeat(301) }, 400, /too long/],
    ["/voice/preview", { lang: "en", engine: "edge", voice: "en-US-AvaNeural" }, 409, /not installed/],
  ];
  for (const [path, body, code, words] of refusals) {
    const refused = await call("POST", path, body);
    expect([JSON.stringify(body).slice(0, 90), refused.status, refused.data.error]).toEqual([JSON.stringify(body).slice(0, 90), code, expect.stringMatching(words)]);
  }
  expect((await call("GET", "/voice/voices", undefined, {})).status).toBe(401);
});

test("her display starts empty, and what cannot be opened is refused", async () => {
  expect((await call("GET", "/voice/display")).data).toMatchObject({ open: false });
  for (const path of ["/voice/display", "/voice/cards"]) expect([path, (await call("GET", path, undefined, {})).status]).toEqual([path, 401]);
  expect((await call("POST", "/voice/display", { open: true })).status).toBe(400);
  expect((await call("POST", "/voice/open", { url: "file:///C:/Windows" })).status).toBe(400);
  // Only looked up: nothing is started, whatever this computer has.
  expect((await call("POST", "/voice/open", { program: "no such program 5f1c", start: false })).data.name).toBeUndefined();
  expect((await call("POST", "/voice/media", { target: "eject" })).status).toBe(400);
});

test("an agent's token reaches none of it", async () => {
  // The stand-in agent asks with the token a worker is really given; "../" leaves its own /coord routes.
  const { id } = (await call("POST", "/tasks", { prompt: ["FAKE coord peers {}", ...POSTS.map((path) => `FAKE coord ..${path} {}`)].join("\n"), cwd: work, agent: "alpha" })).data;
  let task: any;
  for (const end = Date.now() + 30_000; Date.now() < end; await Bun.sleep(100)) {
    task = (await call("GET", `/tasks/${id}`)).data;
    if (["done", "failed"].includes(task.status)) break;
  }
  const lines = String(task.output).split("\n").filter((line) => line.startsWith("[coord ../"));
  expect(lines).toEqual(POSTS.map((path) => `[coord ..${path}] A worker's token does not allow this.`));
  expect(task.output).not.toContain("[coord peers] A worker"); // the token itself is good
  for (const path of POSTS) expect([path, (await call("POST", path, {}, {})).status]).toEqual([path, 401]);
});
const POSTS = ["/voice/stop", "/voice/confirm", "/voice/command", "/voice/memory", "/voice/memory/forget", "/voice/reminders", "/voice/reminders/cancel", "/voice/owner/enrol", "/voice/owner/cancel", "/voice/owner/forget", "/voice/voices/install", "/voice/voices/stop", "/voice/voices/remove", "/voice/preview", "/voice/display", "/voice/open", "/voice/media"];
