// Images, builds and the logins of registries, against a made-up engine and written-down output.
import "./home";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// First, so that the service is put together before its parts are asked for one by one.
import { container, failure, fakeDocker } from "./docker-fake";
import { BuildSteps, buildCommand, buildRequest, buildRows, cacheRows, detailOf } from "../src/docker/builds";
import { accounts, HUB, logoutArgs, registryAuth, registryOf } from "../src/docker/credentials";
import { DockerError } from "../src/docker/engine";
import { Gauge, hubRepository, hubTags, imageRef, layerCommand, refused, scoutProblem, summarise, Transfer } from "../src/docker/images";
import type { JobHandle } from "../src/docker/jobs";
import type { JobLayer } from "../src/docker/types";

const open: { stop(): Promise<void> }[] = [];
const fake = (...args: Parameters<typeof fakeDocker>) => { const made = fakeDocker(...args); open.push(made); return made; };
/** The docker command's config file, as this test wants it. Never the user's own. */
const config = (content: object) => { const dir = mkdtempSync(join(tmpdir(), "docker-config-")); writeFileSync(join(dir, "config.json"), JSON.stringify(content)); process.env.DOCKER_CONFIG = dir; };
config({});
afterEach(async () => { config({}); for (const one of open.splice(0)) await one.stop(); });

const image = (id: string, tags: string[], more: object = {}) => ({ Id: `sha256:${id.padEnd(64, "0")}`, RepoTags: tags, RepoDigests: [], Created: 1_700_000_000, Size: 1000, ...more });
const lines = (...rows: object[]) => rows.map((row) => `${JSON.stringify(row)}\r\n`).join("");
const step = (id: string, status: string, progressDetail: object = {}) => ({ id, status, progressDetail });

describe("names", () => {
  test("an image's name is read as docker reads it", () => {
    const read = (text: string) => { const { text: whole, registry, path } = imageRef(text); return [whole, registry === HUB ? "hub" : registry, path]; };
    expect(read("redis")).toEqual(["redis:latest", "hub", "library/redis"]);
    expect(read(" docker.io/library/redis:7 ")).toEqual(["redis:7", "hub", "library/redis"]);
    expect(read("index.docker.io/me/app")).toEqual(["me/app:latest", "hub", "me/app"]);
    expect(read("localhost:5000/app")).toEqual(["localhost:5000/app:latest", "localhost:5000", "app"]);
    expect(read("ghcr.io/a/b/c:1.2-x_y")).toEqual(["ghcr.io/a/b/c:1.2-x_y", "ghcr.io", "a/b/c"]);
    expect(read(`redis:7@sha256:${"a".repeat(64)}`)[0]).toBe(`redis@sha256:${"a".repeat(64)}`);
    for (const bad of ["", "Redis", "a b", "a:b:c", "../x", "-x", "a//b", "ghcr.io/", `sha256:${"a".repeat(64)}`, "a".repeat(64), "a?x=1", "a:tag\r\nX: y"]) expect(() => imageRef(bad)).toThrow("not an image's name");
  });
  test("a layer's command says what was written, without the values of secrets", () => {
    expect(layerCommand("/bin/sh -c #(nop)  CMD [\"redis-server\"]")).toBe("CMD [\"redis-server\"]");
    expect(layerCommand("RUN |2 API_TOKEN=hunter2 MODE=x /bin/sh -c npm ci # buildkit")).toBe("RUN npm ci");
    expect(layerCommand("RUN /bin/bash -o pipefail -c make all # buildkit")).toBe("RUN make all");
    expect(layerCommand("EXPOSE map[443/tcp:{} 80/tcp:{}]")).toBe("EXPOSE 443/tcp 80/tcp");
    expect(layerCommand("ENV DB_PASS=hunter2 PORT=80 # buildkit")).toBe("ENV DB_PASS=[redacted] PORT=80");
    expect(layerCommand("RUN curl -u me:hunter2 x", ["hunter2"])).not.toContain("hunter2");
  });
});

