// The Blender tools without Blender: finding it, the life of a session (one per agent, crashes,
// calls given up), renders in line, and what a call may reach. tests/blender-live.test.ts runs the
// same tools in a real one.
import { TEST_HOME } from "./home";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findBlenders, versionOf } from "../src/blender/find";
import { BlenderService, type Owner } from "../src/blender/service";
import { area } from "../src/toolbox/blender/index";
import type { Caller } from "../src/toolbox/outputs";
import type { Toolbox } from "../src/toolbox/service";
import { allowedWhileFrozen, riskOf } from "../src/toolbox/tooldef";
import { TOOLS } from "../src/toolbox/tools";

const fake = [{ path: process.execPath, version: "4.2", before: [join(import.meta.dir, "fake-blender.ts")] }];
const open: BlenderService[] = [];
const make = () => {
  const service = new BlenderService(() => {}, () => fake);
  open.push(service);
  return service;
};
afterEach(async () => {
  for (const one of open.splice(0)) {
    for (const session of one.view().sessions) await one.close(session.key);
    one.shutdown();
  }
});
let seq = 0;
const owner = (label = "An agent"): Owner => ({ key: `session-b${++seq}`, label, dir: join(TEST_HOME, "blender-owners", String(seq)) });
const failure = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("it should have failed");
};

describe("finding Blender", () => {
  const base = join(TEST_HOME, "programs");
  const program = (folder: string, version: string) => {
    mkdirSync(join(folder, version, "scripts"), { recursive: true });
    const path = join(folder, process.platform === "win32" ? "blender.exe" : "blender");
    writeFileSync(path, "");
    return path;
  };
  test.if(process.platform === "win32")("the newest first, and one the user named before all", () => {
    const old = program(join(base, "Blender Foundation", "Blender 4.2"), "4.2");
    const fresh = program(join(base, "Blender Foundation", "Blender 5.0"), "5.0");
    const own = program(join(base, "portable"), "4.5");
    expect(versionOf(old)).toBe("4.2");
    expect(findBlenders({ ProgramFiles: base, PATH: "" })).toEqual([{ path: fresh, version: "5.0" }, { path: old, version: "4.2" }]);
    expect(findBlenders({ ProgramFiles: base, PATH: "", SWITCHYARD_BLENDER: own })[0]).toEqual({ path: own, version: "4.5" });
  });
  test("without one the agent is told how to get it", async () => {
    const service = new BlenderService(() => {}, () => []);
    expect(await failure(service.call(owner(), "add"))).toContain("Blender is not installed");
    const old = new BlenderService(() => {}, () => [{ path: "x", version: "3.6" }]);
    expect(await failure(old.call(owner(), "add"))).toContain("need Blender 4.1 or newer");
  });
});

