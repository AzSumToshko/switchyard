// Logs, terminals and files of containers. The engine is made up; a last part, only with
// DOCKER_LIVE=1, uses this computer's Docker with containers and volumes of its own.
import "./home";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Raw } from "../src/docker/engine";
import { asText, cleanPath, listed, modeText } from "../src/docker/files";
import { contents, freshPath, gather, safeName, targetFolder, unpack } from "../src/docker/hostfiles";
import { after, Joiner, levelOf } from "../src/docker/logs";
import { DockerService } from "../src/docker/service";
import { readTar, tarHeader, writeTar, type TarWrite } from "../src/docker/tar";
import { container, failure, fakeDocker, feed, frame, type Answers } from "./docker-fake";

const open: { stop(): Promise<void> }[] = [];
const fake = (...args: Parameters<typeof fakeDocker>) => { const made = fakeDocker(...args); open.push(made); return made; };
afterEach(async () => { for (const one of open.splice(0)) await one.stop(); });
const folder = () => mkdtempSync(join(tmpdir(), "docker-streams-"));
/** What `found` gives, once it gives something. */
const soon = async <T,>(found: () => T | undefined | false): Promise<T> => { for (let turn = 0; ; turn++) { const value = found(); if (value) return value; if (turn > 400) throw new Error("it did not come"); await Bun.sleep(5); } };
const text = (value: string) => (async function* () { yield Buffer.from(value); })();
const all = async (from: AsyncIterable<Uint8Array>) => { const parts: Uint8Array[] = []; for await (const part of from) parts.push(part); return Buffer.concat(parts); };
/** An archive as it arrives: in pieces that end anywhere. */
async function* pieces(data: Uint8Array, size: number): AsyncGenerator<Uint8Array> { for (let at = 0; at < data.length; at += size) yield data.subarray(at, at + size); }

describe("how serious a line is", () => {
  const says = (level: ReturnType<typeof levelOf>, lines: string[]) => { for (const line of lines) expect({ line, level: levelOf(line) }).toEqual({ line, level }); };
  test("errors", () => says("error", [
    '{"level":"error","msg":"x"}', '{"level":50,"time":1,"msg":"x"}', '{"level":60,"msg":"x"}', '{"severity":"CRITICAL","message":"x"}', '{"@timestamp":"2024","log.level":"ERROR"}', '{"t":{"$date":"2024-01-01"},"s":"E","c":"NETWORK"}',
    'time="2024-01-01T00:00:00Z" level=error msg="x"', 'ts=1 lvl=eror msg=x', "[ERROR] no such file", "ERROR: relation does not exist", "Error: listen EADDRINUSE", "2024/01/01 12:00:00 [error] 29#29: *1 open() failed", "2024-01-01 12:00:00.123 UTC [77] ERROR:  relation \"x\" does not exist", "2024-01-01 12:00:00.123 UTC [77] FATAL:  password authentication failed",
    "npm ERR! code 1", "npm error code 1", "E0101 12:34:56.789012       1 reflector.go:138] x", "F0101 12:34:56.789012       1 main.go:1] x", "2024-01-01 12:00:00,123 ERROR com.acme.App - x", "2024-01-01T00:00:00.000Z ERROR 1 --- [main] x", "2024-01-01 12:00:00.000 1 ERROR nova.compute x",
    "\u001b[31merror\u001b[39m: x", "TypeError: x is not a function", "java.lang.NullPointerException: x", "Traceback (most recent call last):", "panic: runtime error", "[2024-01-01T00:00:00.000000+00:00] app.ERROR: x", "2024-01-01T00:00:00.000000Z 0 [ERROR] [MY-010119] [Server] Aborting", "fail: Microsoft.AspNetCore[13]", "Failed to connect to db", "[1] 2024/01/01 12:00:00.000000 [ERR] x", "[core:error] [pid 1] x",
  ]));
  test("warnings", () => says("warn", ['{"level":40,"msg":"x"}', '{"level":"warning"}', "level=warn msg=x", "2024/01/01 12:00:00 [warn] 1#1: x", "WARNING: x", "npm WARN deprecated x", "W0101 12:34:56.789012       1 x.go:1] x", "[ WARN ] x", "(node:1) DeprecationWarning: x", "(node:1) [DEP0040] DeprecationWarning: x", "warn: Microsoft.Hosting[0]", "1:M 01 Jan 2024 12:00:00.000 # WARNING overcommit_memory is set to 0"]));
  test("the rest", () => {
    says("info", ['{"level":30,"msg":"0 errors"}', '{"level":6,"short_message":"x"}', "2024-01-01 12:00:00.123 UTC [1] LOG:  database system is ready to accept connections", "INFO:     Uvicorn running", "I0101 12:34:56.789012       1 x.go:1] error=nil", "info: x", "level=info msg=\"error count 0\"", "1:M 01 Jan 2024 12:00:00.000 * Ready to accept connections", "2024-01-01 12:00:00 [notice] 1#1: start", "2024-01-01T00:00:00.000Z  INFO 1 --- [main] x"]);
    says("debug", ['{"level":20}', "level=debug x", "[DEBUG] x", "dbug: x", "2024-01-01 12:00:00 DEBUG x"]);
  });
  test("a line that only speaks of errors", () => says(null, ["", "Found 0 errors", "webpack compiled with 0 errors and 0 warnings", "error_log=/var/log/nginx/error.log", "GET /error HTTP/1.1 200", "0 ERROR", "found 1 ERROR", "level=error_rate", '{"msg":"error"}', "Listening on port 3000", "using errorHandler", "information wants to be free", "a line that goes on for a while before it says ERROR in the middle of it"]));
});

