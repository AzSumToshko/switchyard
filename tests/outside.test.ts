// Acting on agents Switchyard did not start: what they wait on, stopping them, and taking them off the map.
// Nothing here touches a real process: the system is a fake that records what would have been ended.
import "./home";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LiveAgent } from "../src/live";
import { Dismissals, OutsideError, type ProcessAccess, refuseBusySession, runsCommand, sessionToContinue, stopOutside, stopWait } from "../src/outside";
import type { ProcessEntry } from "../src/procs";
import { claudeWait, classifyCommand, codexWait, shownWait, taskWaits } from "../src/waits";

const NOW = Date.UTC(2026, 11, 20, 10, 0, 0);
/** A time in ms as a Windows FILETIME, the way Claude Code and Windows give process start times. */
const filetime = (ms: number) => (BigInt(ms) + 11_644_473_600_000n) * 10_000n;
const STARTED = NOW - 3_600_000;

function agent(over: Partial<LiveAgent>): LiveAgent {
  return { id: "claude:s1", provider: "claude", kind: "session", sessionId: "s1", log: "", cwd: "C:\\work", project: "C:\\work", title: "Session", state: "working", lastAt: NOW, source: "editor", files: [], ...over } as LiveAgent;
}

/** A fake system: one Claude session file for pid 100, and whatever processes a test lists. */
function system(options: { procStart?: string; started?: Record<number, bigint | null | undefined>; processes?: ProcessEntry[]; lines?: Record<number, string>; noFile?: boolean } = {}) {
  const sessionsRoot = mkdtempSync(join(tmpdir(), "switchyard-sessions-"));
  mkdirSync(sessionsRoot, { recursive: true });
  if (!options.noFile) writeFileSync(join(sessionsRoot, "100.json"), JSON.stringify({ pid: 100, sessionId: "s1", procStart: options.procStart ?? String(filetime(STARTED)), status: "busy" }));
  const killed: number[] = [];
  const started = { 100: filetime(STARTED), ...options.started } as Record<number, bigint | null | undefined>;
  const access: ProcessAccess = {
    sessionsRoot,
    startTime: (pid) => (pid in started ? started[pid] : null),
    list: () => options.processes ?? [{ pid: 100, ppid: 1, name: "claude.exe" }],
    commandLines: async (pids) => new Map(pids.filter((pid) => options.lines?.[pid] !== undefined).map((pid) => [pid, options.lines![pid]!])),
    kill: (pid) => {
      killed.push(pid);
      return true;
    },
  };
  return { access, killed };
}

