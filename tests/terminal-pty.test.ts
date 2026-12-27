// Terminals as an agent uses them, against real pseudo-consoles. Only programs these tests start.
import { kit, windowsTogether } from "./terminal-kit";
import { afterAll, describe, expect } from "bun:test";
import { area } from "../src/toolbox/terminal/index";
import { JUDGED } from "../src/toolbox/tooldef";

const { box, file, caller } = kit("pty");
const me = caller("a1");
// The daemon's own token, which no terminal may see.
process.env.SWITCHYARD_TOKEN = "daemon-only";
const call = async (tool: string, args: Record<string, unknown> = {}) => {
  const result = await box.call(tool, me, args);
  if (result.isError) throw new Error(result.text);
  return result.text;
};
const idOf = (text: string) => /\b(t\d+) "/.exec(text)![1]!;
afterAll(() => {
  delete process.env.SWITCHYARD_TOKEN;
  box.shutdown();
});

// Reads lines like a small interpreter, and answers after a moment.
const REPL = file("repl.ts", `
  const rl = require("node:readline").createInterface({ input: process.stdin, output: process.stdout, prompt: "calc> " });
  rl.prompt();
  rl.on("line", (line: string) => setTimeout(() => {
    if (line === "exit") process.exit(7);
    try { console.log("= " + eval(line)); } catch (err) { console.log("error: " + (err as Error).message); }
    rl.prompt();
  }, 200));
`);

