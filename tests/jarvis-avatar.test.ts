// From what the daemon reports about the assistant to what her picture shows, and the daemon's side of
// it: signals, and a reader that waits for the next change.
import "./home";
import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config";
import { Jarvis, parseEvent, type BrainReply, type ServiceHandle } from "../src/jarvis";
import { Signals, type JarvisSignals } from "../src/jarvis-signals";
import { ACTING_MS, AVATAR_STATES, avatarOf, DONE_MS, ERROR_MS, LISTENING_MS, speechLevel, WOKEN_MS } from "../ui/src/components/jarvis-avatar/state";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ACCENT, CORE, FRAMES, LOOKS, STATE_COLOURS, type Look } from "../ui/src/components/jarvis-avatar/look";
import { answersOf, deedOf, heardNow, refusedNote, secondsLeft, SENT_MS, TALK_MS, talkOf, unanswered } from "../ui/src/components/jarvis-avatar/words";
import { presenceOf, REST_MS } from "../ui/src/windows/jarvis/presence";
import type { VoicesAnswer } from "../ui/src/lib/voice-panel";
import type { VoiceStatus } from "../ui/src/lib/voice-status";
import { DEMO_JARVIS, DEMO_JARVIS_MORE, demoJarvis, demoVoicePost } from "../dev/demo";
import { demoVoiceLists } from "../dev/demo-voice";

const T = 1_000_000;
const signals = (over: Partial<JarvisSignals> = {}): JarvisSignals => ({ now: T, changedAt: T, wokeAt: null, speech: null, deed: null, failedAt: null, ...over });
const status = (state: string, over: Partial<VoiceStatus> = {}, more: Partial<JarvisSignals> = {}): VoiceStatus => ({ state, enabled: true, mode: "wake", signals: signals(more), ...over });
const shown = (of: VoiceStatus | null, at = T) => avatarOf(of, at).state;