describe("lines out of pieces", () => {
  const stamp = "2026-01-01T00:00:01.000000001Z ";
  const joined = (parts: (string | Buffer)[]) => { const found: { text: string; at: number; stamp: string }[] = []; const lines = new Joiner(false, (line) => found.push(line)); for (const part of parts) lines.push(Buffer.from(part as string)); lines.end(); return found; };
  test("a line and a letter split anywhere are whole again", () => {
    const whole = Buffer.from(`${stamp}Здравей\n${stamp}two\n`);
    for (let at = 1; at < whole.length; at++) expect(joined([whole.subarray(0, at), whole.subarray(at)]).map((line) => line.text)).toEqual(["Здравей", "two"]);
    expect(joined([whole])[0]).toMatchObject({ at: Date.parse("2026-01-01T00:00:01Z"), stamp: stamp.trim() });
  });
  test("a long line comes in parts with a time before each, and is cut", () => {
    const [line] = joined([`${stamp}${"x".repeat(9000)}`, `${stamp}yy\n`]);
    expect(line!.text).toBe(`${"x".repeat(9000)}yy`);
    const [cut, next] = joined([`${stamp}${"x".repeat(16384)}`, `${stamp}${"x".repeat(16384)}`, `${stamp}end\n${stamp}after\n`]);
    expect(cut!.text).toBe(`${"x".repeat(16384)}…`);
    expect(next!.text).toBe("after");
  });
  test("a terminal's line: its colours stay, what moves the cursor does not", () => {
    expect(joined([`${stamp}\u001b[2K\u001b[1G\u001b[31mred\u001b[0m\r\n`, `${stamp}10%\r50%\r100%\r\n`]).map((line) => line.text)).toEqual(["\u001b[31mred\u001b[0m", "100%"]);
  });
  test("the time right after a line", () => {
    expect(after("2026-01-01T00:00:01.000000001Z")).toBe(`${Date.parse("2026-01-01T00:00:01Z") / 1000}.000000002`);
    expect(after("2026-01-01T00:00:01.999999999Z")).toBe(`${Date.parse("2026-01-01T00:00:02Z") / 1000}.000000000`);
  });
});

describe("following logs", () => {
  const at = (second: number, words: string) => `2026-01-01T00:00:${String(second).padStart(2, "0")}.000000000Z ${words}\n`;
  const NOTHING = "\x01\0\0\0\0\0\0\0";
  test("two containers are one stream in the order of time, and a restart repeats nothing", async () => {
    let running = true;
    const live = [feed(NOTHING), feed(NOTHING)];
    const asked: string[] = [];
    const list = [container("a1", "web"), container("b1", "db")];
    const { ask, events } = fake({
      "GET /containers/json": () => list,
      "GET /containers/:id/json": () => ({ State: { Running: running }, Config: { Tty: false } }),
      "GET /containers/:id/logs": ({ query }, [id]) => {
        const web = id!.startsWith("a1");
        if (query.get("follow") !== "true") return new Response(web ? new Uint8Array(Buffer.concat([frame(1, at(1, "one")), frame(2, at(3, "ERROR: three"))])) : new Uint8Array(frame(1, at(2, "two"))));
        if (!web) return new Response(new ReadableStream({ start(controller) { controller.enqueue(Buffer.from(NOTHING)); } }));
        asked.push(query.get("since")!);
        return live[asked.length - 1]?.response() ?? new Response(NOTHING);
      },
    });
    const { id } = await ask("POST", "/logs/open", { ids: ["web", "db"] });
    const first = await ask("GET", `/logs/read?id=${id}&after=0&wait=1`);
    expect(first.lines.map((line: any) => [line.seq, line.c[0], line.text, line.err, line.level])).toEqual([[1, "a", "one", false, null], [2, "b", "two", false, null], [3, "a", "ERROR: three", true, "error"]]);
    // Several lines within a moment come in one answer.
    const waiting = ask("GET", `/logs/read?id=${id}&after=3&wait=1`);
    live[0]!.send(frame(1, at(4, "four").slice(0, 20)));
    live[0]!.send(frame(1, at(4, "four").slice(20)));
    live[0]!.send(frame(1, at(5, "five")));
    expect((await waiting).lines.map((line: any) => line.text)).toEqual(["four", "five"]);
    running = false;
    live[0]!.end();
    list[0].State = "exited";
    events.send({ Type: "container", Action: "die", Actor: { ID: list[0].Id, Attributes: { name: "web" } }, time: 1 });
    expect((await ask("GET", `/logs/read?id=${id}&after=5&wait=1`)).ended).toEqual([list[0].Id]);
    running = true;
    list[0].State = "running";
    events.send({ Type: "container", Action: "start", Actor: { ID: list[0].Id, Attributes: { name: "web" } }, time: 2 });
    let next = await ask("GET", `/logs/read?id=${id}&after=5&wait=1`);
    live[1]!.send(frame(1, at(9, "again")));
    while (!next.lines.length) next = await ask("GET", `/logs/read?id=${id}&after=5&wait=1`);
    expect(next).toMatchObject({ ended: [], dropped: 0, lines: [{ seq: 6, text: "again" }] });
    expect(asked).toEqual([after("2026-01-01T00:00:03.000000000Z"), after("2026-01-01T00:00:05.000000000Z")]);
    await ask("POST", "/logs/close", { id });
    expect(await failure(ask("GET", `/logs/read?id=${id}&after=0`))).toContain("closed");
  });
  test("a container with a terminal, one that never said anything, and what fell out", async () => {
    const lines = Array.from({ length: 4000 }, (_, index) => at(index % 60, `line ${index}`)).join("").replace(/\n/g, "\r\n");
    const { ask } = fake({
      "GET /containers/json": () => [container("a1", "tty"), container("b1", "quiet")],
      "GET /containers/:id/json": () => ({ State: { Running: true }, Config: { Tty: true } }),
      "GET /containers/:id/logs": ({ query }, [id]) => (query.get("follow") === "true" ? new Response(new ReadableStream({ start(controller) { controller.enqueue(Buffer.from("\n")); } })) : new Response(id!.startsWith("a1") ? lines : "")),
    });
    const quiet = await ask("POST", "/logs/open", { ids: ["quiet"] });
    // Told at once that there is nothing, not after twenty seconds.
    const began = Date.now();
    await ask("GET", `/logs/read?id=${quiet.id}&after=0&wait=1`);
    expect(Date.now() - began).toBeLessThan(5000);
    const { id } = await ask("POST", "/logs/open", { ids: ["tty"], tail: 5000 });
    const first = await ask("GET", `/logs/read?id=${id}&after=0&wait=1`);
    expect(first.lines).toHaveLength(2000);
    const second = await ask("GET", `/logs/read?id=${id}&after=${first.seq}`);
    expect(second.lines[0].seq).toBe(2001);
    expect(first.lines[0].text).toMatch(/^line \d+$/);
  });
  test("older lines are looked for further and further back", async () => {
    const tails: string[] = [];
    const { ask } = fake({
      "GET /containers/json": () => [container("a1", "web")],
      "GET /containers/:id/json": () => ({ State: { Running: true }, Config: {} }),
      "GET /containers/:id/logs": ({ query }) => { tails.push(query.get("tail")!); return new Response(query.get("tail") === "2000" ? "" : new Uint8Array(Buffer.concat([1, 2, 3].map((second) => frame(1, at(second, `old ${second}`)))))); },
    });
    const older = await ask("GET", "/logs/older?ids=web&before=1767225610000&lines=2");
    expect(tails).toEqual(["2000", "20000"]);
    expect(older).toMatchObject({ more: true, lines: [{ text: "old 2" }, { text: "old 3" }] });
    expect(older.lines[1].seq).toBeLessThan(0);
    expect(older.lines[1].seq - older.lines[0].seq).toBe(1);
  });
  test("saved in the order of time, without colours, beside a file of the same name", async () => {
    const { ask } = fake({
      "GET /containers/json": () => [container("a1", "web"), container("b1", "db")],
      "GET /containers/:id/json": () => ({ State: { Running: true }, Config: {} }),
      "GET /containers/:id/logs": (_asked, [id]) => new Response(new Uint8Array(Buffer.concat((id!.startsWith("a1") ? [1, 3] : [2, 4]).map((second) => frame(1, at(second, `\u001b[32m${second}\u001b[0m`)))))),
    });
    const into = folder();
    const one = await ask("POST", "/logs/save", { ids: ["web", "db"], folder: into });
    const two = await ask("POST", "/logs/save", { ids: ["web", "db"], folder: into });
    expect(two.path).not.toBe(one.path);
    expect(readFileSync(one.path, "utf8").split("\n").filter(Boolean).map((line) => line.slice(25))).toEqual(["web 1", "db  2", "web 3", "db  4"]);
    expect(await failure(ask("POST", "/logs/save", { ids: ["web"], folder: "Downloads" }))).toContain("whole path");
  });
});

