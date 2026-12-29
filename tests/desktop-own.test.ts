// An agent's own desktop without a sandbox: a stand-in for Windows Sandbox that reads the real
// configuration, and a helper that is a TCP server on this computer speaking the helper's protocol.
// Everything between them is the real thing: the start, the token, the tools, the end.
import { afterEach, describe, expect, test } from "bun:test";
import "./home";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, readDesktop, saveConfig } from "../src/config";
import { lineReader } from "../src/toolbox/desktop/helper";
import { desktopService } from "../src/toolbox/desktop/index";
import { copyTree, stillInside } from "../src/toolbox/desktop/own/files";
import { ENABLE, FEATURE, checkHealth, type OwnHealth, type Probe } from "../src/toolbox/desktop/own/health";
import { dial, isPrivate, proof } from "../src/toolbox/desktop/own/link";
import { configXml, sandboxIds, type SandboxHost } from "../src/toolbox/desktop/own/sandbox";
import { OwnDesktops, type OwnTimes } from "../src/toolbox/desktop/own/service";
import { DesktopService, type DesktopMode } from "../src/toolbox/desktop/service";
import { TOOLS_DIR, type Caller } from "../src/toolbox/outputs";
import { freePort } from "../src/toolbox/serve";
import { Toolbox } from "../src/toolbox/service";

const RECORD = join(TOOLS_DIR, "desktop", "own.json");
const READY: OwnHealth = { ready: true, route: "cli", feature: "on", message: "Windows Sandbox is ready.", steps: [] };
const refusal = (call: Promise<unknown>) => call.then(() => "it was not refused", (err: Error) => err.message);
const until = async (what: () => boolean, ms = 3000) => {
  for (const end = Date.now() + ms; !what(); await Bun.sleep(10)) if (Date.now() > end) throw new Error("it did not come to that");
};

/** The helper inside: lets in who knows the token, then answers like a desktop with one window. */
class Inside {
  ops: string[] = [];
  refused = 0;
  sockets = new Set<Socket>();
  server: Server;
  constructor(port: number, private readonly token: string, private readonly folder: string) {
    this.server = createServer((socket) => {
      this.sockets.add(socket);
      const nonce = randomUUID();
      const say = (message: unknown) => socket.write(`${JSON.stringify(message)}\n`);
      let known = false;
      say({ event: "hello", nonce });
      socket.on("error", () => {});
      socket.on("close", () => this.sockets.delete(socket));
      socket.on("data", lineReader((line) => {
        const message = JSON.parse(line);
        if (known) return this.answer(message, say);
        if (message.proof !== proof(this.token, nonce)) {
          this.refused++;
          say({ event: "refused" });
          return void socket.end();
        }
        known = true;
        // Both in one piece, as a fast helper would.
        socket.write(`${JSON.stringify({ event: "welcome" })}\n${JSON.stringify({ event: "ready", version: 1 })}\n`);
      }));
    });
    // The port was free a moment ago, but Windows can refuse it briefly (a port just let go of):
    // try again for a while, as the real helper does, instead of failing the whole test file.
    const listen = (left: number) => {
      this.server.once("error", (err) => {
        if (left <= 0) throw err;
        setTimeout(() => listen(left - 1), 100);
      });
      this.server.listen(port, "127.0.0.1");
    };
    listen(30);
  }

  private answer(message: any, say: (message: unknown) => void): void {
    this.ops.push(message.op);
    const window = { hwnd: 1, title: "Untitled", process: "charmap", pid: 7, cls: "X", bounds: [0, 0, 300, 200], screen: 1, minimized: false, maximized: false, foreground: true };
    if (message.op === "hang") return;
    if (message.op === "screenshot") writeFileSync(join(this.folder, String(message.path).split("\\").at(-1)!), "a picture");
    const results: Record<string, unknown> = {
      screens: [{ number: 1, primary: true, bounds: [0, 0, 1024, 768], work: [0, 0, 1024, 728], scale: 1 }],
      windows: [window],
      snapshot: { window, items: [{ id: "ok", role: "button", name: "OK", depth: 0, box: [10, 10, 60, 20], can: ["invoke"] }], truncated: false, ms: 1 },
      act: { did: "pressed" },
      launch: { pid: 7, window },
      apps: [{ name: "Character Map", id: "charmap" }],
      screenshot: { origin: [0, 0], size: [1024, 768], blank: false, data: message.inline ? "QUJD" : undefined, scale: 1 },
    };
    say({ id: message.id, ok: true, result: results[message.op] ?? true });
  }