describe("logins", () => {
  test("are found where the docker command keeps them, and are written as the engine reads them", async () => {
    config({ auths: { "https://index.docker.io/v1/": { auth: Buffer.from("me:pa:ss>>>???").toString("base64") }, "ghcr.io": { identitytoken: "tok" }, "https://quay.io/v2/": {} } });
    const header = await registryAuth(HUB);
    expect(header).not.toMatch(/[+/]/);
    expect(header!.length % 4).toBe(0);
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({ username: "me", password: "pa:ss>>>???", serveraddress: HUB });
    expect(JSON.parse(Buffer.from((await registryAuth("ghcr.io"))!, "base64url").toString())).toEqual({ identitytoken: "tok", serveraddress: "ghcr.io" });
    expect(await registryAuth("quay.io")).toBeUndefined();
    const rows = await accounts();
    expect(rows).toEqual([{ registry: HUB, name: "Docker Hub", user: "me" }, { registry: "ghcr.io", name: "ghcr.io", user: "" }]);
    expect(JSON.stringify(rows)).not.toMatch(/pa:ss|tok/);
  });
  test("a helper that is not there is no login, and no other registry's login is used", async () => {
    config({ credsStore: "nothing-of-that-name", auths: { "ghcr.io": { auth: Buffer.from("a:b").toString("base64") } } });
    expect(await registryAuth("quay.io")).toBeUndefined();
    expect(registryOf("ghcr.io.evil.test/x")).toBe("ghcr.io.evil.test");
    expect(await registryAuth("ghcr.io.evil.test")).toBeUndefined();
  });
  test("signing out names the registry, and only one there is a login for", async () => {
    expect(logoutArgs(HUB)).toEqual(["logout"]);
    expect(logoutArgs("ghcr.io")).toEqual(["logout", "ghcr.io"]);
    const { ask } = fake();
    expect(await failure(ask("POST", "/registries/logout", { registry: "--help" }))).toContain("no login for that registry");
  });
});

