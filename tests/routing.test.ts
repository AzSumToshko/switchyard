import "./home";
import { describe, expect, test } from "bun:test";
import type { AgentConfig, Config } from "../src/config";
import { Hub, RoutingError, titleFrom } from "../src/hub";
import type { UsageSnapshot } from "../src/usage";

const agent = (over: Partial<AgentConfig>): AgentConfig => ({
  enabled: true, label: "", description: "", kinds: [], never: [], options: {}, permissions: "allow", command: ["node"], ...over,
});

const config: Config = {
  port: 47999, default_agent: "claude", max_depth: 2, max_concurrent: 2, idle_minutes: 1, usage_refresh_seconds: 30, read_usage: false, turn_timeout_minutes: 0, stuck_minutes: 0,
  wait_for_reset: true, notify_outside: true, auto_update: true, auto_resume: false, utility_agent: "codex", notify_url: "", notify_token: "",
  budget: { enabled: false, protect: "claude", keep_kinds: ["review"], effort: "medium" },
  remote: { enabled: false, port: 47998, screen: false, roots: [], device_days: 30 },
  agents: {
    claude: agent({ label: "Claude", kinds: ["backend", "review"], never: ["image"] }),
    codex: agent({ label: "Codex", kinds: ["ui", "image"] }),
    cursor: agent({ label: "Cursor", kinds: ["general"], enabled: false }),
  },
};

const limit = (provider: string, used: number): UsageSnapshot => ({
  provider, status: "ok", fetchedAt: Date.now(), note: "", windows: [{ id: "session", label: "Session (5h)", used }],
});

const hub = (limits: UsageSnapshot[] = [], over: Partial<Config> = {}) => new Hub({ ...config, ...over }, { command: "bun", args: [] }, () => limits);

describe("routing", () => {
  test("a kind goes to the agent that prefers it", () => {
    expect(hub().route({ kind: "image", manager: "claude" }).agent).toBe("codex");
    expect(hub().route({ kind: "backend", manager: "you" }).agent).toBe("claude");
  });

  test("an unknown kind falls back to the default agent", () => {
    expect(hub().route({ kind: "poetry", manager: "you" }).agent).toBe("claude");
  });

  test("the fallback is not the agent that is delegating", () => {
    expect(hub().route({ manager: "claude" }).agent).toBe("codex");
  });

  test("naming an agent for work it must never get is refused, with a pointer", () => {
    expect(() => hub().route({ agent: "claude", kind: "image", manager: "you" })).toThrow(/Use "codex" instead/);
  });

  test("a disabled or unknown agent is refused", () => {
    expect(() => hub().route({ agent: "cursor", manager: "you" })).toThrow(RoutingError);
    expect(() => hub().route({ agent: "nobody", manager: "you" })).toThrow(/Unknown agent/);
  });

  test("an agent with no quota left is skipped when another can take the work", () => {
    const routed = hub([limit("claude", 1)]).route({ kind: "backend", manager: "you" });
    expect(routed.agent).toBe("codex");
    expect(routed.reason).toContain("limit reached");
  });

  test("an exhausted agent is still used when it is the only one allowed", () => {
    // Only Codex may take image work, so its limit cannot route the task elsewhere.
    expect(hub([limit("codex", 1)]).route({ kind: "image", manager: "you" }).agent).toBe("codex");
  });

  test("the roster reports each agent's tightest limit", () => {
    const claude = hub([limit("claude", 0.42)]).agents().find((a) => a.id === "claude");
    expect(claude?.limit?.used).toBe(0.42);
  });
});

describe("create", () => {
  test("rejects an empty task and a missing folder without starting anything", () => {
    expect(() => hub().create({ prompt: "  ", cwd: process.cwd(), manager: "you" })).toThrow(/empty/);
    expect(() => hub().create({ prompt: "do it", cwd: "Z:\\does\\not\\exist", manager: "you" })).toThrow(/does not exist/);
  });

  test("an isolated task needs a git repository", () => {
    expect(() => hub().create({ prompt: "do it", cwd: process.env.SWITCHYARD_HOME!, manager: "you", isolate: true })).toThrow(/git repository/);
  });
});

describe("titleFrom", () => {
  test("uses the first sentence", () => {
    expect(titleFrom("Rework the pricing page hero. Then add plan cards.")).toBe("Rework the pricing page hero");
  });
  test("cuts long text at a word and marks the cut", () => {
    const title = titleFrom("You are producing the brand and illustration assets for a desktop application called Switchyard");
    expect(title.length).toBeLessThanOrEqual(65);
    expect(title.endsWith("…")).toBe(true);
    expect(title).not.toMatch(/\s…$/);
  });
  test("keeps a short single line as it is", () => {
    expect(titleFrom("cancel test")).toBe("cancel test");
  });
});
