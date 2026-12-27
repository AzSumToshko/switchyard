// What a paired phone can do to give and steer work (src/remote.ts): answering agents' questions,
// speaking to the assistant, sending pictures, changing plans and schedules. Every new route is
// tried with what it must refuse: another folder, a wrong type, no pairing.
import { TEST_HOME } from "./home";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHome, loadConfig } from "../src/config";
import type { Hub } from "../src/hub";
import { Remote, type RemoteSources } from "../src/remote";
import { PhonePictures } from "../src/phone-pictures";
import { PhoneVoiceGone } from "../src/phone-voice";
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

describe("the assistant, typed to", () => {
  test("her routes take only a sentence, or a yes or no, and a question that is gone is said to be", async () => {
    const told: any[] = [];
    let open = true;
    const view = { name: "Catalina", enabled: true, busy: false, exchanges: [], pending: { question: "Shall I?", action: "sleep", expiresAt: 5, left: 5 } };
    const voice = { view: () => view, command: (text: string) => { told.push(text); return { ...view, settled: Promise.reject(new Error("later")) }; }, confirm: async (yes: boolean) => { if (!open) throw new PhoneVoiceGone("That question is no longer open."); open = false; told.push(yes); return view; } };
    const phone = phoneFor(fakeHub(), { voice: () => voice as any });
    expect((await phone("GET", "/api/state")).voice).toEqual({ name: "Catalina", enabled: true, pending: "Shall I?" });
    expect(await phone("GET", "/api/voice")).toEqual(view);
    for (const text of [undefined, 5, "   ", ["stop"]]) await expect(phone("POST", "/api/voice/command", { text })).rejects.toThrow(/Write what/);
    expect(await phone("POST", "/api/voice/command", { text: ` ${"x".repeat(3000)}`, aloud: true, lang: "bg" })).toEqual(view);
    expect(told).toEqual(["x".repeat(1999)]);
    await expect(phone("POST", "/api/voice/confirm", { yes: "true" })).rejects.toThrow(/yes or no/);
    await phone("POST", "/api/voice/confirm", { yes: true });
    await expect(phone("POST", "/api/voice/confirm", { yes: true })).rejects.toThrow(/no longer open/);
    await expect(phoneFor(fakeHub(), {})("GET", "/api/voice")).rejects.toThrow(/Not available/);
  });

  test("a phone may have her work only in the folders it may use itself", () => {
    const remote = new Remote(fakeHub() as unknown as Hub, quiet as unknown as RemoteSources);
    expect([known, second, elsewhere, "", `${known}\\..`].map((cwd) => remote.mayWorkIn(cwd))).toEqual([true, true, false, false, false]);
  });
});

