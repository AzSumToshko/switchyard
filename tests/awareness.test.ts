// Alerts about agents Switchyard did not start, collisions, the limit forecast, token counts,
// what agents leave behind, and the daily digest.
import "./home";
import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Alerts, LiveWatch, findCollisions } from "../src/alerts";
import { buildDigest, commitsIn, dayRange } from "../src/digest";
import type { Session } from "../src/insights";
import { pickServers } from "../src/leftovers";
import { countClaudeTokens, type LiveAgent } from "../src/live";
import type { Task } from "../src/types";
import { forecast } from "../src/usage";

const agent = (over: Partial<LiveAgent>): LiveAgent => ({ id: "claude:s1", provider: "claude", kind: "session", sessionId: "s1", cwd: "C:\\work\\shop", project: "C:\\work\\shop", title: "Build checkout", state: "working", lastAt: 0, source: "editor", ...over });

describe("alerts about agents started elsewhere", () => {
  const make = (enabled = true) => {
    const alerts = new Alerts();
    return { alerts, watch: new LiveWatch(alerts, () => enabled) };
  };

  test("a session that worked for a while and then waits is reported; what was already going on at start is not", () => {
    const { alerts, watch } = make();
    watch.look([agent({ state: "waiting" }), agent({ id: "claude:s2", sessionId: "s2", state: "working" })], [], 0);
    expect(alerts.recent()).toHaveLength(0);
    watch.look([agent({ state: "working" }), agent({ id: "claude:s2", sessionId: "s2", state: "working" })], [], 10_000);
    watch.look([agent({ state: "waiting" }), agent({ id: "claude:s2", sessionId: "s2", state: "working" })], [], 100_000);
    expect(alerts.recent().map((a) => [a.kind, a.title])).toEqual([["outside", "Claude finished its turn"]]);
    expect(alerts.recent()[0]!.body).toContain("Build checkout");
  });

  test("a quick answer is not reported, a finished sub-agent and a stuck agent are", () => {
    const { alerts, watch } = make();
    const sub = (state: LiveAgent["state"]) => agent({ id: "claude:s1/a", kind: "subagent", parentId: "claude:s1", title: "Payment adapter", state });
    watch.look([agent({ state: "waiting" }), sub("working")], [], 0);
    watch.look([agent({ state: "working" }), sub("working")], [], 1000);
    watch.look([agent({ state: "waiting" }), sub("done")], [], 9000);
    expect(alerts.recent().map((a) => a.title)).toEqual(["Sub-agent finished: Payment adapter"]);
    watch.look([agent({ state: "working" }), sub("done")], [], 10_000);
    watch.look([agent({ state: "stalled", activity: "Bash npm test" }), sub("done")], [], 900_000);
    expect(alerts.recent().at(-1)).toMatchObject({ title: "Claude may be stuck", body: expect.stringContaining("Bash npm test") });
  });

  test("a session that stops to wait for its own sub-agents is not reported as waiting for you", () => {
    const { alerts, watch } = make();
    const sub = agent({ id: "claude:s1/a", kind: "subagent", parentId: "claude:s1", title: "Payment adapter", state: "working" });
    watch.look([agent({ state: "working" }), sub], [], 0);
    watch.look([agent({ state: "working" }), sub], [], 1000);
    watch.look([agent({ state: "waiting" }), sub], [], 200_000);
    expect(alerts.recent()).toHaveLength(0);
  });

  test("nothing is reported when the setting is off", () => {
    const { alerts, watch } = make(false);
    watch.look([agent({ state: "working" })], [], 0);
    watch.look([agent({ state: "working" })], [], 1000);
    watch.look([agent({ state: "waiting" })], [], 200_000);
    expect(alerts.recent()).toHaveLength(0);
  });
});

describe("two agents in the same file", () => {
  const editors = [
    { id: "claude:s1", title: "Checkout", files: ["C:\\work\\shop\\src\\cart.ts", "C:\\work\\shop\\src\\a.ts"] },
    { id: "task:t1", title: "Totals", files: ["C:/work/shop/src/Cart.ts"] },
    { id: "claude:s2", title: "Docs", files: ["C:\\work\\shop\\README.md"] },
  ];

  test("the same path is found however it is spelled; different files are not a collision", () => {
    expect(findCollisions(editors)).toEqual([{ file: "C:\\work\\shop\\src\\cart.ts", agents: ["claude:s1", "task:t1"], titles: ["Checkout", "Totals"] }]);
    expect(findCollisions([editors[0]!, editors[2]!])).toEqual([]);
  });

  test("it is reported once while it lasts, and again if it happens again later", () => {
    const alerts = new Alerts();
    const watch = new LiveWatch(alerts, () => true);
    watch.look([], editors);
    watch.look([], editors);
    expect(alerts.recent().filter((a) => a.kind === "collision")).toHaveLength(1);
    expect(alerts.recent()[0]!.body).toContain("src/cart.ts");
    expect(watch.collisions).toHaveLength(1);
    watch.look([], []);
    watch.look([], editors);
    expect(alerts.recent().filter((a) => a.kind === "collision")).toHaveLength(2);
  });
});

