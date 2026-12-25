import "./home";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentConfig, Config } from "../src/config";
import { HELPER_MARK, isHelperPrompt, promptText, scanClaude, scanCodex, searchSessions, type Session } from "../src/insights";
import { PlanError, parseDraft } from "../src/plans";
import { Scheduler, nextRun } from "../src/schedules";
import { applySuggestion, isClean, routingStats, tasksPerDay } from "../src/stats";
import type { CreateTaskRequest, Task } from "../src/types";

const at = (text: string) => new Date(text).getTime();

describe("schedule times", () => {
  test("daily: later today if the time is still ahead, otherwise tomorrow", () => {
    expect(nextRun({ every: "day", time: "18:00", weekday: 1, hours: 6 }, at("2026-11-28T10:00:00"))).toBe(at("2026-11-28T18:00:00"));
    expect(nextRun({ every: "day", time: "18:00", weekday: 1, hours: 6 }, at("2026-11-28T18:00:00"))).toBe(at("2026-11-29T18:00:00"));
  });

  test("weekdays skips the weekend", () => {
    // 2026-11-27 is a Friday.
    expect(nextRun({ every: "weekdays", time: "09:00", weekday: 1, hours: 6 }, at("2026-11-27T09:30:00"))).toBe(at("2026-11-30T09:00:00"));
  });

  test("weekly lands on the chosen day", () => {
    // Wednesday is 3; from Saturday the 28th the next one is December 2nd.
    expect(nextRun({ every: "week", time: "07:15", weekday: 3, hours: 6 }, at("2026-11-28T12:00:00"))).toBe(at("2026-12-02T07:15:00"));
  });

  test("every N hours counts from now", () => {
    const from = at("2026-11-28T12:00:00");
    expect(nextRun({ every: "hours", time: "00:00", weekday: 1, hours: 4 }, from)).toBe(from + 4 * 3_600_000);
  });
});

describe("scheduler", () => {
  const folder = mkdtempSync(join(tmpdir(), "switchyard-sched-"));
  const make = (clock: { now: number }, active = false) => {
    const created: CreateTaskRequest[] = [];
    const scheduler = new Scheduler((request) => { created.push(request); return { id: `t${created.length}` } as Task; }, () => active, () => clock.now);
    return { scheduler, created };
  };

  test("a due schedule starts its task once and moves to its next slot", () => {
    const clock = { now: at("2026-11-28T10:00:00") };
    const { scheduler, created } = make(clock);
    const [saved] = scheduler.save([{ name: "Nightly review", prompt: "Review today's changes.", cwd: folder, every: "day", time: "18:00", agent: "codex", kind: "review" }]);
    expect(saved!.nextRunAt).toBe(at("2026-11-28T18:00:00"));
    scheduler.tick();
    expect(created).toHaveLength(0);
    clock.now = at("2026-11-28T18:00:20");
    scheduler.tick();
    scheduler.tick();
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ title: "Nightly review", agent: "codex", kind: "review", manager: "schedule" });
    expect(scheduler.list()[0]!.nextRunAt).toBe(at("2026-11-29T18:00:00"));
  });

  test("a run is skipped while the previous one is still working, and a disabled schedule never runs", () => {
    const clock = { now: at("2026-11-28T10:00:00") };
    const { scheduler, created } = make(clock, true);
    scheduler.save([
      { name: "Hourly", prompt: "p", cwd: folder, every: "hours", hours: 1 },
      { name: "Off", prompt: "p", cwd: folder, every: "hours", hours: 1, enabled: false },
    ]);
    clock.now += 3_700_000;
    scheduler.tick();
    expect(created).toHaveLength(1);
    clock.now += 3_700_000;
    scheduler.tick();
    expect(created).toHaveLength(1);
    expect(scheduler.list()[0]!.lastNote).toContain("still working");
  });

  test("an invalid schedule is refused", () => {
    const { scheduler } = make({ now: Date.now() });
    expect(() => scheduler.save([{ prompt: "", cwd: folder }])).toThrow(/needs a task/);
    expect(() => scheduler.save([{ prompt: "p", cwd: "Z:\\nope" }])).toThrow(/does not exist/);
  });
});

