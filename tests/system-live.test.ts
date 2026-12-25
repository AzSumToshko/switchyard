// The system tools on the computer the tests run on. They look at everything and change only what
// they made: processes they started, files in the run's own temporary folder, and one variable with
// a name of its own, removed again. Nothing is installed, no service or network is touched.
import "./home";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Caller } from "../src/toolbox/outputs";
import { Toolbox } from "../src/toolbox/service";
import { SystemService } from "../src/toolbox/system/index";
import { program } from "../src/toolbox/system/ps";
import { Jobs } from "../src/toolbox/system/software";

const here = describe.skipIf(process.platform !== "win32");
const hub = { onSettled: () => {}, get: () => undefined, attachImage: () => ({}) } as any;
const box = new Toolbox(hub, { notify: () => {}, log: () => {} });
const dir = mkdtempSync(join(tmpdir(), "sy-system-"));
const me: Caller = { key: "session-me", label: "Me", cwd: dir, roots: [dir] };
const other: Caller = { key: "session-other", label: "Other", cwd: dir, roots: [dir] };
const system = () => box.service("system", () => new SystemService());
const started: number[] = [];
afterAll(() => {
  for (const pid of started) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ended by the test, as it should
    }
  }
  box.shutdown();
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

here("the PowerShell helper", () => {
  test("input is data, in any script, and an error is an answer", async () => {
    const { shell } = system();
    const odd = `'; $x="$(1+1)" \`" Здравей 你好 😀`;
    expect(await shell.run<string>("param($a) $a.v", { v: odd })).toBe(odd);
    expect(await shell.run("param($a) $null")).toBeNull();
    expect(await shell.run("param($a) throw 'no such luck'").catch((err) => err.message)).toBe("no such luck");
  });

  test("one that hangs is replaced, and no more than three are open", async () => {
    const { shell } = system();
    expect(await shell.run("param($a) Start-Sleep 30", {}, 700).catch((err) => err.message)).toMatch(/did not answer/);
    const answers = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => shell.run<number>("param($a) $a.n*2", { n })));
    expect(answers).toEqual([2, 4, 6, 8, 10, 12]);
    expect(shell.size).toBeLessThanOrEqual(3);
    const killed = shell.pids[0]!;
    process.kill(killed, "SIGKILL");
    for (let round = 0; round < 50 && alive(killed); round++) await Bun.sleep(20);
    expect(await shell.run<number>("param($a) 7")).toBe(7);
    expect(shell.pids).not.toContain(killed);
  }, 40_000);
});

