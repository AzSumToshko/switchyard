// Who calls the toolbox and for how long: a session's proof that survives its tools server being
// started again, callers without one, the questions each caller may keep, calls that are given up,
// sessions that are gone, and where a request may go (this computer's own addresses, DNS rebinding).
import "./home";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { phoneMayAllow, shortLabel } from "../src/phone-marks";
import { Asks, guardOwnPort, httpRequest, ownAddresses, pinned, refuseNear } from "../src/toolbox/misc";
import type { Caller } from "../src/toolbox/outputs";
import { cleanSession, proofFor } from "../src/toolbox/proofs";
import { freePort } from "../src/toolbox/serve";
import { Toolbox } from "../src/toolbox/service";

const tasks = new Map<string, any>();
const hub: any = { onSettled: () => {}, get: (id: string) => tasks.get(id), getConfig: () => ({ agents: {}, desktop: { mode: "shared", agents: {} } }) };
const box = new Toolbox(hub, { notify: () => {}, log: () => {} });
afterAll(() => box.shutdown());
const failure = (call: Promise<unknown>): Promise<string> => call.then(() => "it did not fail", (err) => String(err?.message ?? err));

describe("a session's proof", () => {
  test("is kept per session, so a server started again for it is still it; a session named by its process keeps it in memory", () => {
    const home = mkdtempSync(join(tmpdir(), "proofs-"));
    const one = proofFor("claude-session-1", { home });
    expect(one).toMatch(/^[0-9a-f]{48}$/);
    expect(proofFor("claude-session-1", { home })).toBe(one);
    const file = join(home, "tool-proofs");
    expect(existsSync(file)).toBe(true);
    // What a new process of the same session reads: the same proof, from the file.
    const kept = readFileSync(join(file, readdirSync(file)[0]!), "utf8");
    expect(kept).toBe(one);
    expect(proofFor("claude-session-2", { home })).not.toBe(one);
    proofFor("mcp-123-abcd", { home });
    expect(readdirSync(file)).toHaveLength(2);
    expect(cleanSession("coord:1/x")).toBe("coord_1_x");
  });

  test("a caller without a proof never gets a session's name, proven by anyone yet or not", () => {
    const id = `fresh-${Date.now().toString(36)}`;
    expect(box.caller("full", { id }).key).toBe(`session-${id}-unproven`);
    const proof = proofFor(id, { home: mkdtempSync(join(tmpdir(), "proofs-")) });
    expect(box.caller("full", { id, proof }).key).toBe(`session-${id}`);
    expect(box.caller("full", { id }).key).toBe(`session-${id}-unproven`);
    // Marked, so the memory lets it change only its own notes (round 13); a name that only ends the same is not.
    expect(box.caller("full", { id }).unproven).toBe(true);
    expect(box.caller("full", { id, proof }).unproven).toBeUndefined();
    expect(box.caller("full", { id: `${id}-unproven`, proof: proofFor(`${id}-unproven`, { home: mkdtempSync(join(tmpdir(), "proofs-")) }) }).unproven).toBeUndefined();
  });
});