describe("a session", () => {
  test("stays open between calls, and two calls at once start one Blender and keep their order", async () => {
    const service = make();
    const me = owner();
    const [a, b] = await Promise.all([service.call(me, "add", { n: 1 }), service.call(me, "add", { n: 2 })]);
    expect([a.text, b.text]).toEqual(['add {"n":1}', 'add {"n":2}']);
    expect(b.objects).toBe(2);
    expect(service.view().sessions).toHaveLength(1);
    // Another agent has a Blender of its own.
    expect((await service.call(owner(), "add")).objects).toBe(1);
  });
  test("starts without the user's add-ons, scripts in files or the network", async () => {
    const args = (await make().call(owner(), "add")).args as string[];
    for (const flag of ["--background", "--factory-startup", "--disable-autoexec", "--offline-mode"]) expect(args).toContain(flag);
  });
  test("what Blender complains about while it works comes with the answer; its chatter does not", async () => {
    const answer = await make().call(owner(), "warn");
    expect(answer.said).toEqual(["Warning: the cage has no faces"]);
  });
  test("a crash is said, and the next call has the scene again", async () => {
    const service = make();
    const me = owner();
    await service.call(me, "add");
    const text = await failure(service.call(me, "crash"));
    expect(text).toContain("Your scene is kept");
    expect(text).toContain("EXCEPTION_ACCESS_VIOLATION");
    const next = await service.call(me, "add");
    expect(next.text).toContain("started again with your scene");
    expect((await service.call(me, "add")).text).not.toContain("started again");
  });
  test("a call the agent gave up is stopped, and so is one the user stops", async () => {
    const service = make();
    const me = owner();
    await service.call(me, "add");
    const stop = new AbortController();
    const waiting = service.call(me, "wait", {}, { signal: stop.signal });
    setTimeout(() => stop.abort(), 100);
    expect((await waiting).text).toContain("Stopped");
    const again = service.call(me, "wait");
    setTimeout(() => service.freeze(true), 100);
    expect((await again).ok).toBe(false);
    expect((await service.call(me, "add")).ok).toBe(true);
  });
  test("a scene moves to a Blender with a window, and calls made meanwhile wait for it", async () => {
    const service = make();
    const me = owner();
    await service.call(me, "add");
    writeFileSync(join(me.dir, "blender", "recovery.blend"), "scene");
    const moved = service.open(me, { window: true });
    const during = service.call(me, "add");
    expect((await moved).window).toBe(true);
    const answer = await during;
    expect(answer.text).toContain("started again with your scene");
    expect(answer.args).not.toContain("--background");
    expect(service.view().sessions).toHaveLength(1);
    // A window is the user's to look at: it stays when the task ends.
    expect(await service.endOwner(me.key)).toBe(false);
  });
  test("closing keeps the scene for a follow-up; forgetting does not", async () => {
    const service = make();
    const me = owner();
    await service.call(me, "add");
    writeFileSync(join(me.dir, "blender", "recovery.blend"), "scene");
    expect(await service.endOwner(me.key)).toBe(true);
    expect((await service.call(me, "add")).text).toContain("started again with your scene");
    await service.close(me.key, true);
    expect((await service.call(me, "add")).text).toStartWith("add");
  });
});

describe("renders", () => {
  test("run beside the work, one after the other, and report each picture", async () => {
    const service = make();
    const me = owner();
    const folder = join(me.dir, "out");
    const seen: string[] = [];
    service.onRendered = (_job, path) => seen.push(path);
    const first = await service.render(me, { name: "a", folder, cameras: ["x", "y"] }, "2 pictures");
    const second = await service.render(me, { name: "b", folder }, "1 picture");
    expect(["rendering", "done"]).toContain(service.job(me.key, first.id)!.state);
    const done = await service.waitJob(me.key, second.id, 20_000);
    expect(done).toMatchObject({ state: "done", done: 1, files: [join(folder, "b.png")] });
    expect(seen).toEqual([join(folder, "a.png"), join(folder, "a1.png"), join(folder, "b.png")]);
    expect(service.job(me.key, first.id)!.startedAt!).toBeLessThanOrEqual(service.job(me.key, second.id)!.startedAt!);
  });
  test("a failed one says why, a stopped one makes room", async () => {
    const service = make();
    const me = owner();
    const folder = join(me.dir, "out");
    const broken = await service.render(me, { name: "broken", folder }, "1 picture");
    expect(await service.waitJob(me.key, broken.id, 20_000)).toMatchObject({ state: "failed", error: "Error: System is out of GPU memory" });
    const slow = await service.render(me, { name: "slow", folder }, "1 picture");
    const next = await service.render(me, { name: "c", folder }, "1 picture");
    while (!service.job(me.key, slow.id)!.left) await Bun.sleep(20);
    expect(service.job(me.key, slow.id)).toMatchObject({ part: 0.5, left: 65 });
    expect(service.stopJob(slow.id, "session-somebody-else")).toBe(false);
    expect(service.stopJob(slow.id, me.key)).toBe(true);
    expect(await service.waitJob(me.key, next.id, 20_000)).toMatchObject({ state: "done" });
  });
});