describe("what the picture shows", () => {
  test("a service that is not there is offline, and says why", () => {
    expect(avatarOf(null, T)).toMatchObject({ state: "offline", words: "Not connected" });
    expect(avatarOf(status("off"), T).words).toBe("Off");
    expect(avatarOf(status("not_installed"), T)).toMatchObject({ state: "offline", words: "Not installed" });
    expect(shown(status("installing"))).toBe("starting");
    expect(shown(status("starting"))).toBe("starting");
  });

  test("the name, then listening, then back to sleep if no word ever comes", () => {
    const heard = status("heard", { mode: "command" }, { wokeAt: T });
    expect(avatarOf(heard, T + 10)).toMatchObject({ state: "woken", until: T + WOKEN_MS });
    expect(shown(heard, T + WOKEN_MS)).toBe("listening");
    expect(shown(heard, T + LISTENING_MS)).toBe("sleeping");
    expect(shown(status("listening"))).toBe("sleeping");
  });

  test("the follow-up window, hold to talk and an agent's question", () => {
    expect(avatarOf(status("heard", { mode: "followup" }), T)).toMatchObject({ state: "listening", words: "Go on, no need for the name" });
    // Held for as long as the user likes.
    expect(shown(status("heard", { mode: "ptt" }), T + 10 * LISTENING_MS)).toBe("listening");
    expect(shown(status("heard", { mode: "answer" }))).toBe("confirm");
    expect(shown(status("heard", { mode: "enrol" }), T + 10 * LISTENING_MS)).toBe("listening");
  });

  test("thinking and speaking; muted when neither", () => {
    expect(shown(status("thinking"))).toBe("thinking");
    expect(shown(status("speaking", { muted: true }))).toBe("speaking");
    expect(shown(status("muted", { muted: true }))).toBe("muted");
  });

  test("a question waits for its answer, also while it is being asked, and lapses", () => {
    const asking = status("speaking", { pending: { question: "Stop it?", expiresAt: T + 5000 } });
    expect(avatarOf(asking, T)).toMatchObject({ state: "confirm", until: T + 5000, answerBy: T + 5000 });
    expect(shown({ ...asking, state: "listening" }, T + 5000)).toBe("sleeping");
  });

  test("an action is shown for a moment, then how it ended, then nothing", () => {
    const deed = { kind: "stop_task", at: T, endedAt: null, ok: false };
    expect(avatarOf(status("listening", {}, { deed }), T + 60_000)).toMatchObject({ state: "acting", words: "Stopping the task", until: null });
    const ended = (ok: boolean) => status("speaking", {}, { deed: { ...deed, endedAt: T + 5, ok } });
    expect(avatarOf(ended(true), T + 6)).toMatchObject({ state: "acting", until: T + ACTING_MS });
    expect(shown(ended(true), T + ACTING_MS)).toBe("done");
    expect(shown(ended(false), T + ACTING_MS)).toBe("error");
    expect(shown(ended(true), T + ACTING_MS + DONE_MS)).toBe("speaking");
    // Called again meanwhile, it listens at once.
    expect(shown(status("heard", { mode: "command" }, { deed: { ...deed, endedAt: T + 5, ok: true }, wokeAt: T + 100 }), T + ACTING_MS)).toBe("listening");
  });

  test("an error passes", () => {
    const failed = status("listening", {}, { failedAt: T });
    expect(avatarOf(failed, T)).toMatchObject({ state: "error", until: T + ERROR_MS });
    expect(shown(failed, T + ERROR_MS)).toBe("sleeping");
    expect(shown(status("failed", {}, { failedAt: T }), T)).toBe("error");
    expect(shown(status("failed", {}, { failedAt: T }), T + ERROR_MS)).toBe("offline");
  });

  test("a daemon older than the page still gets a picture", () => {
    expect(shown({ state: "heard", enabled: true })).toBe("listening");
    expect(shown({ state: "speaking", enabled: true })).toBe("speaking");
  });

  test("every state has a look, and the demo can show it", () => {
    expect(Object.keys(LOOKS).sort()).toEqual([...AVATAR_STATES].sort());
    expect([...DEMO_JARVIS].sort()).toEqual([...AVATAR_STATES].sort());
    for (const state of DEMO_JARVIS) expect(shown(demoJarvis(state), Date.now()) as string).toBe(state);
    // On the screen all day, so these are cheap or free.
    expect(FRAMES.offline + FRAMES.muted).toBe(0);
    expect(FRAMES.sleeping).toBeLessThanOrEqual(20);
    // The harder cases shown beside them are the same states.
    for (const state of DEMO_JARVIS_MORE) expect(shown(demoJarvis(state), Date.now()) as string).toBe(state.split(":")[0]!);
  });
});

