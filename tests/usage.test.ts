import "./home";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cursorAgentToken, parseClaude, parseCodex, parseCursor } from "../src/usage";

describe("Claude usage", () => {
  test("reads the limits list and puts the session window first", () => {
    const windows = parseClaude({
      limits: [
        { kind: "weekly_all", percent: 80, resets_at: "2026-12-01T04:59:59Z" },
        { kind: "session", percent: 28, resets_at: "2026-11-28T14:59:59Z" },
      ],
    });
    expect(windows.map((w) => w.id)).toEqual(["session", "weekly_all"]);
    expect(windows[0]!.used).toBeCloseTo(0.28);
    expect(windows[0]!.windowMs).toBe(5 * 3_600_000);
    expect(windows[1]!.windowMs).toBe(168 * 3_600_000);
  });

  test("does not list the same window twice when it appears in both shapes", () => {
    const windows = parseClaude({
      limits: [{ kind: "weekly_all", percent: 80, resets_at: "2026-12-01T04:59:59Z" }],
      seven_day: { utilization: 80, resets_at: "2026-12-01T04:59:59Z" },
      five_hour: { utilization: 12, resets_at: "2026-11-28T14:59:59Z" },
    });
    expect(windows.map((w) => w.label)).toEqual(["Session (5h)", "Weekly (all models)"]);
  });

  test("skips entries without a reset time and clamps out-of-range values", () => {
    const windows = parseClaude({ limits: [{ kind: "session", percent: 140, resets_at: "2026-11-28T14:59:59Z" }, { kind: "weekly_all", percent: 10 }] });
    expect(windows).toHaveLength(1);
    expect(windows[0]!.used).toBe(1);
  });

  test("tolerates an empty or unexpected reply", () => {
    expect(parseClaude(undefined)).toEqual([]);
    expect(parseClaude({ limits: "nope" })).toEqual([]);
  });
});

describe("Codex usage", () => {
  test("labels windows by their length and converts reset times", () => {
    const now = 1_800_000_000_000;
    const windows = parseCodex({
      rate_limit: {
        primary_window: { used_percent: 8, limit_window_seconds: 18_000, reset_at: 1_800_010_000 },
        secondary_window: { used_percent: 14, limit_window_seconds: 604_800, reset_after_seconds: 3600 },
      },
    }, now);
    expect(windows.map((w) => w.label)).toEqual(["Session (5h)", "Weekly"]);
    expect(windows[0]!.resetsAt).toBe(1_800_010_000_000);
    expect(windows[1]!.resetsAt).toBe(now + 3_600_000);
    expect(windows[1]!.windowMs).toBe(604_800_000);
  });

  test("returns nothing when no window is reported", () => {
    expect(parseCodex({ rate_limit: {} })).toEqual([]);
  });
});

describe("Cursor usage", () => {
  test("treats 0% as a reading, and lists on-demand only when it has a limit", () => {
    const { windows } = parseCursor({
      billingCycleEnd: "2026-12-10T00:00:00Z",
      individualUsage: { plan: { totalPercentUsed: 0, apiPercentUsed: 0 }, onDemand: { enabled: true, used: 5, limit: 20 } },
    });
    expect(windows.map((w) => [w.id, w.used])).toEqual([["included", 0], ["on_demand", 0.25]]);
  });

  test("explains an empty reading", () => {
    expect(parseCursor({ isUnlimited: true, membershipType: "ultra" }).note).toContain("Unlimited");
  });

  test("uses the agent CLI's own sign-in, opened once until it changes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-cursor-"));
    expect(await cursorAgentToken(dir)).toBeUndefined(); // never signed in
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ storedIn: "os-secret-store" }));
    writeFileSync(join(dir, "auth.dpapi"), JSON.stringify({ version: 1, dpapi: "c2VhbGVk" }));
    let opened = 0;
    const decrypt = async (sealed: string) => (opened++, JSON.stringify({ accessToken: `token-for-${sealed}`, refreshToken: "r" }));
    expect(await cursorAgentToken(dir, decrypt)).toBe("token-for-c2VhbGVk");
    expect(await cursorAgentToken(dir, decrypt)).toBe("token-for-c2VhbGVk");
    expect(opened).toBe(1);
    // Signed in again: the file changes, and it is opened again.
    writeFileSync(join(dir, "auth.dpapi"), JSON.stringify({ version: 1, dpapi: "bmV3" }));
    utimesSync(join(dir, "auth.dpapi"), new Date(), new Date(Date.now() + 5000));
    expect(await cursorAgentToken(dir, decrypt)).toBe("token-for-bmV3");
    // A store that cannot be opened is no sign-in, not a failure.
    utimesSync(join(dir, "auth.dpapi"), new Date(), new Date(Date.now() + 10_000));
    expect(await cursorAgentToken(dir, async () => { throw new Error("no"); })).toBeUndefined();
    // Where the CLI keeps the token in the file itself.
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ accessToken: "plain" }));
    expect(await cursorAgentToken(dir)).toBe("plain");
  });
});