describe("fetching and sending", () => {
  /** Hears the lines one by one and tells how far it was after each. */
  function follow(rows: object[]) {
    const seen: number[] = [];
    const layers = new Map<string, JobLayer>();
    const said: string[] = [];
    const job: JobHandle = { id: "j", signal: new AbortController().signal, say: (line) => said.push(line), status: () => {}, progress: (value) => seen.push(value!), layer: (layer) => layers.set(layer.id, layer) };
    const moving = new Transfer(job, undefined);
    for (const row of rows) { moving.heard(row); moving.end(); }
    return { moving, seen, layers, said };
  }
  test("the bar never goes back, also when more turns up", () => {
    const gauge = new Gauge();
    const shown = [0.1, 0.8, 0.2, 0.3, 0.6, 0.5, 0.9, 1].map((value) => gauge.set(value));
    expect(shown).toEqual([...shown].sort((a, b) => a - b));
    expect(shown[3]).toBeGreaterThan(shown[2]!);
    expect(shown.at(-1)).toBe(1);
  });
  test("an engine that unpacks by bytes", () => {
    const { seen, layers, moving } = follow([
      { status: "Pulling from library/x", id: "1" }, step("aa", "Pulling fs layer"), step("bb", "Pulling fs layer"), step("cc", "Already exists"), step("bb", "Waiting"),
      step("aa", "Downloading", { current: 50e6, total: 100e6 }), step("aa", "Verifying Checksum"), step("aa", "Download complete"), step("aa", "Extracting", { current: 1, total: 100e6 }),
      step("bb", "Downloading", { current: 1, total: 400e6 }), step("aa", "Extracting", { current: 100e6, total: 100e6 }), step("aa", "Pull complete"),
      step("bb", "Downloading", { current: 400e6, total: 400e6 }), step("bb", "Extracting", { current: 200e6, total: 400e6 }), step("bb", "Pull complete"),
      { status: "Digest: sha256:1" }, { status: "Status: Downloaded newer image for x:1" },
    ]);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(seen.at(-1)).toBe(1);
    expect([...layers.values()]).toEqual([{ id: "aa", status: "Done", current: 100e6, total: 100e6 }, { id: "bb", status: "Done", current: 400e6, total: 400e6 }, { id: "cc", status: "Already there", current: 1, total: 1 }]);
    expect([moving.moved, moving.fresh]).toEqual([500e6, true]);
  });
  test("an engine that unpacks by seconds, and fetches papers that are no layers", () => {
    const { seen, layers } = follow([
      step("aa", "Pulling fs layer"), step("aa", "Downloading", { current: 5, total: 10 }), step("papers", "Downloading", { current: 1, total: 2e6 }), step("papers", "Download complete", { hidecounts: true }),
      step("aa", "Download complete", { hidecounts: true }), step("aa", "Extracting", { current: 1, units: "s" }), step("aa", "Extracting", { current: 9, units: "s" }), step("aa", "Pull complete", { hidecounts: true }),
    ]);
    expect([...layers.keys()]).toEqual(["aa"]);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(seen.map((value) => Math.round(value * 100))).toEqual([0, 35, 70, 73, 86, 100]);
  });
  test("asked for twice at once it is one job; it says what came", async () => {
    let go = () => {};
    const gate = new Promise<void>((resolve) => (go = resolve));
    const { ask, asked, docker } = fake({ "POST /images/create": async () => { await gate; return lines(step("aa", "Pulling fs layer"), step("aa", "Downloading", { current: 1, total: 84e6 }), step("aa", "Pull complete"), { status: "Status: Downloaded newer image for redis:7" }); } });
    const one = await ask("POST", "/images/pull", { ref: "redis:7" });
    const two = await ask("POST", "/images/pull", { ref: "docker.io/library/redis:7" });
    const other = await ask("POST", "/images/pull", { ref: "redis:7", platform: "linux/arm64" });
    expect(two.job).toBe(one.job);
    expect(other.job).not.toBe(one.job);
    go();
    expect(await docker.jobs.ended(one.job, 5000)).toMatchObject({ state: "done", result: "Pulled 84.0 MB", target: { type: "image", id: "redis:7" } });
    await docker.jobs.ended(other.job, 5000);
    const made = asked.filter((entry) => entry.path === "/images/create");
    expect(made.map((entry) => entry.query.toString())).toEqual(["fromImage=redis&tag=7", "fromImage=redis&tag=7&platform=linux%2Farm64"]);
    expect(made[0]!.headers.has("x-registry-auth")).toBe(false);
  });
  test("a run fetches its image the same way, with the login for its registry only", async () => {
    config({ auths: { "ghcr.io": { auth: Buffer.from("me:pw").toString("base64") } } });
    const { ask, asked, docker } = fake({ "POST /images/create": () => lines({ status: "Status: Image is up to date for x" }), "POST /containers/create": () => ({ Id: "c1" }), "POST /containers/:id/start": () => null });
    await ask("GET", "/state");
    const { job } = await ask("POST", "/containers/run", { image: "ghcr.io/me/app:1", pull: true });
    expect(await docker.jobs.ended(job, 5000)).toMatchObject({ state: "done" });
    const header = asked.find((entry) => entry.path === "/images/create")!.headers.get("x-registry-auth");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toMatchObject({ username: "me", serveraddress: "ghcr.io" });
    expect(JSON.stringify([docker.jobs.list(), await ask("GET", `/jobs/output?id=${job}`)])).not.toContain(header!);
  });
  test("what goes wrong inside an answer that began well fails the job, in words", async () => {
    const { ask, docker } = fake({ "POST /images/create": ({ query }) => (query.get("fromImage") === "gone" ? Response.json({ message: "failed to resolve reference \"docker.io/library/gone:latest\": docker.io/library/gone:latest: not found" }, { status: 404 }) : lines(step("aa", "Pulling fs layer"), { errorDetail: { message: "write /var/lib: no space left on device" }, error: "x" })) });
    const end = async (ref: string) => docker.jobs.ended((await ask("POST", "/images/pull", { ref })).job, 5000);
    expect(await end("redis")).toMatchObject({ state: "failed", error: "Docker's disk is full. Make room on the Disk use page, then try again." });
    expect(await end("gone")).toMatchObject({ state: "failed", error: "Docker Hub has no gone:latest." });
    expect(await failure(ask("POST", "/images/pull", { ref: "redis", platform: "../x" }))).toContain("linux/amd64");
  });
  test("a registry's refusal says what to do", () => {
    const words = (text: string, ref: string, login: boolean, push = false) => refused(new DockerError(text, 500), imageRef(ref), login, push).message;
    expect(words("denied: requested access to the resource is denied", "ghcr.io/a/b", false, true)).toBe("ghcr.io wants a login first. Run \"docker login ghcr.io\" in a terminal, then push again.");
    expect(words("unauthorized: authentication required", "a/b", true, true)).toContain("may not write to a/b");
    expect(words("toomanyrequests: You have reached your pull rate limit", "redis", false)).toContain("allows no more downloads");
    expect(words("dial tcp: lookup x.test: no such host", "x.test/a", false)).toContain("could not be reached");
    // Three digits in a digest are not an HTTP status.
    expect(words(`blob sha256:a401b404 went missing halfway`, "redis", false)).toBe("Blob sha256:a401b404 went missing halfway.");
  });
  test("a push names the tag, and a login even when there is none", async () => {
    const { ask, asked, docker } = fake({ "GET /images/json": () => [image("a1", ["ghcr.io/me/app:1"])], "POST /images/:id/push": () => lines({ status: "The push refers to repository [ghcr.io/me/app]" }, step("aa", "Preparing"), step("bb", "Layer already exists"), step("aa", "Pushing", { current: 5, total: 10 }), step("aa", "Pushed"), { progressDetail: {}, aux: { Tag: "1" } }) });
    const row = await docker.jobs.ended((await ask("POST", "/images/push", { ref: "ghcr.io/me/app:1" })).job, 5000);
    expect(row).toMatchObject({ state: "done", result: "Pushed 10 B" });
    const sent = asked.find((entry) => entry.path.endsWith("/push"))!;
    expect([sent.path, sent.query.toString(), sent.headers.get("x-registry-auth")]).toEqual(["/images/ghcr.io/me/app/push", "tag=1", "e30="]);
    expect(await failure(ask("POST", "/images/push", { ref: "ghcr.io/me/other:1" }))).toContain("There is no image");
  });
});

