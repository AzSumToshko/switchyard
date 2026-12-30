// What a spoken or typed command may do beyond starting and stopping work: answer a permission
// request and an agent's question, pause and resume, open something in the app, work on the desk,
// and hear how the work it started ended.
import "./home";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as config from "../src/config";
import { DESK_DIR, Jarvis, TOOL_ANSWERS, answerNote, chosenOption, knownProjects, normaliseReply, routeAction, summarize, workQuestion, type ApiCall, type BrainReply, type ServiceHandle } from "../src/jarvis";
import { ALLOW_ONCE, DENY } from "../src/policygate";
import { Reminders, Spokesman, newsText } from "../src/jarvis-reminders";
import { speakable } from "../src/jarvis-words";

const until = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
};

const request = { id: "p1", title: "Run a command", detail: "bun test", options: [{ optionId: "always", name: "Always allow", kind: "allow_always" }, { optionId: "once", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }] };
const waiting = { id: "t1", title: "Add CSV export", agent: "claude", status: "needs_approval", pendingPermission: request };
const ask = { id: "q1", from: "claude", question: "Which database?", options: ["Postgres", "SQLite"], freeText: false, at: 1 };

const recorder = (answers: Record<string, { status: number; data: any }> = {}) => {
  const calls: { method: string; path: string; body: any }[] = [];
  const call: ApiCall = async (method, path, body) => {
    calls.push({ method, path, body });
    return answers[`${method} ${path}`] ?? answers[path] ?? { status: 200, data: { ok: true } };
  };
  return { calls, call, posts: () => calls.filter((one) => one.method === "POST") };
};
const reply = (over: Partial<BrainReply>): BrainReply => ({ say: "", action: "none", ...over });

describe("what the brain is told", () => {
  const now = Date.now();

  test("what a waiting task asks, what a finished one said, and the questions agents wait on", () => {
    const state = {
      tasks: [
        { ...waiting, projectName: "billing-api", createdAt: now - 60_000 },
        { id: "t2", title: "Fix the cart test", agent: "codex", status: "done", endedAt: now - 120_000, output: "The test waited on a timer.\nIt now uses a fake clock.", filesChanged: ["a.ts", "b.ts"] },
      ],
      asks: [ask],
      voice: { approve: false },
    };
    const text = summarize(state, [], now);
    expect(text).toContain("waiting for the user's approval: it asks to Run a command (bun test), project billing-api");
    expect(text).toContain('done 2 min ago; 2 files changed; it said: "The test waited on a timer. It now uses a fake clock."');
    expect(text).toContain('- ask_id q1: claude asks "Which database?"; choices: "Postgres", "SQLite"');
    expect(text).toContain("Answering permission requests by voice is off");
  });

  test("the desk is always among the projects, last, and the new fields are kept", () => {
    expect(knownProjects({}, []).map((project) => project.name)).toEqual(["desk"]);
    expect(knownProjects({}, [])[0]!.path).toBe(DESK_DIR);
    expect(normaliseReply({ say: "ok", action: "answer", ask_id: "q1", message: "Postgres", permission_id: "p1", option_id: "always" })).toEqual({ say: "ok", action: "answer", ask_id: "q1", message: "Postgres" });
    expect(normaliseReply({ say: "", action: "show", target: "task:T1" })).toMatchObject({ action: "show", target: "task:T1" });
  });
});