  end(): void {
    for (const socket of this.sockets) socket.destroy();
    this.server.close();
  }
}

/** Windows Sandbox, as far as the daemon sees it: one at a time, by id. */
class Windows implements SandboxHost {
  state: OwnHealth = READY;
  open = new Map<string, Inside>();
  did: string[] = [];
  config = "";
  /** What the sandbox does after it was started; the tests change it. */
  signIn = (id: string, folders: string[]) => {
    const config = JSON.parse(readFileSync(join(folders[0]!, "config.json"), "utf8"));
    this.open.set(id, new Inside(config.port, config.token, folders[1]!));
    writeFileSync(join(folders[1]!, "ready.json"), JSON.stringify({ address: "127.0.0.1", port: 1 }));
  };
  health = async () => this.state;
  list = async () => [...this.open.keys()];
  async start(config: string): Promise<string> {
    this.config = config;
    const id = randomUUID();
    this.did.push("start");
    this.open.set(id, undefined as unknown as Inside);
    this.signIn(id, [...config.matchAll(/<HostFolder>(.*?)<\/HostFolder>/g)].map((match) => match[1]!));
    return id;
  }
  show = async () => void this.did.push("show");
  async stop(id: string): Promise<void> {
    this.did.push("stop");
    this.open.get(id)?.end();
    this.open.delete(id);
  }
  stopNow(id: string): void {
    this.did.push("stopNow");
    this.open.get(id)?.end();
    this.open.delete(id);
  }
  get inside(): Inside {
    return [...this.open.values()][0]!;
  }
}

const ended: Array<() => void> = [];
afterEach(() => {
  for (const end of ended.splice(0)) end();
});

let count = 0;
function rig(times: Partial<OwnTimes> = {}) {
  const windows = new Windows();
  const logs: string[] = [];
  const stopped = { why: undefined as string | undefined };
  const setting = { mode: "shared" as DesktopMode };
  const service = new DesktopService({ log: () => {}, attach: () => undefined, frozen: () => stopped.why, defaultMode: () => setting.mode });
  const own = new OwnDesktops({ log: (text) => logs.push(text), frozen: () => stopped.why, settings: () => ({ memory_mb: 3000, vgpu: false }), setMode: (key, mode) => service.setMode(key, mode), mode: (caller) => service.mode(caller.key, caller.client), userMode: (caller) => service.userMode(caller.key, caller.client) }, windows, { returnMs: 600, bootMs: 3000, port: () => freePort(), ...times });
  service.provide("own", (key, caller) => own.backend(key, caller));
  ended.push(() => own.shutdown());
  const project = mkdtempSync(join(tmpdir(), "own-project-"));
  const caller = (name: string): Caller => ({ key: `task-${name}${++count}`, taskId: name, label: `Task ${name}`, cwd: project, roots: [project], client: "claude" });
  return { windows, own, service, logs, stopped, setting, project, a: caller("a"), b: caller("b") };
}

