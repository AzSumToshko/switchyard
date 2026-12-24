// Reminders and spoken news: understanding when, saying it at the right time and only once, and
// keeping quiet when it should.
import "./home";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as config from "../src/config";
import { Jarvis } from "../src/jarvis";
import { Reminders, Spokesman, newsText, quietNow, reminderIn, spokenTime } from "../src/jarvis-reminders";

const afternoon = new Date(2026, 11, 23, 15, 0).getTime(); // a Wednesday
const evening = new Date(2026, 11, 23, 22, 0).getTime();
const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();

describe("when", () => {
  test("in both languages, and the next such hour when only an hour is said", () => {
    const cases: [string, number, number, string][] = [
      ["Remind me at 7 to call Ivan.", afternoon, at(23, 19), "call Ivan"],
      ["Remind me at 7 to call Ivan.", evening, at(24, 7), "call Ivan"],
      ["remind me to call Ivan at 7:30 am", afternoon, at(24, 7, 30), "call Ivan"],
      ["Catalina, remind me tomorrow at 9 to send the invoice", afternoon, at(24, 9), "send the invoice"],
      ["remind me at 9 tomorrow evening about the backup", afternoon, at(24, 21), "the backup"],
      ["Remind me in 10 minutes to check the build", afternoon, afternoon + 600_000, "check the build"],
      ["remind me in half an hour that dinner is ready", afternoon, afternoon + 1_800_000, "dinner is ready"],
      ["Напомни ми в 7 да се обадя на Иван.", afternoon, at(23, 19), "се обадя на Иван"],
      ["Напомни ми в седем часа да купя хляб", evening, at(24, 7), "купя хляб"],
      ["напомни ми след десет минути да проверя билда", afternoon, afternoon + 600_000, "проверя билда"],
      ["напомни ми след половин час за срещата", afternoon, afternoon + 1_800_000, "срещата"],
      ["Напомни ми утре в 9:15 да пратя фактурата", afternoon, at(24, 9, 15), "пратя фактурата"],
      ["Напомни ми довечера в 8 за мача", afternoon, at(23, 20), "мача"],
      ["Напомни ми в 18:45 да тръгвам", afternoon, at(23, 18, 45), "тръгвам"],
    ];
    for (const [text, now, when, what] of cases) expect([text, reminderIn(text, now)]).toEqual([text, { at: when, text: what }]);
  });

  test("what it is not sure of is left to the brain", () => {
    for (const text of ["remind me to call Ivan", "remind me at 7", "remind me on Monday at 7 to call Ivan", "напомни ми в петък в 10 за срещата", "remind me at 25 to sleep", "remind me today at 9 to eat", "what is running?", "tell Claude to remind me at 7 about it"]) expect([text, reminderIn(text, evening)]).toEqual([text, undefined]);
  });

  test("the time is repeated so that a wrong one is heard", () => {
    expect(spokenTime(at(23, 19), afternoon, "en")).toBe("at 19:00");
    expect(spokenTime(at(24, 7, 5), afternoon, "en")).toBe("tomorrow at 7:05");
    expect(spokenTime(at(24, 9), afternoon, "bg")).toBe("утре в 9:00");
    expect(spokenTime(at(26, 9), afternoon, "en")).toContain("Saturday");
  });

  test("quiet hours may go past midnight", () => {
    const time = (hour: number) => new Date(2026, 0, 1, hour, 0);
    expect([21, 22, 3, 7, 8].map((hour) => quietNow("22:00", "08:00", time(hour)))).toEqual([false, true, true, true, false]);
    expect([12, 13, 15].map((hour) => quietNow("13:00", "15:00", time(hour)))).toEqual([false, true, false]);
    expect(quietNow("", "", time(3))).toBe(false);
  });
});

function speaker(settings: Partial<config.VoiceConfig> = {}) {
  const world = { now: afternoon, busy: undefined as string | undefined, said: [] as string[], shown: [] as string[] };
  const reminders = new Reminders(join(mkdtempSync(join(tmpdir(), "jarvis-reminders-")), "r.json"), () => world.now);
  const spokesman = new Spokesman({
    config: () => ({ ...config.loadConfig().voice!, enabled: true, reminders: true, announce: true, ...settings }), reminders: () => reminders, busy: () => world.busy,
    speak: async (text) => void world.said.push(text), show: (title, body) => void world.shown.push(`${title}: ${body}`), lang: () => "en", now: () => world.now,
  });
  return { world, reminders, spokesman };
}

