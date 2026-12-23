// The browser's routes through a real daemon in a home folder of its own: who may use them, the
// extension's way in, and that the command line prints what the user needs.
import "./home";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

setDefaultTimeout(90_000);
const ROOT = join(import.meta.dir, "..");
const home = mkdtempSync(join(tmpdir(), "switchyard-browserd-"));
writeFileSync(join(home, "config.toml"), `port = ${40000 + Math.floor(Math.random() * 9000)}\n`);
const env = { ...process.env, SWITCHYARD_HOME: home, SWITCHYARD_NO_TOOLCHAIN: "1" };
let daemon: ReturnType<typeof Bun.spawn> | undefined;
let info: { port: number; token: string };
const ask = (path: string, options: { method?: string; body?: unknown; token?: string } = {}) => fetch(`http://127.0.0.1:${info.port}${path}`, { method: options.method ?? "GET", headers: { "x-switchyard-token": options.token ?? info.token, "content-type": "application/json" }, body: options.body ? JSON.stringify(options.body) : undefined });

beforeAll(async () => {
  daemon = Bun.spawn([process.execPath, join(ROOT, "src", "cli.ts"), "daemon"], { env, stdout: "ignore", stderr: "ignore" });
  for (const end = Date.now() + 60_000; Date.now() < end; await Bun.sleep(100)) {
    if (!existsSync(join(home, "daemon.json"))) continue;
    info = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
    if ((await fetch(`http://127.0.0.1:${info.port}/health`).catch(() => undefined))?.ok) return;
  }
  throw new Error("the daemon did not start");
});
afterAll(async () => {
  await ask("/shutdown", { method: "POST" }).catch(() => {});
  await Promise.race([daemon?.exited, Bun.sleep(5000)]);
  daemon?.kill();
});

test("the routes need the daemon's token, and the extension gets in with the pairing code alone", async () => {
  for (const path of ["/tools/browser/extension", "/tools/browser/stream?key=x"]) expect((await ask(path, { token: "nope" })).status).toBe(401);
  expect((await ask("/tools/browser/input", { method: "POST", body: { type: "click" }, token: "nope" })).status).toBe(401);
  expect((await ask("/tools/browser/stream?key=x")).status).toBe(404);
  expect((await ask("/tools/browser/input", { method: "POST", body: { key: "x", type: "click" } })).status).toBe(400);
  expect((await ask("/tools/browser/link")).status).toBe(403);
  const given = (await (await ask("/tools/browser/extension")).json()) as any;
  expect(given.code.startsWith(`${info.port}-`)).toBe(true);
  expect(given.folder.startsWith(home)).toBe(true);
  const secret = given.code.split("-")[1];
  const ws = new WebSocket(`ws://127.0.0.1:${info.port}/tools/browser/link`, { headers: { origin: "chrome-extension://abc" } } as any);
  const welcome = await new Promise<any>((done, fail) => {
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.type === "challenge") ws.send(JSON.stringify({ type: "hello", nonce: "n", install: "i", browser: "chrome", version: "1", proof: createHmac("sha256", secret).update(`extension:${message.nonce}:n`).digest("hex") }));
      else done(message);
    });
    ws.addEventListener("close", () => fail(new Error("closed")));
  });
  expect(welcome.type).toBe("welcome");
  const view = (await (await ask("/tools/view")).json()) as any;
  expect(view.browserExtras).toMatchObject({ connected: [{ browser: "chrome" }], attached: [], handoffs: [], downloads: [] });
  const cli = Bun.spawnSync([process.execPath, join(ROOT, "src", "cli.ts"), "tools", "browser"], { env });
  const said = cli.stdout.toString();
  expect(said).toContain("Connected now: chrome");
  expect(said).toContain(given.code);
  expect(Bun.spawnSync([process.execPath, join(ROOT, "src", "cli.ts"), "tools", "browser", "firefox"], { env }).exitCode).toBe(2);
  ws.close();
});
