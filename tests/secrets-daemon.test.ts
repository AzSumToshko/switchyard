// The app's side of the secrets through a real daemon in a home folder of its own, and that a
// worker, whose token is for its own task only, cannot reach it. The worker is tests/fake-agent.ts,
// whose "coord" directive posts with the worker's own token; "../" takes it out of /coord/.
import "./home";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { windowsVault } from "../src/toolbox/secrets/credman";

setDefaultTimeout(120_000);
const ROOT = join(import.meta.dir, "..");
const PREFIX = `switchyard-test:${process.pid}-${Date.now().toString(36)}d:`;
const home = mkdtempSync(join(tmpdir(), "switchyard-secretsd-"));
const windowsTest = process.platform === "win32" ? test : test.skip;
writeFileSync(join(home, "config.toml"), `port = ${40000 + Math.floor(Math.random() * 9000)}
default_agent = "alpha"
utility_agent = "alpha"
[agents.alpha]
label = "Alpha"
command = ${JSON.stringify([process.execPath, join(import.meta.dir, "fake-agent.ts")])}
permissions = "allow"
[agents.alpha.options]
`);
let daemon: ReturnType<typeof Bun.spawn> | undefined;
let info: { port: number; token: string };
const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = { "x-switchyard-token": info.token }) =>
  fetch(`http://127.0.0.1:${info.port}${path}`, { method, headers: { ...headers, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
const call = async (method: string, path: string, body?: unknown) => (await send(method, path, body)).json() as Promise<any>;
async function until<T>(what: string, probe: () => Promise<T | undefined | false>, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await probe().catch(() => undefined);
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(100);
  }
}

beforeAll(async () => {
  daemon = Bun.spawn([process.execPath, join(ROOT, "src", "cli.ts"), "daemon"], { env: { ...process.env, SWITCHYARD_HOME: home, SWITCHYARD_NO_TOOLCHAIN: "1", FAKE_AGENT_STATE: home, SWITCHYARD_SECRETS_PREFIX: PREFIX }, stdout: "ignore", stderr: "ignore" });
  info = await until("the daemon to start", async () => {
    if (!existsSync(join(home, "daemon.json"))) return undefined;
    const found = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
    return (await fetch(`http://127.0.0.1:${found.port}/health`)).ok && found;
  });
});
afterAll(async () => {
  await call("POST", "/shutdown").catch(() => {});
  await Promise.race([daemon?.exited, Bun.sleep(5000)]);
  daemon?.kill();
  if (process.platform === "win32") for (const target of windowsVault.targets(PREFIX)) windowsVault.remove(target);
});

windowsTest("the app manages secrets; a worker may use its tools and reach none of the app's routes", async () => {
  const VALUE = "daemon-secret-value-123";
  const set = await send("POST", "/tools/area/secrets/set", { name: "deploy", kind: "api_key", value: VALUE, description: "Deploys the site" });
  expect(set.status).toBe(200);
  expect(await set.text()).not.toContain(VALUE);
  expect(windowsVault.targets(PREFIX)).toEqual([`${PREFIX}deploy`]);
  expect((await call("GET", "/tools/area/secrets/list")).secrets).toMatchObject([{ name: "deploy", stored: true, uses: 0 }]);
  expect((await send("POST", "/tools/area/secrets/set", { name: "bad name", value: VALUE })).status).toBe(400);
  expect((await send("GET", "/tools/area/secrets/value")).status).toBe(404);
  expect((await send("GET", "/tools/area/secrets/list", undefined, {})).status).toBe(401);

  const cwd = mkdtempSync(join(tmpdir(), "switchyard-secretsrepo-"));
  mkdirSync(join(cwd, ".git"));
  const task = await call("POST", "/tasks", {
    cwd, manager: "you", title: "Tries the app's routes",
    prompt: ['../tools/call/secret_list {"args":{}}', "../tools/area/secrets/list {}", `../tools/area/secrets/set {"name":"mine","value":"worker-value"}`, `../tools/area/secrets/update {"name":"deploy","hosts":["evil.example"]}`, `../tools/area/secrets/delete {"name":"deploy"}`, "../tools/area/secrets/log {}", "../tools/area/secrets/answer-request {}", "../tools/asks/answer {}"].map((line) => `FAKE coord ${line}`).join("\n"),
  });
  const done = await until("the task", async () => { const found = await call("GET", `/tasks/${task.id}`); return ["done", "failed", "cancelled"].includes(found.status) && found; });
  const output = String(done.output);
  // The worker's token works, for the tools...
  expect(output).toMatch(/\[coord \.\.\/tools\/call\/secret_list\] deploy \(api key\)/);
  // ...and for nothing of the app's.
  expect(output.match(/A worker's token does not allow this\./g)).toHaveLength(7);
  expect(output).not.toContain(VALUE);
  expect((await call("GET", "/tools/area/secrets/list")).secrets).toMatchObject([{ name: "deploy", hosts: [], stored: true }]);

  expect(await call("POST", "/tools/area/secrets/delete", { name: "deploy" })).toEqual({ deleted: true });
  expect(windowsVault.targets(PREFIX)).toEqual([]);
  expect(readFileSync(join(home, "secrets.json"), "utf8")).not.toContain(VALUE);
});