describe("looking, naming and removing", () => {
  const used = "sha256:c".padEnd(71, "0");
  const list = () => [image("a", ["app:1", "app:2"]), image("b", []), { ...image("c", ["db:1"]), Id: used }];
  const answers = { "GET /images/json": list, "DELETE /images/:id": () => [{ Untagged: "x" }], "GET /containers/json": () => [container("x1", "db-1", { ImageID: used, State: "exited", Status: "Exited (0) 1 hour ago" })] };
  const gone = (asked: { method: string; path: string }[]) => asked.filter((entry) => entry.method === "DELETE").map((entry) => entry.path.replace("/images/", "")).sort();

  test("a tag is a name; an id is the image with all its names", async () => {
    const { ask, asked } = fake(answers);
    expect(await ask("POST", "/images/remove", { ids: ["app:1"] })).toEqual({ done: ["app:1"], failed: [], pending: [] });
    expect(gone(asked)).toEqual(["app:1"]);
    asked.length = 0;
    const [a, b] = list().map((row) => row.Id);
    expect((await ask("POST", "/images/remove", { ids: [a, b, "nope:1"] }))).toEqual({ done: expect.arrayContaining([a, b]), failed: [{ id: "nope:1", name: "nope:1", error: "There is no image nope:1 here." }], pending: [] });
    expect(gone(asked)).toEqual(["app:1", "app:2", b!]);
  });
  test("one that a container uses stays, and nothing of it is taken away before that is said", async () => {
    const { ask, asked } = fake(answers);
    for (const id of ["db:1", used]) expect((await ask("POST", "/images/remove", { ids: [id] })).failed).toEqual([{ id, name: "db:1", error: "db-1 was made from it. Remove that container first, or remove the image by force." }]);
    expect(gone(asked)).toEqual([]);
    expect((await ask("POST", "/images/remove", { ids: [used], force: true })).done).toEqual([used]);
    expect(asked.find((entry) => entry.method === "DELETE")!.query.get("force")).toBe("true");
  });
  test("one that a running container uses stays, by force too", async () => {
    const { ask, asked } = fake({ ...answers, "GET /containers/json": () => [container("x1", "db-1", { ImageID: used })] });
    expect((await ask("POST", "/images/remove", { ids: [used], force: true })).failed[0].error).toBe("db-1 is running from it. Stop and remove that container first.");
    expect(gone(asked)).toEqual([]);
  });
  test("a new name", async () => {
    const { ask, asked } = fake({ ...answers, "POST /images/:id/tag": () => new Response(null, { status: 201 }) });
    await ask("POST", "/images/tag", { id: "app:1", ref: "localhost:5000/app:new" });
    expect(asked.find((entry) => entry.path.endsWith("/tag"))!.query.toString()).toBe("repo=localhost%3A5000%2Fapp&tag=new");
    expect(await failure(ask("POST", "/images/tag", { id: "app:1", ref: "App:new" }))).toContain("not an image's name");
  });
  test("an image looked into: the newest layer last, and no secret in what is shown", async () => {
    const { ask } = fake({ "GET /images/:id/json": () => ({ Id: "sha256:a", RepoTags: ["app:1"], Size: 5, Os: "linux", Architecture: "arm64", Variant: "v8", Config: { Env: ["DB_PASSWORD=hunter2!", "A=b"], Cmd: ["run"], ExposedPorts: { "80/tcp": {} } } }), "GET /images/:id/history": () => [{ Id: "sha256:a", Created: 2, CreatedBy: "ENV DB_PASSWORD=hunter2! A=b # buildkit", Size: 0 }, { Id: "<missing>", Created: 1, CreatedBy: "/bin/sh -c #(nop) ADD file:1 in / ", Size: 5 }] });
    const detail = await ask("GET", "/images/detail?id=app:1");
    expect(detail).toMatchObject({ arch: "arm64/v8", exposed: ["80/tcp"], workdir: "/", user: "root", layers: [{ id: "", command: "ADD file:1 in /", createdAt: 1000 }, { command: "ENV DB_PASSWORD=[redacted] A=b" }] });
    expect(detail.env).toContainEqual({ name: "DB_PASSWORD", value: "hunter2!", secret: true });
    expect(JSON.stringify([detail.layers, detail.raw])).not.toContain("hunter2!");
  });
});

