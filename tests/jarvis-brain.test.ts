// The brain that is kept open between commands, with stand-ins for Claude Code.
import "./home";
import { describe, expect, test } from "bun:test";
import * as config from "../src/config";
import { Jarvis, type ServiceHandle } from "../src/jarvis";
import { KeptBrain, KeptBrains, type BrainStarter } from "../src/jarvis-brain";

const until = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
};

/** Claude Code as the kept brain sees it. `answer` returns the reply, or undefined to say nothing. */
function fakeClaude(answer: (prompt: string, nth: number) => object | undefined | "die") {
  const processes: { model: string; prompts: string[]; killed: boolean }[] = [];
  const start: BrainStarter = (model, onLine) => {
    const made = { model, prompts: [] as string[], killed: false };
    processes.push(made);
    let end!: (code: number) => void;
    const exited = new Promise<number>((resolve) => (end = resolve));
    return {
      write: (line) => {
        const prompt = JSON.parse(line).message.content as string;
        made.prompts.push(prompt);
        const reply = answer(prompt, processes.length);
        if (reply === "die") return end(1);
        queueMicrotask(() => {
          onLine('{"type":"system","subtype":"init"}');
          onLine("not json");
          if (reply) onLine(JSON.stringify({ type: "result", is_error: false, structured_output: reply }));
        });
      },
      kill: () => { made.killed = true; end(0); },
      exited,
    };
  };
  return { start, processes };
}

describe("the kept brain", () => {
  test("one process answers one command after another", async () => {
    const claude = fakeClaude((prompt) => ({ say: `re: ${prompt}`, action: "none" }));
    const brain = new KeptBrain(claude.start);
    brain.warm("haiku");
    expect(claude.processes.length).toBe(1);
    expect((await brain.ask("one", "haiku")).structured_output.say).toBe("re: one");
    expect((await brain.ask("two", "haiku")).structured_output.say).toBe("re: two");
    expect(claude.processes.length).toBe(1);
    // Another model needs a process of its own, and the old one is not left behind.
    await brain.ask("three", "sonnet");
    expect(claude.processes.map((p) => [p.model, p.killed])).toEqual([["haiku", true], ["sonnet", false]]);
    brain.close();
    expect(claude.processes[1]!.killed).toBe(true);
    expect(brain.running).toBe(false);
  });

  test("a process is replaced when the conversation it remembers is over, and a fresh one is ready", async () => {
    const claude = fakeClaude(() => ({ say: "ok", action: "none" }));
    const brain = new KeptBrain(claude.start, { conversationMs: 60 });
    await brain.ask("one", "haiku");
    await brain.ask("two", "haiku");
    expect(claude.processes[0]!.prompts).toEqual(["one", "two"]);
    await until(() => claude.processes.length === 2);
    expect(claude.processes[0]!.killed).toBe(true);
    // The new one was asked nothing, so it is not replaced again and again.
    await Bun.sleep(150);
    expect(claude.processes.length).toBe(2);
    await brain.ask("three", "haiku");
    expect(claude.processes[1]!.prompts).toEqual(["three"]);
    brain.close();
  });

  test("one that dies, or never answers, fails the question and is not asked again", async () => {
    const claude = fakeClaude((prompt) => (prompt === "die" ? "die" : prompt === "hang" ? undefined : { say: "ok", action: "none" }));
    const brain = new KeptBrain(claude.start, { answerMs: 50 });
    const failed = (prompt: string) => brain.ask(prompt, "haiku").then(() => "answered", (err) => (err as Error).message);
    expect(await failed("die")).toContain("ended");
    expect(await failed("hang")).toContain("too long");
    expect(claude.processes[1]!.killed).toBe(true);
    expect(await failed("fine")).toBe("answered");
    expect(claude.processes.length).toBe(3);
    brain.close();
  });

  test("without Claude Code, having one ready is not an error", async () => {
    const brain = new KeptBrain(() => { throw new Error("Claude Code was not found"); });
    brain.warm("haiku");
    expect(await brain.ask("x", "haiku").catch((err) => (err as Error).message)).toContain("not found");
  });
});