describe("one orb, and the state around it", () => {
  const hex = (colour: number[]) => `#${colour.map((part) => Math.round(part * 255).toString(16).padStart(2, "0")).join("")}`;
  const css = readFileSync(join(import.meta.dir, "..", "ui", "src", "styles", "jarvis-avatar.css"), "utf8");

  test("the orb has no colour of its own per state: a look only has the colour of its ring and glow", () => {
    for (const state of AVATAR_STATES) {
      expect(Object.keys(LOOKS[state])).not.toContain("core");
      expect(Object.keys(LOOKS[state])).not.toContain("accent");
      expect(hex(LOOKS[state].state)).toBe(STATE_COLOURS[state]);
    }
    // Its light is turned down only where nobody is listening, and never all the way.
    for (const state of AVATAR_STATES) expect(LOOKS[state].dim > 0).toBe(["offline", "starting", "muted"].includes(state));
    expect(Math.max(...AVATAR_STATES.map((state) => LOOKS[state].dim))).toBeLessThan(1);
  });

  test("the flat picture's colours are the 3D picture's", () => {
    expect(css).toContain(`--jarvis-core: ${hex(CORE)}; --jarvis-accent: ${hex(ACCENT)};`);
    const written = Object.fromEntries([...css.matchAll(/\.jarvis-avatar\.is-(\w+) \{ --jarvis-state: (#[0-9a-f]{6}); \}/g)].map((found) => [found[1]!, found[2]!]));
    expect(written).toEqual(STATE_COLOURS);
    // Nothing but the state's colour is set per state: the orb's own are set once.
    expect(/\.is-\w+ \{[^}]*--jarvis-(core|accent)/.test(css)).toBe(false);
  });

  test("no two states are told apart by colour alone", () => {
    const shape = (look: Look) => JSON.stringify({ ...look, state: null });
    const shapes = AVATAR_STATES.map((state) => shape(LOOKS[state]));
    expect(new Set(shapes).size).toBe(AVATAR_STATES.length);
  });
});

describe("the words beside the picture", () => {
  test("the two answers say what they do, and an unknown question gets a plain yes and no", () => {
    expect(answersOf("stop_task")).toEqual({ yes: "Stop the task", no: "Keep it running" });
    expect(answersOf("approve")).toEqual({ yes: "Allow", no: "Not now" });
    expect(answersOf("deny")).toEqual({ yes: "Refuse", no: "Not now" });
    expect(answersOf("answer")).toEqual({ yes: "Send the answer", no: "Cancel" });
    expect(answersOf("resume")).toEqual({ yes: "Let it go on", no: "Cancel" });
    for (const action of ["delegate", "message_task", "stop_task", "stop_live", "stop_all", "sleep", "approve", "deny", "answer", "resume"]) expect(answersOf(action).yes).not.toBe("Yes");
    for (const action of ["something_new", "", null, undefined]) expect(answersOf(action)).toEqual({ yes: "Yes", no: "No" });
  });

  test("a yes that was not taken points at the button", () => {
    expect(refusedNote(null, "Stop the task")).toBeNull();
    expect(refusedNote(undefined, "Yes")).toBeNull();
    for (const why of ["short", "no", "unknown", "something_new"]) expect(refusedNote(why, "Stop the task")).toEndWith("Press “Stop the task” here.");
    expect(new Set(["short", "no", "unknown"].map((why) => refusedNote(why, "Yes"))).size).toBe(3);
  });

  test("what she did is a small word, and asking is not doing", () => {
    expect(deedOf("none", "Three tasks are running.")).toBeNull();
    expect(deedOf(null, "Hello.")).toBeNull();
    expect(deedOf("stop_task", "Shall I stop it?")).toBe("asked first");
    expect(deedOf("stop_task", "Да спра ли задачата?")).toBe("asked first");
    expect(deedOf("stop_task", "Stopped.")).toBe("stopped a task");
    expect(deedOf("delegate", "Started.")).toBe("started a task");
    expect(deedOf("something_new", "Done.")).toBeNull();
    // The daemon says what became of the action; then the reply's wording decides nothing.
    expect(deedOf("approve", "That task is not waiting for approval.", "failed")).toBeNull();
    expect(deedOf("approve", "Claude asks to: run the tests. Shall I allow it?", "asked")).toBe("asked first");
    expect(deedOf("delegate", "Shall I look at it later?", "done")).toBe("started a task");
  });

  const exchange = (ago: number, heard: string, reply: string, action: string | null = "none") => ({ at: T - ago, heard, reply, action });
  test("the conversation going on is the last two minutes; the rest is earlier", () => {
    const talk = talkOf(status("listening", { recent: [exchange(TALK_MS + 5000, "old", "Old."), exchange(40_000, "stop the export", "Shall I stop it?", "stop_task"), exchange(30_000, "yes", "Stopped.", "stop_task")] }), T);
    expect(talk.earlier.map((item) => item.heard)).toEqual(["old"]);
    expect(talk.going.map((item) => item.deed)).toEqual(["asked first", "stopped a task"]);
    expect(talk.until).toBe(T - 40_000 + TALK_MS);
    expect(talk.open).toBeNull();
    // Nothing said for a while: all of it is folded away, and nothing waits for the clock.
    const quiet = talkOf(status("listening", { recent: [exchange(TALK_MS, "old", "Old.")] }), T);
    expect(quiet).toMatchObject({ going: [], until: null });
    expect(quiet.earlier).toHaveLength(1);
    expect(talkOf(null, T)).toEqual({ earlier: [], going: [], open: null, until: null });
  });

  test("what is being heard, or is not answered yet, is the open line", () => {
    const recent = [exchange(60_000, "what is running?", "Three tasks.")];
    expect(talkOf(status("heard", { recent, partial: "stop the" }), T).open).toBe("stop the…");
    expect(talkOf(status("thinking", { recent, heard: { text: "stop the export", at: T - 1000 } }), T).open).toBe("stop the export");
    // Answered: it is in the list, and not open any more.
    expect(talkOf(status("listening", { recent, heard: { text: "what is running?", at: T - 62_000 } }), T).open).toBeNull();
  });

  test("where she spoke first, nothing was heard", () => {
    const asks = status("listening", { heard: { text: "what is running?", at: T - 50_000 }, recent: [exchange(48_000, "what is running?", "Three tasks."), exchange(2000, "", "Claude asks to run the tests. Shall I allow it?", "approve")] });
    const talk = talkOf(asks, T);
    expect(talk.going.at(-1)).toMatchObject({ heard: "", deed: "asked first" });
    expect(heardNow(talk)).toBeNull();
    expect(heardNow(talkOf(status("listening", { recent: [exchange(2000, "what is running?", "Three tasks.")] }), T))).toBe("what is running?");
  });

  test("a daemon older than the page has its last exchange as the conversation", () => {
    const old = { state: "listening", enabled: true, heard: { text: "hello", at: T - 5000 }, reply: { text: "Hello.", at: T - 4000 } };
    expect(talkOf(old, T).going).toEqual([{ at: T - 4000, heard: "hello", reply: "Hello.", deed: null }]);
    expect(heardNow(talkOf({ ...old, reply: null }, T))).toBe("hello");
  });

  test("a typed command waits until an exchange comes after it, and not for ever", () => {
    const sent = { text: "what needs me?", at: T };
    expect(unanswered(sent, status("thinking", { recent: [exchange(5000, "before", "Before.")] }), T + 500)).toBe(true);
    expect(unanswered(sent, status("listening", { recent: [{ at: T + 900, heard: "what needs me?", reply: "Nothing.", action: "none" }] }), T + 1000)).toBe(false);
    expect(unanswered(sent, status("off"), T + SENT_MS)).toBe(false);
    expect(unanswered(null, status("listening"), T)).toBe(false);
  });

  test("the time a question still waits is whole seconds, and never below nothing", () => {
    expect(secondsLeft(T + 18_400, T)).toBe(19);
    expect(secondsLeft(T - 1, T)).toBe(0);
  });
});

describe("the demo's assistant", () => {
  test("has a conversation to show, with a line of its own", () => {
    const recent = demoJarvis("sleeping").recent as { heard: string; reply: string }[];
    expect(recent.length).toBeGreaterThan(3);
    expect(recent.some((item) => item.heard === "")).toBe(true);
    expect(talkOf(demoJarvis("sleeping"), Date.now()).going).toEqual([]);
    expect(demoJarvis("speaking").speaking).toBe(true);
    expect(demoJarvis("confirm:long").pending.refused).toBe("short");
  });

  test("takes a typed command and answers it on the screen", async () => {
    expect(demoVoicePost("/voice/command", { text: " " })).toMatchObject({ status: 400 });
    expect(demoVoicePost("/voice/command", { text: "fail" })).toMatchObject({ status: 400 });
    expect(demoVoicePost("/voice/mute", {})).toBeUndefined();
    expect(demoVoicePost("/voice/command", { text: "what needs me?" })).toEqual({ status: 200, body: { ok: true } });
    expect(shown(demoJarvis("sleeping"), Date.now())).toBe("thinking");
    await Bun.sleep(1900);
    const after = demoJarvis("sleeping");
    expect(shown(after, Date.now())).toBe("sleeping");
    expect(after.speaking).toBe(false);
    expect(after.recent.at(-1)).toMatchObject({ heard: "what needs me?" });
    expect(after.reply.text).toBe(after.recent.at(-1).reply);
  });

  test("has voices to choose, a sample with no sound in it, and a download to watch", async () => {
    const ask = async (path: string, body?: object, query = "") => (await demoVoiceLists(path, Boolean(body), { ...body }, new URLSearchParams(query), {}))!;
    const { voices, installing } = (await (await ask("/api/voice/voices")).json()) as VoicesAnswer;
    expect(installing).toBeNull();
    for (const lang of ["bg", "en"]) for (const engine of ["edge", "piper", "windows"]) expect(voices.some((voice) => voice.lang === lang && voice.engine === engine)).toBe(!(lang === "bg" && engine === "windows"));
    const one = voices.find((voice) => voice.engine === "edge")!;
    const made = await (await ask("/api/voice/preview", { lang: one.lang, engine: "edge", voice: one.id, text: "Hi." })).json() as { mime: string; audio: string };
    const file = Buffer.from(made.audio, "base64");
    expect([made.mime, file.toString("latin1", 0, 4), file.subarray(44).every((byte) => byte === 0)]).toEqual(["audio/wav", "RIFF", true]);
    const away = voices.find((voice) => !voice.installed)!;
    expect((await ask("/api/voice/preview", { lang: away.lang, engine: away.engine, voice: away.id, text: "Hi." })).status).toBe(409);
    expect((await ask("/api/voice/voices/install", { id: "nothing" })).status).toBe(400);
    expect((await ask("/api/voice/voices/install", { id: away.id })).status).toBe(200);
    expect((await ask("/api/voice/voices/install", { id: "govorbg" })).status).toBe(200);
    const during = (await (await ask("/api/voice/voices")).json()) as VoicesAnswer;
    expect([during.installing, during.downloads?.map((one) => [one.id, one.waiting]), during.models?.some((model) => model.installed)]).toEqual([away.id, [[away.id, false], ["govorbg", true]], true]);
    for (const id of [away.id, "govorbg"]) expect((await ask("/api/voice/voices/stop", { id })).status).toBe(200);
    expect(((await (await ask("/api/voice/voices")).json()) as VoicesAnswer).downloads).toEqual([]);
  });
});

describe("the mouth", () => {
  test("follows the measured loudness from when the sound began", () => {
    const speech = { text: "x", at: T, playAt: T + 400, levels: "0909", stepMs: 50 };
    expect(speechLevel(speech, T + 300)).toBe(0);
    expect(speechLevel(speech, T + 450)).toBe(1);
    expect(speechLevel(speech, T + 475)).toBeCloseTo(0.5);
    expect(speechLevel(speech, T + 700)).toBe(0);
    expect(speechLevel(null, T)).toBe(0);
  });

  test("without a measurement, a rhythm from the text that ends with it", () => {
    const speech = { text: "Здравей, как си?", at: T, playAt: null, levels: null, stepMs: 50 };
    const levels = Array.from({ length: 60 }, (_, i) => speechLevel(speech, T + i * 50));
    expect(levels[0]).toBe(0);
    expect(Math.max(...levels)).toBeGreaterThan(0.7);
    expect(speechLevel(speech, T + 10_000)).toBe(0);
  });
});

describe("the assistant on the screen", () => {
  const sleeping = status("listening");
  const at = (rest: "dot" | "hide" | "stay", ms: number, pointed = false) => presenceOf(sleeping, avatarOf(sleeping, T), T, T + ms, rest, pointed);
  test("steps back when it has been quiet, unless told to stay or pointed at", () => {
    expect(at("dot", REST_MS - 1)).toBe("full");
    expect(at("dot", REST_MS)).toBe("dot");
    expect(at("hide", REST_MS)).toBe("hidden");
    expect(at("stay", REST_MS)).toBe("full");
    expect(at("dot", REST_MS, true)).toBe("full");
  });
  test("is there while something goes on, and never while voice is off", () => {
    const thinking = status("thinking");
    expect(presenceOf(thinking, avatarOf(thinking, T), null, T + 60_000, "hide", false)).toBe("full");
    const off = status("off", { enabled: false });
    expect(presenceOf(off, avatarOf(off, T), T, T, "stay", false)).toBe("hidden");
    expect(presenceOf(null, avatarOf(null, T), T, T, "stay", false)).toBe("hidden");
  });
});

describe("the daemon's side", () => {
  test("loudness is taken only as digits", () => {
    expect(parseEvent('{"event":"loudness","levels":"0379","step_ms":50}')).toEqual({ event: "loudness", levels: "0379", step_ms: 50 });
    for (const bad of ['"levels":"12a","step_ms":50', '"levels":"","step_ms":50', '"levels":"12","step_ms":0', `"levels":"${"1".repeat(6001)}","step_ms":50`]) expect(parseEvent(`{"event":"loudness",${bad}}`)).toBeNull();
  });

  test("a reader waits for the next change, and not when it is behind", async () => {
    const news = new Signals();
    const seen = news.rev;
    let told = false;
    const waiting = news.changed(seen).then(() => { told = true; });
    await Bun.sleep(20);
    expect(told).toBe(false);
    news.touch();
    await waiting;
    expect(told).toBe(true);
    await news.changed(seen); // behind: answered at once
    await news.changed(NaN);
    await news.changed(news.rev, 20); // nothing happens: answered after a while anyway
  });

  test("a spoken command goes through every state it should", async () => {
    let emit: (event: object) => void = () => {};
    let release!: () => void;
    const answering = new Promise<void>((resolve) => { release = resolve; });
    let answer = 200;
    const jarvis = new Jarvis({
      config: () => ({ ...loadConfig().voice!, enabled: true, confirm_tasks: false }),
      call: async (method) => { if (method === "POST") await answering; return { status: method === "POST" ? answer : 200, data: {} }; },
      ask: async (): Promise<BrainReply> => ({ say: "Telling it.", action: "message_task", task_id: "t1", message: "hello" }),
      spawn: () => (onLine) => {
        emit = (event) => onLine(JSON.stringify(event));
        let done!: (code: number) => void;
        const handle: ServiceHandle = { write: (line) => { if (JSON.parse(line).cmd === "shutdown") done(0); }, kill: () => done(1), exited: new Promise((resolve) => (done = resolve)) };
        return handle;
      },
    });
    const now = () => avatarOf(jarvis.status(), Date.now()).state;
    /** Reads as the page does: whatever comes after the last thing seen. */
    const until = async (state: string) => {
      const end = Date.now() + 5000;
      while (now() !== state) {
        if (Date.now() > end) throw new Error(`never ${state}, but ${now()}`);
        await Promise.race([jarvis.statusAfter(jarvis.status().rev), Bun.sleep(25)]);
      }
    };
    await jarvis.apply();
    expect(now()).toBe("starting");
    emit({ event: "ready", device: "cpu", compute: "int8", model: "m", mic: "Mic", tts: "piper", load_ms: 1 });
    emit({ event: "listening", mode: "wake" });
    expect(now()).toBe("sleeping");
    emit({ event: "wake", text: "Catalina" });
    emit({ event: "listening", mode: "command" });
    expect(now()).toBe("woken");
    emit({ event: "final", text: "tell the task hello", lang: "en", ms: 1, audio_ms: 1 });
    await until("acting");
    release();
    await until("done");
    emit({ event: "speaking", text: "Telling it." });
    emit({ event: "loudness", levels: "99", step_ms: 1000 });
    expect(speechLevel(avatarOf(jarvis.status(), Date.now()).speech, Date.now())).toBe(1);
    emit({ event: "spoken", engine: "piper" });
    expect(jarvis.status().signals.speech).toBeNull();
    answer = 400;
    await jarvis.command("again", "en");
    await until("error");
    jarvis.setMuted(true);
    expect(jarvis.status().muted).toBe(true);
    await jarvis.stop();
  }, 20_000);
});
