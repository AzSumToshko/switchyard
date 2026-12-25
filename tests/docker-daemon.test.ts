// The Docker routes through a real daemon: there for whoever holds the token when run from source
// (a developer), for nobody without it, and never for a worker. Its Docker is a made-up engine.
import "./home";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { container, fakeDocker } from "./docker-fake";

const home = mkdtempSync(join(tmpdir(), "docker-daemon-"));
const engine = fakeDocker({ "GET /containers/json": () => [container("a1", "web")] });
let child: ReturnType<typeof Bun.spawn>;
let base = "";
let token = "";

beforeAll(async () => {
  const at = engine.engine.endpoint as { host: string; port: number };
  child = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "cli.ts"), "daemon"], {
    env: { ...process.env, SWITCHYARD_HOME: home, SWITCHYARD_NO_TOOLCHAIN: "1", DOCKER_HOST: `tcp://${at.host}:${at.port}`, DOCKER_CONFIG: join(home, "no-docker-config") },
    stdout: "ignore", stderr: "ignore", stdin: "ignore", windowsHide: true,
  });
  const file = join(home, "daemon.json");
  for (let turn = 0; turn < 300 && !base; turn++) {
    await Bun.sleep(100);
    if (!existsSync(file)) continue;
    const info = JSON.parse(readFileSync(file, "utf8")) as { port: number; token: string };
    base = `http://127.0.0.1:${info.port}`;
    token = info.token;
  }
}, 40_000);
afterAll(async () => {
  await fetch(`${base}/shutdown`, { method: "POST", headers: { "x-switchyard-token": token } }).catch(() => {});
  await Promise.race([child.exited, Bun.sleep(4000)]);
  child.kill();
  await engine.stop();
});

const ask = (path: string, headers: Record<string, string> = { "x-switchyard-token": token }) => fetch(`${base}${path}`, { headers });

test("the state, from the engine Docker is set to", async () => {
  const state = (await (await ask("/docker/state")).json()) as { engine: { state: string; context: string }; containers: { name: string }[] };
  expect(state.engine).toMatchObject({ state: "running", context: "default" });
  expect(state.containers.map((row) => row.name)).toEqual(["web"]);
}, 20_000);
test("nothing without the token, and errors in words", async () => {
  expect((await ask("/docker/state", {})).status).toBe(401);
  expect((await ask("/docker/state", { "x-switchyard-token": token, host: "evil.example" })).status).toBe(421);
  const missing = await ask("/docker/containers/inspect?id=nobody");
  expect(missing.status).toBe(404);
  expect(((await missing.json()) as { error: string }).error).toBe("There is no container called nobody.");
});