describe("what the tools may do", () => {
  const tool = (name: string) => area.tools.find((entry) => entry.name === name)!;
  const project = join(TEST_HOME, "blender-tools");
  mkdirSync(join(project, "textures"), { recursive: true });
  const caller = (): Caller => ({ key: `session-t${++seq}`, label: "Lamp", cwd: project, roots: [project] });
  const box = (service: BlenderService) => ({ service: () => service, hooks: { log: () => {} }, hub: {} }) as unknown as Toolbox;

  test("looking only looks; Python follows the shell's rule and asks first; nothing else runs code", () => {
    for (const name of ["blender", "blender_look", "blender_check"]) {
      expect(riskOf(tool(name), {})).toBe("observe");
      expect(allowedWhileFrozen(tool(name), {})).toBe(true);
    }
    expect(tool("blender_run")).toMatchObject({ shellLike: true, asksFirst: true });
    expect(area.tools.filter((one) => one.shellLike).map((one) => one.name)).toEqual(["blender_run"]);
    expect(area.tools.every((one) => TOOLS.includes(one) && one.group === "blender" && one.name.startsWith("blender"))).toBe(true);
  });
  test("files stay inside the project, for reading and for writing", async () => {
    const service = make();
    const outside = process.platform === "win32" ? "C:\\Windows\\x.blend" : "/etc/x.blend";
    const run = async (name: string, args: object) => await tool(name).run(box(service), caller(), args);
    for (const [name, args] of [["blender_file", { action: "save", path: outside }], ["blender_file", { action: "open", path: outside }], ["blender_file", { action: "import", path: "../x.glb" }], ["blender_run", { path: outside }], ["blender_look", { reference: outside }], ["blender_bake", { name: "a", folder: ".." }], ["blender_render", { folder: outside }], ["blender_light", { action: "hdri", path: outside }],
      ["blender_material", { name: "m", action: "pictures", maps: { color: outside } }], ["blender_material", { name: "m", action: "nodes", nodes: { n: { type: "image", image: "../../x.png" } } }], ["blender_object", { action: "add", kind: "text", font: outside }]] as const) {
      expect(await failure(run(name, args))).toContain("outside your project");
    }
    expect(service.view().sessions).toEqual([]);
  });
  test("a scene with unsaved work is not thrown away unasked", async () => {
    const service = make();
    const me = caller();
    const run = async (args: object) => await tool("blender_file").run(box(service), me, args);
    await tool("blender_object").run(box(service), me, { action: "add" });
    await service.call({ key: me.key, label: "", dir: join(TEST_HOME, "x") }, "add");
    expect(await failure(run({ action: "new" }))).toContain("unsaved changes");
    expect((await run({ action: "new", discard: true })).isError).toBeFalsy();
  });
  test("the page sees pictures the service made, and nothing by path", async () => {
    const service = make();
    const ask = (query: Record<string, string>) => area.route!(box(service), { path: "picture", method: "GET", body: undefined, query: new URLSearchParams(query) }) as Promise<{ data: string | null }>;
    expect((await ask({ key: "C:\\Windows\\win.ini", job: "../x" })).data).toBeNull();
    const me = { ...owner(), key: "session-pic" };
    const job = await service.render(me, { name: "p", folder: join(me.dir, "out") }, "1 picture");
    await service.waitJob(me.key, job.id, 20_000);
    expect(Buffer.from((await ask({ job: job.id })).data!, "base64").toString()).toBe("picture 0");
  });
  test("the scripts that run inside Blender are part of the program, and none of them opens a port", () => {
    for (const name of ["bridge", "sy", "see", "make", "paint", "render_job"]) {
      const path = join(import.meta.dir, "..", "src", "blender", "py", `${name}.py`);
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf8")).not.toMatch(/^\s*(import|from)\s+(socket|http|urllib|subprocess|requests)\b/m);
    }
  });
});
