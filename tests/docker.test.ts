// Docker's answers as rows, the engine's client, and the state that follows the engine's events.
import "./home";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBody, splitTag } from "../src/docker/containers";
import { parseEndpoint, ref } from "../src/docker/engine";
import { composePath, containerRow, dependencies, envRows, hideSecrets, hostPath, knownFrom, localStack, portRows, stackRows, statOf } from "../src/docker/rows";
import { DockerService, engineStateOf } from "../src/docker/service";
import { startApart } from "../src/docker/desktop";
import { ownerOnly } from "../src/peer";
import { container, failure, fakeDocker } from "./docker-fake";

const open: { stop(): Promise<void> }[] = [];
const fake = (...args: Parameters<typeof fakeDocker>) => { const made = fakeDocker(...args); open.push(made); return made; };
afterEach(async () => { for (const one of open.splice(0)) await one.stop(); });

describe("reading Docker's answers", () => {
  test("a port on IPv4 and IPv6 is one port, and an exposed one that is published is not listed twice", () => {
    expect(portRows([{ IP: "0.0.0.0", PrivatePort: 80, PublicPort: 8099, Type: "tcp" }, { IP: "::", PrivatePort: 80, PublicPort: 8099, Type: "tcp" }, { PrivatePort: 80, Type: "tcp" }, { PrivatePort: 9000, Type: "tcp" }]))
      .toEqual([{ ip: "0.0.0.0", host: 8099, container: 80, proto: "tcp" }, { ip: "", host: null, container: 9000, proto: "tcp" }]);
  });
  test("a Windows folder is shown as Windows names it", () => {
    expect(hostPath("/run/desktop/mnt/host/c/Users/me/app")).toBe("C:\\Users\\me\\app");
    expect(hostPath("/var/lib/docker/volumes/x/_data")).toBe("/var/lib/docker/volumes/x/_data");
  });
  test("what needs looking at says so, and what was asked to stop does not", () => {
    const row = (more: Record<string, unknown>) => containerRow(container("a1", "x", more), undefined).problem;
    expect(row({ State: "exited", Status: "Exited (1) 3 hours ago" })).toBe("Exited with code 1");
    expect(row({ State: "exited", Status: "Exited (137) 3 hours ago" })).toBe("");
    expect(row({ State: "exited", Status: "Exited (0) 3 hours ago" })).toBe("");
    expect(row({ State: "running", Status: "Up 2 hours (unhealthy)" })).toBe("Unhealthy");
    expect(row({ State: "restarting", Status: "Restarting (1) 2 seconds ago" })).toBe("Keeps restarting");
  });
  test("secrets in the environment are known by their name or their value", () => {
    const rows = envRows(["POSTGRES_PASSWORD=hunter2", "NODE_ENV=production", "DATABASE_URL=postgres://app:hunter2@db/app", "GPG_KEY=7169605F62C751356D054A26A821E680E5FA6305", "PASSWORD_FILE=/run/secrets/x", "EMPTY_TOKEN="]);
    expect(Object.fromEntries(rows.map((row) => [row.name, row.secret]))).toEqual({ POSTGRES_PASSWORD: true, NODE_ENV: false, DATABASE_URL: true, GPG_KEY: false, PASSWORD_FILE: false, EMPTY_TOKEN: false });
    expect(JSON.stringify(hideSecrets({ Config: { Env: ["POSTGRES_PASSWORD=hunter2", "A=b"], Cmd: ["serve", "--token=abcdef123456"] } }))).not.toMatch(/hunter2|abcdef123456/);
  });
  test("processor and memory are worked out as docker stats does", () => {
    const raw = { read: "2026-01-01T00:00:02Z", cpu_stats: { cpu_usage: { total_usage: 300 }, system_cpu_usage: 2000, online_cpus: 4 }, precpu_stats: { cpu_usage: { total_usage: 200 }, system_cpu_usage: 1000 }, memory_stats: { usage: 1000, limit: 5000, stats: { inactive_file: 400 } }, networks: { eth0: { rx_bytes: 3000, tx_bytes: 100 } }, blkio_stats: { io_service_bytes_recursive: [{ op: "read", value: 50 }] }, pids_stats: { current: 3 } };
    const { stat } = statOf(raw, { at: Date.parse("2026-01-01T00:00:00Z"), rx: 1000, tx: 100, read: 0, write: 0 });
    expect(stat).toEqual({ cpu: 40, mem: 600, limit: 5000, rx: 1000, tx: 0, read: 25, write: 0, pids: 3 });
  });
  test("a stack: its services, what they wait for, and a migration that ended well does not make it partial", () => {
    const labels = (service: string, more = {}) => ({ Labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": service, ...more } });
    const raws = [container("a1", "shop-web-1", labels("web", { "com.docker.compose.depends_on": "db:service_healthy:false,migrate:service_completed_successfully:false" })), container("b1", "shop-db-1", labels("db")), container("c1", "shop-migrate-1", { ...labels("migrate"), State: "exited", Status: "Exited (0) 2 hours ago" })];
    const rows = raws.map((raw) => containerRow(raw, undefined));
    const [stack] = stackRows(raws, rows, [{ name: "shop", files: ["C:\\shop\\compose.yml"], folder: "C:\\shop", seenAt: 0 }, { name: "gone", files: [], folder: "", services: ["old"], seenAt: 0 }].reverse(), () => true).filter((row) => row.name === "shop");
    expect(stack).toMatchObject({ state: "running", running: 2, total: 3, fileMissing: false });
    expect(stack!.services.find((service) => service.name === "web")!.dependsOn).toEqual([{ service: "db", condition: "healthy" }, { service: "migrate", condition: "completed" }]);
    expect(dependencies(undefined)).toEqual([]);
    expect(stackRows([], [], [{ name: "gone", files: [], folder: "", services: ["old"], seenAt: 0 }], () => true)[0]).toMatchObject({ state: "down", fileMissing: true, services: [{ name: "old" }] });
  });
});

describe("what is handed to the engine", () => {
  test("addresses of engines", () => {
    expect(parseEndpoint("npipe:////./pipe/dockerDesktopLinuxEngine")).toEqual({ kind: "pipe", path: "\\\\.\\pipe\\dockerDesktopLinuxEngine" });
    expect(parseEndpoint("tcp://127.0.0.1:2375")).toEqual({ kind: "tcp", host: "127.0.0.1", port: 2375 });
    expect(parseEndpoint("ssh://root@host")).toBeUndefined();
  });
  test("a name cannot leave its place in the path", () => {
    expect(ref("ghcr.io/a/b:1")).toBe("ghcr.io/a/b:1");
    for (const bad of ["../../info", "a b", "a\r\nX: y", "", "-rf", "a?b=c", "a#b"]) expect(() => ref(bad)).toThrow();
  });
  test("an image's tag is not its registry's port", () => {
    expect(splitTag("localhost:5000/app")).toEqual(["localhost:5000/app", "latest"]);
    expect(splitTag("ghcr.io/a/b:1.2")).toEqual(["ghcr.io/a/b", "1.2"]);
  });
  test("a new container's ports, folders and limits", () => {
    const body = createBody({ image: "nginx", ports: [{ host: 8080, container: 80 }, { host: null, container: 53, proto: "udp" }], mounts: [{ type: "bind", source: "C:\\site", target: "/usr/share/nginx/html", readonly: true }], env: [{ name: "A", value: "b=c" }], memory: 1e9, cpus: 1.5, restart: "always" }) as any;
    expect(body.HostConfig).toMatchObject({ PortBindings: { "80/tcp": [{ HostIp: "", HostPort: "8080" }], "53/udp": [{ HostIp: "", HostPort: "" }] }, NanoCpus: 1.5e9, Memory: 1e9, RestartPolicy: { Name: "always" } });
    expect(body.Env).toEqual(["A=b=c"]);
    expect(() => createBody({ image: "x", ports: [{ host: 99999, container: 80 }] })).toThrow("not a port");
    expect(() => createBody({ image: "x", mounts: [{ type: "bind", source: "C:\\a", target: "data" }] })).toThrow("starts with /");
  });
});

describe("an engine that does not answer", () => {
  const about = { own: true, installed: true, backend: false, justStopped: false };
  test("is starting while Docker Desktop's backend runs, and not in the seconds after it was stopped", () => {
    expect(engineStateOf({ ...about, backend: true })).toBe("starting");
    expect(engineStateOf({ ...about, backend: true, justStopped: true })).toBe("stopped");
    expect(engineStateOf(about)).toBe("stopped");
  });
  test("is missing without Docker, unreachable elsewhere, and what Switchyard made it do until that is over", () => {
    expect(engineStateOf({ ...about, installed: false })).toBe("missing");
    expect(engineStateOf({ ...about, own: false })).toBe("unreachable");
    expect(engineStateOf({ ...about, backend: true, was: "stopping" })).toBe("stopping");
  });
});

describe("Docker Desktop", () => {
  test.skipIf(process.platform !== "win32")("goes on when the daemon that started it ends", async () => {
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    // A program in Docker Desktop's place, started by one in the daemon's place, which then ends.
    const daemon = Bun.spawn([process.execPath, "-e", `const { startApart } = await import(${JSON.stringify(join(import.meta.dir, "..", "src", "docker", "desktop.ts"))}); console.log(startApart([process.execPath, "-e", "await Bun.sleep(20000)"])); await Bun.sleep(300); process.exit(0);`], { stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true });
    const pid = Number(await new Response(daemon.stdout).text());
    await daemon.exited;
    await Bun.sleep(300);
    expect(pid).toBeGreaterThan(0);
    expect(alive(pid)).toBe(true);
    process.kill(pid);
  }, 20_000);
});

describe("following the engine", () => {
  test("a container that starts elsewhere shows up without asking again", async () => {
    const list = [container("a1", "web")];
    const { ask, events } = fake({ "GET /containers/json": () => list });
    const first = await ask("GET", "/state");
    expect(first.engine).toMatchObject({ state: "running", version: "29.0.0" });
    expect(first.containers).toHaveLength(1);
    const waiting = ask("GET", `/state?wait=1&have=${Object.entries({ ...(await ask("GET", "/state")).revs }).map(([part, rev]) => `${part}:${rev}`).join(",")}`);
    list.push(container("b1", "db"));
    events.send({ Type: "container", Action: "start", Actor: { ID: list[1]!.Id, Attributes: { name: "db" } }, time: 1 });
    let next = await waiting;
    for (let turn = 0; turn < 10 && !next.containers; turn++) next = await ask("GET", `/state?wait=1&have=${Object.entries(next.revs).map(([part, rev]) => `${part}:${rev}`).join(",")}`);
    expect(next.containers.map((row: { name: string }) => row.name)).toEqual(["db", "web"]);
    expect((await ask("GET", "/events")).events).toMatchObject([{ type: "container", action: "start", name: "db" }]);
  });
  test("listening begins before the lists are read, so nothing is missed in between", async () => {
    const { docker, asked } = fake();
    await docker.now();
    expect(asked.map((one) => one.path).filter((path) => path === "/events" || path === "/containers/json").slice(0, 2)).toEqual(["/events", "/containers/json"]);
  });
  test("an engine that refuses the first question is asked again, and nobody waits without end", async () => {
    let turn = 0;
    const { docker } = fake({ "GET /containers/json": () => (turn++ ? [container("a1", "web")] : Response.json({ message: "No such container: abc" }, { status: 500 })) });
    expect(await Promise.race([docker.now().then(() => docker.containers().map((row) => row.name)), Bun.sleep(4500)])).toEqual(["web"]);
  });
  test("one bad answer in between does not leave the lists empty", async () => {
    let busy = false;
    const { docker } = fake({ "GET /containers/json": () => [container("a1", "web")], "GET /info": () => (busy ? Response.json({ message: "context deadline exceeded" }, { status: 500 }) : {}) });
    await docker.now();
    busy = true;
    expect(await docker.look()).toBe(false);
    expect(docker.containers()).toHaveLength(0);
    busy = false;
    // The events went on all the while, so nothing else would have the lists read again.
    expect(await docker.look()).toBe(true);
    await docker.now();
    expect(docker.containers().map((row) => row.name)).toEqual(["web"]);
  });
  test("another context chosen in a terminal: the lists are that engine's", async () => {
    const config = mkdtempSync(join(tmpdir(), "docker-context-"));
    mkdirSync(join(config, "contexts", "meta", new Bun.CryptoHasher("sha256").update("other").digest("hex")), { recursive: true });
    writeFileSync(join(config, "contexts", "meta", new Bun.CryptoHasher("sha256").update("other").digest("hex"), "meta.json"), JSON.stringify({ Name: "other", Endpoints: { docker: { Host: "tcp://127.0.0.1:1" } } }));
    const was = { DOCKER_CONFIG: process.env.DOCKER_CONFIG, DOCKER_HOST: process.env.DOCKER_HOST, DOCKER_CONTEXT: process.env.DOCKER_CONTEXT };
    try {
      process.env.DOCKER_CONFIG = config;
      delete process.env.DOCKER_HOST;
      delete process.env.DOCKER_CONTEXT;
      const other = fake({ "GET /containers/json": () => [container("b1", "there")] });
      const { docker } = fake({ "GET /containers/json": () => [container("a1", "here")] });
      await docker.now();
      expect(docker.containers().map((row) => row.name)).toEqual(["here"]);
      writeFileSync(join(config, "config.json"), JSON.stringify({ currentContext: "other" }));
      (docker as unknown as { options: { engine: unknown } }).options.engine = other.engine;
      await docker.look();
      await docker.now();
      expect(docker.containers().map((row) => row.name)).toEqual(["there"]);
    } finally {
      for (const [name, value] of Object.entries(was)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  test("a reading that began earlier and ends later does not bring back what is gone", async () => {
    let list = [container("a1", "web"), container("b1", "db")];
    let go = () => {};
    const held = new Promise<void>((resolve) => (go = resolve));
    const { docker } = fake({ "GET /containers/json": () => list, "GET /containers/:id/json": async (_asked, [id]) => { if (id!.startsWith("c1")) await held; return { State: {}, Config: {} }; } });
    await docker.now();
    list = [...list, container("c1", "slow")];
    const earlier = docker.readContainers();
    await Bun.sleep(50);
    list = [container("a1", "web")];
    await docker.readContainers();
    go();
    await earlier;
    expect(docker.containers().map((row) => row.name)).toEqual(["web"]);
  });
  test("a job's lines are no news about the stacks, its beginning and its end are", async () => {
    const { docker } = fake();
    await docker.now();
    await Bun.sleep(100); // the first reading is over
    const service = docker as unknown as { stacksChanged(): void };
    const looked = service.stacksChanged.bind(docker);
    let turns = 0;
    service.stacksChanged = () => { turns++; looked(); };
    const { id } = docker.jobs.start({ kind: "stack", title: "Build shop", target: { type: "stack", id: "shop" } }, async (job) => { for (let line = 0; line < 500; line++) job.say(`line ${line}`); await Bun.sleep(5); });
    await docker.jobs.ended(id);
    expect(turns).toBe(2);
  });
  test("an action on several says which of them failed and why", async () => {
    const list = [container("a1", "web"), container("b1", "db")];
    const { ask, asked } = fake({ "GET /containers/json": () => list, "POST /containers/:id/stop": (_asked, [id]) => (id!.startsWith("b1") ? Response.json({ message: "cannot stop container: permission denied" }, { status: 500 }) : null) });
    await ask("GET", "/state");
    const answer = await ask("POST", "/containers/action", { ids: ["web", "db"], action: "stop" });
    expect(answer.done).toEqual([list[0]!.Id]);
    expect(answer.failed).toEqual([{ id: list[1]!.Id, name: "db", error: "Cannot stop container: permission denied." }]);
    expect(asked.filter((one) => one.path.endsWith("/stop"))).toHaveLength(2);
    expect(await failure(ask("POST", "/containers/action", { ids: ["nobody"], action: "stop" }))).toContain("There is no container called nobody");
    expect(await failure(ask("POST", "/containers/action", { ids: ["web"], action: "exec" }))).toContain("not something");
  });
  test("a container whose start fails is taken away again", async () => {
    const { ask, asked } = fake({ "POST /containers/create": () => ({ Id: "c1" }), "POST /containers/:id/start": () => Response.json({ message: "driver failed: port is already allocated" }, { status: 500 }), "DELETE /containers/:id": () => null });
    await ask("GET", "/state");
    expect(await failure(ask("POST", "/containers/run", { image: "nginx" }))).toContain("port is already allocated");
    expect(asked.some((one) => one.method === "DELETE" && one.path === "/containers/c1")).toBe(true);
  });
  test("everything about Docker is the app's alone", () => {
    for (const path of ["/docker/state", "/docker/containers/inspect", "/docker/containers/run", "/docker/exec/open"]) { expect(ownerOnly("GET", path)).toBe(true); expect(ownerOnly("POST", path)).toBe(true); }
  });
});

// A container's labels come with its image as much as from compose: anyone's text. A path in them
// that names another computer would make Windows sign in there, and one of tens of thousands of
// characters ends Bun. Neither may reach the file system. The host's name ends in .invalid, which
// never resolves, and the file system is a counting function, so nothing is contacted to find out.
describe("paths that a container's labels name", () => {
  const SHARE = "\\\\nohost.invalid\\share";
  const LONG = `C:\\shop\\${"x".repeat(60_000)}\\compose.yml`;
  const refused = [`${SHARE}\\compose.yml`, "//nohost.invalid/share/compose.yml", "\\\\?\\UNC\\nohost.invalid\\share\\compose.yml", "\\\\.\\pipe\\compose.yml", "\\??\\UNC\\nohost.invalid\\share\\compose.yml", "\\\\?\\C:\\shop\\compose.yml", "\\shop\\compose.yml", "compose.yml", `C:\\shop\\${"x".repeat(1100)}.yml`, LONG];
  const labels = { "com.docker.compose.project": "shop", "com.docker.compose.service": "web", "com.docker.compose.project.config_files": [...refused, "C:\\shop\\compose.yml"].join(","), "com.docker.compose.project.working_dir": SHARE, "com.docker.compose.project.environment_file": `${SHARE}\\.env,${LONG}` };

  test("only a plain path on this computer's drives is taken", () => {
    for (const path of refused) expect(composePath(path)).toBe(false);
    expect(composePath("C:\\shop\\compose.yml")).toBe(true);
    const [stack] = knownFrom([container("a1", "shop-web-1", { Labels: labels })]);
    expect(stack).toMatchObject({ name: "shop", files: ["C:\\shop\\compose.yml"], folder: "", envFiles: [] });
  });
  test("a saved stack that names one is listed without the file system being asked about it", () => {
    const asked: string[] = [];
    const exists = (path: string) => { asked.push(path); return true; };
    const rows = stackRows([], [], [{ name: "far", files: [`${SHARE}\\compose.yml`], folder: SHARE, seenAt: 0 }, { name: "long", files: [LONG], folder: "", seenAt: 0 }, { name: "both", files: ["C:\\shop\\compose.yml", `${SHARE}\\b.yml`], folder: "C:\\shop", seenAt: 0 }], exists);
    expect(rows.map((row) => [row.name, row.fileMissing])).toEqual([["both", true], ["far", true], ["long", true]]);
    expect(asked).toEqual(["C:\\shop\\compose.yml"]);
    expect(localStack({ name: "far", files: [`${SHARE}\\compose.yml`, LONG], folder: SHARE, envFiles: [`${SHARE}\\.env`], seenAt: 0 })).toEqual({ name: "far", files: [], folder: "", envFiles: [], seenAt: 0 });
  });
  test("the service keeps none of them, and drops those an earlier version saved", async () => {
    const { ask, docker } = fake({ "GET /containers/json": () => [container("a1", "shop-web-1", { Labels: { ...labels, "com.docker.compose.project.config_files": `${SHARE}\\compose.yml,${LONG}` } })] });
    await ask("GET", "/state");
    expect(docker.stacks().find((row) => row.name === "shop")).toMatchObject({ files: [], folder: "", fileMissing: true });
    expect(JSON.stringify(docker.settings.stacks)).not.toContain("nohost");
    const path = join(mkdtempSync(join(tmpdir(), "docker-saved-")), "docker.json");
    writeFileSync(path, JSON.stringify({ stacks: [{ name: "old", files: [`${SHARE}\\compose.yml`, LONG, "C:\\shop\\compose.yml"], folder: SHARE, envFiles: [LONG], seenAt: 1 }] }));
    const again = new DockerService({ path, engine: fake().engine });
    expect(again.knownStack("old")).toEqual({ name: "old", files: ["C:\\shop\\compose.yml"], folder: "", envFiles: [], seenAt: 1 });
    again.stop();
  });
});
