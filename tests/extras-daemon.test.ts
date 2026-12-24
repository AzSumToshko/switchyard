// The extras through a real daemon in a home folder of its own: a schedule started by a web
// request, the machine profile as a tool, a resource and an app route, the notes, and the kill switch.
import "./home";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

setDefaultTimeout(60_000);
const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const home = mkdtempSync(join(tmpdir(), "switchyard-extrasd-"));
const work = mkdtempSync(join(tmpdir(), "switchyard-extraswork-"));
writeFileSync(join(home, "config.toml"), `port = ${40000 + Math.floor(Math.random() * 9000)}
default_agent = "alpha"
utility_agent = "alpha"
[agents.alpha]
label = "Alpha"
command = ${JSON.stringify([process.execPath, join(import.meta.dir, "fake-agent.ts")])}
permissions = "allow"
[agents.alpha.options]
`);
// A profile made a moment ago, so the daemon does not look the whole computer up for this test.
writeFileSync(join(home, "machine-profile.json"), JSON.stringify({ at: Date.now(), os: { name: "Windows 11 Pro", version: "test", host: "TESTBOX", user: "ana", timezone: "Europe/Sofia" }, hardware: { cpu: "A processor", cores: 8, memoryGb: 32, gpus: [], disks: [] }, screens: [], tools: [{ name: "git", version: "2.47.0", path: "C:\\git.exe" }], sshHosts: [{ name: "home" }], browsers: [], editors: [], office: [] }));
const env = { ...process.env, SWITCHYARD_HOME: home, SWITCHYARD_NO_TOOLCHAIN: "1", FAKE_AGENT_STATE: home } as Record<string, string>;
let daemon: ReturnType<typeof Bun.spawn> | undefined;
let info: { port: number; token: string };

const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
  const res = await fetch(`http://127.0.0.1:${info.port}${path}`, { method, headers: { "x-switchyard-token": info.token, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: (await res.json()) as any };
};
/** As a script elsewhere would: no token, only the address. */
const hook = async (path: string, body = "", method = "POST", token: string | null = info.token) => {
  const res = await fetch(`http://127.0.0.1:${info.port}${path}`, { method, body: method === "GET" ? undefined : body, headers: token ? { "x-switchyard-token": token } : {} });
  return { status: res.status, data: (await res.json()) as any };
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

describe("a schedule's web address", () => {
  test("starts its task with the request's body, and nothing else gets in", async () => {
    const [saved] = (await call("POST", "/schedules", { schedules: [{ name: "Deploy failed", prompt: "Look at what failed.", cwd: work, agent: "alpha", trigger: { type: "webhook" } }] })).data;
    const address = `/hooks/${saved.id}/${saved.trigger.secret}`;
    expect((await hook(`/hooks/${saved.id}/${"x".repeat(24)}`, "a")).status).toBe(404);
    expect((await hook(`/hooks/unknown/${saved.trigger.secret}`, "a")).status).toBe(404);
    // Like every route, it needs the daemon's token: the right address alone is not enough.
    expect((await hook(address, "a", "POST", null)).status).toBe(401);
    expect((await hook(address, "", "GET")).status).toBe(404);
    // The secret opens this one address and nothing more.
    expect((await hook("/schedules", "{}", "POST", null)).status).toBe(401);

    const started = await hook(address, '{"service":"shop","error":"exit 1"}');
    expect(started.status).toBe(202);
    expect(started.data.started).toBe(true);
    const task = (await call("GET", `/tasks/${started.data.task}`)).data;
    expect(task.title).toBe("Deploy failed");
    expect(task.prompt).toStartWith("Look at what failed.");
    expect(task.prompt).toContain('{"service":"shop","error":"exit 1"}');

    // The kill switch holds it back too.
    for (let i = 0; i < 200 && !["done", "failed"].includes((await call("GET", `/tasks/${started.data.task}`)).data.status); i++) await Bun.sleep(100);
    await call("POST", "/tools/freeze", { frozen: true, reason: "test" });
    const held = await hook(address, "again");
    expect(held).toMatchObject({ status: 200, data: { started: false } });
    expect(held.data.reason).toContain("agents are stopped");
    // Looking is still allowed while agents are stopped; changing is not.
    expect((await call("POST", "/tools/call/machine_profile", { args: {} })).data.isError).toBeFalsy();
    expect((await call("POST", "/tools/call/excel", { args: { action: "write_range", values: [[1]] } })).data.text).toContain("stopped all agents");
    expect((await call("POST", "/tools/call/outlook", { args: { action: "send", to: "a@example.com" } })).data.text).toContain("stopped all agents");
    await call("POST", "/tools/freeze", { frozen: false });
  });
});

describe("the machine profile", () => {
  test("the app reads it, keeps the user's notes, and sees the area's state", async () => {
    expect((await call("POST", "/tools/area/extras/notes", { notes: "The homelab `home` answers only on HomeNet_5GHz." })).data.notes).toContain("homelab");
    expect(readFileSync(join(home, "machine-notes.md"), "utf8")).toContain("HomeNet_5GHz");
    const got = (await call("GET", "/tools/area/extras/profile")).data;
    expect(got.profile.os.host).toBe("TESTBOX");
    expect(got.text).toContain("git 2.47.0");
    expect((await call("POST", "/tools/area/extras/notes", { notes: 5 })).status).toBe(400);
    expect((await call("GET", "/tools/area/extras/nothing")).status).toBe(404);
    const view = (await call("GET", "/tools/view")).data.areas.extras;
    expect(view.voice.available).toBe(false);
    expect(view.profile.notes).toBe(true);
    expect(view.profile.ageMs).toBeLessThan(120_000);
  });

  test("an agent gets it as a tool and as a resource", async () => {
    const client = new Client({ name: "extras-test", version: "1" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "tools", "mcp"], env, cwd: work, stderr: "ignore" }));
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      for (const name of ["speak", "listen", "machine_profile", "excel", "word", "outlook", "powerpoint"]) expect(names).toContain(name);
      expect((await client.listResources()).resources.map((resource) => resource.uri)).toContain("switchyard://machine");
      const read = await client.readResource({ uri: "switchyard://machine" });
      expect((read.contents[0] as { text: string }).text).toContain("TESTBOX");
      expect((read.contents[0] as { text: string }).text).toContain("HomeNet_5GHz");
      const refused = (await client.callTool({ name: "listen", arguments: { prompt: "Hello?" } })) as { isError?: boolean; content: { text: string }[] };
      expect(refused.isError).toBe(true);
      expect(refused.content[0]!.text).toContain("Settings > Catalina");
    } finally {
      await client.close();
    }
  });
});

test("the test's home folder was used", () => expect(existsSync(join(home, "schedules.json"))).toBe(true));