describe("answering a permission request", () => {
  test("refused in words while the setting is off, before anything is read", async () => {
    const { calls, call } = recorder();
    expect(await routeAction(reply({ action: "approve", task_id: "t1" }), "en", call, [])).toMatchObject({ replace: true, say: expect.stringContaining("is off") });
    expect(await routeAction(reply({ action: "approve", task_id: "t1" }), "en", call, [], true)).toMatchObject({ replace: true, say: expect.stringContaining("is off") });
    expect(calls).toEqual([]);
  });

  test("it reads out what is asked, and a yes allows it once, never always", async () => {
    const { call, posts } = recorder({ "/tasks/t1": { status: 200, data: waiting } });
    const asked = await routeAction(reply({ action: "approve", task_id: "t1" }), "en", call, [], false, true, { approve: true });
    expect(asked).toMatchObject({ confirm: true, bind: { permission_id: "p1", option_id: "once" } });
    expect(asked.question).toContain("Run a command");
    expect(asked.question).toContain("bun test");
    expect(posts()).toEqual([]);
    const done = await routeAction(reply({ action: "approve", task_id: "t1", ...asked.bind }), "en", call, [], true, true, { approve: true });
    expect(done).toEqual({ say: "Allowed.", replace: true });
    expect(posts()).toEqual([{ method: "POST", path: "/tasks/t1/permission", body: { optionId: "once", askId: "p1" } }]);
  });

  test("refusing takes the answer that refuses this once", async () => {
    const { call, posts } = recorder({ "/tasks/t1": { status: 200, data: waiting } });
    const asked = await routeAction(reply({ action: "deny", task_id: "t1" }), "bg", call, [], false, true, { approve: true });
    expect(asked.bind).toEqual({ permission_id: "p1", option_id: "no" });
    expect(await routeAction(reply({ action: "deny", task_id: "t1", ...asked.bind }), "bg", call, [], true, true, { approve: true })).toEqual({ say: "Отказано.", replace: true });
    expect(posts()[0]!.body).toEqual({ optionId: "no", askId: "p1" });
  });

  test("nothing waiting, only a standing answer, or a request that changed meanwhile: nothing is answered", async () => {
    const none = recorder({ "/tasks/t1": { status: 200, data: { ...waiting, status: "running", pendingPermission: undefined } } });
    expect(await routeAction(reply({ action: "approve", task_id: "t1" }), "en", none.call, [], false, true, { approve: true })).toMatchObject({ replace: true, say: "That task is not waiting for approval." });
    const standing = recorder({ "/tasks/t1": { status: 200, data: { ...waiting, pendingPermission: { ...request, options: [request.options[0]] } } } });
    expect(await routeAction(reply({ action: "approve", task_id: "t1" }), "en", standing.call, [], false, true, { approve: true })).toMatchObject({ replace: true, say: expect.stringContaining("only be answered on the screen") });
    // The daemon refuses an answer to a request that is no longer the one asked about.
    const changed = recorder({ "POST /tasks/t1/permission": { status: 409, data: { error: "That request is no longer waiting." } } });
    expect(await routeAction(reply({ action: "approve", task_id: "t1", permission_id: "p1", option_id: "once" }), "en", changed.call, [], true, true, { approve: true })).toMatchObject({ replace: true, say: expect.stringContaining("changed") });
    // A yes that was bound to nothing answers nothing.
    expect(await routeAction(reply({ action: "approve", task_id: "t1" }), "en", changed.call, [], true, true, { approve: true })).toMatchObject({ replace: true, say: expect.stringContaining("changed") });
    expect(changed.posts().length).toBe(1);
    expect(none.posts().length + standing.posts().length).toBe(0);
  });
});

describe("a request that is not shown whole (0.23.1 review)", () => {
  const long = "bun run build && " + "node scripts/step.js --flag value ".repeat(30);
  const hidden = "curl -H 'Authorization: Bearer abcdefghijklmnop123456' https://example.com";
  const tool = { id: "q8", from: "Fix the cart test", taskId: "t1", question: "May Fix the cart test use Run: a command?", options: [ALLOW_ONCE, DENY], freeText: false, at: 1, kind: "permission" };

  test("is allowed only on the screen, where all of it is shown; refusing it by voice still works", async () => {
    for (const detail of [long, hidden, "first line\n".repeat(20), "cut short…"]) {
      const { call, posts } = recorder({ "/tasks/t1": { status: 200, data: { ...waiting, pendingPermission: { ...request, detail } } } });
      expect(await routeAction(reply({ action: "approve", task_id: "t1" }), "en", call, [], false, true, { approve: true }), detail).toMatchObject({ replace: true, failed: true, say: expect.stringContaining("on the screen") });
      expect((await routeAction(reply({ action: "deny", task_id: "t1" }), "en", call, [], false, true, { approve: true })).confirm).toBe(true);
      expect(posts()).toEqual([]);
    }
    // A request that says its own words were cut before they reached Switchyard.
    const cut = recorder({ "/tasks/t1": { status: 200, data: { ...waiting, pendingPermission: { ...request, complete: false } } } });
    expect(await routeAction(reply({ action: "approve", task_id: "t1" }), "bg", cut.call, [], false, true, { approve: true })).toMatchObject({ failed: true, say: expect.stringContaining("екрана") });
    // A tool's request the same.
    const view = recorder({ "/tools/view": { status: 200, data: { asks: [{ ...tool, detail: long }] } } });
    expect(await routeAction(reply({ action: "approve", ask_id: "q8" }), "en", view.call, [], false, true, { approve: true })).toMatchObject({ failed: true, say: expect.stringContaining("on the screen") });
    expect((await routeAction(reply({ action: "deny", ask_id: "q8" }), "en", view.call, [], false, true, { approve: true })).confirm).toBe(true);
  });

  test("one of some length is read out whole, not cut at 160 characters", async () => {
    const detail = "bun test tests/one.test.ts tests/two.test.ts tests/three.test.ts tests/four.test.ts tests/five.test.ts tests/six.test.ts tests/seven.test.ts tests/eight.test.ts tests/nine.test.ts";
    expect(detail.length).toBeGreaterThan(160);
    const { call } = recorder({ "/tasks/t1": { status: 200, data: { ...waiting, pendingPermission: { ...request, detail } } } });
    const asked = await routeAction(reply({ action: "approve", task_id: "t1" }), "en", call, [], false, true, { approve: true });
    expect(asked.confirm).toBe(true);
    expect(asked.question).toContain("tests/nine.test.ts");
  });
});