describe("whether there can be one", () => {
  const probe = (extra: Partial<Probe>): Probe => ({ platform: "win32", wsb: () => undefined, exe: () => undefined, features: async () => ({ [FEATURE]: 2, "Microsoft-Hyper-V-All": 1 }), ...extra });

  test("the feature off, waiting for a restart, missing, and on in its two ways are told apart", async () => {
    const off = await checkHealth(probe({}));
    expect(off).toMatchObject({ ready: false, feature: "off", hyperv: true, command: ENABLE });
    expect(off.steps.join(" ")).toContain('Tick "Windows Sandbox"');
    expect(await checkHealth(probe({ features: async () => ({ [FEATURE]: 1 }) }))).toMatchObject({ ready: false, feature: "restart" });
    expect(await checkHealth(probe({ features: async () => ({}) }))).toMatchObject({ ready: false, feature: "missing", steps: [] });
    expect(await checkHealth(probe({ features: async () => undefined }))).toMatchObject({ ready: false, feature: "unknown" });
    expect(await checkHealth(probe({ exe: () => "x" }))).toMatchObject({ ready: true, route: "window" });
    expect(await checkHealth(probe({ exe: () => "x", wsb: () => "wsb" }))).toMatchObject({ ready: true, route: "cli" });
    // Left over from when the feature was on.
    expect(await checkHealth(probe({ wsb: () => "wsb" }))).toMatchObject({ ready: false, feature: "off" });
    expect(await checkHealth(probe({ platform: "linux" }))).toMatchObject({ ready: false, feature: "missing" });
  });

  test("an agent that asks for one while it is off is told what the user has to do, and stays where it was", async () => {
    const { windows, own, service, a } = rig();
    windows.state = await checkHealth(probe({}));
    const said = await refusal(own.setMode(a, "own"));
    expect(said).toContain("Windows Sandbox is off");
    expect(said).toContain("Turn Windows features on or off");
    expect(said).toContain("ask_user");
    expect(said).toContain('desktop_mode "shared"');
    expect(service.mode(a.key)).toBe("shared");
    expect(windows.did).toEqual([]);
    expect((await own.tool(a, { action: "status" })).text).toContain("For the user to do:");
  });
});

test("the sandbox gets the helper read-only, one folder to exchange files, and nothing else of the user's", () => {
  const xml = configXml({ helper: "C:\\a & b\\helper", state: "C:\\s", files: "C:\\f", memoryMb: 4096, vgpu: false });
  expect(xml).toContain("<HostFolder>C:\\a &#38; b\\helper</HostFolder><SandboxFolder>C:\\Switchyard\\helper</SandboxFolder><ReadOnly>true</ReadOnly>");
  expect(xml.match(/<ReadOnly>false/g)).toHaveLength(2);
  for (const off of ["vGPU", "ClipboardRedirection", "AudioInput", "VideoInput", "PrinterRedirection"]) expect(xml).toContain(`<${off}>Disable</${off}>`);
  expect(xml).toContain("<Networking>Enable</Networking>");
  expect(xml).toContain("<MemoryInMB>4096</MemoryInMB>");
});

test("wsb's answers are read as JSON or as words, without the sandboxes that are stopped", () => {
  const [one, two] = [randomUUID(), randomUUID()];
  expect(sandboxIds(JSON.stringify({ WindowsSandboxEnvironments: [{ Id: one }, { Id: two, Status: "Stopped" }] }))).toEqual([one]);
  expect(sandboxIds(JSON.stringify({ Id: one.toUpperCase() }))).toEqual([one]);
  expect(sandboxIds(`Id   Status\r\n${one}  Running`)).toEqual([one]);
  expect(sandboxIds('{"WindowsSandboxEnvironments":[]}')).toEqual([]);
});