describe("as a file and back", () => {
  const whole = Buffer.concat([Buffer.alloc(512, 1), Buffer.alloc(1024)]);
  test("is written whole, beside what is there already", async () => {
    const folder = mkdtempSync(join(tmpdir(), "docker-save-"));
    const { ask, asked, docker } = fake({ "GET /images/json": () => [image("a", ["me/app:1", "me/app:2"])], "GET /images/get": () => new Response(whole), "GET /images/:id/json": () => ({ Size: 1536 }), "GET /images/:id/history": () => [{ Size: 1536 }] });
    for (const name of ["me_app_1.tar", "me_app_1 (2).tar"]) {
      expect(await docker.jobs.ended((await ask("POST", "/images/save", { refs: ["me/app:1"], folder })).job, 5000)).toMatchObject({ kind: "save", state: "done", result: `Saved 1.5 KB to ${join(folder, name)}` });
      expect(readFileSync(join(folder, name)).equals(whole)).toBe(true);
    }
    await docker.jobs.ended((await ask("POST", "/images/save", { refs: ["me/app:1", "me/app:2"], folder, name: "..\\..\\CON" })).job, 5000);
    expect(readdirSync(folder).sort()).toEqual(["me_app_1 (2).tar", "me_app_1.tar", "_.._CON.tar"].sort());
    expect(asked.filter((entry) => entry.path === "/images/get").at(-1)!.query.getAll("names")).toEqual(["me/app:1", "me/app:2"]);
    expect(await failure(ask("POST", "/images/save", { refs: ["me/app:1"], folder: "relative" }))).toContain("not there");
  });
  test("half a file is no file", async () => {
    const folder = mkdtempSync(join(tmpdir(), "docker-save-"));
    const { ask, docker } = fake({ "GET /images/json": () => [image("a", ["app:1"])], "GET /images/get": () => new Response(Buffer.concat([Buffer.alloc(512, 1), Buffer.from("{\"message\":\"blob not found\"}")])) });
    expect(await docker.jobs.ended((await ask("POST", "/images/save", { refs: ["app:1"], folder })).job, 5000)).toMatchObject({ state: "failed", error: "Docker stopped before the file was whole." });
    expect(readdirSync(folder)).toEqual([]);
  });
  test("a file is sent to the engine as it is, and one without images says so", async () => {
    const folder = mkdtempSync(join(tmpdir(), "docker-load-"));
    const file = join(folder, "x.tar");
    writeFileSync(file, whole);
    let answer = lines({ stream: "Loaded image: app:1\n" }, { stream: "Loaded image: app:2\n" });
    const { ask, asked, docker } = fake({ "POST /images/load": () => answer });
    const load = async () => docker.jobs.ended((await ask("POST", "/images/load", { file })).job, 5000);
    expect(await load()).toMatchObject({ kind: "load", state: "done", result: "Loaded app:1 and app:2" });
    expect(asked.find((entry) => entry.path === "/images/load")!.body.length).toBe(whole.length);
    answer = lines({ errorDetail: { message: "archive/tar: invalid tar header" }, error: "archive/tar: invalid tar header" });
    expect(await load()).toMatchObject({ state: "failed", error: "That file holds no images. It has to be one that docker save made." });
    expect(await failure(ask("POST", "/images/load", { file: join(folder, "none.tar") }))).toContain("not there");
  });
});