describe("routing statistics", () => {
  const agent = (over: Partial<AgentConfig>): AgentConfig => ({ enabled: true, label: "", description: "", kinds: [], never: [], options: {}, permissions: "allow", ...over });
  const config = {
    default_agent: "claude",
    agents: { claude: agent({ label: "Claude", kinds: ["backend"], never: ["image"] }), codex: agent({ label: "Codex", kinds: ["ui"] }) },
  } as unknown as Config;
  let n = 0;
  const task = (over: Partial<Task>): Task => ({ id: `t${n++}`, status: "done", turns: 1, agent: "claude", kind: "backend", createdAt: 0, startedAt: 1000, endedAt: 61_000, ...over }) as Task;

  test("a clean task is one whose first attempt stood", () => {
    expect(isClean(task({}))).toBe(true);
    expect(isClean(task({ firstCheck: "failed" }))).toBe(false);
    expect(isClean(task({ turns: 2 }))).toBe(false);
    expect(isClean(task({ status: "failed" }))).toBe(false);
  });

  test("suggests moving a kind when another agent is clearly better, with enough tasks on both sides", () => {
    const tasks = [
      ...Array.from({ length: 5 }, (_, i) => task({ agent: "claude", firstCheck: i < 4 ? "failed" : "passed" })),
      ...Array.from({ length: 5 }, () => task({ agent: "codex" })),
      task({ agent: "codex", status: "cancelled" }),
      task({ agent: "codex", reviewOf: "x" }),
    ];
    const stats = routingStats(tasks, config);
    expect(stats.sample).toBe(10);
    expect(stats.cells.find((c) => c.agent === "codex")).toMatchObject({ tasks: 5, clean: 5, medianMs: 60_000 });
    expect(stats.suggestions).toHaveLength(1);
    expect(stats.suggestions[0]).toMatchObject({ kind: "backend", from: "claude", to: "codex" });
    const changed = applySuggestion(config, "backend", "codex");
    expect(changed.agents.codex!.kinds).toEqual(["backend", "ui"]);
    expect(changed.agents.claude!.kinds).toEqual([]);
  });

  test("too few tasks, or a kind the other agent must never get, yields no suggestion", () => {
    const few = [task({ agent: "claude", firstCheck: "failed" }), task({ agent: "codex" })];
    expect(routingStats(few, config).suggestions).toHaveLength(0);
    const images = [...Array.from({ length: 5 }, () => task({ agent: "codex", kind: "image", status: "failed" })), ...Array.from({ length: 5 }, () => task({ agent: "claude", kind: "image" }))];
    const withImage = { ...config, agents: { ...config.agents, codex: agent({ label: "Codex", kinds: ["ui", "image"] }) } } as Config;
    expect(routingStats(images, withImage).suggestions).toHaveLength(0);
  });

  test("tasks are counted on the local day they started, reviews and older years left out", () => {
    const now = new Date(2026, 5, 15, 12, 0).getTime();
    const on = (month: number, day: number, hour: number, more: Partial<Task> = {}) => task({ createdAt: 0, startedAt: new Date(2026, month, day, hour).getTime(), ...more });
    const days = tasksPerDay([on(5, 15, 0), on(5, 15, 11, { status: "failed" }), on(5, 14, 23), on(5, 14, 9, { reviewOf: "x" }), on(5, 15, 13), on(-14, 1, 9)], now);
    expect(days).toEqual([{ date: "2026-06-14", tasks: 1, failed: 0 }, { date: "2026-06-15", tasks: 2, failed: 1 }]);
  });
});

describe("plan drafts", () => {
  const kinds = ["ui", "backend", "review"];

  test("reads JSON wrapped in prose, keeps only earlier steps as dependencies, and drops unknown kinds", () => {
    const reply = 'Here is the plan:\n```json\n{"steps":[{"title":"API","kind":"backend","dependsOn":[],"prompt":"Build the API."},{"title":"Page","kind":"UI","dependsOn":[1,2,7],"prompt":"Build the page."},{"title":"Polish","kind":"sparkle","dependsOn":["2"],"prompt":"Polish it."}]}\n```\nDone.';
    const steps = parseDraft(reply, kinds);
    expect(steps.map((s) => [s.title, s.kind, s.dependsOn])).toEqual([["API", "backend", []], ["Page", "ui", ["s1"]], ["Polish", "", ["s2"]]]);
  });

  test("refuses a reply with no plan in it", () => {
    expect(() => parseDraft("I could not work that out.", kinds)).toThrow(PlanError);
    expect(() => parseDraft('{"steps":[{"title":"x"}]}', kinds)).toThrow(/no usable steps/);
  });
});