here("looking", () => {
  test("every tool that looks answers, whatever is or is not installed", async () => {
    const asked: Array<[string, Record<string, unknown>, RegExp]> = [
      ["sys_info", {}, /CPU: .*\d+% busy\nMemory: /],
      ["ports", {}, /PORT|Nothing listens/],
      ["env", { action: "path" }, /The user's PATH:/],
      ["services", { name: "Spooler" }, /Spooler/],
      ["services", { kind: "task" }, /scheduled task/i],
      ["services", { kind: "startup" }, /start/i],
      ["software", { action: "list" }, /installed program/],
      ["software", { action: "where", query: "powershell" }, /powershell\.exe\nVersion: /i],
      ["network", {}, /ADAPTER/],
      ["network", { action: "dns", host: "localhost" }, /127\.0\.0\.1|::1/],
      ["trash_list", {}, /Recycle Bin|ID/],
      ["recent_files", { limit: 2 }, /Newest in|is empty/],
      ["wsl", {}, /WSL/],
      ["docker", {}, /Docker/],
    ];
    const answers = await Promise.all(asked.map(([name, args]) => box.call(name, me, args)));
    answers.forEach((answer, index) => {
      expect(answer.text).toMatch(asked[index]![2]);
      // Short enough to read: this is what the tools are for.
      expect(answer.text.length).toBeLessThan(12_000);
      expect(answer.text).not.toMatch(/undefined|NaN|\[object/);
    });
  }, 110_000);

  test("the app's summary comes at once, and fresh when asked for", async () => {
    const summary = (await box.route("system", { path: "summary", method: "GET", body: undefined, query: new URLSearchParams() })) as any;
    expect(summary.memory.total).toBeGreaterThan(summary.memory.used);
    expect(summary.cpu).toBeWithin(0, 101);
    expect((box.view().areas.system as any).summary.at).toBe(summary.at);
    expect(await box.route("system", { path: "nothing", method: "GET", body: undefined, query: new URLSearchParams() })).toBeUndefined();
  }, 40_000);

  test.skipIf(!program("winget"))("winget's search, when it answers in time", async () => {
    const answer = await Promise.race([box.call("software", me, { action: "search", query: "BurntSushi.ripgrep" }), Bun.sleep(25_000)]);
    if (!answer || answer.isError) return; // slow, or offline: the recorded answers cover the reading
    expect(answer.text).toContain("BurntSushi.ripgrep.MSVC");
  }, 40_000);
});

here("ending processes", () => {
  /** A process that is nobody's child here: started by one that has a child of its own and stays. */
  async function family(): Promise<{ parent: number; child: number; port: number }> {
    const script = join(dir, "family.ts");
    writeFileSync(script, 'if (process.argv[2]) { const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") }); console.log(process.pid, s.port); } else { const c = Bun.spawn([process.execPath, import.meta.path, "child"], { stdout: "inherit" }); await c.exited; await Bun.sleep(60000); }');
    const parent = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "ignore", windowsHide: true });
    started.push(parent.pid);
    const { value } = await parent.stdout.getReader().read();
    const [child, port] = new TextDecoder().decode(value).trim().split(" ").map(Number) as [number, number];
    started.push(child);
    return { parent: parent.pid, child, port };
  }

  test("by port: found, ended, and the port is free; what Switchyard started itself is refused", async () => {
    const { parent, child, port } = await family();
    const [held, found] = await Promise.all([box.call("ports", me, { port }), box.call("proc_find", me, { port, tree: true })]);
    expect(held.text).toContain(String(child));
    expect(held.text).toContain("this pc");
    expect(found.text).toContain("family.ts");
    // The parent is a direct child of this process, which stands in for the daemon.
    const refused = await box.call("proc_kill", me, { pid: parent });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/started by Switchyard/);
    expect(alive(child)).toBe(true);
    const ended = await box.call("proc_kill", me, { port });
    expect(ended.isError).toBeFalsy();
    expect(ended.text).toContain(`(${child})`);
    expect(ended.text).toContain(`Port ${port} is free now`);
    expect(alive(child)).toBe(false);
    expect(alive(parent)).toBe(true);
  }, 90_000);

  test("this process, and the one it runs under, are safe", async () => {
    const answers = await Promise.all([process.pid, process.ppid, 4].map((pid) => box.call("proc_kill", me, { pid, force: true })));
    for (const answer of answers) expect(answer.text).toMatch(/^Nothing was ended/);
  }, 60_000);

  test("a server ends for the agent that started it, not for another", async () => {
    writeFileSync(join(dir, "server.ts"), 'Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.PORT), fetch: () => new Response("x") });');
    expect((await box.call("serve_start", me, { command: `"${process.execPath}" server.ts`, name: "mine" })).isError).toBeFalsy();
    const { port } = box.serve.list().find((entry) => entry.name === "mine")!;
    expect((await box.call("proc_kill", other, { port })).text).toMatch(/another agent/);
    expect((await box.call("proc_kill", me, { port })).text).toContain(`Port ${port} is free now`);
  }, 90_000);

  test("the kill switch leaves looking and stops changing", async () => {
    box.freeze("a test");
    try {
      expect((await box.call("proc_kill", me, { pid: 999_999 })).text).toMatch(/stopped all agents/);
      expect((await box.call("trash", me, { paths: "x" })).text).toMatch(/stopped all agents/);
      expect((await box.call("env", me, { name: "TEMP" })).isError).toBeFalsy();
    } finally {
      box.unfreeze();
    }
  }, 30_000);
});

here("installations as jobs", () => {
  const fake = (code: string) => [process.execPath, "-e", code];

  test("waited for, asked about later, and told apart by who started them", async () => {
    const jobs = new Jobs();
    const job = jobs.start(me, "install", "Fake.One", fake('console.log("Downloading x"); await Bun.sleep(1500); console.log("Successfully installed")'));
    await jobs.wait(job, 0.2);
    expect(job.state).toBe("running");
    expect(() => jobs.start(other, "install", "fake.one", fake(""))).toThrow(/Another agent/);
    expect(() => jobs.mine(other)).toThrow(/have not installed/);
    await jobs.wait(jobs.mine(me, job.id), 15);
    expect(job.state).toBe("done");
    expect(job.output).toContain("Successfully installed");
  }, 30_000);

  test("stopped while downloading, left alone once the installer runs", async () => {
    const jobs = new Jobs();
    const early = jobs.start(me, "install", "Fake.Two", fake('console.log("Downloading x"); await Bun.sleep(30000)'));
    const late = jobs.start(me, "install", "Fake.Three", fake('console.log("Starting package install..."); await Bun.sleep(3000)'));
    for (let round = 0; round < 100 && !(early.output && late.output); round++) await Bun.sleep(100);
    expect(jobs.cancelAll(me.key)).toEqual(["Fake.Three"]);
    await Promise.all([early.ended, late.ended]);
    expect(early.state).toBe("cancelled");
    expect(late.state).toBe("done");
  }, 30_000);
});