describe("pictures sent from the phone", () => {
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300_000, 7)]);
  const send = async (phone: ReturnType<typeof phoneFor>, bytes: Buffer, size = 150_000) => {
    const text = bytes.toString("base64");
    let id: string | undefined;
    for (let at = 0; at < text.length; at += size) ({ id } = await phone("POST", "/api/pictures", { id, data: text.slice(at, at + size), last: at + size >= text.length }));
    return id!;
  };

  test("arrive in pieces, and the agent is given the files with the task", async () => {
    const hub = fakeHub();
    const phone = phoneFor(hub, {});
    const id = await send(phone, jpeg);
    expect(await phone("POST", "/api/tasks", { prompt: "Make it look like this", cwd: known, pictures: [id] })).toMatchObject({ id: "new1" });
    const request = hub.said.find(([what]) => what === "create")![1];
    expect(request.prompt).toStartWith("Make it look like this\n\nA picture from the user");
    const path = request.prompt.split("\n- ")[1];
    expect(readFileSync(path).equals(jpeg)).toBe(true);
    // Kept in Switchyard's own folder under a name made there, and shown with the task.
    expect(path).toStartWith(join(TEST_HOME, "phone-pictures"));
    expect(hub.said.find(([what]) => what === "attachImage")!.slice(1, 5)).toEqual(["new1", path, "Sent from the phone", "file"]);
    await phone("POST", "/api/tasks/t1/interrupt", { text: "Like so", pictures: [id] });
    expect(hub.said.find(([what]) => what === "interrupt")![2]).toContain(path);
  });

  test("refuse what is not a picture, too large, or an id that was never given out", async () => {
    const hub = fakeHub();
    const phone = phoneFor(hub, {});
    await expect(send(phone, Buffer.from("<html>not a picture at all</html>"))).rejects.toThrow(/Only JPEG/);
    for (const data of [undefined, 5, "", "../../x", "a b=", "x".repeat(200_004)]) await expect(phone("POST", "/api/pictures", { data })).rejects.toThrow(/not a piece/);
    await expect(phone("POST", "/api/pictures", { id: "..\\evil", data: "AAAA" })).rejects.toThrow(/stopped arriving/);
    await expect(send(phone, Buffer.concat([jpeg, Buffer.alloc(6 * 1024 * 1024)]))).rejects.toThrow(/too large/);
    for (const pictures of [["C:\\Windows\\win.ini"], ["0123456789abcdef"], [5], ["__proto__"]]) await expect(phone("POST", "/api/tasks", { prompt: "x", cwd: known, pictures })).rejects.toThrow(/no longer here/);
    await expect(phone("POST", "/api/tasks", { prompt: "x", cwd: known, pictures: "all" })).rejects.toThrow(/At most/);
    await expect(phone("POST", "/api/tasks/t1/message", { text: " ", pictures: [] })).rejects.toThrow(/what the pictures are for/);
    expect(hub.said).toEqual([]);
  });

  test("one nobody used is removed after an hour, and a half-sent one is forgotten", () => {
    let now = Date.now();
    const pictures = new PhonePictures(mkdtempSync(join(tmpdir(), "switchyard-pics-")), () => now);
    const { id } = pictures.add({ data: Buffer.concat([jpeg.subarray(0, 300)]).toString("base64"), last: true });
    const used = pictures.add({ data: jpeg.subarray(0, 300).toString("base64"), last: true }).id;
    const [path] = pictures.take([used]);
    const half = pictures.add({ data: "AAAA" }).id;
    now += 61 * 60_000;
    expect(() => pictures.add({ id: half, data: "AAAA" })).toThrow(/stopped arriving/);
    expect(() => pictures.take([id])).toThrow(/no longer here/);
    expect([existsSync(path!), pictures.take([used])]).toEqual([true, [path!]]);
  });
});

describe("starting and steering tasks", () => {
  test("the same task in several projects, each one the phone may use", async () => {
    const hub = fakeHub();
    const phone = phoneFor(hub, {});
    await expect(phone("POST", "/api/tasks", { prompt: "Update the licence", cwd: known, also: [second, elsewhere] })).rejects.toThrow(/projects in the list/);
    expect(hub.said).toEqual([]);
    expect(await phone("POST", "/api/tasks", { prompt: "Update the licence", cwd: known, also: [second, known, second], reviewer: "beta", rounds: 3 })).toMatchObject({ ids: ["new1", "new2"] });
    const made = hub.said.map(([, request]) => request);
    expect(made.map((request) => request.cwd)).toEqual([known, second]);
    expect(made[0].batchId).toBe(made[1].batchId);
    expect(made[1].pipeline).toEqual({ reviewer: "beta", maxRounds: 3 });
  });

  test("a review loop can be ended", async () => {
    const hub = fakeHub();
    await phoneFor(hub, {})("POST", "/api/tasks/t1/stop-loop");
    expect(hub.said).toEqual([["stopPipeline", "t1"]]);
  });
});