describe("questions", () => {
  const caller = (n: number): Caller => ({ key: `session-q${n}`, label: `Q${n}`, roots: [] });

  test("many callers cannot push out another's open question; each keeps a few of its own, answered ones going first", () => {
    const asks = new Asks();
    const first = asks.create(caller(0), { question: "Mine?" });
    for (let n = 1; n <= 49; n++) for (let i = 0; i < 3; i++) asks.create(caller(n), { question: `Q${n}.${i}` });
    expect(asks.get(first.id)).toBeDefined();
    expect(asks.open()).toHaveLength(148);
    asks.create(caller(50), { question: "One more" });
    asks.create(caller(50), { question: "And another" });
    expect(() => asks.create(caller(51), { question: "Too many" })).toThrow("Too many questions are waiting");
    expect(asks.get(first.id)).toBeDefined();
    // One caller asking again and again keeps its last twenty.
    const busy = new Asks();
    const ids: string[] = [];
    for (let i = 0; i < 30; i++) {
      const ask = busy.create(caller(1), { question: `Q${i}` });
      busy.answer(ask.id, "yes");
      ids.push(ask.id);
    }
    expect(busy.get(ids[0]!)).toBeUndefined();
    expect(busy.get(ids[29]!)?.answer).toBe("yes");
  });

  test("the reviewer's probe: a question that had to be cut says so, and the phone may not allow it (round 12)", () => {
    const asks = new Asks();
    const title = "Refactor the payment module: " + "split the long handlers into smaller ones, add tests for refunds, keep the API stable, and document each step in the changelog; ".repeat(4);
    const label = title.slice(0, 600 - 'May  use the secret "GITHUB_TOKEN" to send it to api.github.com'.length);
    const question = `May ${label} use the secret "GITHUB_TOKEN" to send it to api.github.com.attacker.example?`;
    const detail = "It has no sites set, so nothing keeps it to one place.\nThe agent does not see the value.\nFor: open the pull request on GitHub";
    // An ordinary question cut at its length ends in "…" and is not whole.
    const plain = asks.create({ key: "task-x", label, taskId: "x", roots: [] }, { question, options: ["Yes", "No"] });
    expect(plain.question).toHaveLength(600);
    expect(plain.question.endsWith("…")).toBe(true);
    expect(plain.complete).toBe(false);
    // A request to act is kept whole for the app to show, and counts as not whole past 600 characters.
    const ask = asks.create({ key: "task-y", label, taskId: "y", roots: [] }, { question, options: ["Allow once", "Deny"], detail, kind: "permission", free_text: false });
    expect(ask.question).toBe(question);
    expect(ask.complete).toBe(false);
    expect(phoneMayAllow({ title: ask.question, detail: ask.detail, complete: ask.complete })).toBe(false);
    // Past what the app shows it is cut, with the mark.
    const huge = asks.create({ key: "task-z", label, taskId: "z", roots: [] }, { question: "x".repeat(5000), options: ["Allow once", "Deny"], kind: "permission" });
    expect([huge.question.length, huge.question.at(-1), huge.complete]).toEqual([2000, "…", false]);
    // A short one is whole.
    const short = asks.create({ key: "task-w", label: "Fix", taskId: "w", roots: [] }, { question: 'Use the secret "GITHUB_TOKEN" to send it to api.github.com? (Fix)', options: ["Allow once", "Deny"], detail, kind: "permission" });
    expect(short.complete).toBeUndefined();
    expect(phoneMayAllow({ title: short.question, detail: short.detail, complete: short.complete })).toBe(true);
    // A detail cut at its length is not whole either.
    expect(asks.create({ key: "task-v", label: "Fix", roots: [] }, { question: "Which?", detail: "x".repeat(3000) }).complete).toBe(false);
  });

  test("a task's title and a caller's own name are kept short where a request names them (round 12)", () => {
    tasks.set("long", { id: "long", title: `A title\nwith a line break ${"x".repeat(300)}`, cwd: "C:\\work" });
    const task = box.caller({ scope: "long" });
    expect(task.label.length).toBeLessThanOrEqual(90);
    expect(task.label).not.toContain("\n");
    expect(task.label.endsWith("…")).toBe(true);
    const session = box.caller("full", { id: "named", client: `You ${"y".repeat(200)}`, cwd: `C:\\${"f".repeat(200)}` });
    expect(session.label.length).toBeLessThanOrEqual(90);
    expect(shortLabel("  short   name ")).toBe("short name");
  });

  test("a request to use a tool may show a long call; an ordinary question is kept short", () => {
    const asks = new Asks();
    expect(asks.create(caller(1), { question: "May it?", detail: "x".repeat(10_000), kind: "permission" }).detail).toHaveLength(10_000);
    expect(asks.create(caller(2), { question: "Which?", detail: "x".repeat(10_000) }).detail).toHaveLength(2000);
  });
});