describe("session history", () => {
  test("typed prompts are kept; wrappers and tool results are not", () => {
    expect(promptText("  Fix the checkout\n bug ")).toBe("Fix the checkout bug");
    expect(promptText("<command-name>/model</command-name>")).toBe("");
    expect(promptText([{ type: "tool_result", content: "x" }])).toBe("");
    expect(promptText([{ type: "text", text: "Why is it slow?" }])).toBe("Why is it slow?");
  });

  test("reads a Claude session and a Codex rollout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-logs-"));
    const claude = join(dir, "abc-123.jsonl");
    writeFileSync(claude, [
      { type: "user", isMeta: true, timestamp: "2026-11-27T10:00:00Z", cwd: "C:\\work\\shop", message: { content: "<local-command-caveat>ignore</local-command-caveat>" } },
      { type: "user", timestamp: "2026-11-27T10:00:05Z", cwd: "C:\\work\\shop", message: { content: "Fix the checkout bug" } },
      { type: "assistant", timestamp: "2026-11-27T10:00:09Z", cwd: "C:\\work\\shop", message: { id: "m1", usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 5000, output_tokens: 40 } } },
      { type: "assistant", timestamp: "2026-11-27T10:00:10Z", cwd: "C:\\work\\shop", message: { id: "m1", usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 5000, output_tokens: 90 } } },
      { type: "user", timestamp: "2026-11-27T10:05:00Z", cwd: "C:\\work\\shop", message: { content: [{ type: "tool_result", content: "ok" }] } },
    ].map((l) => JSON.stringify(l)).join("\n"));
    const c = await scanClaude(claude);
    expect(c.session).toMatchObject({ id: "abc-123", provider: "claude", cwd: "C:\\work\\shop", tokens: 200, delegated: false });
    expect(c.session!.prompts.map((p) => p.text)).toEqual(["Fix the checkout bug"]);

    const codex = join(dir, "rollout-x.jsonl");
    writeFileSync(codex, [
      { type: "session_meta", timestamp: "2026-11-27T11:00:00Z", payload: { id: "cx-9", cwd: "C:\\work\\shop", originator: "switchyard" } },
      { type: "response_item", timestamp: "2026-11-27T11:00:01Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>x</environment_context>" }] } },
      { type: "response_item", timestamp: "2026-11-27T11:00:02Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Build the pricing page" }] } },
      { type: "event_msg", timestamp: "2026-11-27T11:00:30Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 } } } },
    ].map((l) => JSON.stringify(l)).join("\n"));
    const x = await scanCodex(codex);
    expect(x.session).toMatchObject({ id: "cx-9", provider: "codex", tokens: 250, delegated: true });
    expect(x.session!.prompts.map((p) => p.text)).toEqual(["Build the pricing page"]);
  });

  test("Switchyard's own helper jobs are marked and never listed as the user's", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-logs-"));
    const log = join(dir, "helper-1.jsonl");
    writeFileSync(log, [
      { type: "user", timestamp: "2026-11-27T10:00:05Z", cwd: "C:\\work\\shop", message: { content: `${HELPER_MARK}\n\nWrite a commit message for this diff` } },
      { type: "assistant", timestamp: "2026-11-27T10:00:09Z", cwd: "C:\\work\\shop", message: { id: "m1", usage: { input_tokens: 10, output_tokens: 40 } } },
    ].map((l) => JSON.stringify(l)).join("\n"));
    const scanned = await scanClaude(log);
    expect(scanned.session).toMatchObject({ helper: true, delegated: true });
    expect(isHelperPrompt(scanned.session!.prompts[0]!.text)).toBe(true);
    expect(isHelperPrompt("Write a commit message")).toBe(false);
    const session: Session = { ...scanned.session!, project: "shop" };
    expect(searchSessions([session], "", { delegated: true })).toEqual([]);
  });

  test("search matches every word, shows the matching prompt, and hides delegated sessions unless asked", () => {
    const session = (over: Partial<Session>): Session => ({ id: "1", provider: "claude", cwd: "C:\\work\\shop", project: "shop", startedAt: 1, lastAt: 2, tokens: 10, delegated: false, prompts: [{ t: 1, text: "Set up the project" }, { t: 2, text: "Why does checkout fail on Safari?" }], ...over });
    const all = [session({}), session({ id: "2", project: "blog", prompts: [{ t: 1, text: "Write a post about checkout flows" }] }), session({ id: "3", delegated: true })];
    const found = searchSessions(all, "checkout safari");
    expect(found.map((s) => s.id)).toEqual(["1"]);
    expect(found[0]).toMatchObject({ title: "Set up the project", match: "Why does checkout fail on Safari?", turns: 2 });
    expect(searchSessions(all, "").map((s) => s.id)).toEqual(["1", "2"]);
    expect(searchSessions(all, "", { delegated: true })).toHaveLength(3);
    expect(searchSessions(all, "checkout", { project: "blog" }).map((s) => s.id)).toEqual(["2"]);
  });
});