describe("refreshing on a schedule", () => {
  const { UsageService } = require("../src/usage") as typeof import("../src/usage");
  const windows = [{ id: "session", label: "Session (5h)", used: 0.4, resetsAt: Date.now() + 3_600_000 }];
  const make = (read: () => Promise<any>, interval = 1500) => {
    let calls = 0;
    const service = new UsageService(() => interval, { claude: () => { calls++; return read(); } });
    return { service, tick: () => (service as any).tick() as Promise<void>, calls: () => calls };
  };

  test("a reading is taken again once the interval has passed, not before", async () => {
    const { service, tick, calls } = make(async () => ({ windows }));
    await tick();
    await tick();
    expect(calls()).toBe(1);
    expect(service.all()[0]).toMatchObject({ status: "ok" });
    await Bun.sleep(1700);
    await tick();
    expect(calls()).toBe(2);
  });

  test("a failed read keeps the last reading, marks it old, and is tried again after one interval", async () => {
    let fail = false;
    const { service, tick, calls } = make(async () => { if (fail) throw new Error("no network"); return { windows }; });
    await tick();
    const first = service.all()[0]!.fetchedAt;
    fail = true;
    await Bun.sleep(1700);
    await tick();
    expect(service.all()[0]).toMatchObject({ status: "stale", note: "no network", fetchedAt: first });
    fail = false;
    await Bun.sleep(1700);
    await tick();
    expect(calls()).toBe(3);
    expect(service.all()[0]!.status).toBe("ok");
    expect(service.all()[0]!.fetchedAt).toBeGreaterThan(first);
  });

  test("after the computer was asleep everything is read at once, whatever was scheduled", async () => {
    const { service, tick, calls } = make(async () => ({ windows }), 3_600_000);
    await tick();
    await tick();
    expect(calls()).toBe(1);
    (service as any).lastTick = Date.now() - 5 * 60_000;
    await tick();
    expect(calls()).toBe(2);
  });
});

describe("between readings", () => {
  const { UsageService } = require("../src/usage") as typeof import("../src/usage");
  const resetsAt = Date.now() + 3_600_000;
  const at = (used: number) => [{ id: "session", label: "Session (5h)", used, resetsAt }];
  const make = () => {
    let used = 0.1;
    let fail = false;
    let counter = 0;
    const service = new UsageService(() => 1, { claude: async () => { if (fail) throw new Error("rate limited"); return { windows: at(used) }; } }, () => true, { claude: async () => counter });
    const tick = async () => { (service as any).nextDue = {}; await (service as any).tick(); };
    const quiet = () => (service as any).estimate("claude") as Promise<boolean>;
    return { service, tick, quiet, set: (u: number, c: number) => { used = u; counter = c; }, use: (c: number) => { counter = c; }, fail: (on: boolean) => { fail = on; } };
  };

  test("the limit follows local use once a rate has been learned, and a reading corrects it", async () => {
    const s = make();
    await s.tick(); // 10% at 0
    s.set(0.2, 1000);
    await s.tick(); // learns 0.1 per 1000
    s.use(1500);
    expect(await s.quiet()).toBe(true);
    expect(s.service.all()[0]!.windows[0]).toMatchObject({ estimated: true });
    expect(s.service.all()[0]!.windows[0]!.used).toBeCloseTo(0.25, 5);
    expect(s.service.all()[0]!.status).toBe("ok");
    s.set(0.22, 1500);
    await s.tick();
    expect(s.service.all()[0]!.windows[0]).toMatchObject({ used: 0.22 });
    expect(s.service.all()[0]!.windows[0]!.estimated).toBeUndefined();
  });

  test("a provider that asks for a pause is shown as estimated, not as old", async () => {
    const s = make();
    await s.tick();
    s.set(0.2, 1000);
    await s.tick();
    s.fail(true);
    s.use(2000);
    await s.tick(); // the failed read marks it old
    expect(s.service.all()[0]!.status).toBe("stale");
    await s.quiet();
    expect(s.service.all()[0]!.status).toBe("estimated");
    expect(s.service.all()[0]!.windows[0]!.used).toBeCloseTo(0.3, 5);
  });

  test("small rises teach nothing, and nothing is guessed without a rate", async () => {
    const s = make();
    await s.tick();
    s.set(0.11, 1000);
    await s.tick();
    s.use(5000);
    await s.quiet();
    expect(s.service.all()[0]!.windows[0]).toMatchObject({ used: 0.11 });
    expect(s.service.all()[0]!.windows[0]!.estimated).toBeUndefined();
  });

  test("a window that reset starts learning again", async () => {
    const s = make();
    await s.tick();
    s.set(0.5, 1000);
    await s.tick(); // 0.4 per 1000
    s.set(0.02, 2000); // went down: reset
    await s.tick();
    s.set(0.12, 4000); // 0.1 per 2000 since the reset
    await s.tick();
    const rate = (s.service as any).rates["claude|session"];
    expect(rate).toBeCloseTo(0.0004 * 0.5 + 0.00005 * 0.5, 10);
  });
});

