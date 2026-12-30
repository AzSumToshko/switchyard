// The assistant asked from a paired phone (src/phone-voice.ts): silent, held to what a phone may
// do whatever her brain decides, and never answering a question that was put to someone at the
// computer. The real Jarvis runs here with a made-up brain and API; no speech service, no sound.
import "./home";
import { describe, expect, test } from "bun:test";
import { ensureHome, loadConfig } from "../src/config";
import { Jarvis, type BrainReply } from "../src/jarvis";
import { FOR_PHONE_HEADER, PhoneVoice, PhoneVoiceGone } from "../src/phone-voice";

ensureHome();
const KNOWN = "C:\\work\\shop";
function setup(over: { brain?: (prompt: string) => Partial<BrainReply> | Promise<Partial<BrainReply>>; voice?: object } = {}) {
  const calls: string[] = [];
  const headers: Record<string, string>[] = [];
  const notes: string[] = [];
  const prompts: string[] = [];
  const spoken: string[] = [];
  const voice = { ...loadConfig().voice!, enabled: true, memory: true, reminders: true, approve: true, ...over.voice };
  const state = { tasks: [{ id: "t1", title: "Export", status: "running", agent: "claude", cwd: KNOWN, createdAt: 1 }], agents: [], live: [] };
  const jarvis: Jarvis = new Jarvis({
    config: () => (phone.active ? { ...voice, memory: false, reminders: false } : voice),
    call: async (method, path, body) => {
      const refused = phone.refuses(method, path, body);
      if (refused) return { status: 403, data: { error: refused } };
      await Bun.sleep(1);
      if (method === "POST") {
        calls.push(path);
        headers.push(phone.callHeaders());
      }
      if (path === "/projects") return { status: 200, data: [{ name: "Shop", path: KNOWN }, { name: "Private", path: "C:\\private" }] };
      return { status: 200, data: path === "/state" ? state : path === "/tasks/t1" ? state.tasks[0] : { id: "t9" } };
    },
    ask: async (prompt) => {
      prompts.push(prompt);
      const reply = await (over.brain ?? (() => ({ say: "Two tasks.", action: "none" as const })))(prompt);
      return { say: "", action: "none", ...reply } as BrainReply;
    },
    notify: (_title, body) => void (phone.active || notes.push(body)),
    origin: () => phone.origin,
  });
  // Anything sent to be said aloud would show here.
  (jarvis as any).supervisor = { running: true, restarts: 0, send: (command: any) => { spoken.push(command.cmd); return true; } };
  const phone: PhoneVoice = new PhoneVoice({ jarvis: () => jarvis, mayWorkIn: (cwd) => cwd === KNOWN, answers: () => undefined });
  const tell = async (text: string) => { await phone.command(text).settled; return phone.view().exchanges.at(-1)!; };
  return { jarvis, phone, tell, calls, headers, notes, prompts, spoken, voice };
}