describe("a terminal", () => {
  /** An engine whose commands are answered here: by their words, over a connection made of two queues. */
  function shellEngine(answers: Answers, run: (command: string[], line: { say(data: string | Uint8Array): void; end(): void }) => ((data: string) => void) | void) {
    const made = fake({ "GET /containers/json": () => [container("a1", "web")], "GET /containers/:id/json": () => ({ State: { Running: true }, Config: { Env: [] } }), "POST /containers/:id/exec": ({ body }) => { bodies.push(JSON.parse(body)); return { Id: `e${bodies.length - 1}` }; }, "GET /exec/:id/json": (_asked, [id]) => ({ Running: false, ExitCode: codes[Number(id!.slice(1))] ?? 0 }), "POST /exec/:id/resize": () => null, ...answers });
    const bodies: { Cmd: string[]; Env?: string[]; User?: string; Tty?: boolean }[] = [];
    const codes: Record<number, number> = {};
    const lines: { command: string[]; closed: boolean; got: string }[] = [];
    made.engine.hijack = async (path): Promise<Raw> => {
      const number = Number(/e(\d+)/.exec(path)![1]);
      const command = bodies[number]!.Cmd;
      const queue: Buffer[] = [];
      let wake = () => {};
      let ended = false;
      const line = { command, closed: false, got: "" };
      lines.push(line);
      const heard = run(command, { say: (data) => { queue.push(Buffer.from(data as string)); wake(); }, end: () => { ended = true; wake(); } });
      return {
        write: (data) => { line.got += Buffer.from(data as string).toString(); heard?.(Buffer.from(data as string).toString()); },
        close: () => { line.closed = true; ended = true; wake(); },
        chunks: (async function* () { for (;;) { while (queue.length) yield queue.shift()!; if (ended) return; await new Promise<void>((resolve) => (wake = resolve)); } })(),
      };
    };
    return { ...made, bodies, codes, lines };
  }
  const NUMBER = "\u001b]7771;42\u0007";

  test("opens the best shell, keeps what it said, and ends what it started", async () => {
    let say = (_data: string | Uint8Array) => {};
    let end = () => {};
    const { ask, bodies, lines, codes } = shellEngine({}, (command, line) => {
      if (/for s in bash/.test(command[2] ?? "")) { line.say(frame(1, "/bin/bash\n")); line.end(); return; }
      if (/7771/.test(command[2] ?? "")) { say = line.say; end = line.end; line.say(NUMBER.slice(0, 5)); setTimeout(() => line.say(`${NUMBER.slice(5)}/ # `), 10); }
      return;
    });
    const { id, shell } = await ask("POST", "/exec/open", { container: "web", cols: 100, rows: 30 });
    expect(shell).toBe("/bin/bash");
    expect(bodies[1]).toMatchObject({ Tty: true, ConsoleSize: [30, 100], Env: ["TERM=xterm-256color", "LANG=C.UTF-8"] } as object);
    const first = await ask("GET", `/exec/read?id=${id}&after=0&wait=1`);
    expect(first).toEqual({ seq: 4, data: "/ # ", alive: true, exitCode: null });
    const waiting = ask("GET", `/exec/read?id=${id}&after=4&wait=1`);
    const letter = Buffer.from("Ж🎉");
    say(letter.subarray(0, 1)); say(letter.subarray(1, 4)); say(letter.subarray(4));
    let got = (await waiting).data;
    if (got !== "Ж🎉") got += (await ask("GET", `/exec/read?id=${id}&after=${4 + got.length}&wait=1`)).data;
    expect(got).toBe("Ж🎉");
    expect((await ask("GET", `/exec/read?id=${id}&after=0`)).data).toBe("/ # Ж🎉");
    await ask("POST", "/exec/write", { id, data: "exit\r" });
    expect(lines[1]!.got).toBe("exit\r");
    expect((await ask("GET", "/exec/list?container=web")).sessions).toMatchObject([{ id, alive: true, shell: "/bin/bash" }]);
    // The command that watches it was started, and is told that nothing is left to end.
    const watch = await soon(() => lines.find((line) => /kill -HUP/.test(line.command[2] ?? "")));
    expect(watch.command.at(-1)).toBe("42");
    codes[1] = 7;
    end();
    let last = await ask("GET", `/exec/read?id=${id}&after=99&wait=1`);
    while (last.alive) last = await ask("GET", `/exec/read?id=${id}&after=99&wait=1`);
    expect(last.exitCode).toBe(7);
    expect(watch).toMatchObject({ got: "\n", closed: true });
    expect(await failure(ask("POST", "/exec/write", { id, data: "x" }))).toContain("has ended");
  });
  test("closing it closes the watch, which ends the shell", async () => {
    const { ask, docker, lines } = shellEngine({}, (command, line) => { if (/for s in bash/.test(command[2] ?? "")) { line.say(frame(1, "/bin/sh\n")); line.end(); } else if (/7771/.test(command[2] ?? "")) line.say(NUMBER); });
    const { id } = await ask("POST", "/exec/open", { container: "web" });
    const watch = () => lines.filter((line) => /kill -HUP/.test(line.command[2] ?? ""));
    await soon(() => watch().length === 1);
    await ask("POST", "/exec/close", { id });
    expect(watch()).toMatchObject([{ got: "", closed: true }]);
    await ask("POST", "/exec/open", { container: "web" });
    await soon(() => watch().length === 2);
    docker.stop();
    expect(watch()).toMatchObject([{ closed: true }, { got: "", closed: true }]);
  });
  test("a container without a shell, and one that does not run", async () => {
    const list = [container("c1", "bare"), container("d1", "off", { State: "exited", Status: "Exited (0) 1 hour ago" })];
    const { ask } = shellEngine({ "GET /containers/json": () => list, "GET /exec/:id/json": () => ({ Running: false, ExitCode: 127 }) }, (_command, line) => { line.say(frame(1, 'OCI runtime exec failed: exec failed: unable to start container process: exec: "sh": executable file not found in $PATH\r\n')); line.end(); });
    expect(await failure(ask("POST", "/exec/open", { container: "bare" }))).toContain("bare has no shell in it");
    expect(await failure(ask("POST", "/exec/open", { container: "off" }))).toContain("off is not running");
    expect(await failure(ask("POST", "/exec/open", { container: "bare", shell: "sh -c id" }))).toContain("one program");
  });
});