describe("a request to use a tool", () => {
  // It waits as a question with fixed answers (src/policygate.ts), but it is a permission.
  const tool = { id: "q7", from: "Fix the cart test", taskId: "t1", question: "May Fix the cart test use Browser: open a page?", detail: "url: https://example.com", options: [ALLOW_ONCE, "Always for this task", DENY], freeText: false, at: 1, kind: "permission" };
  const view = { "/tools/view": { status: 200, data: { asks: [tool, ask] } } };

  test("Jarvis gives the two answers the gate words, and no other", () => {
    expect(TOOL_ANSWERS).toEqual({ allow: ALLOW_ONCE, deny: DENY });
  });

  test("the brain is shown it apart from the questions", () => {
    const text = summarize({ asks: [tool, ask] }, [], Date.now());
    expect(text).toContain("Requests to use a tool");
    expect(text).toContain("- ask_id q7: May Fix the cart test use Browser: open a page? (url: https://example.com)");
    expect(text.slice(text.indexOf("Questions from agents"))).not.toContain("q7");
  });

  test("allowed once after a yes, by its own id", async () => {
    const { call, posts } = recorder(view);
    const asked = await routeAction(reply({ action: "approve", ask_id: "q7" }), "en", call, [], false, true, { approve: true });
    expect(asked).toMatchObject({ confirm: true, bind: { permission_id: "q7", option_id: ALLOW_ONCE } });
    expect(asked.question).toBe("May Fix the cart test use Browser: open a page? url: https://example.com Shall I allow it this once?");
    expect(posts()).toEqual([]);
    expect(await routeAction(reply({ action: "approve", ask_id: "q7", ...asked.bind }), "en", call, [], true, true, { approve: true })).toEqual({ say: "Allowed.", replace: true });
    expect(posts()).toEqual([{ method: "POST", path: "/tools/asks/answer", body: { id: "q7", answer: ALLOW_ONCE } }]);
  });

  test("it cannot be answered as a question: not with the setting off, and never for good", async () => {
    const { call, posts } = recorder(view);
    // The brain calls it an answer; it still goes the way of approvals.
    expect(await routeAction(reply({ action: "answer", ask_id: "q7", message: "Allow once" }), "en", call, [], false, false)).toMatchObject({ failed: true, say: expect.stringContaining("is off") });
    expect(await routeAction(reply({ action: "answer", ask_id: "q7", message: "Allow once" }), "en", call, [], true, false)).toMatchObject({ failed: true, say: expect.stringContaining("is off") });
    expect(await routeAction(reply({ action: "answer", ask_id: "q7", message: "Always for this task" }), "en", call, [], true, false, { approve: true })).toMatchObject({ failed: true, say: expect.stringContaining("only be answered on the screen") });
    // With the setting on it is asked about first, as a permission, even with questions before work turned off.
    const asked = await routeAction(reply({ action: "answer", ask_id: "q7", message: "allow once" }), "en", call, [], false, false, { approve: true });
    expect(asked).toMatchObject({ confirm: true, bind: { action: "approve", permission_id: "q7", option_id: ALLOW_ONCE } });
    // A yes bound to another request, or to another answer, answers nothing.
    expect(await routeAction(reply({ action: "approve", ask_id: "q7", permission_id: "q1", option_id: ALLOW_ONCE }), "en", call, [], true, true, { approve: true })).toMatchObject({ failed: true });
    expect(await routeAction(reply({ action: "approve", ask_id: "q7", permission_id: "q7", option_id: "Always for this task" }), "en", call, [], true, true, { approve: true })).toMatchObject({ failed: true });
    // A question that is not a permission cannot be "approved" into an answer either.
    expect(await routeAction(reply({ action: "approve", ask_id: "q1" }), "en", call, [], false, true, { approve: true })).toMatchObject({ failed: true });
    expect(posts()).toEqual([]);
  });
});