describe("an agent on its own desktop", () => {
  test("it is started once, by the first call, and every tool works there without waiting for the user", async () => {
    const { windows, own, service, a } = rig();
    service.setMode(a.key, "own");
    const both = await Promise.all([service.windows(a), service.snapshot(a, { window: "Untitled" })]);
    expect(both[0].text).toContain("Screen 1 (primary): 1024x768");
    expect(windows.did).toEqual(["start", "show"]);
    expect(windows.config).toContain("<MemoryInMB>3000</MemoryInMB>");
    expect((await service.click(a, { target: "OK", window: "Untitled" })).text).toContain("Pressed");
    expect(windows.inside.ops).not.toContain("user");
    expect(own.view()).toMatchObject([{ key: a.key, label: "Task a", state: "running" }]);
    expect(service.view().cursors[0]?.mode).toBe("own");
  });

  test("a program is started by its path there, not by one of the user's folders", async () => {
    const { windows, own, service, a, project } = rig();
    writeFileSync(join(project, "charmap.exe"), "not this one");
    await own.setMode(a, "own");
    const sent: any[] = [];
    const answer = (windows.inside as any).answer.bind(windows.inside);
    (windows.inside as any).answer = (message: any, say: any) => (sent.push(message), answer(message, say));
    await service.launch(a, { path: "charmap.exe" });
    expect(sent.find((message) => message.op === "launch")).toMatchObject({ path: "charmap.exe", focus: true, process: "charmap" });
    expect(sent.find((message) => message.op === "launch").cwd).toBeUndefined();
    expect((await service.launch(a, { name: "Character Map" })).text).toContain("Started Character Map");
  });

  test("a picture is taken over from the sandbox, and nothing of it stays in the shared folder", async () => {
    const { windows, own, service, a } = rig();
    await own.setMode(a, "own");
    const { images } = await service.screenshot(a, { screen: 1 });
    expect(readFileSync(images![0]!.path, "utf8")).toBe("a picture");
    expect(await own.picture(a.key)).toMatchObject({ dataUrl: "data:image/jpeg;base64,QUJD", width: 1024 });
    expect(await own.picture("task-nobody")).toBeUndefined();
    const state = [...windows.config.matchAll(/<HostFolder>(.*?)</g)][1]![1]!;
    expect(readdirSync(state)).toEqual(["ready.json"]);
  });

  test("a second agent is told who has the sandbox, and gets it once the first is done", async () => {
    const { own, service, a, b } = rig();
    await own.setMode(a, "own");
    const said = await refusal(own.setMode(b, "own"));
    expect(said).toContain("one sandbox at a time, and Task a has it");
    expect(service.mode(b.key)).toBe("shared");
    void own.stop(a.key, "the task ended");
    // Not refused while the first is still closing.
    expect((await own.setMode(b, "own")).text).toContain("ready");
    expect(own.view().map((entry) => entry.key)).toEqual([b.key]);
  });

  test("a sandbox the user opened is left alone", async () => {
    const { windows, own, a } = rig();
    windows.open.set("the-users", undefined as any);
    expect(await refusal(own.setMode(a, "own"))).toContain("one is open that no agent started");
    expect(windows.did).toEqual([]);
    expect(own.view()[0]?.state).toBe("failed");
  });

  test("going to the user's desktop and back keeps it open; stopping it closes it", async () => {
    const { windows, own, service, a } = rig();
    await own.setMode(a, "own");
    expect((await own.setMode(a, "shared")).text).toContain("stays open");
    expect(service.mode(a.key)).toBe("shared");
    expect((await own.setMode(a, "own")).text).toContain("is running");
    expect(windows.did).toEqual(["start", "show", "show"]);
    expect((await own.tool(a, { action: "stop" })).text).toContain("Closed.");
    expect(windows.open.size).toBe(0);
    expect((await own.tool(a, { action: "stop" })).text).toContain("no desktop of your own open");
    // The next call opens a new one.
    await service.windows(a);
    expect(windows.did.filter((entry) => entry === "start")).toHaveLength(2);
  });

  test("the user's setting decides where an agent starts, and holds for the task once it began", async () => {
    const { windows, service, setting, a, b } = rig();
    setting.mode = "own";
    await service.windows(a);
    expect(windows.did).toContain("start");
    setting.mode = "shared";
    expect(service.mode(a.key)).toBe("own");
    expect(service.mode(b.key)).toBe("shared");
    setting.mode = "own";
    // Only the user puts an agent on their screen: in the app, not by the agent's own choice.
    service.setMode(b.key, "shared");
    expect(service.mode(b.key)).toBe("own");
    service.setMode(b.key, "shared", true);
    expect(service.mode(b.key)).toBe("shared");
  });

  test("the user's own desktop binds: an agent cannot switch itself to the user's screen, and is not told to", async () => {
    const { own, service, setting, a, b } = rig();
    setting.mode = "own";
    const said = await refusal(own.setMode(a, "shared"));
    expect(said).toContain("only they can change it");
    expect(said).not.toContain('desktop_mode "shared"');
    expect(service.mode(a.key)).toBe("own");
    // Where the user left the choice to the agent, it may go either way.
    setting.mode = "shared";
    expect((await own.setMode(b, "shared")).text).toContain("user's desktop");
  });

  test("a start that takes long is said, and goes on meanwhile", async () => {
    const { windows, own, a } = rig({ patienceMs: 40 });
    const signIn = windows.signIn;
    windows.signIn = (id, folders) => void setTimeout(() => signIn(id, folders), 250);
    expect(await refusal(own.setMode(a, "own"))).toContain("still starting");
    await until(() => own.view()[0]?.state === "running");
    expect((await own.setMode(a, "own")).text).toContain("is running");
  });
});

