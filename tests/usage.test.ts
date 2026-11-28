import "./home";
import { describe, expect, test } from "bun:test";
import { parseClaude, parseCodex, parseCursor } from "../src/usage";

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
});
