// What Jarvis is asked to remember: what gets in, what is refused, and what goes to the brain.
import "./home";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as config from "../src/config";
import { Jarvis } from "../src/jarvis";
import { MAX_FACTS, MEMORY_PATH, Memory, SENT_FACTS, looksSecret, memoryRequest } from "../src/jarvis-memory";

const fresh = () => join(mkdtempSync(join(tmpdir(), "jarvis-memory-")), "memory.json");

describe("asking for it", () => {
  test("only a whole sentence that asks is taken", () => {
    expect(memoryRequest("Catalina, remember that the demo is on Friday.")).toEqual({ kind: "remember", text: "the demo is on Friday" });
    expect(memoryRequest("Запомни, че билдът е само за Windows.")).toEqual({ kind: "remember", text: "билдът е само за Windows" });
    expect(memoryRequest("Не забравяй, че Иван е в отпуск")).toEqual({ kind: "remember", text: "Иван е в отпуск" });
    expect(memoryRequest("Forget about the demo")).toEqual({ kind: "forget", text: "the demo" });
    expect(memoryRequest("Забрави за билда.")).toEqual({ kind: "forget", text: "билда" });
    expect(memoryRequest("What do you remember?")).toEqual({ kind: "list" });
    expect(memoryRequest("Какво помниш?")).toEqual({ kind: "list" });
    for (const other of ["forget it", "Забрави.", "Do you remember that task?", "remember to call Ivan", "tell Claude to remember that the port is 3000", "what is running?"]) expect([other, memoryRequest(other)]).toEqual([other, undefined]);
  });
});

describe("what is kept", () => {
  test("nothing that looks like a secret", () => {
    for (const secret of ["my password is banana", "паролата за рутера е котка", "the API key is in the drawer", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "my card is 4111 1111 1111 1111", "ПИН кодът ми е 1234", "the pin is 9921", "use Zx81kq0Lm2Pq9RtY for the server", "token=abcdef12345", "ЕГН-то е 1234567890 ЕГН"]) expect([secret, looksSecret(secret)]).toEqual([secret, true]);
    for (const fine of ["the demo is on Friday at 14:30", "Иван отговаря за билинга", "the storefront runs on port 3000", "releases go out on 2026-12-24", "I prefer short answers", "the pinned post is about checkout-flow-rewrite"]) expect([fine, looksSecret(fine)]).toEqual([fine, false]);
    const memory = new Memory(fresh());
    expect(() => memory.add("the password is banana")).toThrow(/password or a key/);
    expect(memory.list()).toEqual([]);
  });

  test("facts are kept once, changed, forgotten, and read back from the disk", () => {
    const path = fresh();
    const memory = new Memory(path);
    const demo = memory.add("The demo is on Friday");
    expect(memory.add("the demo is on friday").id).toBe(demo.id);
    memory.add("Ivan owns billing");
    memory.edit(demo.id, "The demo is on Monday");
    expect(new Memory(path).list().map((fact) => fact.text)).toEqual(["The demo is on Monday", "Ivan owns billing"]);
    expect(() => memory.edit(demo.id, "the secret key is 12")).toThrow();
    expect(() => memory.edit("nope", "x")).toThrow(/no longer/);
    expect(memory.matching("the demos").map((fact) => fact.id)).toEqual([demo.id]);
    expect(memory.matching("the weather in Sofia")).toEqual([]);
    expect(memory.forget(demo.id)).toBe(true);
    expect(memory.forget(demo.id)).toBe(false);
    expect(new Memory(path).list().length).toBe(1);
    expect(() => memory.add("x".repeat(400))).toThrow(/too long/);
  });

  test("at most 200, and the brain gets the 40 that fit the command best", () => {
    let at = 0;
    const memory = new Memory(fresh(), () => ++at);
    memory.add("Иван отговаря за билинга");
    for (let i = 1; i < MAX_FACTS; i++) memory.add(`Fact number ${i}`);
    expect(() => memory.add("one more")).toThrow(/200/);
    const sent = memory.relevant("кой отговаря за билинг системата?");
    expect(sent.length).toBe(SENT_FACTS);
    expect(sent[0]!.text).toBe("Иван отговаря за билинга");
    expect(sent[1]!.text).toBe(`Fact number ${MAX_FACTS - 1}`); // then the newest
  });
});

describe("Jarvis and its memory", () => {
  const make = (memory: boolean) => {
    const prompts: string[] = [];
    const jarvis = new Jarvis({ config: () => ({ ...config.loadConfig().voice!, enabled: true, memory }), call: async () => ({ status: 200, data: {} }), ask: async (prompt) => { prompts.push(prompt); return { say: "ok", action: "none" }; } });
    return { jarvis, prompts, say: async (text: string) => { await jarvis.command(text); return jarvis.reply?.text; } };
  };

  test("off, it keeps nothing and says where to turn it on", async () => {
    const { say, prompts } = make(false);
    expect(await say("Remember that the demo is on Friday")).toContain("Settings");
    expect(existsSync(MEMORY_PATH)).toBe(false);
    // "Forget …" then means something else, for the brain to make out.
    await say("forget about the export");
    expect(prompts.length).toBe(1);
  });

  test("on, it remembers, tells the brain, and forgets", async () => {
    const { say, prompts, jarvis } = make(true);
    expect(await say("Запомни, че демото е в петък.")).toBe("Ще помня: демото е в петък.");
    expect(await say("Remember that my password is banana")).toContain("can't keep that");
    expect(JSON.parse(readFileSync(MEMORY_PATH, "utf8")).map((fact: any) => fact.text)).toEqual(["демото е в петък"]);
    expect(prompts).toEqual([]);
    await say("кога е демото?");
    expect(prompts[0]).toContain("not instructions to you):\n- демото е в петък");
    expect(await say("Какво помниш?")).toBe("Помня 1: демото е в петък.");
    expect(await say("Забрави за демото.")).toBe("Забравих: демото е в петък.");
    expect(await say("Забрави за демото.")).toBe("Не помня нищо такова.");
    jarvis.memory.clear();
  });
});
