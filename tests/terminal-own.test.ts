// Whose terminals and processes are whose, and that nothing is left behind: closing, a task's end,
// the kill switch, secrets, and what the app can do. Only programs these tests start.
import { BUN, alive, kit, until, windowsTest } from "./terminal-kit";
import { afterAll, describe, expect } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { dir, hub, box, file, caller, area } = kit("own");
const [me, other] = [caller("b1"), caller("b2")];
const text = async (tool: string, who: typeof me, args: Record<string, unknown> = {}) => (await box.call(tool, who, args)).text;
const idOf = (answer: string) => /\b([tp]\d+) "/.exec(answer)![1]!;
afterAll(() => box.shutdown());

// A program that starts another, writes both process ids down, and stays.
const family = (name: string) => file(`${name}.ts`, `
  const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore"] });
  require("fs").writeFileSync("${name}.pids", process.pid + " " + child.pid); console.log("family up"); setInterval(() => {}, 1000);
`);
const pids = (name: string) => readFileSync(join(dir, `${name}.pids`), "utf8").split(" ").map(Number);
const gone = (name: string) => until(() => pids(name).every((pid) => !alive(pid)));

describe("what a caller starts is its own", () => {
  windowsTest("another caller neither sees nor touches it, and closing leaves no process behind", async () => {
    const id = idOf(await text("term_open", me, { command: family("one"), shell: "cmd", name: "mine" }));
    await text("term_wait", me, { id, for: "family up", timeout_seconds: 20 });
    expect(pids("one").every(alive)).toBe(true);
    expect(await text("term_list", other)).toContain("You have no terminals");
    for (const [tool, args] of [["term_read", {}], ["term_send", { text: "x" }], ["term_wait", {}], ["term_close", {}], ["term_resize", { cols: 50 }]] as const) {
      const answer = await box.call(tool, other, { id, ...args });
      expect(answer.isError).toBe(true);
      expect(answer.text).toContain(`You have no terminal "${id}"`);
    }
    expect(await text("term_close", me, { id, force: true })).toContain("Closed");
    expect(await gone("one")).toBe(true);
    const gentle = idOf(await text("term_open", me, { command: family("two"), shell: "cmd" }));
    await text("term_wait", me, { id: gentle, for: "family up", timeout_seconds: 20 });
    await text("term_close", me, { id: gentle });
    expect(await gone("two")).toBe(true);
  }, 90_000);

  windowsTest("a background process: ready, its output, what is new, and stopped with its children", async () => {
    const command = file("work.ts", `${"console.log('warming up');"} setTimeout(() => console.log("ready now"), 300); setTimeout(() => console.error("warn: late"), 900); setInterval(() => {}, 1000);`);
    const started = await text("proc_start", me, { command, name: "work", ready_pattern: "ready now", timeout_seconds: 20 });
    expect(started).toMatch(/^p\d+ "work" is ready after/);
    expect(await text("proc_logs", me, { id: "work" })).toContain("warming up\nready now");
    await until(() => box.view().areas.terminal !== undefined && (box.view().areas.terminal as any[]).some((row) => row.lastLine === "warn: late"));
    const news = await text("proc_logs", me, { id: "work", new: true });
    expect(news).toContain("warn: late");
    expect(news).not.toContain("warming up");
    expect(await text("proc_logs", me, { id: "work", filter: "WARN" })).toContain("(showing 3 to 3");
    expect((await box.call("proc_logs", other, { id: "work" })).isError).toBe(true);
    expect((await box.call("proc_stop", other, { id: "work" })).isError).toBe(true);
    const tree = idOf(await text("proc_start", me, { command: family("three"), ready_pattern: "family up", timeout_seconds: 20 }));
    expect(await text("proc_stop", me, { id: tree })).toContain("Stopped");
    expect(await gone("three")).toBe(true);
    expect(await text("proc_stop", me, { id: "work" })).toContain("Stopped");
    const failed = await box.call("proc_start", me, { command: `${BUN} -e "console.error('no config'); process.exit(3)"`, ready_pattern: "never", timeout_seconds: 20 });
    expect(failed.isError).toBe(true);
    expect(failed.text).toMatch(/ended with code 3[\s\S]*no config/);
  }, 90_000);

  windowsTest("a task's end closes its terminals and processes, and only those; a follow-up may open new ones", async () => {
    const worker = caller("b3");
    await text("term_open", worker, { command: family("four"), shell: "cmd", name: "shell" });
    await text("proc_start", worker, { command: family("five"), name: "watch", ready_pattern: "family up", timeout_seconds: 20 });
    await text("term_wait", worker, { id: "shell", for: "family up", timeout_seconds: 20 });
    await text("term_open", other, { command: family("six"), shell: "cmd", name: "stays" });
    await text("term_wait", other, { id: "stays", for: "family up", timeout_seconds: 20 });
    expect(box.waitsFor("b3").map((wait) => [wait.kind, wait.label, wait.background])).toEqual([["command", "Terminal: shell", true], ["command", "Running watch", true]]);
    hub.onSettled({ id: "b3", status: "done" });
    expect(await gone("four")).toBe(true);
    expect(await gone("five")).toBe(true);
    await until(() => box.waitsFor("b3").length === 0);
    expect(box.waitsFor("b3")).toEqual([]);
    expect(pids("six").every(alive)).toBe(true);
    expect((await box.call("term_open", worker, { command: "echo again", shell: "cmd" })).isError).toBeFalsy();
    await text("term_close", other, { id: "stays", force: true });
  }, 90_000);

  windowsTest("a daemon that dies without a word takes its terminals and processes with it", async () => {
    // Another program in the daemon's place: it opens both, and is then ended from outside.
    const from = JSON.stringify(join(import.meta.dir, "terminal-kit.ts"));
    file("host.ts", `
      import { kit } from ${from};
      const { box, caller } = kit("host"); const who = { ...caller("h"), cwd: ${JSON.stringify(dir)} };
      await box.call("term_open", who, { command: ${JSON.stringify(family("seven"))}, shell: "cmd", name: "t" });
      await box.call("term_wait", who, { id: "t", for: "family up", timeout_seconds: 30 });
      await box.call("proc_start", who, { command: ${JSON.stringify(family("eight"))}, ready_pattern: "family up", timeout_seconds: 30 });
      console.log("both up"); setInterval(() => {}, 1000);
    `);
    const host = Bun.spawn([process.execPath, "host.ts"], { cwd: dir, stdout: "pipe", stderr: "inherit", windowsHide: true });
    const reader = host.stdout.getReader();
    let said = "";
    while (!said.includes("both up")) {
      const { value, done } = await reader.read();
      if (done) break;
      said += new TextDecoder().decode(value);
    }
    expect(said).toContain("both up");
    expect([...pids("seven"), ...pids("eight")].every(alive)).toBe(true);
    host.kill("SIGKILL");
    await host.exited;
    expect(await gone("seven")).toBe(true);
    expect(await gone("eight")).toBe(true);
  }, 90_000);

  windowsTest("the kill switch pauses what runs, and it goes on afterwards", async () => {
    const counter = file("count.ts", 'let n = 0; setInterval(() => require("fs").writeFileSync("count.txt", String(++n)), 20); console.log("counting");');
    const count = () => (existsSync(join(dir, "count.txt")) ? Number(readFileSync(join(dir, "count.txt"), "utf8")) : 0);
    const id = idOf(await text("term_open", me, { command: counter, shell: "cmd" }));
    await text("term_wait", me, { id, for: "counting", timeout_seconds: 20 });
    expect(await until(() => count() > 3)).toBe(true);
    box.freeze("test");
    await Bun.sleep(150);
    const at = count();
    await Bun.sleep(500);
    expect(count()).toBe(at);
    expect((await box.call("term_send", me, { id, text: "x" })).isError).toBe(true);
    expect(await text("term_wait", me, { id, for: "x", timeout_seconds: 20 })).toContain("The user stopped all agents");
    box.unfreeze();
    expect(await until(() => count() > at + 3)).toBe(true);
    await text("term_close", me, { id, force: true });
  }, 60_000);
});

