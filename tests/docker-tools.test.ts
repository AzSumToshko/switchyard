// The agents' Docker tools: what they may reach, what they hide, and what they say.
import { TEST_HOME } from "./home";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { area, mountArg, mountedOutside, portArg, redactLines, sinceMs } from "../src/toolbox/docker/index";
import type { Caller } from "../src/toolbox/outputs";
import type { Toolbox } from "../src/toolbox/service";
import { allowedWhileFrozen, riskOf } from "../src/toolbox/tooldef";
import { container, failure, fakeDocker, feed, frame } from "./docker-fake";

const project = join(TEST_HOME, "docker-project");
mkdirSync(join(project, "data"), { recursive: true });
const caller: Caller = { key: "task-1", label: "Checkout page", taskId: "1", cwd: project, roots: [project] };
const open: { stop(): Promise<void> }[] = [];
afterEach(async () => { for (const one of open.splice(0)) await one.stop(); });

function tools(answers: Parameters<typeof fakeDocker>[0] = {}) {
  const fake = fakeDocker(answers);
  open.push(fake);
  const box = { docker: fake.docker, onFreeze: () => {} } as unknown as Toolbox;
  return { ...fake, call: async (name: string, args: Record<string, unknown> = {}) => area.tools.find((tool) => tool.name === name)!.run(box, caller, args) };
}
const tool = (name: string) => area.tools.find((entry) => entry.name === name)!;

describe("how much a Docker tool may do", () => {
  test("looking is looking, pushing reaches outside, removing changes the computer", () => {
    expect(riskOf(tool("docker"), { action: "logs" })).toBe("observe");
    expect(riskOf(tool("docker_control"), { action: "stop" })).toBe("act");
    // A tool of its own: allowing an agent to build or pull must not allow it to publish.
    expect(riskOf(tool("docker_push"), {})).toBe("outward");
    expect(riskOf(tool("docker_image"), { action: "pull" })).toBe("act");
    expect(JSON.stringify([tool("docker_image").schema.action, tool("docker_build").schema])).not.toContain("push");
    expect(riskOf(tool("docker_files"), { action: "read" })).toBe("observe");
    expect(riskOf(tool("docker_volume"), { action: "restore", replace: true })).toBe("system");
    expect(riskOf(tool("docker_remove"), { what: "volume" })).toBe("system");
  });
  test("what runs programs as a shell does follows the shell's rule and asks first", () => {
    // A compose file names any command and any folder, as docker run does.
    for (const name of ["docker_exec", "docker_run", "docker_compose", "docker_build"]) expect(tool(name)).toMatchObject({ shellLike: true, asksFirst: true });
    expect(tool("docker_control").shellLike).toBeUndefined();
    expect(JSON.stringify(tool("docker_control").schema.action)).not.toContain("up");
  });
  test("under the kill switch only looking at this computer goes on", () => {
    expect(allowedWhileFrozen(tool("docker"), { action: "logs" })).toBe(true);
    expect(allowedWhileFrozen(tool("docker"), { action: "search", name: "nginx" })).toBe(false);
    expect(allowedWhileFrozen(tool("docker_exec"), { name: "web", command: "ls" })).toBe(false);
  });
});