describe("what an agent waits on", () => {
  test("commands are told apart by their text", () => {
    expect(classifyCommand("bun test tests/live.test.ts")).toBe("test");
    expect(classifyCommand("npm run test:unit -- --watch=false")).toBe("test");
    expect(classifyCommand("cd app && pytest -q")).toBe("test");
    expect(classifyCommand("bunx tsc --noEmit")).toBe("typecheck");
    expect(classifyCommand("npm run lint")).toBe("lint");
    expect(classifyCommand("cargo build --release")).toBe("build");
    expect(classifyCommand("./gradlew.bat assembleDebug")).toBe("build");
    expect(classifyCommand("npm ci")).toBe("install");
    expect(classifyCommand("curl -s https://example.com")).toBe("web");
    expect(classifyCommand("git status")).toBe("command");
  });

  test("quick tools and sub-agents are not waits; commands, fetches and questions are", () => {
    expect(claudeWait("1", "Read", { file_path: "a" }, NOW)).toBeUndefined();
    expect(claudeWait("1", "Agent", { description: "x" }, NOW)).toBeUndefined();
    expect(claudeWait("1", "Bash", { command: "bun test", description: "Run the tests" }, NOW)).toEqual({ id: "1", kind: "test", label: "Run the tests", detail: "bun test", since: NOW });
    expect(claudeWait("1", "WebFetch", { url: "https://example.com/a" }, NOW)).toMatchObject({ kind: "web", label: "Fetch example.com" });
    expect(claudeWait("1", "AskUserQuestion", {}, NOW)).toMatchObject({ kind: "wait", label: "Waiting for your answer" });
    expect(claudeWait("1", "mcp__switchyard__task_wait", { task_id: "tm1" }, NOW)).toMatchObject({ kind: "wait", label: "Waiting for task tm1" });
    expect(codexWait("c1", "exec", 'await tools.exec_command({cmd:"cargo test -p core"})', NOW)).toMatchObject({ kind: "test", label: "cargo test -p core" });
    expect(codexWait("c1", "apply_patch", "*** Begin Patch", NOW)).toBeUndefined();
  });

  test("a task waits on its unfinished commands, its check and its reviewer, and on nothing once it is over", () => {
    const task = {
      id: "t1", status: "running" as const, phase: "checking" as const,
      check: { command: "bun run test", status: "running" as const, startedAt: NOW - 5000 },
      pipeline: { state: "reviewing", reviewId: "t2" } as any,
      log: [
        { t: NOW - 9000, type: "tool" as const, text: "`npm run build`", toolId: "a", status: "completed" },
        { t: NOW - 8000, type: "tool" as const, text: "Run command", toolId: "b", status: "in_progress", detail: "cargo test" },
        { t: NOW - 7000, type: "tool" as const, text: "Read src/a.ts", toolId: "c", status: "pending" },
      ],
    };
    const waits = taskWaits(task, (id) => (id === "t2" ? NOW - 1000 : undefined), NOW);
    expect(waits.map((wait) => [wait.id, wait.kind, wait.label])).toEqual([
      ["b", "test", "cargo test"],
      ["t1:check", "check", "Check: bun run test"],
      ["t1:review", "wait", "Waiting for the review"],
    ]);
    expect(taskWaits({ ...task, status: "done" }, undefined, NOW)).toEqual([]);
  });

  test("what a wait says of a command or an address has its secrets taken out, for the map, GET /live and the phone (0.20 audit)", () => {
    const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const background = claudeWait("1", "Bash", { command: `curl -H "Authorization: Bearer abcdefghijklmnop1234" https://api.example.com && GITHUB_TOKEN=${token} gh pr list` }, NOW, true)!;
    const fetch = claudeWait("2", "WebFetch", { url: "https://maps.example.com/api?key=AbCdEf123456&q=x" }, NOW)!;
    const described = claudeWait("3", "Bash", { command: "deploy", description: `Deploy with ${token}` }, NOW)!;
    const codex = codexWait("c1", "shell", { command: ["bash", "-c", `API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456 ./run`] }, NOW)!;
    const task = taskWaits({
      id: "t1", status: "running", phase: "checking", check: { command: `TOKEN=${token} bun test`, status: "running", startedAt: NOW }, pipeline: undefined,
      log: [{ t: NOW, type: "tool", text: "Run command", toolId: "b", status: "in_progress", detail: `curl -u admin:s3cretPassw0rd https://x` }],
    } as any, undefined, NOW);
    const served = shownWait({ id: "serve:1", kind: "command", label: "Serving web on :3000", detail: "SECRET_KEY=abc123def456 bun dev", since: NOW });
    const all = JSON.stringify([background, fetch, described, codex, task, served]);
    for (const secret of [token, "abcdefghijklmnop1234", "AbCdEf123456", "sk-proj-abcdefghijklmnopqrstuvwxyz123456", "s3cretPassw0rd", "abc123def456"]) expect(all).not.toContain(secret);
    expect(background).toMatchObject({ background: true, detail: expect.stringContaining("https://api.example.com") });
    expect(fetch.label).toBe("Fetch maps.example.com");
  });
});

