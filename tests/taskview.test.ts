// What managers are told about a task: the MCP tools' answers and the command line read from here.
import { describe, expect, test } from "bun:test";
import { activity, liveLine, resultText, statusText, waitsText } from "../src/taskview";
import type { Task } from "../src/types";

const task = (over: Partial<Task> = {}): Task => ({
  id: "t1", title: "Fix the cart", prompt: "Fix the cart", agent: "codex", routeReason: "chosen by manager", status: "running", manager: "claude",
  depth: 1, cwd: "C:\\repo", createdAt: Date.now() - 120_000, startedAt: Date.now() - 100_000, turns: 1, output: "", filesChanged: [], toolCalls: 3,
  log: [], changes: [], ...over,
});

describe("a task's result", () => {
  test("says what changed, how the check went, where the work is and what to do next", () => {
    const text = resultText(task({
      status: "done", endedAt: Date.now(), output: "Fixed it.",
      filesChanged: ["C:\\repo\\src\\cart.ts"], check: { command: "bun test", status: "passed" },
    }), "C:\\reports\\t1.md");
    expect(text).toContain("Task t1 [done]");
    expect(text).toContain("Files changed (1):\n- src\\cart.ts");
    expect(text).toContain("Check (bun test): passed.");
    expect(text).toContain("Written report: C:\\reports\\t1.md");
    expect(text).toContain('task_message with id "t1"');
    expect(text).toEndWith("Report from codex:\nFixed it.");
  });

  test("an isolated copy is named with its branch, and the user is to apply it", () => {
    const text = resultText(task({ status: "done", endedAt: Date.now(), worktree: { repo: "C:\\repo", path: "C:\\copies\\t1", branch: "switchyard/t1", base: "abc", state: "active", files: ["a.ts", "b.ts"], summary: "2 files changed" } }));
    expect(text).toContain("Files changed (2):\n- a.ts\n- b.ts");
    expect(text).toContain("branch switchyard/t1");
    expect(text).toContain("applies it in the Switchyard app");
  });

  test("a very long report is cut from the front, keeping the summary at its end", () => {
    const text = resultText(task({ status: "done", endedAt: Date.now(), output: `${"x".repeat(50_000)}THE SUMMARY` }));
    expect(text.length).toBeLessThan(21_500);
    expect(text).toContain("characters are cut");
    expect(text).toEndWith("THE SUMMARY");
  });

  test("a question or a pause tells the manager that waiting again will hold, so it does not ask in a loop", () => {
    expect(resultText(task({ status: "needs_approval", pendingPermission: { id: "a1", title: "Run npm install", detail: "$ npm install", options: [] } }))).toContain("Waiting again returns once it is answered");
    expect(resultText(task({ status: "paused", paused: { at: Date.now(), from: "running" } }))).toContain("Waiting again returns only once");
  });

  test("a task cut off by a restart, or stopped, says how to continue it", () => {
    expect(resultText(task({ status: "interrupted", sessionId: "s", error: "The service stopped while this task was working." }))).toContain('task_message with id "t1" continues it');
    expect(resultText(task({ status: "failed", error: "You've hit your limit", limitHit: true }))).toContain("Delegate the work to another agent");
  });
});

describe("what a task is doing now", () => {
  test("a tool call still running is named, with how long it has run", () => {
    const now = Date.now();
    const t = task({ log: [{ t: now - 9000, type: "text", text: "Let me run the tests." }, { t: now - 5000, type: "tool", text: "bun test", status: "in_progress" }] });
    const doing = activity(t);
    expect(doing.now).toBe("running a tool: bun test");
    expect(doing.since).toBe(now - 5000);
  });

  test("a long silence is pointed out, and the plan's progress is shown", () => {
    const t = task({ log: [{ t: Date.now() - 300_000, type: "tool", text: "Edit cart.ts", status: "completed" }], plan: [{ content: "Read", status: "completed" }, { content: "Fix", status: "in_progress" }, { content: "Test", status: "pending" }] });
    const text = statusText(t);
    expect(text).toContain("Nothing new from the agent for 5m00s.");
    expect(text).toContain("Its plan: 1 of 3 steps done; now: Fix");
  });

  test("a task that waits for approval says for what", () => {
    expect(activity(task({ status: "needs_approval", pendingPermission: { id: "a", title: "Push", detail: "$ git push", options: [] } })).now).toBe('waiting for the user to approve "Push" ($ git push)');
  });
});

describe("what something waits on", () => {
  test("strings, objects and lists of them all read as one line", () => {
    expect(waitsText(undefined)).toBeUndefined();
    expect(waitsText([])).toBeUndefined();
    expect(waitsText("a sub-agent")).toBe("a sub-agent");
    expect(waitsText([{ id: "w1", title: "bun test", since: Date.now() - 65_000 }, { kind: "subagent" }])).toBe("bun test [w1] for 65s; subagent");
  });

  test("a live agent line has its id, state, place, last activity and waits", () => {
    const line = liveLine({ id: "claude:s1", provider: "claude", kind: "session", state: "working", title: "Cart", projectName: "shop", activity: "Edit cart.ts", lastAt: Date.now() - 3000, source: "terminal", waits: [{ id: "b1", title: "npm run dev" }] });
    expect(line).toContain("claude:s1  working  terminal in shop: Cart");
    expect(line).toContain("last: Edit cart.ts (3s ago)");
    expect(line).toContain("waiting on: npm run dev [b1]");
  });
});