describe("what an agent can reach", () => {
  test("only folders of its own project are mounted", () => {
    expect(mountArg(caller, "./data:/data:ro")).toEqual({ type: "bind", source: join(project, "data"), target: "/data", readonly: true });
    expect(mountArg(caller, "pgdata:/var/lib/postgresql/data")).toEqual({ type: "volume", source: "pgdata", target: "/var/lib/postgresql/data", readonly: false });
    for (const bad of ["C:\\:/host", "..\\..:/host", "C:\\Users:/host", "//var/run/docker.sock:/var/run/docker.sock", "/var/run/docker.sock:/var/run/docker.sock"]) expect(() => mountArg(caller, bad)).toThrow(/cannot be mounted|is not a mount/);
  });
  test("a folder of the computer mounted into a container is not a way out of the project", () => {
    const mounts = [{ type: "bind" as const, name: "", source: "C:\\Users\\someone", target: "/host", writable: true }, { type: "bind" as const, name: "", source: join(project, "data"), target: "/host/data", writable: true }, { type: "volume" as const, name: "db", source: "", target: "/db", writable: true }];
    expect(mountedOutside(caller, mounts, "/host/.ssh/config")).toBe("C:\\Users\\someone");
    expect(mountedOutside(caller, mounts, "/host/data/x.txt")).toBeUndefined();
    expect(mountedOutside(caller, mounts, "/db/x")).toBeUndefined();
    expect(mountedOutside(caller, mounts, "/hostile/x")).toBeUndefined();
    // The same place, written differently; and a copy, which goes into everything below.
    for (const path of ["/db/../host/x", "//host/x", "/./host"]) expect(mountedOutside(caller, mounts, path)).toBe("C:\\Users\\someone");
    expect(mountedOutside(caller, mounts, "/")).toBeUndefined();
    expect(mountedOutside(caller, mounts, "/", true)).toBe("C:\\Users\\someone");
    expect(mountedOutside(caller, mounts, "/db", true)).toBeUndefined();
  });
  const windows = { Type: "bind", Source: "/run/desktop/mnt/host/c/Users/someone", Destination: "/host", RW: true };
  test("nor is a link in the container, or a copy into the folder above it", async () => {
    const stat = (mode: number, linkTarget = "") => new Response(null, { headers: { "x-docker-container-path-stat": Buffer.from(JSON.stringify({ name: "x", size: 1, mode, linkTarget })).toString("base64") } });
    // One that does not run: the engine is asked where its folders lead.
    const { call, asked } = tools({ "GET /containers/json": () => [container("a1", "off", { State: "exited", Status: "Exited (0) 1 hour ago", Mounts: [windows] })], "HEAD /containers/:id/archive": ({ query }) => (query.get("path") === "/link" ? stat(0x08000000 + 0o777, "/host") : stat(0x80000000 + 0o755)) });
    mkdirSync(join(project, "host"), { recursive: true });
    for (const args of [{ action: "read", path: "/host/.ssh/id_rsa" }, { action: "read", path: "/link/.ssh/id_rsa" }, { action: "list", path: "/tmp/../host" }, { action: "write", path: "/link/x", text: "x" }, { action: "copy_out", path: "/", local: "out" }, { action: "copy_in", path: "/", local: "host" }]) {
      expect(await failure(call("docker_files", { name: "off", ...args }) as Promise<unknown>)).toContain("C:\\Users\\someone on this computer, which is outside your project");
    }
    expect(asked.some((one) => one.path.endsWith("/archive") && one.method !== "HEAD")).toBe(false);
    // One that runs is asked itself: it knows that /proc/1/root is its own top.
    const running = tools({ "GET /containers/json": () => [container("b1", "web", { Mounts: [windows] })], "POST /containers/:id/exec": () => ({ Id: "e1" }), "GET /exec/:id/json": () => ({ Running: false, ExitCode: 0 }) });
    running.engine.hijack = async () => ({ write() {}, close() {}, chunks: (async function* () { yield frame(1, "/host/.ssh\0/host\0"); })() });
    expect(await failure(running.call("docker_files", { action: "read", name: "web", path: "/proc/1/root/host/.ssh" }) as Promise<unknown>)).toContain("outside your project");
  });
  test("a volume that is only another name for a folder of the computer is that folder", async () => {
    const { call, asked } = tools({ "GET /containers/json": () => [container("a1", "web", { State: "exited", Status: "Exited (0) 1 hour ago", Mounts: [{ Type: "volume", Name: "homes", Source: "/var/lib/docker/volumes/homes/_data", Destination: "/data", RW: true }] })], "GET /volumes": () => ({ Volumes: [{ Name: "homes" }] }), "GET /volumes/:name": () => ({ Name: "homes", Driver: "local", Options: { type: "none", o: "bind", device: "/run/desktop/mnt/host/c/Users/someone" } }), "HEAD /containers/:id/archive": () => new Response(null, { status: 404 }) });
    for (const [name, args] of [["docker_files", { action: "read", volume: "homes", path: "/x" }], ["docker_files", { action: "read", name: "web", path: "/data/x" }], ["docker_volume", { action: "backup", name: "homes" }], ["docker_volume", { action: "clone", name: "homes", to: "mine" }], ["docker_volume", { action: "restore", name: "homes", file: "x.tar.gz", replace: true }], ["docker_run", { image: "alpine", mounts: ["homes:/x"] }]] as const) {
      expect(await failure(call(name, args) as Promise<unknown>)).toContain("C:\\Users\\someone on this computer, which is outside your project");
    }
    expect(asked.some((one) => one.method === "POST")).toBe(false);
  });
  test("a name that begins like some id is not that id", async () => {
    const image = (id: string, tag: string) => ({ Id: `sha256:${id.padEnd(64, "0")}`, RepoTags: [tag], RepoDigests: [], Created: 1, Size: 10 });
    const { call, asked } = tools({ "GET /images/json": () => [image("db12", "keep:1"), image("cafe12", "other:1"), image("77aa", "cafe:latest")], "DELETE /images/:id": () => [], "POST /images/:id/tag": () => null, "GET /networks": () => [{ Id: "db".padEnd(64, "1"), Name: "shop_default" }], "DELETE /networks/:id": () => null });
    expect((await call("docker_remove", { what: "image", name: "db" })).text).toContain("There is no image db here");
    expect(await failure(call("docker_remove", { what: "network", name: "db" }) as Promise<unknown>)).toContain("There is no network called db");
    expect(await failure(call("docker_image", { action: "tag", ref: "db", new_ref: "x:1" }) as Promise<unknown>)).toContain("There is no image db here");
    expect(asked.filter((one) => one.method !== "GET" && one.method !== "HEAD")).toEqual([]);
    // The one that has the name, not one before it whose id begins so.
    expect((await call("docker_remove", { what: "image", name: "cafe" })).isError).toBeFalsy();
    expect(asked.filter((one) => one.method === "DELETE").map((one) => one.path)).toEqual(["/images/cafe:latest"]);
  });
  test("a port is opened to this computer only, unless an address is named", () => {
    expect(portArg("8080:80")).toEqual({ ip: "127.0.0.1", host: 8080, container: 80, proto: "tcp" });
    expect(portArg("0.0.0.0:53:53/udp")).toEqual({ ip: "0.0.0.0", host: 53, container: 53, proto: "udp" });
    expect(portArg("80").host).toBeNull();
    expect(() => portArg("80; rm")).toThrow("is not a port");
  });
  test("a build and copies stay inside the project", async () => {
    const { call } = tools({ "GET /containers/json": () => [container("a1", "web")] });
    expect(await failure(call("docker_build", { tag: "x", folder: "C:\\Windows" }) as Promise<unknown>)).toContain("outside your project");
    expect(await failure(call("docker_files", { action: "copy_out", name: "web", path: "/etc", local: "C:\\Windows" }) as Promise<unknown>)).toContain("outside your project");
    // What is no Dockerfile is quoted in the build's error, line by line.
    writeFileSync(join(TEST_HOME, "secret.txt"), "hunter2");
    for (const dockerfile of ["..\\secret.txt", join(TEST_HOME, "secret.txt")]) expect(await failure(call("docker_build", { tag: "x", dockerfile }) as Promise<unknown>)).toContain("outside your project");
  });
});