describe("local Claude use", () => {
  const { ClaudeActivity, weighOf } = require("../src/activity") as typeof import("../src/activity");
  const { mkdtempSync, mkdirSync, appendFileSync, writeFileSync } = require("node:fs") as typeof import("node:fs");
  const { join } = require("node:path") as typeof import("node:path");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const answer = (id: string, output: number, model = "claude-sonnet-5-5") => JSON.stringify({ type: "assistant", message: { id, model, usage: { input_tokens: 10, output_tokens: output } } }) + "\n";

  test("weighs output and bigger models more", () => {
    expect(weighOf({ input_tokens: 100 }, "claude-sonnet")).toBe(100);
    expect(weighOf({ output_tokens: 100 }, "claude-sonnet")).toBe(500);
    expect(weighOf({ input_tokens: 300 }, "claude-haiku")).toBeCloseTo(100);
    expect(weighOf(undefined, "x")).toBe(0);
  });

  test("counts only what is added after it started, once per answer, in sessions and sub-agents", async () => {
    const root = mkdtempSync(join(tmpdir(), "sy-activity-"));
    const project = join(root, "proj");
    mkdirSync(join(project, "s1", "subagents"), { recursive: true });
    writeFileSync(join(project, "s1.jsonl"), answer("old", 1000)); // before the start: not counted
    // Clear margins on both sides of the start: file times and Date.now() can fall in the same millisecond.
    await Bun.sleep(60);
    const activity = new ClaudeActivity(root, Date.now()); // files above were born before
    await Bun.sleep(60);
    (activity as any).lastLook = 0;
    expect(await activity.counter()).toBe(0);
    // The sub-agent log below has to be born after the start by the file system's clock, which is coarser than Date.now().
    await Bun.sleep(30);
    appendFileSync(join(project, "s1.jsonl"), answer("a", 10) + answer("a", 20)); // same answer, extended
    writeFileSync(join(project, "s1", "subagents", "agent-x.jsonl"), answer("b", 2));
    (activity as any).lastLook = 0;
    const total = await activity.counter();
    // The sub-agent log was created after the start, so it counts from its beginning.
    expect(total).toBe(10 + 5 * 20 + 10 + 5 * 2);
    // A line still being written is left for later.
    appendFileSync(join(project, "s1.jsonl"), answer("c", 1).trimEnd());
    (activity as any).lastLook = 0;
    expect(await activity.counter()).toBe(total);
    appendFileSync(join(project, "s1.jsonl"), "\n");
    (activity as any).lastLook = 0;
    expect(await activity.counter()).toBe(total + 15);
  });

  test("lists a folder again only when it changed, and looks at a quiet log once a minute", async () => {
    const { utimesSync } = require("node:fs") as typeof import("node:fs");
    const root = mkdtempSync(join(tmpdir(), "sy-activity-"));
    const project = join(root, "proj");
    mkdirSync(project, { recursive: true });
    const log = join(project, "old.jsonl");
    writeFileSync(log, answer("x", 1));
    const hoursAgo = (Date.now() - 2 * 3_600_000) / 1000;
    utimesSync(log, hoursAgo, hoursAgo);
    // Created before Switchyard "started": a file's creation time can be stamped a few milliseconds
    // ahead of Date.now() (it did on the build machine), so the start is set clearly after it.
    await Bun.sleep(200);
    const activity = new ClaudeActivity(root, Date.now());
    (activity as any).lastLook = 0;
    expect(await activity.counter()).toBe(0);
    const listing = (activity as any).listings.get(project);
    expect(listing.names).toEqual(["old.jsonl"]);
    // A second look reuses the listing, and leaves the quiet log alone.
    (activity as any).lastLook = 0;
    await activity.counter();
    expect((activity as any).listings.get(project)).toBe(listing);
    const checked = (activity as any).files.get(log).checkedAt;
    (activity as any).lastLook = 0;
    await activity.counter();
    expect((activity as any).files.get(log).checkedAt).toBe(checked);
    // The quiet log wakes up: it is caught up at its next minute's look.
    appendFileSync(log, answer("y", 2));
    utimesSync(log, hoursAgo, hoursAgo);
    (activity as any).files.get(log).checkedAt = Date.now() - 61_000;
    (activity as any).lastLook = 0;
    expect(await activity.counter()).toBe(10 + 5 * 2);
    // A new log changes the folder, so it is listed again and seen.
    await Bun.sleep(30);
    writeFileSync(join(project, "new.jsonl"), answer("z", 1));
    (activity as any).lastLook = 0;
    expect(await activity.counter()).toBe(10 + 5 * 2 + 15);
  });
});