describe("stopping a session Switchyard did not start", () => {
  test("its process is ended only when it started exactly when Claude Code says", async () => {
    const ok = system();
    expect(await stopOutside("claude:s1", [agent({})], ok.access)).toEqual({ stopped: true, id: "claude:s1", session: "claude:s1" });
    expect(ok.killed).toEqual([100]);

    // The pid now belongs to a program that started later: Windows reused it.
    const reused = system({ started: { 100: filetime(STARTED + 60_000) } });
    await expect(stopOutside("claude:s1", [agent({})], reused.access)).rejects.toThrow(OutsideError);
    expect(reused.killed).toEqual([]);

    // When the start time cannot be read, nothing is ended either.
    const unknown = system({ started: { 100: undefined } });
    await expect(stopOutside("claude:s1", [agent({})], unknown.access)).rejects.toThrow("Could not confirm");
    expect(unknown.killed).toEqual([]);

    const ended = system({ started: { 100: null } });
    await expect(stopOutside("claude:s1", [agent({})], ended.access)).rejects.toThrow("already ended");
    expect(ended.killed).toEqual([]);

    const noRecord = system({ noFile: true });
    await expect(stopOutside("claude:s1", [agent({})], noRecord.access)).rejects.toThrow("no record");

    // The right start time, but not a program that runs Claude Code.
    const other = system({ processes: [{ pid: 100, ppid: 1, name: "notepad.exe" }] });
    await expect(stopOutside("claude:s1", [agent({})], other.access)).rejects.toThrow(OutsideError);
    expect(other.killed).toEqual([]);
  });

  test("a sub-agent is stopped with the session that started it; a task and an unknown id are refused", async () => {
    const { access, killed } = system();
    const agents = [agent({}), agent({ id: "claude:s1/x", kind: "subagent", parentId: "claude:s1" })];
    expect(await stopOutside("claude:s1/x", agents, access)).toEqual({ stopped: true, id: "claude:s1/x", session: "claude:s1" });
    expect(killed).toEqual([100]);
    await expect(stopOutside("claude:t1", [agent({ id: "claude:t1", taskId: "t1" })], access)).rejects.toThrow("stop it as a task");
    await expect(stopOutside("claude:gone", agents, access)).rejects.toThrow("no longer running");
    expect(killed).toEqual([100]);
  });

  test("a Codex conversation is stopped only from a terminal, and only when one program can be told to run it", async () => {
    const codex = agent({ id: "codex:cx1", provider: "codex", sessionId: "cx1", source: "terminal", startedAt: STARTED + 10_000 });
    const processes = [{ pid: 300, ppid: 1, name: "codex.exe" }, { pid: 301, ppid: 1, name: "codex.exe" }];
    const one = system({ processes, started: { 300: filetime(STARTED), 301: filetime(STARTED) }, lines: { 300: "codex.exe resume cx1", 301: "codex.exe app-server" } });
    expect(await stopOutside("codex:cx1", [codex], one.access)).toMatchObject({ stopped: true });
    expect(one.killed).toEqual([300]);
    const two = system({ processes: [{ pid: 300, ppid: 1, name: "codex.exe" }, { pid: 302, ppid: 1, name: "codex.exe" }], started: { 300: filetime(STARTED), 302: filetime(STARTED) }, lines: { 300: "codex.exe", 302: "codex.exe" } });
    await expect(stopOutside("codex:cx1", [codex], two.access)).rejects.toThrow("Could not tell");
    expect(two.killed).toEqual([]);
    await expect(stopOutside("codex:cx1", [{ ...codex, source: "desktop" }], one.access)).rejects.toThrow("Stop it there");
    // One plain "codex" that started before the conversation may be running another one of the
    // user's (switched to since): without its command line naming the conversation, nothing is ended.
    const alone = system({ processes: [{ pid: 303, ppid: 1, name: "codex.exe" }], started: { 303: filetime(STARTED) }, lines: { 303: "codex.exe" } });
    await expect(stopOutside("codex:cx1", [codex], alone.access)).rejects.toThrow("Could not tell");
    expect(alone.killed).toEqual([]);
  });
});

describe("stopping one command", () => {
  const wait = { id: "toolu_t", kind: "test" as const, label: "bun test", detail: "bun test tests/a.test.ts", since: NOW - 30_000 };
  const processes: ProcessEntry[] = [
    { pid: 100, ppid: 1, name: "claude.exe" },
    { pid: 200, ppid: 100, name: "bash.exe" }, // runs the tests
    { pid: 201, ppid: 200, name: "bun.exe" },
    { pid: 210, ppid: 100, name: "bash.exe" }, // runs something else
    { pid: 211, ppid: 210, name: "node.exe" },
    { pid: 900, ppid: 1, name: "bash.exe" }, // not the session's at all, running the same thing
    { pid: 901, ppid: 900, name: "bun.exe" },
  ];
  const lines = { 200: "C:\\Program Files\\Git\\bin\\bash.exe -c -l", 201: '"C:\\bun\\bun.exe" test tests/a.test.ts', 210: "bash.exe -c -l", 211: "node server.js", 900: "bash.exe", 901: "bun test tests/a.test.ts" };

  test("only the shell under the session's own process that runs it is ended", async () => {
    const { access, killed } = system({ processes, lines, started: { 200: filetime(NOW - 30_000), 210: filetime(NOW - 300_000) } });
    expect(await stopWait("claude:s1", "toolu_t", [agent({ waits: [wait] })], access)).toEqual({ stopped: 1 });
    expect(killed).toEqual([200]);
  });

  test("a sub-agent's command is found under its session's process", async () => {
    const { access, killed } = system({ processes, lines, started: { 200: filetime(NOW - 30_000) } });
    const agents = [agent({}), agent({ id: "claude:s1/x", kind: "subagent", parentId: "claude:s1", waits: [wait] })];
    expect(await stopWait("claude:s1/x", "toolu_t", agents, access)).toEqual({ stopped: 1 });
    expect(killed).toEqual([200]);
  });

  test("when it cannot be told which process runs it, or the session's process is not confirmed, nothing is ended", async () => {
    // Command lines cannot be read, and two shells started at about the same time.
    const blind = system({ processes, lines: {}, started: { 200: filetime(NOW - 30_000), 210: filetime(NOW - 29_000) } });
    await expect(stopWait("claude:s1", "toolu_t", [agent({ waits: [wait] })], blind.access)).rejects.toThrow("Could not tell");
    expect(blind.killed).toEqual([]);
    const reused = system({ processes, lines, started: { 100: filetime(STARTED + 5000) } });
    await expect(stopWait("claude:s1", "toolu_t", [agent({ waits: [wait] })], reused.access)).rejects.toThrow(OutsideError);
    expect(reused.killed).toEqual([]);
    const done = system({ processes, lines });
    await expect(stopWait("claude:s1", "other", [agent({ waits: [wait] })], done.access)).rejects.toThrow("no longer running");
    expect(done.killed).toEqual([]);
  });

  test("a process counts as the command by what it was started with", () => {
    expect(runsCommand('"C:\\bun\\bun.exe" test tests/a.test.ts', "cd C:/work && bun test tests/a.test.ts")).toBe(true);
    expect(runsCommand("node server.js", "bun test tests/a.test.ts")).toBe(false);
    // A shell with nothing to say about what it runs is not taken for any command.
    expect(runsCommand("bash.exe -c -l", "bun test")).toBe(false);
  });
});