describe("answering an agent's question", () => {
  test("the words are matched to a choice", () => {
    expect(chosenOption(["Postgres", "SQLite"], "postgres.")).toBe("Postgres");
    expect(chosenOption(["Use Postgres", "Use SQLite"], "sqlite")).toBe("Use SQLite");
    expect(chosenOption(["Use Postgres", "Use SQLite"], "use")).toBeUndefined();
    expect(chosenOption(["Postgres", "SQLite"], "MySQL")).toBeUndefined();
  });

  test("asked first, then sent as the choice it meant", async () => {
    const { call, posts } = recorder({ "/tools/view": { status: 200, data: { asks: [ask] } } });
    const asked = await routeAction(reply({ action: "answer", ask_id: "q1", message: "postgres" }), "en", call, []);
    expect(asked).toMatchObject({ confirm: true, bind: { message: "Postgres" } });
    // Worded when it is asked, from the answer it is bound to (Jarvis.askFirst).
    expect(workQuestion({ ...reply({ action: "answer", ask_id: "q1" }), ...asked.bind }, "en")).toBe("Shall I answer: Postgres?");
    expect(await routeAction(reply({ action: "answer", ask_id: "q1", message: "Postgres" }), "en", call, [], true)).toEqual({ say: "Answered.", replace: true });
    expect(posts()).toEqual([{ method: "POST", path: "/tools/asks/answer", body: { id: "q1", answer: "Postgres" } }]);
  });

  test("an answer that is none of the choices is not sent, and a question that is gone is said to be", async () => {
    const { call, posts } = recorder({ "/tools/view": { status: 200, data: { asks: [ask] } } });
    expect(await routeAction(reply({ action: "answer", ask_id: "q1", message: "MySQL" }), "en", call, [], true)).toEqual({ say: "The choices are: Postgres; SQLite.", replace: true, failed: true });
    expect(await routeAction(reply({ action: "answer", ask_id: "q9", message: "Postgres" }), "en", call, [], true)).toEqual({ say: "No such question is waiting.", replace: true, failed: true });
    expect(posts()).toEqual([]);
  });

  test("with questions before work turned off it is sent at once", async () => {
    const { call, posts } = recorder({ "/tools/view": { status: 200, data: { asks: [{ ...ask, options: [], freeText: true }] } } });
    expect(await routeAction(reply({ action: "answer", ask_id: "q1", message: "Use the staging one" }), "en", call, [], false, false)).toEqual({ say: "Answered.", replace: true });
    expect(posts()[0]!.body).toEqual({ id: "q1", answer: "Use the staging one" });
  });
});