describe("what the tools say", () => {
  const list = () => [container("a1", "web", { Status: "Up 2 hours (healthy)", Ports: [{ IP: "0.0.0.0", PrivatePort: 80, PublicPort: 8099, Type: "tcp" }] }), container("b1", "db", { State: "exited", Status: "Exited (1) 2 hours ago" })];
  test("containers that run, and that there are others", async () => {
    const { call } = tools({ "GET /containers/json": list });
    const { text } = await call("docker", { action: "containers" });
    expect(text).toContain("1 of 2 containers running (all: true shows the stopped ones)");
    expect(text).toContain("8099->80");
    expect(text).not.toContain("db");
  });
  test("an inspection hides secrets", async () => {
    const { call } = tools({ "GET /containers/json": list, "GET /containers/:id/json": () => ({ Id: "a1", Name: "/web", Created: "2026-01-01T00:00:00Z", State: { Running: true }, Config: { Image: "app:1", Env: ["DB_PASSWORD=hunter2secret", "PORT=80"], Cmd: ["serve"] }, HostConfig: {}, NetworkSettings: {} }) });
    const { text } = await call("docker", { action: "inspect", name: "web" });
    expect(text).toContain("DB_PASSWORD=(hidden)");
    expect(text).toContain("PORT=80");
    expect(text).not.toContain("hunter2secret");
  });
  test("a secret of the environment is hidden where a command repeats it", async () => {
    const env = ["REDIS_PASSWORD=hunter2secret", "REDIS_ARGS=--requirepass hunter2secret"];
    const cmd = ["redis-server", "--requirepass", "hunter2secret"];
    const { call } = tools({
      "GET /containers/json": list, "GET /containers/:id/json": () => ({ Id: "a1", Name: "/web", Created: "2026-01-01T00:00:00Z", State: { Error: "exec: redis-server --requirepass hunter2secret: not found", Health: { Status: "unhealthy", Log: [{ ExitCode: 1, Output: "AUTH hunter2secret" }] } }, Config: { Image: "redis", Env: env, Cmd: cmd }, HostConfig: {} }),
      "GET /containers/:id/top": () => ({ Titles: ["PID", "USER", "COMMAND"], Processes: [["1", "redis", cmd.join(" ")]] }),
      "GET /images/json": () => [{ Id: "sha256:aa", RepoTags: ["own:1"], Created: 1, Size: 1 }], "GET /images/:id/json": () => ({ Id: "sha256:aa", RepoTags: ["own:1"], Config: { Env: env, Cmd: cmd } }), "GET /images/:id/history": () => [],
      "POST /containers/:id/start": () => Response.json({ message: "exec: \"/entry --token abcdef123456\": not found" }, { status: 400 }),
    });
    for (const args of [{ action: "inspect", name: "web" }, { action: "inspect", name: "own:1" }, { action: "top", name: "web" }]) {
      const { text } = await call("docker", args);
      expect(text).toContain("redis-server --requirepass [redacted]");
      expect(text).not.toContain("hunter2secret");
    }
    expect((await call("docker_control", { action: "start", name: "db" })).text).not.toContain("abcdef123456");
  });
  test("a private key is hidden whole, also when it is printed line by line", () => {
    const key = ["-----BEGIN PRIVATE KEY-----", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "c2hvcnQ=", "-----END PRIVATE KEY-----"];
    expect(redactLines(["starting", ...key, "listening on 80"])).toEqual(["starting", "[redacted private key]", "", "", "", "listening on 80"]);
    // The part that was asked for begins in the middle of it.
    expect(redactLines(["one more line", ...key.slice(1), "ready"])).toEqual(["one more line", "", "", "", "ready"]);
    // Only spoken of: what comes after it is not one.
    expect(redactLines(["expected -----BEGIN PRIVATE KEY-----", "giving up now", "bye"])).toEqual(["expected [redacted private key]", "giving up now", "bye"]);
  });
  test("a command that takes too long is said to go on: started again it would run twice", async () => {
    const { call, engine } = tools({ "GET /containers/json": list, "POST /containers/:id/exec": () => ({ Id: "e1" }) });
    let closed = false;
    engine.hijack = async () => ({ write() {}, close: () => { closed = true; }, chunks: (async function* () { while (!closed) await Bun.sleep(5); })() });
    expect(await failure(call("docker_exec", { name: "web", command: ["migrate"], timeout_seconds: 1 }) as Promise<unknown>)).toContain("may go on in web");
  });
  test("logs come without colours and without secrets", async () => {
    const stream = feed("");
    stream.send(new Uint8Array(frame(1, "2026-01-01T00:00:01.000000000Z \u001b[32mready\u001b[0m on 80\n")));
    stream.send(new Uint8Array(frame(2, "2026-01-01T00:00:02.000000000Z connecting with password=hunter2secret\n")));
    stream.end();
    const { call } = tools({ "GET /containers/json": list, "GET /containers/:id/logs": (asked) => (asked.query.has("follow") ? feed().response() : stream.response()) });
    const { text } = await call("docker", { action: "logs", name: "web" });
    expect(text).toContain("ready on 80");
    expect(text).not.toContain("hunter2secret");
  });
  test("a command in a container that is not running says so", async () => {
    const { call } = tools({ "GET /containers/json": list });
    expect(await failure(call("docker_exec", { name: "db", command: "ls" }) as Promise<unknown>)).toContain("db is not running");
    expect(await failure(call("docker", { action: "inspect", name: "nobody" }) as Promise<unknown>)).toContain("There is no container called nobody");
  });
  test("a job an agent starts carries its name", async () => {
    const { call, docker } = tools({ "GET /containers/json": list, "POST /containers/prune": () => ({ ContainersDeleted: ["b1"], SpaceReclaimed: 5_000_000 }) });
    const { text } = await call("docker_remove", { what: "stopped_containers" });
    expect(text).toContain("5");
    expect(docker.jobs.list()[0]).toMatchObject({ kind: "prune", state: "done", by: "Checkout page" });
  });
  test("a span or a date", () => {
    expect(sinceMs("10m", 1_000_000_000)).toBe(1_000_000_000 - 600_000);
    expect(sinceMs(undefined)).toBeUndefined();
    expect(() => sinceMs("yesterday-ish")).toThrow("since is a time");
  });
});