here("changing what is ours", () => {
  test("a variable is set, read, hidden when it is a secret, and removed", async () => {
    const name = `SWITCHYARD_TEST_${process.pid}_${Date.now().toString(36)}`;
    try {
      expect((await box.call("env_change", me, { action: "set", name, value: "%USERPROFILE%\\тест" })).text).toContain(`Set ${name}`);
      const read = await box.call("env", me, { name });
      expect(read.text).toContain("%USERPROFILE%\\тест");
      expect(read.text).toContain(`${process.env.USERPROFILE}\\тест`);
    } finally {
      expect((await box.call("env_change", me, { action: "unset", name })).text).toContain(`Removed ${name}`);
    }
    expect((await box.call("env", me, { name })).text).toContain("is not set");
    expect((await box.call("env_change", me, { action: "set", name: "path", value: "x" })).text).toMatch(/path_add/);
  }, 60_000);

  test("a file and a folder go to the Recycle Bin and come back as they were", async () => {
    const file = join(dir, "бележка 1.txt");
    const folder = join(dir, "folder");
    mkdirSync(folder);
    writeFileSync(file, "hello");
    writeFileSync(join(folder, "a.txt"), "inside");
    const gone = await box.call("trash", me, { paths: ["бележка 1.txt", folder] });
    expect(gone.text).toContain("Moved to the Recycle Bin");
    expect(existsSync(file) || existsSync(folder)).toBe(false);
    const id = /бележка 1\.txt .*id (\S+)/.exec(gone.text)![1]!;
    expect((await box.call("trash_list", me, { contains: "бележка 1" })).text).toContain(id);
    writeFileSync(file, "a new one");
    expect((await box.call("trash_restore", me, { id })).text).toMatch(/something at .* again/);
    expect(readFileSync(file, "utf8")).toBe("a new one");
    const { unlinkSync } = await import("node:fs");
    unlinkSync(file);
    expect((await box.call("trash_restore", me, { id })).text).toContain("Put back");
    expect((await box.call("trash_restore", me, { path: folder })).text).toContain("Put back");
    expect(readFileSync(file, "utf8")).toBe("hello");
    expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("inside");
    expect((await box.call("trash_restore", me, { id })).isError).toBe(true);
  }, 60_000);

  test("a file at a path longer than 260 characters is never deleted for good", async () => {
    const deep = join(dir, ...Array.from({ length: 6 }, (_, index) => `a-rather-long-folder-name-${index}-${"x".repeat(20)}`));
    mkdirSync(deep, { recursive: true });
    const file = join(deep, "long.txt");
    writeFileSync(file, "far down");
    expect(file.length).toBeGreaterThan(260);
    const gone = await box.call("trash", me, { paths: [file] });
    // Windows' bin may not take a path this long; then it is left where it was, and said so.
    if (gone.isError) {
      expect(gone.text).toContain("delete it for good");
      expect(readFileSync(file, "utf8")).toBe("far down");
      return;
    }
    expect(existsSync(file)).toBe(false);
    const id = /long\.txt .*id (\S+)/.exec(gone.text)?.[1];
    expect((await box.call("trash_restore", me, id ? { id } : { path: file })).text).toContain("Put back");
    expect(readFileSync(file, "utf8")).toBe("far down");
  }, 60_000);

  test("nothing goes when one of the paths may not, or is not there", async () => {
    const file = join(dir, "stays.txt");
    writeFileSync(file, "x");
    for (const bad of [process.env.SystemRoot!, join(dir, "nothing-here"), "*.txt", dir]) expect((await box.call("trash", me, { paths: [file, bad] })).isError).toBe(true);
    expect(existsSync(file)).toBe(true);
  }, 30_000);

  test("files are found by walking, by name, size, date and content", async () => {
    mkdirSync(join(dir, "deep", "er"), { recursive: true });
    writeFileSync(join(dir, "deep", "er", "Report Final.md"), "the quick brown fox");
    writeFileSync(join(dir, "deep", "big.md"), "x".repeat(20_000));
    const search = async (args: Record<string, unknown>) => (await box.call("file_search", me, { folder: dir, engine: "walk", ...args })).text;
    expect(await search({ name: "final report" })).toContain("Report Final.md");
    expect(await search({ name: "*.md", min_size: "10kb" })).not.toContain("Report Final.md");
    expect(await search({ content: "BROWN fox", since: "1h" })).toContain("Report Final.md");
    expect(await search({ name: "no such thing" })).toMatch(/^Nothing found/);
    expect((await box.call("file_search", me, {})).text).toMatch(/Say what to look for/);
  }, 30_000);

  test("a service the computer needs is not stopped, and an unknown one is said to be unknown", async () => {
    const [vital, unknown, startup] = await Promise.all([
      box.call("services_change", me, { action: "stop", name: "RpcSs" }), box.call("services_change", me, { action: "stop", name: "NoSuchService123" }), box.call("services_change", me, { kind: "startup", action: "start", name: "x" }),
    ]);
    expect(vital.text).toMatch(/keeps the computer/);
    expect(unknown.text).toMatch(/no service called/);
    expect(startup.text).toMatch(/enabled or disabled/);
  }, 60_000);
});