describe("the line into the sandbox", () => {
  test("only the holder of the token is let in, and the token is never sent", async () => {
    const { windows, own, a } = rig();
    await own.setMode(a, "own");
    const port = (windows.inside.server.address() as { port: number }).port;
    const events = { line: () => {}, ended: () => {} };
    expect(await refusal(dial({ address: "127.0.0.1", port }, "another token", events))).toContain("refused");
    expect(windows.inside.refused).toBe(1);
    expect(windows.inside.ops.length).toBeGreaterThan(0);
    expect(proof("t", "n")).toMatch(/^[0-9a-f]{64}$/);
  });

  test("an address outside this computer's own networks is not followed", async () => {
    for (const [address, inside] of [["172.28.96.5", true], ["192.168.1.4", true], ["10.0.0.1", true], ["8.8.8.8", false], ["172.32.0.1", false], ["example.com", false]] as const) expect(isPrivate(address)).toBe(inside);
    const { windows, own, a } = rig();
    windows.signIn = (_id, folders) => writeFileSync(join(folders[1]!, "ready.json"), JSON.stringify({ address: "8.8.8.8" }));
    expect(await refusal(own.setMode(a, "own"))).toContain("not on this computer's own network");
    expect(windows.open.size).toBe(0);
  });

  test("a helper that cannot start says why, and its sandbox is not left open", async () => {
    const { windows, own, service, a } = rig();
    windows.signIn = (_id, folders) => writeFileSync(join(folders[1]!, "failed.txt"), "Add-Type is not allowed here");
    expect(await refusal(own.setMode(a, "own"))).toContain("Add-Type is not allowed here");
    expect(windows.did).toEqual(["start", "show", "stop"]);
    service.setMode(a.key, "own");
    expect(await refusal(service.windows(a))).toContain('action "start" opens a new one');
  });

  test("a sandbox that never answers is given up", async () => {
    const { windows, own, a } = rig({ bootMs: 500 });
    windows.signIn = () => {};
    expect(await refusal(own.setMode(a, "own"))).toContain("did not answer");
    expect(windows.open.size).toBe(0);
  });

  test("a lost line is taken up again; a closed window is said, and nothing new is opened by itself", async () => {
    const { windows, own, service, a } = rig();
    await own.setMode(a, "own");
    for (const socket of windows.inside.sockets) socket.destroy();
    await Bun.sleep(30);
    expect((await service.windows(a)).text).toContain("Untitled");
    windows.inside.end();
    windows.open.clear();
    await until(() => own.view()[0]?.state === "closed");
    expect(await refusal(service.windows(a))).toContain("was closed, by the user or by Windows");
    expect(windows.did.filter((entry) => entry === "start")).toHaveLength(1);
    expect(existsSync(RECORD)).toBe(false);
    expect((await own.tool(a, { action: "start" })).text).toContain("ready");
  });
});