describe("plans, changed before and after they start", () => {
  const plan = { id: "p1", goal: "Ship", projectRoot: known, cwd: known, createdAt: Date.now(), state: "blocked", worktree: {}, steps: [{ id: "s1", title: "Build", prompt: "The whole brief", kind: "backend", agent: "alpha", dependsOn: [], state: "failed" }] } as any;
  const setup = async () => {
    const started: any[] = [], asked: any[] = [], retried: any[] = [];
    const phone = phoneFor(fakeHub(), {
      plans: () => [plan], retryStep: async (...args) => void retried.push(args),
      draftPlan: async (goal, cwd, agent) => { asked.push([goal, cwd, agent]); return [{ title: "Build", prompt: "Build it", kind: "backend", agent: "auto", dependsOn: [] }, { title: "Check", prompt: "Check it", kind: "", agent: "auto", dependsOn: ["s1"] }]; },
      startPlan: async (input) => { started.push(input); return { id: "p2" } as any; },
    });
    const { id } = await phone("POST", "/api/plans/draft", { goal: "Ship it", cwd: known, agent: "beta" });
    await Bun.sleep(2);
    return { phone, id, started, asked, retried };
  };

  test("a draft is read in full, and starts with the steps as they were changed", async () => {
    const { phone, id, started, asked } = await setup();
    expect(asked).toEqual([["Ship it", known, "beta"]]);
    // The planner's "s1" is the first step: 0 for the phone.
    expect((await phone("GET", `/api/plans/draft/${id}`)).steps[1]).toMatchObject({ prompt: "Check it", after: [0] });
    await phone("POST", "/api/plans", { draft: id, goal: "Another goal", cwd: elsewhere, edited: [{ title: " Build ", prompt: "Build it well", kind: "backend", agent: "alpha", after: [], cwd: elsewhere, id: "x" }, { title: "", prompt: "Look at it", agent: "auto", after: [0, 0] }] });
    expect(started).toEqual([{ goal: "Ship it", cwd: known, steps: [{ title: "Build", prompt: "Build it well", kind: "backend", agent: "alpha", dependsOn: [] }, { title: "Step 2", prompt: "Look at it", kind: "", agent: "auto", dependsOn: ["s1"] }] }]);
  });

  test("steps that make no sense, and agents and kinds nobody set up, are refused", async () => {
    const { phone, id, started } = await setup();
    const step = { title: "A", prompt: "Do it", after: [] };
    for (const [edited, why] of [[[], /between 1 and 12/], ["all", /between 1 and 12/], [Array(13).fill(step), /between 1 and 12/], [[{ ...step, prompt: "  " }], /no instructions/], [[{ ...step, prompt: 5 }], /no instructions/], [[{ ...step, after: [0] }], /earlier step/], [[step, { ...step, after: ["s1"] }], /earlier step/],
      [[{ ...step, agent: "rm -rf" }], /one of the agents/], [[{ ...step, kind: { a: 1 } }], /kinds of work/]] as [unknown, RegExp][]) await expect(phone("POST", "/api/plans", { draft: id, edited })).rejects.toThrow(why);
    await expect(phone("POST", "/api/plans/draft", { goal: "x", cwd: known, agent: "nobody" })).rejects.toThrow(/one of the agents/);
    expect(started).toEqual([]);
    // The draft is still there after a refusal.
    await phone("POST", "/api/plans", { draft: id });
    expect(started[0].steps).toHaveLength(2);
  });

  test("a running plan's steps can be read, and a failed one tried again", async () => {
    const { phone, retried } = await setup();
    expect(await phone("GET", "/api/plans/p1")).toEqual({ steps: [{ title: "Build", prompt: "The whole brief", kind: "backend", agent: "alpha" }] });
    await expect(phone("GET", "/api/plans/p9")).rejects.toThrow(/no longer in the list/);
    for (const step of [1, -1, "0", undefined, 0.5]) await expect(phone("POST", "/api/plans/p1/retry", { step })).rejects.toThrow(/no longer exists/);
    await phone("POST", "/api/plans/p1/retry", { step: 0 });
    expect(retried).toEqual([["p1", "s1"]]);
  });
});