describe("Docker Hub and Docker Scout", () => {
  test("a name goes to Docker Hub only when it is one of its names", async () => {
    const { docker } = fake({ "GET /images/json": () => [image("a", ["my-secret-project:dev"], { RepoDigests: ["my-secret-project@sha256:1"] }), image("b", ["redis:7"], { RepoDigests: ["redis@sha256:1"] }), image("c", ["old:1"])], "GET /images/:id/json": (_asked, [id]) => (id!.startsWith("sha256:a") ? { Identity: { Build: [{ Ref: "x" }] } } : id!.startsWith("sha256:b") ? { Identity: { Pull: [{ Repository: "docker.io/library/redis" }] } } : {}) });
    await docker.now(); await docker.readImages();
    expect(await hubRepository(docker, "redis")).toBe("library/redis");
    expect(await hubRepository(docker, "bitnami/redis")).toBe("bitnami/redis");
    for (const own of ["my-secret-project", "old"]) expect(await failure(hubRepository(docker, own))).toContain("was made on this computer");
    expect(await failure(hubRepository(docker, "ghcr.io/a/b"))).toContain("Only images of Docker Hub");
  });
  test("its list of tags", async () => {
    let asked = "";
    const tags = await hubTags("library/redis", async (url) => { asked = url; return Response.json({ results: [{ name: "7", full_size: 9, last_updated: "2026-01-01T00:00:00Z", images: [{ architecture: "amd64", size: 5 }, { architecture: "arm64", size: 5 }] }, { name: 3 }] }); });
    expect(asked).toBe("https://hub.docker.com/v2/repositories/library/redis/tags?page_size=50&ordering=last_updated");
    expect(tags).toEqual([{ name: "7", size: 5, updatedAt: Date.parse("2026-01-01T00:00:00Z") }]);
    expect(await failure(hubTags("me/none", async () => new Response("", { status: 404 })))).toBe("Docker Hub has no public repository me/none.");
    expect(await failure(hubTags("me/x", () => Promise.reject(new Error("offline"))))).toBe("Docker Hub did not answer.");
  });
  test("searching", async () => {
    const { ask, asked } = fake({ "GET /images/search": () => [{ name: "redis", description: "x", star_count: 3, is_official: true }] });
    expect(await ask("GET", "/images/search?q=redis%20cache")).toEqual({ results: [{ name: "redis", description: "x", stars: 3, official: true }] });
    expect(asked.at(-1)!.query.get("term")).toBe("redis cache");
    expect(await failure(ask("GET", "/images/search?q=localhost:5000/x"))).toContain("Only Docker Hub");
  });
  test("a report is counted, and the packages to update come worst first", () => {
    const rule = (severity: string, purl: string, fixed_version: string) => ({ id: "CVE", properties: { cvssV3_severity: severity, purls: [purl], fixed_version } });
    const scan = summarise({ runs: [{ tool: { driver: { rules: [rule("HIGH", "pkg:apk/alpine/busybox@1.37.0-r31?os_name=alpine", "1.38.0-r9"), rule("UNSPECIFIED", "pkg:apk/alpine/busybox@1.37.0-r31?os_name=alpine", "1.38.0-r10"), rule("CRITICAL", "pkg:npm/%40babel/core@7.0.0", "7.9"), rule("LOW", "pkg:deb/debian/tar@1", "not fixed")] } } }] }, "app:1", "sha256:a", 5);
    expect(scan).toMatchObject({ critical: 1, high: 1, medium: 0, low: 1, unrated: 1, fixable: 3, at: 5 });
    expect(scan.packages).toEqual([{ name: "@babel/core", version: "7.0.0", fixedIn: "7.9", critical: 1, high: 0, medium: 0, low: 0 }, { name: "busybox", version: "1.37.0-r31", fixedIn: "1.38.0-r10", critical: 0, high: 1, medium: 0, low: 0 }]);
    expect(summarise({}, "x", "y").packages).toEqual([]);
  });
  test("why it did not look", () => {
    expect(scoutProblem("docker: 'scout' is not a docker command.")).toContain("is not on this computer");
    expect(scoutProblem("ERROR Log in with your Docker ID to use docker scout.")).toContain("docker login");
    expect(scoutProblem("docker scout ended with code 1.")).toBe("Docker Scout stopped without saying why.");
  });
});