describe("pausing, going on, showing, and the desk", () => {
  test("the question ends once, and what the app adds to every task is not in it", () => {
    const asked = (prompt: string) => workQuestion(reply({ action: "delegate", agent: "claude", project: "desk", prompt }), "bg", "desk");
    expect(asked("Предложи три имена за котка.")).toBe("Да пусна ли Claude: Предложи три имена за котка?");
    expect(asked("Чакай...")).toBe("Да пусна ли Claude: Чакай...?");
    expect(answerNote("bg")).toContain("in Bulgarian");
  });

  test("a pause and going on are asked about, and going on takes the task up the way it stopped", async () => {
    const paused = recorder({ "GET /tasks/t1": { status: 200, data: { id: "t1", title: "Docs build", agent: "claude", status: "paused" } } });
    expect(await routeAction(reply({ action: "pause", task_id: "t1" }), "en", paused.call, [])).toEqual({ confirm: true, question: 'Shall I pause the task "Docs build" (Claude)?', bind: { task_id: "t1" } });
    expect(await routeAction(reply({ action: "pause", task_id: "t1" }), "en", paused.call, [], true)).toEqual({ say: "Paused." });
    // The question names the task the id names, and the yes is bound to that id.
    const resume = await routeAction(reply({ action: "resume", task_id: "t1" }), "en", paused.call, []);
    expect(resume).toEqual({ confirm: true, bind: { task_id: "t1" }, about: { title: "Docs build", agent: "claude" } });
    expect(workQuestion({ ...reply({ action: "resume" }), ...resume.bind }, "en", undefined, false, resume.about)).toBe('Shall I let the task "Docs build" (Claude) go on?');
    expect(workQuestion({ ...reply({ action: "resume" }), ...resume.bind }, "bg", undefined, false, resume.about)).toBe("Да оставя ли задачата „Docs build“ (Claude) да продължи?");
    expect(await routeAction(reply({ action: "resume", task_id: "t1" }), "en", paused.call, [], true)).toEqual({ say: "It goes on." });
    expect(paused.posts().map((one) => one.path)).toEqual(["/tasks/t1/pause", "/tasks/t1/unpause"]);
    const cut = recorder({ "GET /tasks/t1": { status: 200, data: { id: "t1", status: "interrupted" } } });
    await routeAction(reply({ action: "resume", task_id: "t1" }), "en", cut.call, [], true);
    expect(cut.posts().map((one) => one.path)).toEqual(["/tasks/t1/resume"]);
  });

  test("only a page of the app or a task that is there is shown", async () => {
    const { call } = recorder({ "/tasks/nope": { status: 404, data: { error: "No such task." } } });
    expect(await routeAction(reply({ action: "show", target: "Map" }), "en", call, [])).toEqual({ show: "map", say: "Here it is." });
    expect(await routeAction(reply({ action: "show", target: "map", say: "Opening the map." }), "en", call, [])).toEqual({ show: "map", say: undefined });
    expect(await routeAction(reply({ action: "show", target: "task:t1" }), "en", call, [])).toMatchObject({ show: "task:t1" });
    expect(await routeAction(reply({ action: "show", target: "task:nope" }), "en", call, [])).toEqual({ say: "I can't show that.", replace: true, failed: true });
    expect(await routeAction(reply({ action: "show", target: "https://example.com" }), "en", call, [])).toEqual({ say: "I can't show that.", replace: true, failed: true });
  });

  test("work for no project goes to the desk, which is made then", async () => {
    const { call, posts } = recorder({ "POST /tasks": { status: 200, data: { id: "new1" } } });
    const done = await routeAction(reply({ action: "delegate", project: "desk", prompt: "Find the cheapest flight to Sofia" }), "en", call, knownProjects({}, []), true);
    expect(done).toEqual({ started: "new1" });
    expect(posts()[0]!.body).toMatchObject({ cwd: DESK_DIR, prompt: `Find the cheapest flight to Sofia\n\n${answerNote("en")}` });
    expect(existsSync(DESK_DIR)).toBe(true);
  });
});