describe("its end", () => {
  test("stopping it while it starts leaves no sandbox behind", async () => {
    const { windows, own, a } = rig();
    windows.signIn = () => {};
    const call = refusal(own.setMode(a, "own"));
    await until(() => windows.did.includes("show"));
    expect(await own.stop(a.key, "the task ended")).toBe(true);
    expect(await call).toContain("the task ended");
    expect(windows.open.size).toBe(0);
    expect(own.view()).toEqual([]);
  });

  test("what a daemon that crashed left open is ended by the next one, and only that", async () => {
    const { windows, own, a } = rig();
    await own.setMode(a, "own");
    expect(JSON.parse(readFileSync(RECORD, "utf8")).key).toBe(a.key);
    const left = join(TOOLS_DIR, "desktop", "own-0123456789ab");
    mkdirSync(left);
    const logs: string[] = [];
    const next = new OwnDesktops({ log: (text) => logs.push(text), frozen: () => undefined, settings: () => ({ memory_mb: 4096, vgpu: false }), setMode: () => {}, mode: () => "own" }, windows);
    await until(() => logs.length > 0 && !existsSync(left));
    expect(logs[0]).toContain("ended the sandbox an earlier Switchyard left open");
    expect(windows.open.size).toBe(0);
    next.shutdown();
  });

  test("a session that went quiet gives it up", async () => {
    const { windows, own, a } = rig({ idleMs: 0 });
    await own.setMode({ ...a, key: "session-quiet" }, "own");
    await Bun.sleep(5);
    (own as any).idle();
    await until(() => windows.open.size === 0);
  });
});

describe("files in and out", () => {
  test("they go through one folder, in both directions, and nothing of the project is replaced unasked", async () => {
    const { own, a, project } = rig();
    mkdirSync(join(project, "src", "node_modules"), { recursive: true });
    writeFileSync(join(project, "src", "a.txt"), "one");
    writeFileSync(join(project, "src", "node_modules", "b.txt"), "two");
    const { text } = await own.tool(a, { action: "copy_in", path: "src" });
    expect(text).toContain("Copied 1 file (3 bytes; left out");
    expect(text).toContain("C:\\Switchyard\\files\\src");
    const files = join(TOOLS_DIR, a.key, "desktop-files");
    writeFileSync(join(files, "report.txt"), "done");
    expect((await own.tool(a, { action: "copy_out", path: "C:\\Switchyard\\files\\report.txt" })).text).toContain("report.txt");
    expect(readFileSync(join(project, "report.txt"), "utf8")).toBe("done");
    expect(await refusal(own.tool(a, { action: "copy_out", path: "report.txt" }))).toContain("is there already");
    await own.tool(a, { action: "copy_out", path: "report.txt", to: "out/report.txt" });
    expect(existsSync(join(project, "out", "report.txt"))).toBe(true);
    expect(await refusal(own.tool(a, { action: "copy_out", path: "nope.txt" }))).toContain("There is: report.txt, src");
    expect(await refusal(own.tool(a, { action: "copy_out", path: "..\\..\\daemon.json" }))).toContain("Only C:\\Switchyard\\files");
    expect(await refusal(own.tool(a, { action: "copy_out", path: "report.txt", to: join(tmpdir(), "x.txt") }))).toContain("outside your project");
    expect(await refusal(own.tool(a, { action: "copy_in", path: join(project, "..", "x") }))).toContain("outside your project");
  });

  test("a link laid in the shared folder is not followed, whichever way", async () => {
    const { own, a, project } = rig();
    const secret = mkdtempSync(join(tmpdir(), "own-secret-"));
    writeFileSync(join(secret, "key.txt"), "the user's");
    const files = join(TOOLS_DIR, a.key, "desktop-files");
    mkdirSync(join(files, "deep"), { recursive: true });
    symlinkSync(secret, join(files, "trap"), "junction");
    symlinkSync(secret, join(files, "deep", "trap"), "junction");
    writeFileSync(join(project, "key.txt"), "mine");
    expect(await refusal(own.tool(a, { action: "copy_out", path: "trap/key.txt" }))).toContain("links are not followed");
    expect(await refusal(own.tool(a, { action: "copy_in", path: "key.txt", to: "trap/key.txt" }))).toContain("links are not followed");
    expect((await own.tool(a, { action: "copy_out", path: "deep" })).text).toContain("left out");
    expect(existsSync(join(project, "deep", "trap"))).toBe(false);
    mkdirSync(join(project, "trap"));
    writeFileSync(join(project, "trap", "key.txt"), "mine");
    expect(() => copyTree(join(project, "trap"), join(files, "trap"), files)).toThrow("links are not followed");
    expect(readFileSync(join(secret, "key.txt"), "utf8")).toBe("the user's");
  });
});