describe("the assistant from a phone", () => {
  test("a phone's command has its own conversation: what was said at the computer or on another phone is not in it", async () => {
    const { phone, jarvis, prompts } = setup();
    await jarvis.command("the launch code is under the keyboard", "en", true);
    await phone.command("what did I just say?", undefined, "phone-a").settled;
    expect(prompts.at(-1)).not.toContain("launch code");
    await phone.command("and before that?", undefined, "phone-a").settled;
    expect(prompts.at(-1)).toContain("what did I just say?");
    await phone.command("hello", undefined, "phone-b").settled;
    expect(prompts.at(-1)).not.toContain("what did I just say?");
    await jarvis.command("and at the computer?", "en", true);
    expect(prompts.at(-1)).toContain("launch code");
    expect(phone.origin).toBe("computer");
  });

  test("answers in writing: nothing is said, and nothing pops up on the computer", async () => {
    const { phone, tell, spoken, notes, jarvis } = setup();
    expect(await tell("how is it going?")).toMatchObject({ text: "how is it going?", state: "answered", reply: "Two tasks." });
    expect(phone.view()).toMatchObject({ enabled: true, busy: false, pending: null });
    expect([spoken.includes("speak"), notes]).toEqual([false, []]);
    // The same command typed at the computer is told there, so the difference is the phone.
    await jarvis.command("how is it going?", "en", true);
    expect(notes).toEqual(["Two tasks."]);
  });

  test("stopping needs a yes, which the phone gives with a button or by typing it", async () => {
    const { phone, tell, calls } = setup({ brain: () => ({ say: "Stop the export?", action: "stop_task", task_id: "t1" }) });
    expect(await tell("stop the export")).toMatchObject({ state: "asked", reply: 'Shall I stop the task "Export" (Claude)?' });
    expect(phone.view().pending).toMatchObject({ question: 'Shall I stop the task "Export" (Claude)?', action: "stop_task" });
    expect(calls).toEqual([]);
    await phone.confirm(false);
    expect([calls, phone.view().pending]).toEqual([[], null]);
    await tell("stop the export");
    expect(await tell("yes")).toMatchObject({ text: "yes", state: "answered" });
    expect(calls).toEqual(["/tasks/t1/cancel"]);
    await expect(phone.confirm(true)).rejects.toBeInstanceOf(PhoneVoiceGone);
  });

  test("each phone sees its own exchanges, and only the phone that raised a question answers it", async () => {
    const { phone, calls } = setup({ brain: () => ({ say: "Stop the export?", action: "stop_task", task_id: "t1" }) });
    await phone.command("stop the export", undefined, "phone-a").settled;
    expect(phone.view("phone-a").exchanges.map((one) => one.text)).toEqual(["stop the export"]);
    expect(phone.view("phone-a").pending).toMatchObject({ question: 'Shall I stop the task "Export" (Claude)?' });
    // Another paired phone sees none of it, and its yes reaches nothing.
    expect(phone.view("phone-b")).toMatchObject({ exchanges: [], pending: null });
    await expect(phone.confirm(true, undefined, "phone-b")).rejects.toBeInstanceOf(PhoneVoiceGone);
    await phone.command("yes", undefined, "phone-b").settled;
    expect(phone.view("phone-b").exchanges).toMatchObject([{ text: "yes", state: "refused" }]);
    expect(() => phone.command("stop everything", undefined, "phone-b")).toThrow(/waiting for an answer/);
    expect(calls).toEqual([]);
    await phone.confirm(true, undefined, "phone-a");
    expect(calls).toEqual(["/tasks/t1/cancel"]);
    expect(JSON.stringify(phone.view("phone-a"))).not.toContain("phone-a");
  });

  test("a phone's question is not answered at the computer, by the button or by voice (0.22 audit)", async () => {
    const { phone, jarvis, calls } = setup({ brain: () => ({ say: "Stop the export?", action: "stop_task", task_id: "t1" }) });
    await phone.command("stop the export", undefined, "phone-a").settled;
    expect(jarvis.pending?.origin).toBe("phone:phone-a");
    // The computer's window is not offered its yes.
    expect(phone.forDesktop(jarvis.status()).pending).toBeNull();
    await expect(jarvis.confirm(true)).rejects.toThrow(/asked on a phone/);
    await phone.confirm(true, undefined, "phone-a");
    expect(calls).toEqual(["/tasks/t1/cancel"]);
    // Said at the computer, a yes is no answer to it: it is a command of the computer's own, and
    // nothing the phone asked for is carried out (here the made-up brain asks a question of its own).
    await phone.command("stop the export", undefined, "phone-a").settled;
    await jarvis.command("yes", "en", true);
    expect(calls).toEqual(["/tasks/t1/cancel"]);
    expect(jarvis.pending?.origin).toBe("computer");
    expect(phone.view("phone-a").pending).toBeNull();
  });

  test("a yes on the phone is checked against the phone's folders again when it is carried out (0.22 audit)", async () => {
    let allowed = true;
    const { phone, calls } = setup({ brain: () => ({ say: "Start it?", action: "delegate", project: "Shop", prompt: "Fix it" }) });
    (phone as any).deps.mayWorkIn = (cwd: string) => allowed && cwd === KNOWN;
    await phone.command("fix the thing", undefined, "phone-a").settled;
    expect(phone.view("phone-a").pending).not.toBeNull();
    // The phone lost the folder between the question and its yes.
    allowed = false;
    await phone.confirm(true, undefined, "phone-a");
    expect(calls).toEqual([]);
    expect(phone.view("phone-a").exchanges.at(-1)!.reply).toContain("only in the projects the phone may use");
  });

  test("work starts only where a phone may start it, whatever the brain chose", async () => {
    let project = "Private";
    const { tell, calls } = setup({ voice: { confirm_tasks: false }, brain: () => ({ say: "On it.", action: "delegate", project, prompt: "Fix it" }) });
    expect(await tell("fix the thing")).toMatchObject({ state: "failed", reply: expect.stringContaining("only in the projects the phone may use") });
    expect(calls).toEqual([]);
    project = "Shop";
    expect(await tell("fix the thing")).toMatchObject({ state: "answered" });
    expect(calls).toEqual(["/tasks"]);
  });

  test("the microphone, reminders and what she remembers stay with the computer", async () => {
    const { tell, jarvis, calls, prompts } = setup({ brain: (prompt) => (/quiet now/.test(prompt) ? { say: "Muted.", action: "mute" } : { say: "Set.", action: "remind", message: "call", at: "2099-01-01T10:00" } as any) });
    jarvis.memory.add("The demo is on Friday");
    for (const text of ["mute", "remind me in 10 minutes to call Ivan", "remember that the demo is on Monday", "what do you remember"]) expect((await tell(text)).state).toBe("refused");
    expect(prompts).toEqual([]);
    // What only the brain understands is caught where it would be carried out.
    expect((await tell("be quiet now, would you")).state).toBe("refused");
    expect(jarvis.muted).toBe(false);
    expect((await tell("nudge me about the demo in the evening")).state).not.toBe("answered");
    expect(calls).toEqual([]);
    expect(jarvis.reminders.list()).toEqual([]);
    expect(prompts.join()).not.toContain("The demo is on Friday");
    expect(jarvis.memory.list().map((fact) => fact.text)).toEqual(["The demo is on Friday"]);
  });

  test("a question put to someone at the computer cannot be answered, or replaced, from a phone", async () => {
    const { phone, jarvis, calls, tell } = setup({ brain: () => ({ say: "Stop the export?", action: "stop_task", task_id: "t1" }) });
    const typed = jarvis.command("stop the export", "en", true);
    await Bun.sleep(0);
    // Still in hand at the computer, then waiting there for its yes.
    expect(() => phone.command("how is it going")).toThrow(/waiting for an answer at the computer/);
    expect((await tell("yes")).state).toBe("refused");
    await typed;
    expect(jarvis.pending).toBeDefined();
    expect(phone.view().pending).toBeNull();
    expect((await tell("yes")).state).toBe("refused");
    await expect(phone.confirm(true)).rejects.toBeInstanceOf(PhoneVoiceGone);
    expect(() => phone.command("stop everything")).toThrow(/waiting for an answer at the computer/);
    expect([calls, jarvis.pending !== undefined]).toEqual([[], true]);
  });

  test("her calls for a phone are marked, so going on with a task does not take back a program's restrained turn (round 10)", async () => {
    const { phone, jarvis, tell, calls, headers } = setup({ voice: { confirm_tasks: false }, brain: () => ({ say: "Done.", action: "message_task", task_id: "t1", message: "continue" }) });
    await tell("tell the export to continue");
    expect(calls).toEqual(["/tasks/t1/message"]);
    expect(headers).toEqual([{ [FOR_PHONE_HEADER]: "1" }]);
    // The same at the computer carries nothing: it is the user's, in the app.
    await jarvis.command("tell the export to continue", "en", true);
    expect(calls).toEqual(["/tasks/t1/message", "/tasks/t1/message"]);
    expect(headers.at(-1)).toEqual({});
    expect(phone.callHeaders()).toEqual({});
  });

  test("the rules end with the phone's command: the computer's own is not held to them", async () => {
    const { phone, jarvis, tell, calls } = setup({ voice: { confirm_tasks: false }, brain: () => ({ say: "On it.", action: "delegate", project: "Private", prompt: "Fix it" }) });
    await tell("fix the private thing");
    expect(calls).toEqual([]);
    // Queued right behind a phone's command, and still its own.
    const first = phone.command("fix the private thing");
    const own = jarvis.command("fix the private thing", "en", true);
    await Promise.all([first.settled, own]);
    expect(calls).toEqual(["/tasks"]);
    expect(phone.active).toBe(false);
  });

  test("what she shows opens on the phone, not on the computer; a page only the computer has is said to be there", async () => {
    let target = "task:t1";
    const { phone, jarvis, tell } = setup({ brain: () => ({ say: "Here.", action: "show", target }) });
    expect(await tell("show me the export")).toMatchObject({ state: "answered", show: "task:t1" });
    expect(jarvis.status().show?.target).toBe("task:t1");
    expect(phone.forDesktop(jarvis.status()).show).toBeNull();
    await Bun.sleep(3);
    target = "settings";
    expect(await tell("open the settings")).toMatchObject({ state: "refused", reply: "That page is only on the computer." });
    expect(phone.forDesktop(jarvis.status()).show).toBeNull();
    await Bun.sleep(3);
    await jarvis.command("open the settings", "en", true);
    expect(phone.forDesktop(jarvis.status()).show?.target).toBe("settings");
  });

  test("opening things, the sound and the display stay at the computer; what she would show there comes with the answer", async () => {
    for (const reply of [{ action: "open", target: "youtube.com" }, { action: "media", target: "next" }, { action: "hide" }, { action: "show", target: "display" }] as const) {
      const { tell, calls, jarvis } = setup({ brain: () => reply });
      const said = await tell("something for the computer");
      expect([reply.action, said.state, calls]).toEqual([reply.action, "failed", []]);
      expect(said.reply).toContain("happens at the computer");
      expect(jarvis.display.glance().open).toBe(false);
    }
    const card = { title: "Moussaka", facts: [], text: "- potatoes", sources: [] };
    const { tell, jarvis } = setup({ brain: () => ({ say: "Here is one.", action: "none", card }) });
    expect(await tell("a moussaka recipe")).toMatchObject({ state: "answered", reply: "Here is one.", card });
    expect(jarvis.display.view()).toMatchObject({ open: false, cards: [] });
  });

  test("turned off she takes nothing, one command at a time, and a brain that fails is said plainly", async () => {
    const off = setup({ voice: { enabled: false } });
    expect(off.phone.view().enabled).toBe(false);
    expect(() => off.phone.command("hello there")).toThrow(/turned off/);
    let release = () => {};
    const slow = setup({ brain: () => new Promise((done) => { release = () => done({ say: "Done waiting.", action: "none" }); }) });
    const first = slow.phone.command("take your time");
    expect(first.busy).toBe(true);
    expect(() => slow.phone.command("another")).toThrow(/still on the last one/);
    await Bun.sleep(20);
    release();
    await first.settled;
    expect(slow.phone.view().exchanges.at(-1)).toMatchObject({ state: "answered", reply: "Done waiting." });
    const broken = setup({ brain: () => { throw new Error("no answer in time"); } });
    expect((await broken.tell("how is it going?")).reply).toContain("no answer in time");
  });
});
