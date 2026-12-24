// What a paired phone can do to give and steer work (src/remote.ts): answering agents' questions,
// speaking to the assistant, sending pictures, changing plans and schedules. Every new route is
// tried with what it must refuse: another folder, a wrong type, no pairing.
import "./home";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHome } from "../src/config";
import type { Hub } from "../src/hub";
import { Remote, type RemoteSources } from "../src/remote";
import { Asks } from "../src/toolbox/misc";

ensureHome();
const known = realpathSync.native(mkdtempSync(join(tmpdir(), "switchyard-phone-known-")));
const second = realpathSync.native(mkdtempSync(join(tmpdir(), "switchyard-phone-second-")));
const elsewhere = realpathSync.native(mkdtempSync(join(tmpdir(), "switchyard-phone-elsewhere-")));

/** A hub that only writes down what it was told to do. */
function fakeHub() {
  const said: [string, ...any[]][] = [];
  const tasks: any[] = [{ id: "t1", title: "Migrate", status: "running", agent: "alpha", cwd: known, prompt: "x", log: [], changes: [], filesChanged: [], createdAt: 1, turns: 1 }];
  const note = (name: string) => (...args: any[]) => { said.push([name, ...args]); return { id: args[0] }; };
  let made = 0;
  const hub = {
    said, tasks,
    list: () => tasks, get: (id: string) => tasks.find((task) => task.id === id),
    agents: () => [{ id: "alpha", label: "Alpha", enabled: true, available: true, kinds: ["backend"], choices: [], defaults: {}, permissions: "allow" }, { id: "beta", label: "Beta", enabled: true, available: true, kinds: ["review"], choices: [], defaults: {}, permissions: "allow" }],
    getProjects: () => [{ name: "Known", path: known }, { name: "Second", path: second }],
    getConfig: () => ({ agents: {} }),
    create: (request: any) => { said.push(["create", request]); return { id: `new${++made}`, status: "queued" }; },
    interrupt: note("interrupt"), send: note("send"), unpause: note("unpause"), stopPipeline: note("stopPipeline"), attachImage: note("attachImage"),
  };
  return hub;
}
const quiet = { live: () => [], usage: () => [], alerts: () => [], digest: async () => ({ date: "", projects: [], totals: { sessions: 0, tasks: 0, commits: 0, tokens: 0 } }) } satisfies Partial<RemoteSources>;
const phoneFor = (hub: ReturnType<typeof fakeHub>, sources: Partial<RemoteSources>) => {
  const remote = new Remote(hub as unknown as Hub, { ...quiet, ...sources });
  return (method: "GET" | "POST", path: string, body: object = {}) => remote.api(new URL(`http://phone${path}`), method === "POST", body) as Promise<any>;
};
const caller = { key: "k", label: "Migrate", cwd: known } as any;

describe("questions from agents", () => {
  test("are listed with their choices and answered once, with a choice or in the user's own words", async () => {
    const asks = new Asks();
    const choice = asks.create({ ...caller, taskId: "t1" }, { question: "Which currency?", options: ["EUR", "USD"], free_text: false });
    const open = asks.create(caller, { question: "What should it say?" });
    const phone = phoneFor(fakeHub(), { asks: () => asks.open(), answerAsk: (id, answer) => asks.answer(id, answer) });
    expect((await phone("GET", "/api/state")).asks).toMatchObject([{ id: choice.id, taskId: "t1", options: ["EUR", "USD"], freeText: false }, { id: open.id, options: [], freeText: true }]);
    // An answer that was not offered, no answer, and things that are not text.
    await expect(phone("POST", "/api/asks/answer", { id: choice.id, answer: "GBP" })).rejects.toThrow(/not offered/);
    await expect(phone("POST", "/api/asks/answer", { id: open.id, answer: "  " })).rejects.toThrow(/Write an answer/);
    await expect(phone("POST", "/api/asks/answer", { id: open.id, answer: { toString: "x" } })).rejects.toThrow(/its answer/);
    await expect(phone("POST", "/api/asks/answer", { answer: "EUR" })).rejects.toThrow(/its answer/);
    expect(asks.get(choice.id)!.answer).toBeUndefined();
    expect(await phone("POST", "/api/asks/answer", { id: choice.id, answer: "EUR" })).toEqual({ ok: true });
    await phone("POST", "/api/asks/answer", { id: open.id, answer: "Slow down, please." });
    expect([asks.get(choice.id)!.answer, asks.get(open.id)!.answer]).toEqual(["EUR", "Slow down, please."]);
    await expect(phone("POST", "/api/asks/answer", { id: choice.id, answer: "USD" })).rejects.toThrow(/already answered/);
    expect((await phone("GET", "/api/state")).asks).toEqual([]);
  });

  test("a request to use a tool is not shown twice when its task already shows it", async () => {
    const asks = new Asks();
    const own = asks.create({ ...caller, taskId: "t1" }, { question: "May it click?", options: ["Allow once", "Deny"], free_text: false, kind: "permission" });
    const outside = asks.create({ ...caller, key: "o" }, { question: "May it type?", options: ["Allow once", "Allow always", "Deny"], free_text: false, kind: "permission" });
    const phone = phoneFor(fakeHub(), { asks: () => asks.open(), answerAsk: (id, answer) => asks.answer(id, answer), toolAsk: (id) => (id === "t1" ? { id: own.id, title: own.question, options: [] } : undefined) });
    const state = await phone("GET", "/api/state");
    expect(state.tasks[0].askId).toBe(own.id);
    expect(state.asks.map((ask: any) => ask.id)).toEqual([outside.id]);
  });
});