// Round 13: the sandbox can swap a folder of the shared folder for a junction between the first
// look and the write. Each write and each read looks again, at where the place really leads.
describe("a junction laid while a copy runs", () => {
  const places = () => {
    const top = mkdtempSync(join(tmpdir(), "own-race-"));
    const [guest, project, secret] = [join(top, "files"), join(top, "project"), join(top, "secret")];
    for (const dir of [join(guest, "deep"), project, secret]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(secret, "key.txt"), "the user's");
    return { top, guest, project, secret };
  };
  /** Makes `folder` a junction to `to`, as a program in the sandbox would, keeping what was there aside. */
  const swap = (folder: string, to: string) => {
    renameSync(folder, `${folder}-was`);
    symlinkSync(to, folder, "junction");
  };

  test("a file copied in is not written through it", () => {
    const { top, guest, project, secret } = places();
    writeFileSync(join(project, "a.txt"), "project file");
    let swapped = false;
    const between = (path: string) => {
      if (!swapped && path.endsWith("a.txt")) (swapped = true), swap(join(guest, "deep"), secret);
    };
    expect(() => copyTree(join(project, "a.txt"), join(guest, "deep", "a.txt"), guest, between)).toThrow("leads out of the folder shared with the sandbox");
    expect(swapped).toBe(true);
    expect(existsSync(join(secret, "a.txt"))).toBe(false);
    rmSync(top, { recursive: true, force: true });
  });

  test("a folder copied in stops at the first file that would go through it", () => {
    const { top, guest, project, secret } = places();
    mkdirSync(join(project, "src", "inner"), { recursive: true });
    writeFileSync(join(project, "src", "inner", "b.txt"), "project file");
    let swapped = false;
    const between = (path: string) => {
      if (!swapped && path.endsWith("b.txt")) (swapped = true), swap(join(guest, "src", "inner"), secret);
    };
    expect(() => copyTree(join(project, "src"), join(guest, "src"), guest, between)).toThrow("leads out of the folder shared with the sandbox");
    expect(existsSync(join(secret, "b.txt"))).toBe(false);
    rmSync(top, { recursive: true, force: true });
  });

  test("a folder copied out does not bring the user's files into the project", () => {
    const { top, guest, project, secret } = places();
    mkdirSync(join(guest, "out", "inner"), { recursive: true });
    writeFileSync(join(guest, "out", "inner", "c.txt"), "made in the sandbox");
    const between = (path: string) => {
      if (path.endsWith("inner")) swap(join(guest, "out", "inner"), secret);
    };
    expect(() => copyTree(join(guest, "out"), join(project, "out"), guest, between)).toThrow("leads out of the folder shared with the sandbox");
    expect(existsSync(join(project, "out", "inner", "key.txt"))).toBe(false);
    rmSync(top, { recursive: true, force: true });
  });

  test("the look itself: places inside pass, also ones not made yet; a junction anywhere on the way is refused", () => {
    const { top, guest, secret } = places();
    expect(() => stillInside(guest, join(guest, "deep", "x.txt"))).not.toThrow();
    expect(() => stillInside(guest, join(guest, "new", "folder", "x.txt"))).not.toThrow();
    // A folder whose name starts with two dots is still inside.
    mkdirSync(join(guest, "..hidden"));
    expect(() => stillInside(guest, join(guest, "..hidden", "x.txt"))).not.toThrow();
    symlinkSync(secret, join(guest, "trap"), "junction");
    expect(() => stillInside(guest, join(guest, "trap", "x.txt"))).toThrow("leads out");
    expect(() => stillInside(guest, join(guest, "trap", "not", "made", "x.txt"))).toThrow("leads out");
    expect(() => stillInside(guest, join(guest, "trap"))).toThrow("leads out");
    rmSync(top, { recursive: true, force: true });
  });

  test("a file there already is replaced, not written through", () => {
    const { top, guest, project } = places();
    writeFileSync(join(project, "a.txt"), "new");
    writeFileSync(join(guest, "deep", "a.txt"), "old");
    expect(copyTree(join(project, "a.txt"), join(guest, "deep", "a.txt"), guest).files).toBe(1);
    expect(readFileSync(join(guest, "deep", "a.txt"), "utf8")).toBe("new");
    rmSync(top, { recursive: true, force: true });
  });
});