describe("builds", () => {
  const folder = mkdtempSync(join(tmpdir(), "docker-build-"));
  mkdirSync(join(folder, "docker"));
  writeFileSync(join(folder, "docker", "Web.dockerfile"), "FROM scratch\n");
  test("what is wrong with a request is said before anything runs", async () => {
    const wrong = (body: object) => { try { buildRequest(body); return ""; } catch (err) { return (err as Error).message; } };
    expect(wrong({ folder: "x" })).toBe("That folder is not there.");
    expect(wrong({ folder })).toContain("There is no Dockerfile in");
    const good = { folder, dockerfile: "docker/Web.dockerfile" };
    expect(wrong({ ...good, tag: "Bad Tag" })).toContain("not an image's name");
    expect(wrong({ ...good, target: "--push" })).toContain("not the name of a stage");
    expect(wrong({ ...good, platform: "linux" })).toContain("linux/amd64");
    expect(wrong({ ...good, args: [{ name: "A=B", value: "" }] })).toContain("build argument's name");
    expect(wrong(good)).toBe("");
  });
  test("the values of arguments stay out of the command line", () => {
    const request = buildRequest({ folder, dockerfile: "docker/Web.dockerfile", tag: "app", target: "web", noCache: true, pull: true, platform: "linux/arm64", args: [{ name: "API_TOKEN", value: "hunter2" }, { name: "HTTP_PROXY", value: "http://p" }, { name: "Path", value: "/x" }] });
    const { args, env } = buildCommand(request, { PATH: "C:\\Windows" });
    expect(args).toEqual(["buildx", "build", "--progress", "plain", "--load", "--file", join(folder, "docker", "Web.dockerfile"), "--tag", "app:latest", "--target", "web", "--platform", "linux/arm64", "--no-cache", "--pull", "--build-arg", "API_TOKEN", "--build-arg", "HTTP_PROXY=http://p", "--build-arg", "Path=/x", folder]);
    expect(env).toEqual({ API_TOKEN: "hunter2" });
  });
  test("steps become the progress, which never goes back", () => {
    const steps = new BuildSteps();
    const seen: number[] = [];
    const labels = new Set<string>();
    for (const line of ["#0 building with \"x\" instance", "#1 [internal] load build definition from Dockerfile", "#1 DONE 0.1s", "#4 [base 1/2] FROM busybox", "#4 CACHED", "#5 [base 2/2] RUN make", "#5 0.695 working", "#6 [stage-1  2/3] COPY a b", "#5 [base 2/2] RUN make", "#5 DONE 1.8s", "#6 DONE 0.1s", "#7 [stage-1 3/3] RUN test", "#7 DONE 1s", "#8 exporting to image", "#8 exporting layers 0.1s done", "#8 DONE 0.4s"]) { steps.heard(line); labels.add(steps.label); if (steps.progress !== null) seen.push(steps.progress); }
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(seen.at(-1)).toBeGreaterThan(0.8);
    expect([...labels]).toEqual(["", "Load build definition from Dockerfile", "Step 1 of 2 (base): FROM busybox", "Step 2 of 2 (base): RUN make", "Step 2 of 3 (stage-1): COPY a b", "Step 3 of 3 (stage-1): RUN test", "Exporting to image"]);
  });
  test("the history", () => {
    expect(buildRows("{\"cached_steps\":1,\"completed_at\":\"2026-12-22T22:56:53.5Z\",\"completed_steps\":12,\"created_at\":\"2026-12-22T22:56:46.5Z\",\"name\":\"app\",\"ref\":\"desktop-linux/desktop-linux/abc123def\",\"status\":\"Completed\",\"total_steps\":12}\r\n{\"created_at\":\"2026-12-23T00:00:00Z\",\"name\":\"now\",\"ref\":\"a/b/c1\",\"status\":\"Running\"}\n")).toEqual([
      { ref: "c1", name: "now", status: "running", createdAt: Date.parse("2026-12-23T00:00:00Z"), duration: null, steps: 0, cached: 0 },
      { ref: "abc123def", name: "app", status: "completed", createdAt: Date.parse("2026-12-22T22:56:46.5Z"), duration: 7000, steps: 12, cached: 1 },
    ]);
  });
  test("a value that buildx wrote into a step is taken out of everything", () => {
    const raw = { Name: "app", Context: "C:\\app", Dockerfile: "Dockerfile", BuildArgs: [{ Name: "API_TOKEN", Value: "hunter2" }, { Name: "MODE", Value: "x" }], Error: { Message: "process \"/bin/sh -c deploy hunter2\" did not complete successfully: exit code: 3", Name: "RUN deploy hunter2", Sources: Buffer.from("Dockerfile:2\n>>> RUN deploy $API_TOKEN\n").toString("base64"), Stack: "aHVudGVyMg==" } };
    const detail = detailOf("abc", raw, "#5 RUN deploy hunter2\n#5 ok");
    expect(detail).toMatchObject({ error: "This step ended with code 3: deploy [redacted]\n\nDockerfile:2\n>>> RUN deploy $API_TOKEN", log: "#5 RUN deploy [redacted]\n#5 ok", context: "C:\\app" });
    expect(detail.raw).toMatchObject({ BuildArgs: [{ Name: "API_TOKEN", Value: "[redacted]" }, { Name: "MODE", Value: "x" }] });
    expect(JSON.stringify(detail)).not.toMatch(/hunter2|aHVudGVyMg/);
  });
  test("the cache is added up once in a while, the largest first", async () => {
    const item = (ID: string, Size: number) => ({ ID, Type: "regular", Description: "RUN x", Size, InUse: false, Shared: true, CreatedAt: "2026-01-01T00:00:00Z", LastUsedAt: null });
    expect(cacheRows({ BuildCache: [item("a", 1)] })).toHaveLength(1);
    const { ask, asked } = fake({ "GET /system/df": ({ query }) => (query.get("type") === "build-cache" ? { BuildCacheUsage: { Items: [item("a", 1), item("b", 2)] } } : {}) });
    const [one, two] = await Promise.all([ask("GET", "/builds/cache"), ask("GET", "/builds/cache")]);
    expect(one.cache.map((row: { id: string }) => row.id)).toEqual(["b", "a"]);
    expect(two).toEqual(one);
    expect(one.cache[0]).toMatchObject({ kind: "regular", lastUsedAt: null, shared: true });
    expect(asked.filter((entry) => entry.query.get("type") === "build-cache")).toHaveLength(1);
    await ask("GET", "/builds/cache?fresh=1");
    expect(asked.filter((entry) => entry.query.get("type") === "build-cache")).toHaveLength(2);
  });
  test("only a build that is named is taken off the history", async () => {
    const { ask } = fake();
    for (const refs of [["--all"], [""], []]) expect(await failure(ask("POST", "/builds/remove", { refs }))).toMatch(/not a build|Say which/);
  });
});