describe("a terminal", () => {
  windowsTogether("a REPL: its prompt, an answer, an earlier line brought back with the arrow, and its exit code", async () => {
    const opened = await call("term_open", { command: REPL, shell: "cmd", name: "calc" });
    const id = idOf(opened);
    await call("term_wait", { id, for: "calc> $", timeout_seconds: 20 });
    expect(await call("term_read", { id })).toMatch(/cursor at row 1 column 7/);
    await call("term_send", { id, text: "6*7", enter: true });
    // The echo of "6*7" behind the old prompt is no answer; the new prompt is.
    const answer = await call("term_wait", { id, for: "calc> $", timeout_seconds: 20 });
    expect(answer).toMatch(/^Found/);
    expect(await call("term_read", { id })).toContain("= 42\ncalc>");
    await call("term_send", { id, keys: "up enter" });
    await call("term_wait", { id, for: "calc> $", timeout_seconds: 20 });
    expect((await call("term_read", { id })).match(/= 42/g)).toHaveLength(2);
    await call("term_send", { id, text: "exit", enter: true });
    expect(await call("term_wait", { id, exit: true, timeout_seconds: 20 })).toContain("ended with code 7");
    expect((await box.call("term_send", me, { id, text: "x" })).text).toContain("is not running");
  }, 60_000);

  windowsTogether("PowerShell keeps its state between calls, and Ctrl+C ends what runs in it, not the shell", async () => {
    const opened = await call("term_open", { name: "shell" });
    const id = idOf(opened);
    await call("term_wait", { id, for: "PS .*> $", timeout_seconds: 30 });
    await call("term_send", { id, text: "$x = 'kept'", enter: true });
    await call("term_wait", { id, for: "PS .*> $", timeout_seconds: 20 });
    await call("term_send", { id, text: "\"it is $x\"", enter: true });
    expect(await call("term_wait", { id, for: "^it is kept", timeout_seconds: 20 })).toMatch(/^Found/);
    await call("term_send", { id, text: "ping -n 60 127.0.0.1", enter: true });
    await call("term_wait", { id, for: "TTL=", timeout_seconds: 20 });
    const before = Date.now();
    await call("term_send", { id, keys: "ctrl+c" });
    expect(await call("term_wait", { id, for: "PS .*> $", timeout_seconds: 20 })).toMatch(/^Found/);
    expect(Date.now() - before).toBeLessThan(10_000);
    expect(await call("term_list")).toMatch(new RegExp(`${id} .*running`));
  }, 90_000);

  windowsTogether("waiting: for quiet, for a pattern that does not come, and for the end", async () => {
    const id = idOf(await call("term_open", { shell: "cmd", command: file("ticks.ts", 'let n = 0; const t = setInterval(() => { console.log("tick " + ++n); if (n === 8) clearInterval(t); }, 150); setTimeout(() => process.exit(0), 5000);') }));
    expect(await call("term_wait", { id, quiet_ms: 900, timeout_seconds: 20 })).toMatch(/^Quiet for 900 ms/);
    expect(await call("term_read", { id })).toContain("tick 8");
    expect(await call("term_wait", { id, for: "never", timeout_seconds: 1 })).toMatch(/^Not yet, after 1s: \/never\/ has not appeared/);
    expect(await call("term_wait", { id, for: "never", timeout_seconds: 20 })).toMatch(/ended with code 0 without printing \/never\//);
  }, 60_000);

  windowsTogether("a menu that redraws itself is read as a screen, with what is chosen; Escape alone arrives as Escape", async () => {
    const menu = file("menu.ts", `
      const items = ["alpha", "beta", "gamma"]; let at = 0;
      const draw = () => process.stdout.write("\\x1b[H\\x1b[2JPick one\\r\\n" + items.map((item, i) => (i === at ? "\\x1b[7m" + item + "\\x1b[0m" : item)).join("\\r\\n") + "\\r\\n");
      process.stdout.write("\\x1b[?1049h"); process.stdin.setRawMode(true); draw();
      process.stdin.on("data", (data) => { const key = data.toString();
        if (key === "\\x1b[B") { at++; draw(); } else if (key === "\\r" || key === "\\x1b") { process.stdout.write("\\x1b[?1049l" + (key === "\\r" ? "picked " + items[at] : "escaped") + "\\r\\n"); process.exit(0); } });
    `);
    const first = idOf(await call("term_open", { shell: "cmd", command: menu }));
    await call("term_wait", { id: first, for: "gamma", timeout_seconds: 20 });
    await call("term_send", { id: first, keys: "down" });
    let screen = await call("term_send", { id: first, keys: ["down"] });
    for (let i = 0; i < 100 && !screen.includes("row 4"); i++) {
      await Bun.sleep(100); // a computer busy with other things draws later
      screen = await call("term_read", { id: first });
    }
    expect(screen).toContain("a full-screen program has the screen");
    expect(screen).toContain("Pick one\nalpha\nbeta\ngamma");
    expect(screen).toContain('[highlighted: row 4 "gamma"]');
    await call("term_send", { id: first, keys: "enter" });
    await call("term_wait", { id: first, exit: true, timeout_seconds: 20 });
    expect(await call("term_read", { id: first })).toContain("picked gamma");
    const second = idOf(await call("term_open", { shell: "cmd", command: menu }));
    await call("term_wait", { id: second, for: "gamma", timeout_seconds: 20 });
    await call("term_send", { id: second, keys: "esc" });
    await call("term_wait", { id: second, exit: true, timeout_seconds: 20 });
    expect(await call("term_read", { id: second })).toContain("escaped");
  }, 90_000);

  windowsTogether("size, folder, variables, letters beyond ASCII, and only what is new", async () => {
    const show = file("show.ts", 'const say = () => console.log(`${process.stdout.columns}x${process.stdout.rows} ${process.env.GREETING} ${process.env.SWITCHYARD_TOKEN ?? "no token"} жълт 日本`); say(); process.stdout.on("resize", say); process.stdin.on("data", () => process.exit(0));');
    const id = idOf(await call("term_open", { shell: "cmd", command: show, env: { GREETING: "здравей" }, cols: 90, rows: 20 }));
    expect(await call("term_wait", { id, for: "x20 ", timeout_seconds: 20 })).toContain("90x20 здравей no token жълт 日本");
    expect(await call("term_read", { id, what: "new" })).toContain("Nothing new.");
    await call("term_resize", { id, cols: 100, rows: 25 });
    await call("term_wait", { id, for: "100x25", timeout_seconds: 20 });
    await call("term_close", { id });
    expect((await box.call("term_open", me, { cwd: "no-such-folder" })).text).toContain("There is no folder");
  }, 60_000);

  windowsTogether("a flood of output is taken without falling behind, and its end is there", async () => {
    const id = idOf(await call("term_open", { shell: "cmd", command: file("flood.ts", 'process.stdout.write(Array.from({ length: 20000 }, (_, n) => "row " + n + " " + "x".repeat(60)).join("\\r\\n") + "\\r\\nlast one\\r\\n");') }));
    await call("term_wait", { id, exit: true, timeout_seconds: 40 });
    const tail = await call("term_read", { id, what: "scrollback", lines: 5 });
    expect(tail).toContain("row 19999");
    expect(tail).toContain("last one");
  }, 60_000);

  windowsTogether("a terminal allowed for one program is no way to a shell: no pager or editor, and typing into it is asked about", async () => {
    const send = area.tools.find((tool) => tool.name === "term_send")!;
    // Opened as an answer for one program's commands would open it: bound to that program's file (programFacts).
    const open = area.tools.find((tool) => tool.name === "term_open")!;
    const cmd = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\cmd.exe`;
    const shown = "/d /c set GIT_";
    const opened = (await open.run(box, me, { command: `cmd ${shown}`, shell: "cmd", name: "env", [JUDGED]: { program: { path: cmd, args: shown.split(" ") } } })).text;
    const id = idOf(opened);
    await call("term_wait", { id, exit: true, timeout_seconds: 20 });
    const lines = (await call("term_read", { id, what: "scrollback", lines: 50 })).split(/\r?\n/);
    // Only whether the lines are there: the rest of the environment is not for a test's output.
    expect(["GIT_PAGER=cat", "GIT_EDITOR=false", "GIT_SEQUENCE_EDITOR=false"].map((line) => lines.includes(line))).toEqual([true, true, true]);
    expect(await send.facts!(box, me, { id })).toMatchObject({ asks: true, scope: { kind: "program", label: `in the terminal ${id}` } });
    // A shell opened as a shell is typed into as one.
    const shell = idOf(await call("term_open", { name: "plain" }));
    expect(await send.facts!(box, me, { id: shell })).toBeUndefined();
    await call("term_close", { id: shell, force: true });
  }, 60_000);
});