describe("schedules, changed from the phone", () => {
  const base = { id: "s1", name: "Nightly", enabled: true, prompt: "Review the day", cwd: known, agent: "alpha", kind: "backend", isolate: false, every: "weekdays", time: "18:30", weekday: 1, hours: 6, nextRunAt: 5, lastTaskId: "t1" } as any;
  const setup = (schedule = base) => {
    const changed: any[] = [];
    return { changed, phone: phoneFor(fakeHub(), { schedules: () => [schedule], changeSchedule: (id, fields) => void changed.push([id, fields]) }) };
  };
  const good = { name: "Weekly", prompt: "Review the week", cwd: second, agent: "beta", kind: "review", isolate: true, every: "week", time: "09:00", weekday: 5, hours: 6 };

  test("it is read in full and changed by named fields only", async () => {
    const { phone, changed } = setup();
    expect((await phone("GET", "/api/state")).schedules[0]).toMatchObject({ id: "s1", lastTaskId: "t1" });
    expect(await phone("GET", "/api/schedules/s1")).toMatchObject({ prompt: "Review the day", cwd: known, every: "weekdays", mine: true });
    await phone("POST", "/api/schedules/s1", { ...good, id: "other", enabled: false, nextRunAt: 1, lastTaskId: "x", trigger: { type: "webhook" } });
    expect(changed).toEqual([["s1", { name: "Weekly", prompt: "Review the week", cwd: second, isolate: true, agent: "beta", kind: "review", every: "week", time: "09:00", weekday: 5 }]]);
  });

  test("a wrong time, agent or folder is refused, and so is a schedule that works where the phone may not", async () => {
    const { phone, changed } = setup();
    for (const [wrong, why] of [[{ cwd: elsewhere }, /projects in the list/], [{ cwd: { path: known } }, /projects in the list/], [{ prompt: "" }, /Write what/], [{ prompt: ["x"] }, /Write what/], [{ every: "minute" }, /how often/], [{ time: "25:00" }, /time of day/], [{ time: 9 }, /time of day/], [{ weekday: 9 }, /day of the week/], [{ every: "hours", hours: 0 }, /1 and 168/], [{ agent: "nobody" }, /one of the agents/], [{ kind: "magic" }, /kinds of work/]] as [object, RegExp][]) await expect(phone("POST", "/api/schedules/s1", { ...good, ...wrong })).rejects.toThrow(why);
    await expect(phone("POST", "/api/schedules/s9", good)).rejects.toThrow(/no longer exists/);
    expect(changed).toEqual([]);
    const outside = setup({ ...base, cwd: elsewhere });
    expect((await outside.phone("GET", "/api/schedules/s1")).mine).toBe(false);
    await expect(outside.phone("POST", "/api/schedules/s1", { ...good, cwd: undefined })).rejects.toThrow(/projects in the list/);
    expect(outside.changed).toEqual([]);
  });

  test("one an event starts keeps its event, and its secret stays on the computer", async () => {
    const { phone, changed } = setup({ ...base, trigger: { type: "webhook", secret: "tell-nobody" } });
    const read = await phone("GET", "/api/schedules/s1");
    expect(typeof read.trigger).toBe("string");
    expect(JSON.stringify([read, await phone("GET", "/api/state")])).not.toContain("tell-nobody");
    await phone("POST", "/api/schedules/s1", good);
    expect(Object.keys(changed[0][1])).not.toContain("every");
    expect(Object.keys(changed[0][1])).not.toContain("trigger");
  });
});

describe("the served page", () => {
  test("a device that is not paired reaches none of it; a paired one does", async () => {
    process.env.SWITCHYARD_TAILNET_ADDRESS = "127.0.0.1";
    const hub = fakeHub();
    const port = 41000 + Math.floor(Math.random() * 8000);
    const asks = new Asks();
    const ask = asks.create(caller, { question: "Go on?", options: ["Yes"], free_text: false });
    const remote = new Remote(hub as unknown as Hub, { ...quiet, asks: () => asks.open(), answerAsk: (id, answer) => asks.answer(id, answer) } as RemoteSources);
    remote.apply({ ...loadConfig(), remote: { enabled: true, port, screen: false, roots: [], device_days: 30 } });
    try {
      const base = `http://127.0.0.1:${port}`;
      let key = "";
      const call = (method: string, path: string, body?: object, cookie = "") => fetch(base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie, "x-switchyard-key": key } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const routes: [string, string][] = [["POST", "/api/asks/answer"], ["GET", "/api/voice"], ["POST", "/api/voice/command"], ["POST", "/api/voice/confirm"], ["POST", "/api/pictures"], ["POST", "/api/tasks/t1/stop-loop"], ["GET", "/api/plans/p1"], ["POST", "/api/plans/p1/retry"], ["GET", "/api/schedules/s1"], ["POST", "/api/schedules/s1"]];
      for (const [method, path] of routes) expect([path, (await call(method, path, method === "POST" ? { id: ask.id, answer: "Yes" } : undefined)).status]).toEqual([path, 401]);
      expect([hub.said, asks.open().length]).toEqual([[], 1]);
      const paired = await call("POST", "/api/pair", { code: remote.pair().code });
      const cookie = paired.headers.get("set-cookie")!.split(";")[0]!;
      key = ((await paired.json()) as { key: string }).key;
      expect((await call("POST", "/api/asks/answer", { id: ask.id, answer: "Yes" }, cookie)).status).toBe(200);
      // An answer that came too late is told apart from one that was wrong.
      expect((await call("POST", "/api/asks/answer", { id: ask.id, answer: "Yes" }, cookie)).status).toBe(409);
      expect((await call("POST", "/api/pictures", { data: "nope!" }, cookie)).status).toBe(400);
      // A request is still no larger than before: pictures come in pieces.
      expect((await call("POST", "/api/pictures", { data: "A".repeat(300_000) }, cookie).then((res) => res.status, () => 413))).toBe(413);
    } finally {
      remote.stop();
      delete process.env.SWITCHYARD_TAILNET_ADDRESS;
    }
  });
});