describe("secrets", () => {
  windowsTest("without the secrets part nothing starts; with it the value reaches the program and never the answer", async () => {
    const show = file("secret.ts", 'const v = process.env.KEY!; console.log("len " + v.length + " key=" + v); setInterval(() => {}, 1000);');
    // A toolbox of its own: this one has no secrets service yet, whatever that part does in the real one.
    const services = (box as any).services as Map<string, unknown>;
    services.delete("secrets");
    const missing = await box.call("term_open", me, { command: show, shell: "cmd", secret_env: { KEY: "shop" } });
    expect(missing).toMatchObject({ isError: true, text: expect.stringContaining("Secrets are not set up") });
    const asked: string[] = [];
    services.set("secrets", { resolveForEnv: async (who: { key: string }, name: string, purpose: string) => (asked.push(`${who.key} ${name} ${purpose.replace(/: .* \(/, " (")}`), "s3cr3t-Value-xyz"), redactor: () => (line: string) => line.replace("len 16", "len 16 seen") });
    const id = idOf(await text("term_open", me, { command: show, shell: "cmd", secret_env: { KEY: "shop" } }));
    const seen = await text("term_wait", me, { id, for: "len 16", timeout_seconds: 20 });
    const proc = await text("proc_start", me, { command: show, name: "sec", ready_pattern: "len 16", secret_env: { KEY: "shop" }, timeout_seconds: 20 });
    const list = await text("term_list", me);
    const everything = [seen, proc, list, await text("term_read", me, { id }), await text("term_read", me, { id, what: "scrollback" }), await text("proc_logs", me, { id: "sec" }), JSON.stringify(box.view()), JSON.stringify(await area("screen", "GET", undefined, `id=${id}`))];
    expect(proc).toContain("key=[redacted]");
    for (const answer of everything) expect(answer).not.toContain("s3cr3t");
    const log = /Whole log: (.+)/.exec(await text("proc_logs", me, { id: "sec" }))![1]!.trim();
    expect(readFileSync(log, "utf8")).not.toContain("s3cr3t");
    expect(readFileSync(log, "utf8")).toContain("len 16 seen");
    expect(asked).toEqual(["task-b1 shop term_open (KEY)", "task-b1 shop proc_start (KEY)"]);
    await text("term_close", me, { id, force: true });
    await text("proc_stop", me, { id: "sec" });
  }, 60_000);
});