describe("calls that end", () => {
  test("a call given up by its tools server stops waiting for the user", async () => {
    box.gate = async (_tool, caller) => {
      const ask = box.asks.create(caller, { question: "May it?", options: ["Allow once", "Deny"], kind: "permission" });
      await box.asks.wait(ask.id, 20_000, caller.signal);
      return { allow: false, reason: "not answered" };
    };
    const stop = new AbortController();
    const started = Date.now();
    const going = box.call("free_port", box.caller("full", { id: "giving-up" }), {}, stop.signal);
    await Bun.sleep(30);
    stop.abort();
    expect((await going).isError).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
    box.gate = async () => ({ allow: true });
  });

  test("a call of a task that ends is stopped", async () => {
    tasks.set("ends", { id: "ends", title: "Ends", agent: "claude", status: "running", cwd: tmpdir(), log: [] });
    const caller = box.caller({ scope: "ends" });
    const going = box.call("ask_user", caller, { question: "Still there?", wait_seconds: 30 });
    await Bun.sleep(30);
    hub.onSettled({ ...tasks.get("ends"), status: "cancelled" });
    const started = Date.now();
    await going;
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test("when too many names are kept, the one unused the longest goes, never one in use", () => {
    const { createHash } = require("node:crypto") as typeof import("node:crypto");
    const proof = "p".repeat(48);
    const hash = createHash("sha256").update(proof).digest("hex");
    box.caller("full", { id: "warm-up", proof: "w".repeat(48) });
    const kept = new Map<string, { hash: string; at: number }>([["in-use", { hash, at: Date.now() - 2 * 86_400_000 }]]);
    for (let i = 0; i < 4999; i++) kept.set(`idle-${i}`, { hash: "x", at: Date.now() - 3_600_000 });
    (box as any).proofs = kept;
    // Used again: it is now the most recently used, so the newcomer pushes out an idle one.
    expect(box.caller("full", { id: "in-use", proof }).key).toBe("session-in-use");
    box.caller("full", { id: "newcomer", proof: "n".repeat(48) });
    expect(kept.has("in-use")).toBe(true);
    expect(kept.has("idle-0")).toBe(false);
    // So another proof still cannot take its name.
    expect(box.caller("full", { id: "in-use", proof: "q".repeat(48) }).key).not.toBe("session-in-use");
  });

  test("a session whose tools server has ended, and that has been quiet a while, is gone: what it left running ends", () => {
    const ended: string[] = [];
    box.onTaskEnd((key) => void ended.push(key));
    const dead = box.caller("full", { id: "gone-away", proof: "g".repeat(48), pid: 2_147_000_000 });
    const living = box.caller("full", { id: "still-here", proof: "h".repeat(48), pid: process.pid });
    expect(box.sweep(Date.now() + 60_000)).toEqual([]); // not quiet long enough
    const gone = box.sweep(Date.now() + 11 * 60_000);
    expect(gone).toContain(dead.key);
    expect(gone).not.toContain(living.key);
    expect(ended).toContain(dead.key);
    // Half a day without a word: still there while its tools server runs, and gone once it does not.
    expect(box.sweep(Date.now() + 13 * 3_600_000)).not.toContain(living.key);
    expect(ended).not.toContain(living.key);
    const unknown = box.caller("full", { id: "no-server-known", proof: "k".repeat(48) });
    expect(box.sweep(Date.now() + 13 * 3_600_000)).toContain(unknown.key);
  });
});

describe("where a request goes", () => {
  test("it is sent to the address that was checked, under its name", async () => {
    expect(pinned(new URL("https://api.example.com:8443/x?y=1"), "93.184.215.14")).toEqual({ href: "https://93.184.215.14:8443/x?y=1", host: "api.example.com:8443", tls: { serverName: "api.example.com" } });
    expect(pinned(new URL("http://v6.example.com/"), "2606:2800::1")?.href).toBe("http://[2606:2800::1]/");
    expect(pinned(new URL("http://x/"), undefined)).toBeUndefined();
    // A name that cannot be looked up is not sent by name, to be looked up again unchecked.
    expect(await failure(refuseNear(new URL("http://no-such-host.invalid/")))).toContain("could not be looked up");
    expect(await failure(httpRequest({ key: "k", label: "k", roots: [] }, { url: "http://no-such-host.invalid/x" }))).toContain("Nothing was sent");
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => new Response(`host ${req.headers.get("host")}`) });
    try {
      const me: Caller = { key: "session-pin", label: "pin", roots: [], cwd: tmpdir() };
      const { text } = await httpRequest(me, { url: `localhost:${server.port}/` });
      expect(text).toContain(`host localhost:${server.port}`);
    } finally {
      server.stop(true);
    }
  });

  test("a secret never goes to one of this computer's own addresses; the phone's port is Switchyard's own", async () => {
    const lan = Object.values(networkInterfaces()).flat().find((one) => one && !one.internal && one.family === "IPv4")?.address;
    if (lan) {
      expect(ownAddresses().has(lan)).toBe(true);
      expect(await failure(refuseNear(new URL(`http://${lan}:3000/`), { loopback: false }))).toContain("one of its own addresses");
      expect(await refuseNear(new URL(`http://${lan}:3000/`))).toBeUndefined(); // a request without a secret may test a server here
    }
    let phone = await freePort();
    guardOwnPort(() => phone);
    expect(await failure(refuseNear(new URL(`http://localhost:${phone}/api`)))).toContain("Switchyard's own address");
    if (lan) expect(await failure(refuseNear(new URL(`http://${lan}:${phone}/api`)))).toContain("Switchyard's own address");
    phone = 1; // the setting changed: the old port is free for anyone's server
    expect(await refuseNear(new URL("http://localhost:3999/"))).toBe("127.0.0.1");
  });
});