describe("an agent the user asked to be told about", () => {
  test("it is reported the next time it stops, even after a short turn and with the notices off, and only once", () => {
    const alerts = new Alerts();
    const watch = new LiveWatch(alerts, () => false);
    watch.look([agent({ state: "working" })], [], 0);
    watch.watched.add("claude:s1");
    watch.look([agent({ state: "waiting" })], [], 5000);
    expect(alerts.recent().map((a) => a.title)).toEqual(["Claude finished its turn"]);
    expect(watch.watched.size).toBe(0);
    watch.look([agent({ state: "working" })], [], 6000);
    watch.look([agent({ state: "waiting" })], [], 9000);
    expect(alerts.recent()).toHaveLength(1);
  });

  test("a pause to wait for its own sub-agents is not the stop; the stop after it is", () => {
    const alerts = new Alerts();
    const watch = new LiveWatch(alerts, () => false);
    const sub = (state: LiveAgent["state"]) => agent({ id: "claude:s1/a", kind: "subagent", parentId: "claude:s1", title: "Payment adapter", state });
    watch.look([agent({ state: "working" }), sub("working")], [], 0);
    watch.watched.add("claude:s1");
    watch.look([agent({ state: "waiting" }), sub("working")], [], 5000);
    expect(alerts.recent()).toHaveLength(0);
    expect(watch.watched.has("claude:s1")).toBe(true);
    watch.look([agent({ state: "waiting" }), sub("done")], [], 9000);
    expect(alerts.recent().map((a) => a.title)).toEqual(["Claude finished its turn"]);
  });

  test("one that is simply gone is reported too", () => {
    const alerts = new Alerts();
    const watch = new LiveWatch(alerts, () => false);
    watch.look([agent({ state: "working" })], [], 0);
    watch.watched.add("claude:s1");
    watch.look([], [], 5000);
    expect(alerts.recent().map((a) => a.title)).toEqual(["An agent you asked about is no longer running"]);
    expect(watch.watched.size).toBe(0);
  });
});

describe("limit forecast", () => {
  const minute = 60_000;
  const rising = (perMinute: number, minutes: number, start = 0.3) => Array.from({ length: minutes + 1 }, (_, i) => ({ at: i * minute, used: start + perMinute * i }));

  test("at a steady pace it says when the limit is reached", () => {
    // 1% a minute from 30%: 50% after 20 minutes, 100% fifty minutes after that.
    const at = forecast(rising(0.01, 20), 20 * minute);
    expect(Math.round(at! / minute)).toBe(70);
  });

  test("no forecast when the limit resets first, when use barely moves, or with too little history", () => {
    expect(forecast(rising(0.01, 20), 20 * minute, 40 * minute)).toBeUndefined();
    expect(forecast(rising(0.0005, 20), 20 * minute)).toBeUndefined();
    expect(forecast(rising(0.01, 4), 4 * minute)).toBeUndefined();
    expect(forecast([], 0)).toBeUndefined();
  });

  test("only the last half hour counts", () => {
    // Heavy use an hour ago, nothing since.
    const samples = [...rising(0.01, 20), ...Array.from({ length: 40 }, (_, i) => ({ at: (21 + i) * minute, used: 0.5 }))];
    expect(forecast(samples, 60 * minute)).toBeUndefined();
  });
});

describe("tokens used by a session", () => {
  const line = (id: string, output: number) => JSON.stringify({ type: "assistant", message: { id, usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 9000, output_tokens: output } } });

  test("each answer is counted once at its largest value, and only what was added is read again", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "switchyard-tok-")), "s.jsonl");
    writeFileSync(file, `${line("m1", 40)}\n${line("m1", 90)}\n{"type":"user"}\n`);
    expect(await countClaudeTokens(file, Bun.file(file).size)).toBe(200);
    expect(await countClaudeTokens(file, Bun.file(file).size)).toBe(200);
    // A second answer, and a line that is still being written.
    appendFileSync(file, `${line("m2", 50)}\n{"type":"assistant","message":{"id":"m3","usa`);
    expect(await countClaudeTokens(file, Bun.file(file).size)).toBe(360);
    appendFileSync(file, `ge":{"input_tokens":1,"output_tokens":9}}}\n`);
    expect(await countClaudeTokens(file, Bun.file(file).size)).toBe(370);
  });
});