describe("going on with a session as a Switchyard task (round 12)", () => {
  test("a session at work is not continued, also when it has been quiet a while (stalled), from the phone's message or after a limit", () => {
    for (const state of ["working", "stalled"] as const) {
      expect(() => sessionToContinue("claude:s1", [agent({ state })], [])).toThrow("working right now");
      // A sub-agent stands for its session.
      expect(() => sessionToContinue("claude:s1/x", [agent({ state }), agent({ id: "claude:s1/x", kind: "subagent", parentId: "claude:s1", state: "waiting" })], [])).toThrow("working right now");
      // Another live entry of the same session at work counts too.
      expect(() => sessionToContinue("claude:s1", [agent({ state: "waiting" }), agent({ id: "claude:s1b", state })], [])).toThrow("working right now");
    }
    expect(sessionToContinue("claude:s1", [agent({ state: "waiting" })], []).sessionId).toBe("s1");
    expect(sessionToContinue("claude:s1", [agent({ state: "limited" })], []).sessionId).toBe("s1");
  });

  test("a session a task still holds, one that belongs to a task, and one with no session are refused", () => {
    expect(() => sessionToContinue("claude:s1", [agent({ state: "waiting" })], [{ id: "t1", status: "queued", sessionId: "s1" }])).toThrow("belongs to task t1");
    expect(sessionToContinue("claude:s1", [agent({ state: "waiting" })], [{ id: "t1", status: "done", sessionId: "s1" }]).id).toBe("claude:s1");
    expect(() => sessionToContinue("claude:s1", [agent({ state: "waiting", taskId: "t2" } as Partial<LiveAgent>)], [])).toThrow("already belongs to a task");
    expect(() => sessionToContinue("claude:s1", [agent({ state: "waiting", sessionId: "" })], [])).toThrow("cannot be continued from here");
    expect(() => sessionToContinue("nope", [agent({})], [])).toThrow(OutsideError);
    // A task started to continue a session by its id is held to the same.
    expect(() => refuseBusySession("s1", [agent({ state: "stalled" })], [])).toThrow("working right now");
    expect(() => refuseBusySession("s1", [agent({ state: "waiting" })], [])).not.toThrow();
  });
});

describe("taking an idle session off the map", () => {
  test("it stays hidden, with its sub-agents, until it does something again; the choice is kept", () => {
    const path = join(mkdtempSync(join(tmpdir(), "switchyard-dismissed-")), "dismissed.json");
    const dismissals = new Dismissals(path);
    const session = agent({ state: "waiting", lastAt: NOW - 60_000 });
    const done = agent({ id: "claude:s1/x", kind: "subagent", parentId: "claude:s1", state: "done", lastAt: NOW - 120_000 });
    const other = agent({ id: "claude:s2", sessionId: "s2", state: "waiting" });
    dismissals.dismiss("claude:s1", NOW);
    expect(dismissals.filter([session, done, other], NOW).map((one) => one.id)).toEqual(["claude:s2"]);
    // Read back from the file, as after a restart.
    const again = new Dismissals(path);
    expect(again.list()).toEqual(["claude:s1"]);
    // Busy again: shown, and forgotten.
    expect(again.filter([{ ...session, state: "working", lastAt: NOW + 120_000 }, done], NOW + 120_000).map((one) => one.id)).toEqual(["claude:s1", "claude:s1/x"]);
    expect(again.list()).toEqual([]);
    dismissals.dismiss("claude:s2", NOW);
    expect(dismissals.undismiss("claude:s2")).toBe(true);
    expect(dismissals.undismiss("claude:s2")).toBe(false);
  });
});
