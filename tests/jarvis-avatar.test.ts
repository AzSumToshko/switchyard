// From what the daemon reports about Jarvis to what its picture shows, and the daemon's side of
// it: signals, and a reader that waits for the next change.
import "./home";
import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config";
import { Jarvis, parseEvent, type BrainReply, type ServiceHandle } from "../src/jarvis";
import { Signals, type JarvisSignals } from "../src/jarvis-signals";
import { ACTING_MS, AVATAR_STATES, avatarOf, DONE_MS, ERROR_MS, LISTENING_MS, speechLevel, WOKEN_MS } from "../ui/src/components/jarvis-avatar/state";
import { FRAMES, LOOKS } from "../ui/src/components/jarvis-avatar/look";
import { presenceOf, REST_MS } from "../ui/src/windows/jarvis/presence";
import type { VoiceStatus } from "../ui/src/lib/voice-status";
import { DEMO_JARVIS, demoJarvis } from "../dev/demo";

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

describe("Jarvis on the screen", () => {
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
    emit({ event: "wake", text: "Jarvis" });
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