describe("saying it", () => {
  test("a reminder is said once, at its time, after the user is done talking", async () => {
    const { world, reminders, spokesman } = speaker();
    reminders.add("call Ivan", afternoon + 60_000, "en");
    await spokesman.tick();
    expect(world.said).toEqual([]);
    world.now += 61_000;
    world.busy = "Catalina is listening to the user";
    await spokesman.tick();
    expect([world.said, world.shown]).toEqual([[], []]);
    world.busy = undefined;
    await spokesman.tick();
    await spokesman.tick();
    expect([world.said, world.shown]).toEqual([["Reminder: call Ivan."], ["Reminder: call Ivan"]]);
    expect(reminders.list()).toEqual([]);
  });

  test("one missed by more than ten minutes is shown and not read out; with voice off it is shown", async () => {
    const { world, reminders, spokesman } = speaker();
    reminders.add("call Ivan", afternoon + 60_000, "en");
    world.now += 12 * 60_000;
    await spokesman.tick();
    expect([world.said, world.shown]).toEqual([[], ["Missed reminder: call Ivan (at 15:01)"]]);
    reminders.add("купи хляб", world.now + 1000, "bg");
    world.now += 2000;
    world.busy = "Catalina is not running";
    await spokesman.tick();
    expect([world.said, world.shown.at(-1)]).toEqual([[], "Напомняне: купи хляб"]);
  });

  test("turned off, nothing is said and nothing is lost", async () => {
    const { world, reminders, spokesman } = speaker({ reminders: false, announce: false });
    reminders.add("call Ivan", afternoon + 1000, "en");
    world.now += 2000;
    spokesman.tell({ kind: "done", title: "Export" });
    await spokesman.tick();
    expect([world.said, world.shown, reminders.list().length]).toEqual([[], [], 1]);
  });

  test("news waits its turn, is counted when there is much of it, and goes stale", async () => {
    const { world, spokesman } = speaker();
    let waiting = true;
    world.busy = "Catalina is speaking";
    spokesman.tell({ kind: "done", title: "Export" });
    spokesman.tell({ kind: "done", title: "Import" });
    spokesman.tell({ kind: "approval", title: "Deploy", still: () => waiting });
    waiting = false; // approved on the screen meanwhile
    await Bun.sleep(1);
    world.busy = undefined;
    await spokesman.tick();
    expect(world.said).toEqual(["2 tasks finished."]);
    world.busy = "Catalina is speaking";
    spokesman.tell({ kind: "failed", title: "Old" });
    await Bun.sleep(1);
    world.now += 3 * 60_000;
    world.busy = undefined;
    await spokesman.tick();
    expect(world.said.length).toBe(1);
  });

  test("nothing is announced in the quiet hours, but a reminder keeps its time", async () => {
    const { world, reminders, spokesman } = speaker();
    world.now = at(23, 23);
    spokesman.tell({ kind: "done", title: "Export" });
    reminders.add("sleep", world.now + 1000, "en");
    world.now += 2000;
    await spokesman.tick();
    expect(world.said).toEqual(["Reminder: sleep."]);
  });

  test("news in words", () => {
    expect(newsText([{ kind: "done", title: "A" }, { kind: "approval", title: "B" }], "en")).toBe("Needs your approval: B. Finished: A.");
    expect(newsText([{ kind: "failed", title: "A" }, { kind: "failed", title: "B" }], "bg")).toBe("2 задачи не успяха.");
  });
});

describe("Jarvis and reminders", () => {
  const make = (reminders: boolean, reply: any = { say: "", action: "none" }) => {
    const prompts: string[] = [];
    const posted: any[] = [];
    const jarvis = new Jarvis({
      config: () => ({ ...config.loadConfig().voice!, enabled: true, reminders }), ask: async (prompt) => { prompts.push(prompt); return reply; },
      call: async (method, path, body) => { if (method === "POST") posted.push([path, body]); return { status: 200, data: path === "/voice/reminders" ? { say: "I'll remind you tomorrow at 10:00: the meeting." } : {} }; },
    });
    return { jarvis, prompts, posted, say: async (text: string) => { await jarvis.command(text); return jarvis.reply?.text; } };
  };

  test("a plain one is set at once; off, it says where to turn them on", async () => {
    const on = make(true);
    expect(await on.say("Remind me in 10 minutes to check the build")).toMatch(/^I'll remind you (tomorrow )?at \d+:\d\d: check the build\.$/);
    expect(on.jarvis.reminders.list().map((one) => one.text)).toEqual(["check the build"]);
    expect(on.prompts).toEqual([]);
    for (const one of [...on.jarvis.reminders.list()]) on.jarvis.reminders.cancel(one.id);
    const off = make(false);
    expect(await off.say("Напомни ми след 10 минути да проверя билда")).toContain("изключени");
    expect(off.jarvis.reminders.list()).toEqual([]);
  });

  test("a harder one is worked out by the brain, and Jarvis says the time that was set", async () => {
    const h = make(true, { say: "Sure, Friday it is!", action: "remind", message: "the meeting", at: "2026-12-25T10:00" });
    expect(await h.say("remind me on Friday at ten about the meeting")).toBe("I'll remind you tomorrow at 10:00: the meeting.");
    expect(h.posted).toEqual([["/voice/reminders", { text: "the meeting", at: "2026-12-25T10:00", lang: "en" }]]);
    expect(h.prompts[0]).toMatch(/^It is \w+day, \d{4}-\d\d-\d\d\.\n/);
  });
});