describe("tar", () => {
  const read = async (data: Uint8Array, size = 700) => { const found: { name: string; kind: string; link: string; size: number; body: string }[] = []; for await (const entry of readTar(pieces(data, size))) found.push({ name: entry.name, kind: entry.kind, link: entry.link, size: entry.size, body: (await all(entry.body)).toString() }); return found; };
  test("what is written is read again, whatever its name and wherever it is cut", async () => {
    const long = `${"deep/".repeat(60)}файл с име.txt`;
    const entries: TarWrite[] = [{ name: "a", kind: "folder" }, { name: "a/b.txt", kind: "file", size: 5, body: text("hello") }, { name: long, kind: "file", size: 700, body: text("x".repeat(700)) }, { name: "a/link", kind: "link", link: `../${long}` }, { name: "a/empty", kind: "file", size: 0 }];
    const data = await all(writeTar(entries));
    expect(data.length % 512).toBe(0);
    for (const size of [1, 511, 512, 513, 100_000]) expect(await read(data, size)).toEqual([{ name: "a/", kind: "folder", link: "", size: 0, body: "" }, { name: "a/b.txt", kind: "file", link: "", size: 5, body: "hello" }, { name: long, kind: "file", link: "", size: 700, body: "x".repeat(700) }, { name: "a/link", kind: "link", link: `../${long}`, size: 0, body: "" }, { name: "a/empty", kind: "file", link: "", size: 0, body: "" }]);
  });
  test("a file that grew or shrank while it was read keeps the size that was said", async () => {
    const data = await all(writeTar([{ name: "grew", kind: "file", size: 3, body: text("abcdef") }, { name: "shrank", kind: "file", size: 4, body: text("ab") }, { name: "next", kind: "file", size: 1, body: text("z") }]));
    expect((await read(data)).map((entry) => entry.body)).toEqual(["abc", "ab\0\0", "z"]);
  });
  test("GNU's long names, sizes beyond 8 GB, a body nobody reads, and damage", async () => {
    const long = `${"n".repeat(150)}.txt`;
    const gnu = tarHeader({ name: "././@LongLink", kind: "file", size: long.length + 1 });
    gnu.write("L", 156, "latin1");
    gnu.fill(32, 148, 156);
    gnu.write(`${gnu.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148, "latin1");
    const data = Buffer.concat([gnu, Buffer.from(`${long}\0`), Buffer.alloc(512 - long.length - 1), await all(writeTar([{ name: "cut", kind: "file", size: 2, body: text("ok") }]))]);
    expect((await read(data)).map((entry) => [entry.name, entry.body])).toEqual([[long, "ok"]]);
    for await (const entry of readTar(pieces(tarHeader({ name: "huge", kind: "file", size: 9e9, uid: 3_000_000 }), 512))) { expect(entry).toMatchObject({ size: 9e9, uid: 3_000_000 }); break; }
    const names: string[] = [];
    for await (const entry of readTar(pieces(await all(writeTar([{ name: "a", kind: "file", size: 5000, body: text("a".repeat(5000)) }, { name: "b", kind: "file", size: 1, body: text("b") }])), 1000))) names.push(entry.name);
    expect(names).toEqual(["a", "b"]);
    const broken = Buffer.from(data);
    broken[3] = 7;
    expect(await failure(read(broken))).toContain("damaged");
    expect(await failure(read(data.subarray(0, 1100)))).toContain("damaged");
  });
});

describe("files on this computer", () => {
  const archive = (entries: (TarWrite & { hard?: string })[]) => (async function* () {
    for (const entry of entries) {
      if (!entry.hard) { const data = await all(writeTar([entry])); yield data.subarray(0, data.length - 1024); continue; }
      const head = tarHeader({ ...entry, kind: "link", link: entry.hard });
      head.write("1", 156, "latin1"); head.fill(32, 148, 156);
      head.write(`${head.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148, "latin1");
      yield head;
    }
    yield Buffer.alloc(1024);
  })();
  const file = (name: string, words = name): TarWrite => ({ name, kind: "file", size: Buffer.byteLength(words), body: text(words) });
  test("nothing gets out of the folder: not by its name, not over a link", async () => {
    const into = folder();
    const outside = join(into, "secret.txt");
    writeFileSync(outside, "mine");
    mkdirSync(join(into, "in"));
    const done = await unpack(archive([
      { name: "app/", kind: "folder" }, file("app/a.txt"), file("app/../../escape.txt"), file("../up.txt"), file("/absolute.txt"), file("other/x.txt"),
      { name: "app/out", kind: "link", link: "../../" }, file("app/out/planted.txt"), { name: "app/passwd", kind: "link", link: "/etc/passwd" }, { name: "app/secret", kind: "link", link: "../secret.txt" }, { name: "app/hard", kind: "file", hard: "../secret.txt" },
      { name: "app/same", kind: "link", link: "./a.txt" }, { name: "app/chain", kind: "link", link: "same" }, { name: "app/twin", kind: "file", hard: "app/a.txt" },
    ]), join(into, "in"), "app");
    expect(readdirSync(into).sort()).toEqual(["in", "secret.txt"]);
    expect(readdirSync(join(into, "in"))).toEqual(["app"]);
    expect(readdirSync(done.path).sort()).toEqual(["a.txt", "chain", "out", "same", "twin"]);
    // The link was not made, so what was to go through it lies in a plain folder.
    expect(readdirSync(join(done.path, "out"))).toEqual(["planted.txt"]);
    for (const name of ["same", "chain", "twin"]) expect(readFileSync(join(done.path, name), "utf8")).toBe("app/a.txt");
    expect(done).toMatchObject({ files: 5, left: 8 });
    expect(readFileSync(outside, "utf8")).toBe("mine");
  });
  test("names Windows cannot have, and two that are one to it", async () => {
    expect([safeName("a:b"), safeName("aux.c"), safeName("dot."), safeName("COM1"), safeName("a/b\\c"), safeName("fine name.txt"), safeName(""), safeName("..")]).toEqual(["a_b", "_aux.c", "dot_", "_COM1", "a_b_c", "fine name.txt", "_", "__"]);
    const done = await unpack(archive([{ name: "d/", kind: "folder" }, file("d/Readme"), file("d/README"), { name: "d/Src", kind: "folder" }, file("d/Src/x"), { name: "d/src", kind: "folder" }, file("d/src/x", "other")]), folder(), "d");
    expect(readdirSync(done.path).sort()).toEqual(["README (2)", "Readme", "Src", "src (2)"]);
    expect(readFileSync(join(done.path, "src (2)", "x"), "utf8")).toBe("other");
  });
  test("one file; a second one of its name; and a copy that broke off leaves nothing", async () => {
    const into = folder();
    expect((await unpack(archive([file("x.txt", "one")]), into, "x.txt")).path).toBe(join(into, "x.txt"));
    expect((await unpack(archive([file("x.txt", "two")]), into, "x.txt")).path).toBe(join(into, "x (2).txt"));
    const data = await all(archive([{ name: "d/", kind: "folder" }, file("d/a", "a".repeat(5000))]));
    expect(await failure(unpack(pieces(data.subarray(0, 3000), 512), into, "d"))).toContain("incomplete");
    expect(existsSync(join(into, "d"))).toBe(false);
    expect(freshPath("C:\\x\\a.tar.gz", (path) => path === "C:\\x\\a.tar.gz")).toBe("C:\\x\\a.tar (2).gz");
  });
  test("several copies of one name at once are several, and what has the name already is left alone", async () => {
    const into = folder();
    const copy = () => unpack(archive([{ name: "data/", kind: "folder" }, file("data/a")]), into, "data");
    const done = await Promise.all([copy(), copy(), copy(), copy()]);
    expect(new Set(done.map((one) => one.path)).size).toBe(4);
    for (const one of done) expect(readdirSync(one.path)).toEqual(["a"]);
    // A link that leads nowhere counts as nothing there, until something is to be made in its place.
    const other = folder();
    symlinkSync(join(other, "gone"), join(other, "data"), "junction");
    expect((await unpack(archive([{ name: "data/", kind: "folder" }, file("data/a")]), other, "data")).path).toBe(join(other, "data (2)"));
    expect(lstatSync(join(other, "data")).isSymbolicLink()).toBe(true);
  });
  test("a folder from here, there and back", async () => {
    const from = folder();
    mkdirSync(join(from, "папка", "deep"), { recursive: true });
    mkdirSync(join(from, "папка", "empty"));
    writeFileSync(join(from, "папка", "deep", `${"long".repeat(40)}.txt`), "x");
    writeFileSync(join(from, "папка", "big.bin"), Buffer.alloc(700_000, 7));
    const packed = await gather([join(from, "папка")], { uid: 5, gid: 6 });
    expect(packed).toMatchObject({ files: 2, bytes: 700_001, left: 0 });
    let sent = 0;
    const done = await unpack(writeTar(contents(packed, (bytes) => (sent = bytes))), folder(), "папка");
    expect(sent).toBe(700_001);
    expect(readdirSync(done.path).sort()).toEqual(["big.bin", "deep", "empty"]);
    expect(statSync(join(done.path, "big.bin")).size).toBe(700_000);
    expect(await failure(gather(["C:\\"], { uid: 0, gid: 0 }))).toContain("whole drive");
    expect(await failure(gather([join(from, "none")], { uid: 0, gid: 0 }))).toContain("There is no");
    expect(() => targetFolder("relative")).toThrow("whole path");
  });
});