describe("Catalina, with a fake service and a fake brain", () => {
  function harness(brain: (prompt: string) => BrainReply, answers: Record<string, { status: number; data: any }> = {}, settings: Partial<config.VoiceConfig> = {}) {
    const sent: any[] = [];
    const calls: { method: string; path: string; body: any }[] = [];
    let emit: (event: object) => void = () => {};
    const jarvis = new Jarvis({
      config: () => ({ ...config.loadConfig().voice!, enabled: true, ...settings }),
      call: async (method, path, body) => {
        calls.push({ method, path, body });
        if (path === "/state") return { status: 200, data: { tasks: [waiting] } };
        if (path === "/projects") return { status: 200, data: [{ name: "storefront", path: "C:\\work\\storefront" }] };
        return answers[`${method} ${path}`] ?? answers[path] ?? { status: 200, data: { ok: true } };
      },
      ask: async (prompt) => brain(prompt),
      spawn: () => (onLine) => {
        emit = (event) => onLine(JSON.stringify(event));
        let done!: (code: number) => void;
        const handle: ServiceHandle = {
          write: (line) => {
            const msg = JSON.parse(line);
            sent.push(msg);
            if (msg.cmd === "shutdown") done(0);
          },
          kill: () => done(1),
          exited: new Promise((resolve) => (done = resolve)),
        };
        queueMicrotask(() => emit({ event: "ready", device: "cuda", compute: "int8_float16", model: "large-v3-turbo", mic: "Mic", tts: "piper", load_ms: 1 }));
        return handle;
      },
    });
    const spoken = () => sent.filter((m) => m.cmd === "speak").map((m) => m.text as string);
    return { jarvis, sent, calls, spoken, posts: () => calls.filter((one) => one.method === "POST"), say: (text: string, lang = "en") => emit({ event: "final", text, lang, ms: 300, audio_ms: 2000 }) };
  }

  test("a typed command is answered on the screen and not aloud, question and outcome alike", async () => {
    const h = harness(() => ({ say: "", action: "delegate", project: "storefront", prompt: "Run the tests", agent: "codex" }), { "POST /tasks": { status: 200, data: { id: "new1" } } });
    await h.jarvis.apply();
    await until(() => h.jarvis.state === "listening");
    await h.jarvis.command("run the tests in storefront", "en", true);
    expect(h.jarvis.status().pending).toMatchObject({ action: "delegate" });
    await h.jarvis.confirm(true);
    expect(h.posts().map((one) => one.path)).toEqual(["/tasks"]);
    expect(h.jarvis.status().recent.map((one) => one.reply)).toEqual([expect.stringContaining("Run the tests"), "Started."]);
    expect(h.jarvis.status().recent.map((one) => one.outcome)).toEqual(["asked", "done"]);
    expect(h.spoken()).toEqual([]);
    // Typed, so nobody is spoken to about how it ended either.
    expect(h.jarvis.started("new1")).toBe(false);
    await h.jarvis.stop();
  });

  test("typed while the speech service is not running, it still works and the state stays off", async () => {
    const h = harness(() => ({ say: "One task is waiting for you.", action: "none" }));
    await h.jarvis.command("how is the export going?", "en", true);
    expect(h.jarvis.status()).toMatchObject({ state: "off", reply: { text: "One task is waiting for you." } });
  });

  test("allowing by voice: what is asked is read out, and the yes answers that request", async () => {
    const h = harness(() => ({ say: "", action: "approve", task_id: "t1" }), { "GET /tasks/t1": { status: 200, data: waiting } }, { approve: true });
    await h.jarvis.apply();
    await until(() => h.jarvis.state === "listening");
    h.say("let it run the tests");
    await until(() => h.spoken().length === 1);
    expect(h.spoken()[0]).toContain("bun test");
    expect(h.jarvis.status().pending).toMatchObject({ action: "approve" });
    expect(h.posts()).toEqual([]);
    h.say("yes");
    await until(() => h.spoken().at(-1) === "Allowed.");
    expect(h.posts()).toEqual([{ method: "POST", path: "/tasks/t1/permission", body: { optionId: "once", askId: "p1" } }]);
    await h.jarvis.stop();
  });

  test("with the setting off, the same words allow nothing", async () => {
    const h = harness(() => ({ say: "", action: "approve", task_id: "t1" }), { "GET /tasks/t1": { status: 200, data: waiting } });
    await h.jarvis.apply();
    await until(() => h.jarvis.state === "listening");
    h.say("let it run the tests");
    await until(() => h.spoken().length === 1);
    expect(h.spoken()[0]).toContain("is off");
    expect(h.jarvis.status().recent[0]).toMatchObject({ action: "approve", outcome: "failed" });
    expect(h.jarvis.status().pending).toBeNull();
    expect(h.posts()).toEqual([]);
    await h.jarvis.stop();
  });

  test("it asks by itself when a task needs approval, and a no refuses nothing", async () => {
    const h = harness(() => ({ say: "", action: "none" }), { "GET /tasks/t1": { status: 200, data: waiting } }, { approve: true, languages: ["en"] });
    expect(await h.jarvis.offerApproval({ taskId: "t1" })).toBe(false); // not running: nobody would hear
    await h.jarvis.apply();
    await until(() => h.jarvis.state === "listening");
    expect(await h.jarvis.offerApproval({ taskId: "t1" })).toBe(true);
    expect(h.spoken()[0]).toContain("Shall I allow it?");
    expect(await h.jarvis.offerApproval({ taskId: "t1" })).toBe(false); // one question at a time
    h.say("no");
    await until(() => h.spoken().length === 2);
    expect(h.posts()).toEqual([]);
    expect(h.jarvis.status().recent[0]).toMatchObject({ heard: "", action: "approve" });
    await h.jarvis.stop();
  });

  test("it reads an agent's question out and listens, and says nothing about one that is a permission", async () => {
    const tool = { id: "q7", from: "Fix the cart test", question: "May it use the browser?", options: ["Allow once", "Deny"], freeText: false, at: 1, kind: "permission" };
    const h = harness(() => ({ say: "", action: "none" }), { "/tools/view": { status: 200, data: { asks: [ask, tool] } } }, { languages: ["en"] });
    await h.jarvis.apply();
    await until(() => h.jarvis.state === "listening");
    expect(await h.jarvis.putQuestion("q7")).toBe(false);
    expect(await h.jarvis.putQuestion("gone")).toBe(false);
    expect(await h.jarvis.putQuestion("q1")).toBe(true);
    expect(h.sent.filter((m) => m.cmd === "speak").at(-1)).toMatchObject({ text: "A question from claude: Which database? The choices are: Postgres; SQLite.", listen: 12 });
    expect(h.jarvis.status().pending).toBeNull();
    await h.jarvis.stop();
  });

  test("what it is asked to show is in the status, and a task started by voice is its own", async () => {
    let action: BrainReply = { say: "Opening the map.", action: "show", target: "map" };
    const h = harness(() => action, { "POST /tasks": { status: 200, data: { id: "new1" } } }, { confirm_tasks: false });
    await h.jarvis.apply();
    await until(() => h.jarvis.state === "listening");
    expect(h.jarvis.status().show).toBeNull();
    h.say("show me the map");
    await until(() => h.spoken().length === 1);
    expect(h.spoken()).toEqual(["Opening the map."]);
    expect(h.jarvis.status().show).toMatchObject({ target: "map" });
    action = { say: "On it.", action: "delegate", project: "storefront", prompt: "Run the tests" };
    h.say("run the tests in storefront");
    await until(() => h.spoken().length === 2);
    expect(h.jarvis.started("new1")).toBe(true);
    expect(h.jarvis.started("other")).toBe(false);
    await h.jarvis.stop();
  });
});