describe("in the toolbox", () => {
  test("the kill switch stops acting and leaves the sandbox; the task's end and the app close it", async () => {
    const windows = new Windows();
    const hub = { onSettled: (_task: any) => {}, get: (id: string) => ({ id, title: `Job ${id}`, cwd: process.cwd(), agent: "codex" }), attachImage: () => {}, getConfig: () => ({ desktop: readDesktop({ agents: { codex: "own" } }) }) } as any;
    const box = new Toolbox(hub, { notify: () => {}, log: () => {} });
    const own = box.service<OwnDesktops>("desktop-own", () => { throw new Error("it is not there"); });
    (own as any).host = windows;
    (own as any).times.port = () => freePort();
    ended.push(() => box.shutdown());
    const request = (path: string, method: string, body: any = {}, query = "") => box.route("desktop", { path, method, body, query: new URLSearchParams(query) }) as Promise<any>;
    const caller = box.caller({ scope: "t1" });

    // The setting for this kind of agent, without anyone choosing.
    expect(desktopService(box).mode("task-t1")).toBe("own");
    expect((await box.call("desktop_windows", caller, {})).text).toContain("Untitled");
    expect((box.view().areas.desktop as any).own).toMatchObject([{ key: "task-t1", label: "Job t1", state: "running" }]);
    expect(await request("own", "GET")).toMatchObject({ desktops: [{ key: "task-t1" }], health: { ready: true } });
    expect((await request("own/screenshot", "GET", {}, "key=task-t1")).dataUrl).toStartWith("data:image/jpeg");
    expect(await request("own/screenshot", "GET", {}, "key=task-t2")).toBeUndefined();

    box.freeze("the stop hotkey");
    await until(() => windows.inside.ops.includes("freeze"));
    expect((await box.call("desktop_click", caller, { target: "OK", window: "Untitled" })).isError).toBe(true);
    expect((await box.call("desktop_own", caller, { action: "stop" })).isError).toBe(true);
    expect((await box.call("desktop_own", caller, { action: "status" })).text).toContain("running");
    expect(windows.open.size).toBe(1);
    // Looking is allowed then, but opening a sandbox is not looking.
    expect((await box.call("desktop_windows", box.caller({ scope: "t2" }), {})).isError).toBe(true);
    box.unfreeze();
    await until(() => windows.inside.ops.includes("resume"));

    hub.onSettled({ id: "t1", status: "done" });
    await until(() => windows.open.size === 0);
    expect(await box.call("desktop_own", caller, { action: "start" })).toMatchObject({ text: expect.stringContaining("ready") });
    expect(await request("own/show", "POST", { key: "task-t1" })).toEqual({ shown: true });
    expect(await request("own/stop", "POST", { key: "task-t1" })).toEqual({ stopped: true });
    expect(windows.open.size).toBe(0);

    await box.call("desktop_own", caller, { action: "start" });
    box.shutdown();
    expect(windows.did.at(-1)).toBe("stopNow");
  });

  test("the settings survive being saved, and what makes no sense is a default", () => {
    const loaded = loadConfig();
    expect(loaded.desktop).toEqual({ mode: "shared", agents: {}, memory_mb: 4096, vgpu: false });
    const saved = saveConfig({ ...loaded, desktop: { mode: "own", agents: { claude: "shared" }, memory_mb: 8192, vgpu: true } });
    expect(saved.desktop).toEqual({ mode: "own", agents: { claude: "shared" }, memory_mb: 8192, vgpu: true });
    expect(readDesktop({ mode: "x", memory_mb: 5, agents: { "a b": "own", codex: "maybe" } })).toEqual({ mode: "shared", agents: {}, memory_mb: 4096, vgpu: false });
    saveConfig(loaded);
  });
});