describe("a kept brain per place", () => {
  test("each place has a process of its own; only the places used last keep one", async () => {
    const claude = fakeClaude((prompt) => ({ say: `re: ${prompt}`, action: "none" }));
    const brains = new KeptBrains(claude.start, {}, 2);
    await brains.ask("computer", "at the computer", "haiku");
    await brains.ask("phone:a", "on the phone", "haiku");
    await brains.ask("computer", "again at the computer", "haiku");
    // What was said at the computer never went to the phone's process, nor the other way round.
    expect(claude.processes.map((p) => p.prompts)).toEqual([["at the computer", "again at the computer"], ["on the phone"]]);
    // A third place: the one used longest ago (the phone) gives up its process.
    await brains.ask("phone:b", "on another phone", "haiku");
    expect(brains.places).toEqual(["computer", "phone:b"]);
    expect(claude.processes.map((p) => p.killed)).toEqual([false, true, false]);
    brains.close();
    expect(claude.processes.every((p) => p.killed)).toBe(true);
    expect(brains.places).toEqual([]);
  });
});

describe("a phone's brain (0.22 audit)", () => {
  test("ends after a while without a command and is not started again until that phone speaks", async () => {
    const claude = fakeClaude(() => ({ say: "ok", action: "none" }));
    const brains = new KeptBrains(claude.start, { conversationMs: 40 }, 3, { idleMs: 120, rewarm: false });
    await brains.ask("computer", "here", "haiku");
    await brains.ask("phone:a", "away", "haiku");
    expect(brains.places).toEqual(["computer", "phone:a"]);
    // Its conversation is over: the phone's is ended, not replaced; the computer's is ready again.
    await until(() => claude.processes.length === 3);
    await Bun.sleep(60);
    expect(claude.processes.map((p) => p.killed)).toEqual([true, true, false]);
    // And after the idle time the phone's place is gone altogether.
    await until(() => !brains.places.includes("phone:a"));
    expect(brains.places).toEqual(["computer"]);
    expect(claude.processes.length).toBe(3);
    await brains.ask("phone:a", "back", "haiku");
    expect(claude.processes.length).toBe(4);
    brains.close();
  });
});

describe("Jarvis with a kept brain", () => {
  function harness(claude: ReturnType<typeof fakeClaude>, slow: () => { say: string; action: "none" }, origin: () => string = () => "computer") {
    const said: string[] = [];
    let slowly = 0;
    let emit: (event: object) => void = () => {};
    const jarvis = new Jarvis({
      origin,
      config: () => ({ ...config.loadConfig().voice!, enabled: true }),
      call: async () => ({ status: 200, data: {} }),
      startBrain: claude.start,
      ask: async () => { slowly++; return slow(); },
      spawn: () => (onLine) => {
        emit = (event) => onLine(JSON.stringify(event));
        let done!: (code: number) => void;
        const handle: ServiceHandle = { write: (line) => { const msg = JSON.parse(line); if (msg.cmd === "speak") said.push(msg.text); if (msg.cmd === "shutdown") done(0); }, kill: () => done(1), exited: new Promise((resolve) => (done = resolve)) };
        queueMicrotask(() => emit({ event: "ready", device: "cpu", compute: "int8", model: "fake", mic: "Mic", tts: "piper", load_ms: 1 }));
        return handle;
      },
    });
    return { jarvis, said, slowly: () => slowly, say: (text: string) => emit({ event: "final", text, lang: "en", ms: 1, audio_ms: 1 }) };
  }

  test("it is started before the first word, asked, and ended by mute and stop", async () => {
    const claude = fakeClaude(() => ({ say: "Nothing is running.", action: "none" }));
    const h = harness(claude, () => ({ say: "slow", action: "none" }));
    await h.jarvis.apply();
    await until(() => claude.processes.length === 1);
    h.say("how are things going over there?");
    await until(() => h.said.length === 1);
    expect(h.said).toEqual(["Nothing is running."]);
    expect(h.slowly()).toBe(0);
    h.jarvis.setMuted(true);
    expect(claude.processes[0]!.killed).toBe(true);
    h.jarvis.setMuted(false);
    expect(claude.processes.length).toBe(2);
    await h.jarvis.stop();
    expect(claude.processes[1]!.killed).toBe(true);
  });

  test("unmuting after a phone spoke readies the computer's brain, not the phone's", async () => {
    const claude = fakeClaude(() => ({ say: "ok", action: "none" }));
    let place = "computer";
    const h = harness(claude, () => ({ say: "slow", action: "none" }), () => place);
    await h.jarvis.apply();
    await until(() => claude.processes.length === 1);
    place = "phone:p1";
    await h.jarvis.command("hello", "en", true);
    expect(claude.processes.length).toBe(2);
    h.jarvis.setMuted(true);
    expect(claude.processes.every((p) => p.killed)).toBe(true);
    h.jarvis.setMuted(false);
    expect(claude.processes.length).toBe(3);
    expect((h.jarvis as any).brain.places).toEqual(["computer"]);
    await h.jarvis.stop();
  });

  test("a phone's command goes to a process of its own, which never saw what was said at the computer", async () => {
    const claude = fakeClaude((prompt) => ({ say: `heard ${prompt.length}`, action: "none" }));
    let place = "computer";
    const h = harness(claude, () => ({ say: "slow", action: "none" }), () => place);
    await h.jarvis.apply();
    await until(() => claude.processes.length === 1);
    h.say("the secret plan for the computer");
    await until(() => h.said.length === 1);
    place = "phone:p1";
    await h.jarvis.command("what did I just say?", "en", true);
    expect(claude.processes.length).toBe(2);
    expect(claude.processes[0]!.prompts.join("\n")).toContain("the secret plan for the computer");
    expect(claude.processes[1]!.prompts).toHaveLength(1);
    expect(claude.processes[1]!.prompts[0]).toContain("what did I just say?");
    expect(claude.processes[1]!.prompts[0]).not.toContain("the secret plan");
    expect(h.slowly()).toBe(0);
    await h.jarvis.stop();
    expect(claude.processes.every((p) => p.killed)).toBe(true);
  });

  test("when it fails, the command is answered the slow way", async () => {
    const h = harness(fakeClaude(() => "die"), () => ({ say: "Answered slowly.", action: "none" }));
    await h.jarvis.apply();
    await until(() => h.jarvis.state === "listening");
    h.say("how are things going over there?");
    await until(() => h.said.length === 1);
    expect(h.said).toEqual(["Answered slowly."]);
    expect(h.slowly()).toBe(1);
    await h.jarvis.stop();
  });
});