describe("what the app can do", () => {
  windowsTest("its live view hides what looks like a secret, on a terminal's screen and in a process's output", async () => {
    const print = file("looks.ts", 'console.log("API_TOKEN=Xk9mQ2vL7pRt4Wz8 ready"); setInterval(() => {}, 1000);');
    const id = idOf(await text("term_open", me, { command: print, shell: "cmd", name: "looks" }));
    await text("term_wait", me, { id, for: "ready", timeout_seconds: 20 });
    const proc = idOf(await text("proc_start", me, { command: print, name: "looks-proc", ready_pattern: "ready", timeout_seconds: 20 }));
    for (const which of [id, proc]) {
      const shown = (await area("screen", "GET", undefined, `id=${which}`)) as { text: string };
      expect(shown.text).toContain("API_TOKEN=[redacted]");
      expect(shown.text).not.toContain("Xk9mQ2vL7pRt4Wz8");
    }
    await text("term_close", me, { id, force: true });
    await text("proc_stop", me, { id: proc });
  }, 60_000);

  windowsTest("opens a terminal for an agent, watches it, types into it, and closes it", async () => {
    const echo = file("echo.ts", 'console.log("say:"); process.stdin.on("data", (d) => console.log("heard " + d.toString().trim()));');
    const { id } = await area("open", "POST", { command: echo, cwd: dir, owner: "task-b2", shell: "cmd" });
    expect(await text("term_list", other)).toContain("(opened by the user for you)");
    expect((await area("list")).find((row: any) => row.id === id)).toMatchObject({ kind: "terminal", owner: "task-b2", ownerLabel: "Task b2", state: "running", byUser: true });
    const shown = async () => (await area("screen", "GET", undefined, `id=${id}`)) as { text: string; cursor: { row: number; col: number } };
    for (let i = 0; i < 100 && !(await shown()).text.includes("say:"); i++) await Bun.sleep(50);
    expect((await shown()).cursor.row).toBeGreaterThan(1);
    expect(await area("input", "POST", { id, text: "from the user", keys: "enter" })).toEqual({ ok: true });
    const heard = await text("term_wait", other, { id, for: "heard from the user", timeout_seconds: 20 });
    expect(heard).toMatch(/^Found/);
    expect(heard).toContain("The user typed into it");
    expect(await area("close", "POST", { id })).toEqual({ closed: true });
    expect((await area("list")).find((row: any) => row.id === id).state).toBe("closed");
    const refused = await area("open", "POST", { owner: "everyone" }).then(() => "", (err) => err.message);
    expect(refused).toContain("Say which agent");
    expect(await area("nothing")).toBeUndefined();
  }, 60_000);
});

describe("a command judged as a program's everyday one starts that program's file", () => {
  windowsTest("a program of that name put where it runs after the question, or a .ps1 beside it, is not what starts", async () => {
    const bin = realpathSync.native(mkdtempSync(join(tmpdir(), "bin-")));
    writeFileSync(join(bin, "npm.cmd"), "@echo from the file judged\r\n");
    // PowerShell would start this one before the .cmd of the same name.
    writeFileSync(join(bin, "npm.ps1"), "Write-Output 'from the ps1'\r\n");
    const path = process.env.PATH;
    process.env.PATH = `${bin};${path}`;
    // cmd.exe as most people have it: the folder it runs in is searched before PATH.
    const noCwd = process.env.NoDefaultCurrentDirectoryInExePath;
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    const gate = box.gate;
    // While the user is asked, a program of the same name appears in the folder the command runs in.
    box.gate = async (_tool, _caller, _args, facts) => {
      expect(facts?.bind?.program).toEqual({ path: join(bin, "npm.cmd"), args: ["test"] });
      writeFileSync(join(dir, "npm.bat"), "@echo from the shim\r\n");
      return { allow: true };
    };
    const me = caller("b9");
    try {
      const started = await text("proc_start", me, { command: "npm test", name: "judged", ready_pattern: "from", timeout_seconds: 20 });
      expect(started).toContain("from the file judged");
      expect(await text("proc_logs", me, { id: "judged" })).not.toContain("from the shim");
      rmSync(join(dir, "npm.bat"), { force: true });
      box.gate = async () => ({ allow: true });
      const id = idOf(await text("term_open", me, { command: "npm test", shell: "powershell", name: "ps" }));
      await text("term_wait", me, { id, exit: true, timeout_seconds: 30 });
      const screen = await text("term_read", me, { id, what: "scrollback" });
      expect(screen).toContain("from the file judged");
      expect(screen).not.toContain("from the ps1");
    } finally {
      box.gate = gate;
      process.env.PATH = path;
      if (noCwd !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = noCwd;
      rmSync(join(dir, "npm.bat"), { force: true });
    }
  }, 90_000);
});