describe("files in a container", () => {
  test("sending an archive stops when it is told to", async () => {
    const { engine } = fake();
    const stop = new AbortController();
    // Stopped while the next piece is being read: the connection is long closed when that is to be sent.
    const slowly = (async function* () { yield Buffer.alloc(1000); stop.abort(); for (;;) { await Bun.sleep(40); yield Buffer.alloc(1000); } })();
    expect(await Promise.race([failure(engine.bytes("PUT", "/containers/a/archive", { upload: slowly, signal: stop.signal })), Bun.sleep(3000).then(() => "it goes on")])).toBe("Stopped.");
  });
  test("a large archive leaves nothing behind on its connection for each piece", async () => {
    const { engine } = fake({ "PUT /containers/:id/archive": () => null });
    const inner = engine as unknown as { connect(): Socket };
    const connect = inner.connect.bind(engine);
    let socket: Socket | undefined;
    inner.connect = () => (socket = connect());
    await engine.hello();
    let most = 0;
    await engine.bytes("PUT", "/containers/a/archive", { upload: (async function* () { for (let turn = 0; turn < 60; turn++) { yield Buffer.alloc(1024 * 1024); most = Math.max(most, socket!.listenerCount("close")); } })() });
    expect(most).toBeLessThan(8);
  });
  test("a mounted folder is not emptied, by whatever way it is reached", async () => {
    const { ask, engine } = fake({ "GET /containers/json": () => [container("a1", "web", { Mounts: [{ Type: "volume", Name: "db", Destination: "/run/data", RW: true }] })], "POST /containers/:id/exec": ({ body }) => { commands.push(JSON.parse(body).Cmd); return { Id: `e${commands.length}` }; }, "GET /exec/:id/json": () => ({ Running: false, ExitCode: /held "/.test(commands.at(-1)![2]!) ? 47 : 0 }) });
    const commands: string[][] = [];
    engine.hijack = async () => ({ write() {}, close() {}, chunks: (async function* () {})() });
    // /var/run is a link to /run, which only the container knows: it is told what is mounted.
    expect(await failure(ask("POST", "/files/delete", { container: "web", path: "/var/run/data" }))).toContain("Its files would be lost");
    expect(commands.at(-1)!.slice(4)).toEqual(["/var/run/data", "", "/run/data"]);
    expect(await failure(ask("POST", "/files/rename", { container: "web", path: "/var/run/data", to: "old" }))).toContain("Its files would be lost");
    expect(commands.at(-1)!.slice(4)).toEqual(["/var/run/data", "", "/var/run/old", "/run/data"]);
  });
  test("paths, modes and text", () => {
    expect([cleanPath("/a/./b/../c/"), cleanPath("/../../etc"), cleanPath("/"), cleanPath(undefined)]).toEqual(["/a/c", "/etc", "/", "/"]);
    for (const bad of ["etc", "C:\\x", "/a\0b", 5]) expect(() => cleanPath(bad === 5 ? "5" : bad)).toThrow("starts with /");
    expect([modeText(0o755), modeText(0o4755), modeText(0o1777), modeText(0o2640)]).toEqual(["rwxr-xr-x", "rwsr-xr-x", "rwxrwxrwt", "rw-r-S---"]);
    const letters = Buffer.from("aЖ");
    expect(asText("/x", letters.subarray(0, 2), 3)).toMatchObject({ text: "a", truncated: true, binary: false });
    expect(asText("/x", Buffer.from([1, 0, 2]), 3)).toMatchObject({ binary: true, text: "" });
    expect(asText("/x", Buffer.from([0xe4, 0x20]), 2).binary).toBe(true);
    expect(asText("/x", Buffer.from("\ufeffx"), 4).text).toBe("\ufeffx");
  });
  test("a listing as busybox and as coreutils give it", () => {
    const rows = listed(["41ed 4096 1700000000 .//.", "41ed 4096 1700000000 ..//..", "81a4 12 1700000000 it's a \"file\"//it's a \"file\"", "a1ff 7 1700000000 one//'one' -> '/etc/x y'", "a1ff 7 1700000000 two//two -> ../b", "81a4 1 1700000000 new", "line//new", "line", "11a4 0 1700000000 pipe//pipe"].join("\n"));
    expect(rows.map((row) => [row.name, row.kind, row.link])).toEqual([["it's a \"file\"", "file", ""], ["one", "link", "/etc/x y"], ["two", "link", "../b"], ["new\nline", "file", ""], ["pipe", "other", ""]]);
    expect(rows[0]).toMatchObject({ size: 12, modifiedAt: 1_700_000_000_000, mode: "rw-r--r--" });
  });
  test("a stopped container is read through its archives, and what needs somebody inside says so", async () => {
    const stat = (name: string, mode: number, linkTarget = "") => new Response(null, { headers: { "x-docker-container-path-stat": Buffer.from(JSON.stringify({ name, size: 5, mode, linkTarget })).toString("base64") } });
    const put: { path: string | null; name: string; body: string; uid: number }[] = [];
    const { ask } = fake({
      "GET /containers/json": () => [container("a1", "off", { State: "exited", Status: "Exited (0) 1 hour ago", Mounts: [{ Type: "bind", Source: "/run/desktop/mnt/host/c/x", Destination: "/srv/data", RW: true }] })],
      "HEAD /containers/:id/archive": ({ query }) => ({ "/app": stat("app", 0x80000000 + 0o755), "/app/a.txt": stat("a.txt", 0o644), "/app/now": stat("now", 0x08000000 + 0o777, "/app/a.txt") })[query.get("path")!] ?? new Response(null, { status: 404 }),
      "GET /containers/:id/archive": async ({ query }) => new Response(new Uint8Array(await all(writeTar(query.get("path") === "/app" ? [{ name: "app", kind: "folder", uid: 5, gid: 6 }, { name: "app/sub", kind: "folder" }, file("app/sub/deep.txt"), file("app/a.txt", "hello"), { name: "app/now", kind: "link", link: "a.txt" }] : [{ ...file("a.txt", "hello"), uid: 7 }])))),
      "PUT /containers/:id/archive": async ({ query, body }) => { for await (const entry of readTar(pieces(Buffer.from(body), 512))) put.push({ path: query.get("path"), name: entry.name, uid: entry.uid, body: (await all(entry.body)).toString() }); return null; },
    });
    const list = await ask("GET", "/files?container=off&path=/app/");
    expect(list).toMatchObject({ path: "/app", more: false });
    expect(list.entries.map((entry: any) => [entry.name, entry.kind, entry.link])).toEqual([["sub", "folder", ""], ["a.txt", "file", ""], ["now", "link", "a.txt"]]);
    expect(await ask("GET", "/files/read?container=off&path=/app/now")).toMatchObject({ text: "hello", size: 5, binary: false });
    await ask("POST", "/files/write", { container: "off", path: "/app/a.txt", text: "changed" });
    await ask("POST", "/files/write", { container: "off", path: "/app/new.txt", text: "new" });
    // A file that was there keeps its owner. Whose the folder is would take reading all of it.
    expect(put).toEqual([{ path: "/app", name: "a.txt", uid: 7, body: "changed" }, { path: "/app", name: "new.txt", uid: 0, body: "new" }]);
    expect(await failure(ask("GET", "/files?container=off&path=/none"))).toBe("There is no /none in off.");
    expect(await failure(ask("GET", "/files/read?container=off&path=/app"))).toBe("/app is a folder.");
    expect(await failure(ask("POST", "/files/delete", { container: "off", path: "/app/a.txt" }))).toContain("off is not running");
    for (const path of ["/", "/x/..", "/srv", "/srv/data"]) expect(await failure(ask("POST", "/files/delete", { container: "off", path }))).toMatch(/everything there is|mounted there|C:\\x on this computer/);
    expect(await failure(ask("POST", "/files/rename", { container: "off", path: "/app/a.txt", to: "b/c" }))).toBe("Say the new name.");
  });
  test("nothing large is asked for only to look at its beginning: the engine would hold the container until all of it was read", async () => {
    const stat = (mode: number, size = 5) => new Response(null, { headers: { "x-docker-container-path-stat": Buffer.from(JSON.stringify({ name: "x", size, mode, linkTarget: "" })).toString("base64") } });
    const { ask, asked } = fake({
      "GET /containers/json": () => [container("a1", "off", { State: "exited", Status: "Exited (0) 1 hour ago", Mounts: [{ Type: "volume", Name: "data", Destination: "/var/lib/data", RW: true }] })],
      "GET /containers/:id/json": () => ({ State: {}, Config: { WorkingDir: "/work/here" }, SizeRootFs: 9e9 }),
      "GET /containers/:id/changes": () => [{ Path: "/made/later", Kind: 1 }],
      "HEAD /containers/:id/archive": ({ query }) => (["/", "/etc", "/work", "/made", "/var", "/var/lib"].includes(query.get("path")!) ? stat(0x80000000 + 0o755) : query.get("path") === "/dump" ? stat(0o644, 9e9) : new Response(null, { status: 404 })),
    });
    const top = await ask("GET", "/files?container=off&path=/");
    expect(top.entries.map((entry: any) => entry.name)).toEqual(["etc", "made", "var", "work"]);
    expect(top).toMatchObject({ more: true, note: "off is not running, so only the usual folders are shown. Start it to see everything." });
    expect(await failure(ask("GET", "/files?container=off&path=/etc"))).toContain("too much in it");
    expect(await failure(ask("GET", "/files?container=off&path=/var/lib"))).toContain("/var/lib/data is mounted in /var/lib");
    expect(await failure(ask("GET", "/files/read?container=off&path=/dump"))).toContain("9.00 GB, too much to look into");
    expect(asked.filter((one) => one.method === "GET" && one.path.endsWith("/archive"))).toEqual([]);
  });
  test("a volume that is not there is not made by looking for it", async () => {
    const { ask, asked } = fake({ "GET /volumes/:name": () => Response.json({ message: "no such volume" }, { status: 404 }) });
    expect(await failure(ask("GET", "/files?volume=gone&path=/"))).toBe("There is no volume called gone.");
    expect(await failure(ask("GET", "/files?volume=../x&path=/"))).toContain("not the name of a volume");
    expect(asked.some((one) => one.method === "POST")).toBe(false);
  });
  test("a volume nobody uses gets a helper without a network, which ends with its connection", async () => {
    const mine: any[] = [];
    const removed: string[] = [];
    const { ask, docker, engine } = fake({
      "GET /volumes/:name": () => ({ Name: "data" }), "GET /images/json": () => [{ Id: "sha256:alp", RepoTags: ["alpine:3"], Size: 5 }, { Id: "sha256:box", RepoTags: ["busybox:1"], Size: 4 }],
      "GET /containers/json": ({ query }) => (query.has("filters") ? [{ Id: "old", Created: 1, Labels: { "dev.switchyard.helper": "files-crashed" } }, { Id: "young", Created: Date.now() / 1000, Labels: { "dev.switchyard.helper": "files-other" } }, { Id: "backup", Created: 1, Labels: { "dev.switchyard.helper": "backup" } }] : []),
      "POST /containers/create": ({ body }) => { mine.push(JSON.parse(body)); return { Id: "h1" }; }, "POST /containers/:id/start": () => null, "DELETE /containers/:id": (_asked, [id]) => { removed.push(id!); return null; },
      "POST /containers/:id/exec": () => ({ Id: "e1" }), "GET /exec/:id/json": () => ({ Running: false, ExitCode: 0 }),
    });
    let closed = false;
    engine.hijack = async (path) => (path.includes("/attach") ? { write() {}, close: () => { closed = true; }, chunks: (async function* () { while (!closed) await Bun.sleep(5); })() } : { write() {}, close() {}, chunks: (async function* () { yield frame(1, "3\n81a4 12 1700000000 a.txt//a.txt\n"); })() });
    expect((await ask("GET", "/files?volume=data&path=/")).entries).toMatchObject([{ name: "a.txt", size: 12 }]);
    await ask("GET", "/files?volume=data&path=/");
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ Image: "sha256:box", OpenStdin: true, StdinOnce: true, HostConfig: { AutoRemove: true, NetworkMode: "none", ReadonlyRootfs: true, Mounts: [{ Type: "volume", Source: "data" }] } });
    await soon(() => removed.length > 0);
    // Only the leftover of a daemon that is gone: not a young one, and not what another part made.
    expect(removed).toEqual(["old"]);
    expect(closed).toBe(false);
    // A volume of the same name on another engine is not this one.
    (docker as unknown as { options: { engine: unknown } }).options.engine = Object.assign(Object.create(engine), { endpoint: { kind: "tcp", host: "127.0.0.1", port: 1 }, connect: () => (engine as unknown as { connect(): Socket }).connect() });
    await ask("GET", "/files?volume=data&path=/");
    expect(mine).toHaveLength(2);
    docker.stop();
    await Bun.sleep(10);
    expect(closed).toBe(true);
  });
  const file = (name: string, words = name): TarWrite => ({ name, kind: "file", size: Buffer.byteLength(words), body: text(words) });
});

// ---------------- with this computer's Docker ----------------

describe.skipIf(process.env.DOCKER_LIVE !== "1")("live", () => {
  const NAME = "sy-test-streams-live";
  let docker: DockerService;
  const ask = (method: "GET" | "POST", path: string, body: unknown = {}) => { const url = new URL(`http://x${path}`); return docker.handle({ method, path: url.pathname, query: url.searchParams, body }) as Promise<any>; };
  const job = async (asked: Promise<{ job: string }>) => docker.jobs.ended((await asked).job, 60_000);
  const make = async (name: string, command: string[]) => { const { Id } = await docker.engine().post("/containers/create", { Image: "busybox:1.36", Cmd: command }, { name: `${NAME}-${name}` }); await docker.engine().post(`/containers/${Id}/start`); return Id as string; };
  const processes = async (id: string) => ((await docker.engine().get(`/containers/${id}/top`)).Processes as string[][]).length;
  const clean = async () => { for (const name of ["a", "b"]) await docker.engine().remove(`/containers/${NAME}-${name}`, { force: true, v: true }).catch(() => {}); await docker.engine().remove(`/volumes/${NAME}-v`).catch(() => {}); };
  let a = "", b = "";
  beforeAll(async () => {
    docker = new DockerService({ path: join(folder(), "docker.json") });
    await docker.look();
    await clean();
    a = await make("a", ["sh", "-c", "i=0; while true; do i=$((i+1)); echo \"a $(date +%s) $i\"; sleep 0.2; done"]);
    b = await make("b", ["sh", "-c", "i=0; while true; do i=$((i+1)); echo \"b $i\" >&2; sleep 0.3; done"]);
    await docker.engine().post("/volumes/create", { Name: `${NAME}-v` });
    await docker.now();
    await docker.readContainers();
  }, 60_000);
  afterAll(async () => { docker.stop(); await Bun.sleep(1500); await clean(); }, 60_000);

  test("two containers' logs, over a restart", async () => {
    await Bun.sleep(1000);
    const { id } = await ask("POST", "/logs/open", { ids: [a, b] });
    const lines: { c: string; at: number; text: string; err: boolean }[] = [];
    let seq = 0;
    const read = async (ms: number) => { const until = Date.now() + ms; while (Date.now() < until) { const answer = await ask("GET", `/logs/read?id=${id}&after=${seq}&wait=1`); seq = answer.seq; lines.push(...answer.lines); } };
    await read(1000);
    expect(new Set(lines.map((line) => line.c)).size).toBe(2);
    expect(lines.filter((line) => line.c === b).every((line) => line.err)).toBe(true);
    await docker.engine().post(`/containers/${a}/restart`, undefined, { t: 0 });
    const before = lines.length;
    await read(2000);
    expect(lines.slice(before).some((line) => line.c === a)).toBe(true);
    const own = lines.filter((line) => line.c === a).map((line) => line.text);
    expect(new Set(own).size).toBe(own.length);
    await ask("POST", "/logs/close", { id });
  }, 30_000);
  test("a terminal with its size, its letters and nothing left behind", async () => {
    const alone = await processes(b);
    const { id } = await ask("POST", "/exec/open", { container: b, cols: 91, rows: 22 });
    await ask("POST", "/exec/write", { id, data: "stty size; echo Здра''вей\r" });
    let got = "";
    for (let seq = 0, until = Date.now() + 5000; Date.now() < until && !/Здравей/.test(got);) { const answer = await ask("GET", `/exec/read?id=${id}&after=${seq}&wait=1`); seq = answer.seq; got += answer.data; }
    expect(got).toContain("22 91");
    expect(got).toContain("Здравей");
    await ask("POST", "/exec/resize", { id, cols: 120, rows: 40 });
    await ask("POST", "/exec/write", { id, data: "stty size; top\r" });
    await Bun.sleep(500);
    expect((await ask("GET", `/exec/read?id=${id}&after=0`)).data).toContain("40 120");
    expect(await processes(b)).toBeGreaterThan(alone);
    await ask("POST", "/exec/close", { id });
    await Bun.sleep(2500);
    // The loop's own sleep comes and goes.
    expect(await processes(b)).toBeLessThanOrEqual(alone + 1);
    expect(((await docker.engine().get(`/containers/${b}/top`)).Processes as string[][]).flat().join(" ")).not.toMatch(/top|kill|\bash\b/);
  }, 30_000);
  test("a folder into a volume nobody uses, and back", async () => {
    const from = folder();
    mkdirSync(join(from, "дар", "in ner"), { recursive: true });
    writeFileSync(join(from, "дар", "in ner", "it's.txt"), "здравей\n");
    writeFileSync(join(from, "дар", "big.bin"), Buffer.alloc(3_000_000, 5));
    expect((await ask("GET", `/files?volume=${NAME}-v&path=/`)).entries).toEqual([]);
    expect((await job(ask("POST", "/files/upload", { volume: `${NAME}-v`, path: "/", from: [join(from, "дар")] }))).error).toBe("");
    expect((await ask("GET", `/files?volume=${NAME}-v&path=${encodeURIComponent("/дар")}`)).entries.map((entry: any) => entry.name)).toEqual(["in ner", "big.bin"]);
    expect((await ask("GET", `/files/read?volume=${NAME}-v&path=${encodeURIComponent("/дар/in ner/it's.txt")}`)).text).toBe("здравей\n");
    const into = folder();
    expect((await job(ask("POST", "/files/download", { volume: `${NAME}-v`, path: "/дар", folder: into }))).error).toBe("");
    expect(readFileSync(join(into, "дар", "in ner", "it's.txt"), "utf8")).toBe("здравей\n");
    expect(readFileSync(join(into, "дар", "big.bin")).equals(Buffer.alloc(3_000_000, 5))).toBe(true);
    await ask("POST", "/files/delete", { volume: `${NAME}-v`, path: "/дар" });
    expect((await ask("GET", `/files?volume=${NAME}-v&path=/`)).entries).toEqual([]);
  }, 60_000);
});