describe("the Claude Code the brain runs (0.23.1 review)", () => {
  test("is told not to update itself where Switchyard keeps it current, kept open or started for one command", async () => {
    const { askClaude, brainRunner } = await import("../src/jarvis");
    const seen: { kept: boolean; env: Record<string, string> }[] = [];
    const saved = { ...brainRunner };
    const reply = '{"type":"result","is_error":false,"structured_output":{"say":"ok","action":"none"}}';
    brainRunner.command = () => ["claude"];
    brainRunner.spawn = (_cmd, options) => {
      const kept = options.stdin === "pipe";
      seen.push({ kept, env: options.env });
      // Kept open: one answer for each line it is sent. For one command: the answer, at once.
      const script = kept ? `for await (const line of console) console.log(${JSON.stringify(reply)});` : `console.log(${JSON.stringify(reply)})`;
      return Bun.spawn([process.execPath, "-e", script], { stdin: options.stdin, stdout: "pipe", stderr: options.stderr, env: { ...process.env, ...options.env } });
    };
    try {
      let emit: (event: object) => void = () => {};
      let done!: (code: number) => void;
      const jarvis = new Jarvis({
        config: () => ({ ...config.loadConfig().voice!, enabled: true }),
        call: async () => ({ status: 200, data: {} }),
        claudeEnv: () => config.claudeUpdateEnv({ auto: true, tools: {} } as any),
        spawn: () => (onLine) => {
          emit = (event) => onLine(JSON.stringify(event));
          const handle: ServiceHandle = { write: (line) => { if (JSON.parse(line).cmd === "shutdown") done(0); }, kill: () => done(1), exited: new Promise((resolve) => (done = resolve)) };
          queueMicrotask(() => emit({ event: "ready", device: "cpu", compute: "int8", model: "fake", mic: "Mic", tts: "piper", load_ms: 1 }));
          return handle;
        },
      });
      await jarvis.apply();
      await until(() => seen.some((one) => one.kept));
      expect(seen.find((one) => one.kept)!.env).toEqual({ DISABLE_AUTOUPDATER: "1" });
      await jarvis.stop();
      expect(await askClaude("hello", "system", "haiku", 20_000, config.claudeUpdateEnv({ auto: true, tools: {} } as any))).toMatchObject({ say: "ok" });
      expect(seen.find((one) => !one.kept)!.env).toEqual({ DISABLE_AUTOUPDATER: "1" });
      // Where the user keeps Claude Code current themselves, nothing is said.
      expect(config.claudeUpdateEnv({ auto: true, tools: { "claude-code": false } } as any)).toEqual({});
    } finally {
      Object.assign(brainRunner, saved);
    }
  });
});