describe("how work ended", () => {
  const day = new Date(2026, 0, 5, 15, 0).getTime();
  const night = new Date(2026, 0, 5, 23, 30).getTime();
  function speaker(settings: Partial<config.VoiceConfig> = {}) {
    const world = { now: day, recent: false, said: [] as string[], offered: [] as string[], put: [] as string[], asks: true };
    const reminders = new Reminders(join(mkdtempSync(join(tmpdir(), "jarvis-autonomy-")), "r.json"), () => world.now);
    const spokesman = new Spokesman({
      config: () => ({ ...config.loadConfig().voice!, enabled: true, announce: false, quiet_from: "23:00", quiet_to: "07:00", ...settings }), reminders: () => reminders, busy: () => undefined,
      speak: async (text) => void world.said.push(text), show: () => {}, lang: () => "en", now: () => world.now, recent: () => world.recent,
      offer: async (what) => (world.offered.push(what.askId ? `ask:${what.askId}` : what.taskId!), world.asks),
      question: async (askId) => (world.put.push(askId), world.asks),
    });
    return { world, spokesman };
  }

  test("work started by voice is told with news off; other work is not", async () => {
    const { world, spokesman } = speaker();
    spokesman.tell({ kind: "done", title: "Export" });
    spokesman.tell({ kind: "done", title: "Run the tests", own: true });
    await Bun.sleep(5);
    await spokesman.tick();
    expect(world.said).toEqual(["Finished: Run the tests."]);
  });

  test("in the quiet hours only to someone who spoke a short while ago", async () => {
    const { world, spokesman } = speaker({ announce: true });
    world.now = night;
    spokesman.tell({ kind: "done", title: "Run the tests", own: true });
    await Bun.sleep(5);
    await spokesman.tick();
    expect(world.said).toEqual([]);
    world.recent = true;
    spokesman.tell({ kind: "done", title: "Export" });
    spokesman.tell({ kind: "done", title: "Run the tests", own: true });
    await Bun.sleep(5);
    await spokesman.tick();
    expect(world.said).toEqual(["Finished: Run the tests."]);
  });

  test("one question is read out whole and listened to; several are counted", async () => {
    const { world, spokesman } = speaker({ announce: true });
    spokesman.tell({ kind: "question", title: "Which database?", askId: "q1" });
    await Bun.sleep(5);
    await spokesman.tick();
    expect(world.put).toEqual(["q1"]);
    expect(world.said).toEqual([]);
    world.asks = false; // Jarvis could not put it: it is told as news
    spokesman.tell({ kind: "question", title: "Which database?", askId: "q1" });
    await Bun.sleep(5);
    await spokesman.tick();
    expect(world.said).toEqual(["An agent asks: Which database?"]);
    expect(newsText([{ kind: "question", title: "A?" }, { kind: "question", title: "B?" }], "en")).toBe("2 questions from agents wait for your answer.");
  });

  test("a request to use a tool is offered by its own id", async () => {
    const { world, spokesman } = speaker({ announce: true, approve: true });
    spokesman.tell({ kind: "approval", title: "Fix the cart test", taskId: "t1", askId: "q7" });
    await Bun.sleep(5);
    await spokesman.tick();
    expect(world.offered).toEqual(["ask:q7"]);
  });

  test("an agent's written answer becomes something to say", () => {
    const answer = "## Result\n\nTomorrow in **Sofia**: `-2` to 4 degrees, light snow.\n\n- Source: [the forecast](https://example.com/sofia)\n- See https://example.com/more\n\n| day | low |\n| --- | --- |\n| Fri | -2 |\n\n```ts\nconsole.log(1)\n```\nDress warmly";
    expect(speakable(answer)).toBe("Result. Tomorrow in Sofia: -2 to 4 degrees, light snow. Source: the forecast. See. Dress warmly.");
    const long = speakable(`${"A sentence that says something. ".repeat(30)}`, 100);
    expect(long.length).toBeLessThanOrEqual(100);
    expect(long.endsWith("something.")).toBe(true);
    expect(speakable("```\nonly code\n```")).toBe("");
    expect(speakable(undefined)).toBe("");
  });

  test("the one task asked for by voice comes back with its answer", () => {
    // The agent's words are said as its own, not as hers.
    expect(newsText([{ kind: "done", title: "Weather in Sofia", own: true, agent: "Claude", detail: "Light snow, minus two to four degrees." }], "en")).toBe("Finished: Weather in Sofia. Claude says: Light snow, minus two to four degrees.");
    expect(newsText([{ kind: "done", title: "Времето", own: true, detail: "Сняг." }], "bg")).toBe("Готово: Времето. Агентът казва: Сняг.");
    // Other work, and several at once, are named or counted as before.
    expect(newsText([{ kind: "done", title: "Export", detail: "x" }], "en")).toBe("Finished: Export.");
    expect(newsText([{ kind: "done", title: "A", own: true, detail: "x" }, { kind: "done", title: "B", own: true, detail: "y" }], "en")).toBe("2 tasks finished.");
  });

  test("one request is asked about when Jarvis may answer such, and only told otherwise", async () => {
    const asking = speaker({ announce: true, approve: true });
    asking.spokesman.tell({ kind: "done", title: "Export" });
    asking.spokesman.tell({ kind: "approval", title: "Deploy", taskId: "t1" });
    await Bun.sleep(5);
    await asking.spokesman.tick();
    expect(asking.world.offered).toEqual(["t1"]);
    expect(asking.world.said).toEqual(["Finished: Export."]);
    // It could not ask (the request allows no single yes): the news is told as before.
    asking.world.asks = false;
    asking.spokesman.tell({ kind: "approval", title: "Deploy", taskId: "t1" });
    await Bun.sleep(5);
    await asking.spokesman.tick();
    expect(asking.world.said.length).toBe(2);
    expect(asking.world.said[1]).toContain("Deploy");
    const telling = speaker({ announce: true });
    telling.spokesman.tell({ kind: "approval", title: "Deploy", taskId: "t1" });
    await Bun.sleep(5);
    await telling.spokesman.tick();
    expect(telling.world.offered).toEqual([]);
    expect(telling.world.said.length).toBe(1);
  });
});