describe("servers left running", () => {
  const processes = [
    { ProcessId: 10, ParentProcessId: 1, Name: "node.exe", CommandLine: '"node" "C:\\work\\shop\\node_modules\\vite\\bin\\vite.js" --port 5173', Started: 5 },
    { ProcessId: 11, ParentProcessId: 999, Name: "node.exe", CommandLine: "node C:/work/shop/api/server.js", Started: 3 },
    { ProcessId: 12, ParentProcessId: 1, Name: "Zed.exe", CommandLine: "Zed.exe C:\\work\\shop", Started: 1 },
    { ProcessId: 13, ParentProcessId: 1, Name: "node.exe", CommandLine: "node C:\\elsewhere\\x.js", Started: 1 },
    { ProcessId: 14, ParentProcessId: 1, Name: "node.exe", CommandLine: "node C:\\work\\shop\\script.js", Started: 1 },
    { ProcessId: 1, ParentProcessId: 0, Name: "explorer.exe", CommandLine: "explorer", Started: 0 },
  ];
  const listening = [{ LocalPort: 5173, OwningProcess: 10 }, { LocalPort: 3000, OwningProcess: 11 }, { LocalPort: 3001, OwningProcess: 11 }, { LocalPort: 9000, OwningProcess: 12 }, { LocalPort: 9001, OwningProcess: 13 }];

  test("only programs that listen on a port and run from a project are listed, orphans first", () => {
    const found = pickServers(processes, listening, ["C:\\work\\shop"]);
    expect(found.map((s) => [s.pid, s.ports, s.orphan])).toEqual([[11, [3000, 3001], true], [10, [5173], false]]);
    expect(found[0]!.project).toBe("C:\\work\\shop");
  });
});

describe("daily digest", () => {
  test("a repository's log that takes too long is left out instead of holding the digest up", async () => {
    const repo = join(import.meta.dir, "..");
    expect((await commitsIn(repo, 0, Date.now() + 86_400_000)).length).toBeGreaterThan(0);
    const started = Date.now();
    expect(await commitsIn(repo, 0, Date.now() + 86_400_000, 0)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test("a session's folder on another computer is never looked at, and starts no git", async () => {
    for (const repo of ["\\\\h\\s", "//h/s", "\\/h/s", "\\\\?\\UNC\\h\\s", "relative\\path", ""]) {
      const started = performance.now();
      expect(await commitsIn(repo, 0, Date.now() + 86_400_000), repo).toEqual([]);
      expect(performance.now() - started, repo).toBeLessThan(50);
    }
  });

  test("a day is a local calendar day", () => {
    const { date, from, to } = dayRange("2026-12-16");
    expect(date).toBe("2026-12-16");
    expect(new Date(from).getHours()).toBe(0);
    expect(to - from).toBeGreaterThan(22 * 3_600_000);
    expect(dayRange("nonsense").date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test("groups what was asked, done and committed by project, and leaves out other days", async () => {
    const { from } = dayRange("2026-12-16");
    const hour = 3_600_000;
    const session = (over: Partial<Session>): Session => ({ id: "s", provider: "claude", cwd: "C:\\work\\shop", project: "shop", startedAt: from + hour, lastAt: from + 2 * hour, tokens: 1000, delegated: false, prompts: [{ t: from + hour, text: "Build the checkout" }, { t: from + 2 * hour, text: "Now the emails" }], ...over });
    const task = (over: Partial<Task>): Task => ({ id: "t1", title: "Icons", agent: "codex", status: "done", cwd: "C:\\work\\shop", endedAt: from + 3 * hour, ...over }) as Task;
    const digest = await buildDigest({
      sessions: [
        session({}),
        session({ id: "old", startedAt: from - 30 * hour, lastAt: from - 29 * hour, prompts: [{ t: from - 30 * hour, text: "Yesterday" }] }),
        session({ id: "del", delegated: true }),
        session({ id: "blog", cwd: "C:\\work\\blog", project: "blog", prompts: [{ t: from + hour, text: "Write a post" }], tokens: 50 }),
      ],
      tasks: [task({}), task({ id: "t2", title: "Old", endedAt: from - hour }), task({ id: "t3", title: "Review: Icons", reviewOf: "t1" })],
      live: [],
      commits: async (repo) => (repo.endsWith("shop") ? [{ hash: "abc1234", subject: "Add checkout", author: "Me", at: from + 4 * hour }] : []),
    }, "2026-12-16");
    expect(digest.date).toBe("2026-12-16");
    expect(digest.projects.map((p) => p.name)).toEqual(["shop", "blog"]);
    const shop = digest.projects[0]!;
    expect(shop.sessions).toEqual([{ provider: "claude", title: "Build the checkout", prompts: 2, tokens: 1000, lastAt: from + 2 * hour }]);
    expect(shop.tasks.map((t) => t.title)).toEqual(["Icons"]);
    expect(shop.commits.map((c) => c.subject)).toEqual(["Add checkout"]);
    expect(digest.totals).toEqual({ sessions: 2, tasks: 1, commits: 1, tokens: 1050 });
  });
});
