// Finding agents that Switchyard did not start, from the logs their tools write.
import "./home";
import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DelegationReader, delegationOf, describeTool, readClaudeTail, readCodexTail, readDelegations, scanLive } from "../src/live";

const lines = (...entries: object[]) => entries.map((entry) => JSON.stringify(entry));
const at = (seconds: number) => new Date(Date.UTC(2026, 11, 16, 22, 0, seconds)).toISOString();
const base = { cwd: "C:\\work\\shop", gitBranch: "main", entrypoint: "sdk-ts" };
const assistant = (seconds: number, stop: string | null, content: object[]) => ({ type: "assistant", ...base, timestamp: at(seconds), message: { model: "claude-opus-5-5", stop_reason: stop, content } });
const user = (seconds: number, content: unknown) => ({ type: "user", ...base, timestamp: at(seconds), message: { content } });

describe("reading the end of a Claude Code log", () => {
  test("a tool call in flight means it is working, and says on what", () => {
    const seen = readClaudeTail(lines(
      user(1, "Fix the cart"),
      assistant(2, "tool_use", [{ type: "text", text: "Looking." }, { type: "tool_use", name: "Edit", input: { file_path: "C:\\work\\shop\\src\\cart\\totals.ts" } }]),
      { type: "ai-title", aiTitle: "Cart fix" },
      { type: "last-prompt", lastPrompt: "Fix the cart" },
    ));
    expect(seen).toMatchObject({ state: "working", activity: "Edit cart/totals.ts", cwd: "C:\\work\\shop", branch: "main", model: "claude-opus-5-5", entrypoint: "sdk-ts", title: "Cart fix", prompt: "Fix the cart" });
    expect(seen.lastAt).toBe(Date.parse(at(2)));
  });

  test("a tool result or a new prompt as the last line is still work in progress", () => {
    expect(readClaudeTail(lines(assistant(1, "tool_use", [{ type: "tool_use", name: "Bash", input: { command: "bun test" } }]), user(2, [{ type: "tool_result", content: "ok" }]))).state).toBe("working");
    expect(readClaudeTail(lines(assistant(1, "end_turn", [{ type: "text", text: "Done." }]), user(5, "Now the footer"))).state).toBe("working");
  });

  test("a finished answer means it waits, even with bookkeeping lines after it", () => {
    const seen = readClaudeTail(lines(
      assistant(1, "tool_use", [{ type: "tool_use", name: "Read", input: { file_path: "a.ts" } }]),
      user(2, [{ type: "tool_result", content: "x" }]),
      assistant(3, "end_turn", [{ type: "text", text: "All done." }]),
      { type: "system", subtype: "stop_hook_summary", timestamp: at(4) },
      { type: "api-request-route" },
    ));
    expect(seen.state).toBe("waiting");
  });

  test("a session whose turn is over but that left a command running is still working, until the command reports back", () => {
    const start = assistant(1, "tool_use", [{ type: "tool_use", id: "toolu_bg1", name: "Bash", input: { command: "gh run watch", description: "Wait for the release build", run_in_background: true } }]);
    const turnOver = [start, user(2, [{ type: "tool_result", tool_use_id: "toolu_bg1", content: "Command running in background with ID: b1" }]), assistant(3, "end_turn", [{ type: "text", text: "The build is running." }])];
    expect(readClaudeTail(lines(...turnOver))).toMatchObject({ state: "working", background: 1, activity: "In the background: Wait for the release build" });
    // The notice that it finished is written as its own record, naming the call.
    const reportedBack = readClaudeTail(lines(...turnOver, { type: "queue-operation", content: "<task-notification><tool-use-id>toolu_bg1</tool-use-id><status>completed</status></task-notification>" }, assistant(9, "end_turn", [{ type: "text", text: "Released." }])));
    expect(reportedBack.state).toBe("waiting");
    expect(reportedBack.background).toBeUndefined();
    // A command that outran its time limit was moved to the background without being asked to.
    const moved = readClaudeTail(lines(assistant(1, "tool_use", [{ type: "tool_use", id: "toolu_slow", name: "Bash", input: { command: "install" } }]), user(2, [{ type: "tool_result", tool_use_id: "toolu_slow", content: "Command did not complete within its 600s timeout and was moved to the background (ID: b2)." }]), assistant(3, "end_turn", [{ type: "text", text: "Still installing." }])));
    expect(moved).toMatchObject({ state: "working", background: 1 });
  });

  test("a line still being written, or an empty log, does not break the reading", () => {
    expect(readClaudeTail([...lines(assistant(1, "end_turn", [{ type: "text", text: "x" }])), '{"type":"assistant","message":{"con']).state).toBe("waiting");
    expect(readClaudeTail([])).toEqual({ state: "working", edits: [] });
  });

  test("a usage-limit notice in place of an answer means it was stopped by the limit", () => {
    const seen = readClaudeTail(lines(
      user(1, "Build it"),
      { type: "assistant", ...base, timestamp: at(9), isApiErrorMessage: true, error: "rate_limit", message: { model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text: "You've hit your 5-hour limit · resets 5pm (Europe/Sofia)" }] } },
    ));
    expect(seen).toMatchObject({ state: "limited", note: expect.stringContaining("resets 5pm") });
  });

  test("tool calls are described by what they point at", () => {
    expect(describeTool("Bash", { command: "npm run build", description: "Build the site" })).toBe("Bash Build the site");
    expect(describeTool("Grep", { pattern: "TODO" })).toBe("Grep TODO");
    expect(describeTool("TodoWrite", {})).toBe("TodoWrite");
  });
});

describe("reading the end of a Codex rollout", () => {
  const event = (seconds: number, type: string) => ({ type: "event_msg", timestamp: at(seconds), payload: { type } });
  const call = (seconds: number) => ({ type: "response_item", timestamp: at(seconds), payload: { type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch" } });

  test("between task_started and task_complete it is working", () => {
    expect(readCodexTail(lines(event(1, "task_started"), call(2), event(3, "token_count")))).toMatchObject({ state: "working", activity: expect.stringContaining("apply_patch") });
    expect(readCodexTail(lines(event(1, "task_started"), call(2), event(3, "task_complete"))).state).toBe("waiting");
    expect(readCodexTail(lines(event(1, "task_complete"), event(5, "task_started"))).state).toBe("working");
  });
});

describe("scanning for live agents", () => {
  const now = Date.parse(at(600));
  const touch = (path: string, secondsAgo: number) => utimesSync(path, new Date(now - secondsAgo * 1000), new Date(now - secondsAgo * 1000));

  function claudeHome() {
    const root = mkdtempSync(join(tmpdir(), "switchyard-live-"));
    const project = join(root, "C--work-shop");
    mkdirSync(join(project, "sess-1", "subagents"), { recursive: true });
    const write = (path: string, entries: object[], secondsAgo: number) => {
      writeFileSync(path, lines(...entries).join("\n"));
      touch(path, secondsAgo);
    };
    // The session has answered and waits; one sub-agent is mid-turn, one has finished, one finished long ago.
    write(join(project, "sess-1.jsonl"), [user(1, "Build checkout"), assistant(2, "end_turn", [{ type: "text", text: "Started two agents." }]), { type: "last-prompt", lastPrompt: "Build checkout" }], 200);
    const sub = join(project, "sess-1", "subagents");
    write(join(sub, "agent-aaa.jsonl"), [user(3, "Do payments"), assistant(4, "tool_use", [{ type: "tool_use", name: "Write", input: { file_path: "api/pay.ts" } }])], 20);
    writeFileSync(join(sub, "agent-aaa.meta.json"), JSON.stringify({ agentType: "general-purpose", description: "Payment adapter", worktreePath: "C:\\work\\shop\\.claude\\worktrees\\agent-aaa", worktreeBranch: "worktree-agent-aaa", model: "claude-opus-5-5" }));
    write(join(sub, "agent-bbb.jsonl"), [user(3, "Do emails"), assistant(5, "end_turn", [{ type: "text", text: "Emails done." }])], 60);
    writeFileSync(join(sub, "agent-bbb.meta.json"), JSON.stringify({ agentType: "Explore", description: "Order emails" }));
    write(join(sub, "agent-ccc.jsonl"), [assistant(-300, "end_turn", [{ type: "text", text: "Old." }])], 15 * 60);
    // A session nobody has touched for an hour is not live.
    write(join(project, "sess-old.jsonl"), [assistant(1, "end_turn", [{ type: "text", text: "x" }])], 3600);
    return root;
  }

  test("finds a session and its sub-agents, with what each is doing and who started whom", async () => {
    const agents = await scanLive({ claudeRoot: claudeHome(), codexRoot: join(tmpdir(), "switchyard-none"), now });
    expect(agents.map((a) => a.id).sort()).toEqual(["claude:sess-1", "claude:sess-1/aaa", "claude:sess-1/bbb"]);
    const session = agents.find((a) => a.id === "claude:sess-1")!;
    expect(session).toMatchObject({ kind: "session", state: "waiting", cwd: "C:\\work\\shop", project: "C:\\work\\shop", prompt: "Build checkout", source: "editor", branch: "main" });
    const working = agents.find((a) => a.id === "claude:sess-1/aaa")!;
    expect(working).toMatchObject({
      kind: "subagent", parentId: "claude:sess-1", state: "working", title: "Payment adapter", activity: "Write api/pay.ts",
      // It works in its own copy, but it belongs to the session's project.
      cwd: "C:\\work\\shop\\.claude\\worktrees\\agent-aaa", project: "C:\\work\\shop", branch: "worktree-agent-aaa", role: "general-purpose",
    });
    expect(agents.find((a) => a.id === "claude:sess-1/bbb")).toMatchObject({ state: "done", title: "Order emails", role: "Explore" });
  });

  test("a turn that has been silent for a long time is reported as stalled, not as working", async () => {
    const root = mkdtempSync(join(tmpdir(), "switchyard-live-"));
    mkdirSync(join(root, "p"));
    const file = join(root, "p", "s.jsonl");
    writeFileSync(file, lines(assistant(-300, "tool_use", [{ type: "tool_use", name: "Bash", input: { command: "sleep 9999" } }])).join("\n"));
    touch(file, 15 * 60);
    const [agent] = await scanLive({ claudeRoot: root, codexRoot: join(tmpdir(), "switchyard-none"), now });
    expect(agent).toMatchObject({ state: "stalled" });
  });

  test("a session that started a command long ago in a busy log, ended its turn and went quiet is still working, not gone and not stuck", async () => {
    const root = mkdtempSync(join(tmpdir(), "switchyard-live-"));
    mkdirSync(join(root, "p"));
    const file = join(root, "p", "s.jsonl");
    const start = assistant(-1500, "tool_use", [{ type: "tool_use", id: "toolu_build", name: "Bash", input: { command: "gh run watch", description: "Wait for the release build", run_in_background: true } }]);
    // Far more is written after the command starts than the end of the log holds.
    const busy = Array.from({ length: 40 }, (_, index) => user(-1400 + index, [{ type: "tool_result", content: "x".repeat(10_000) }]));
    const entries = [start, ...busy, assistant(-1300, "end_turn", [{ type: "text", text: "The build is running." }])];
    writeFileSync(file, lines(...entries).join("\n") + "\n");
    touch(file, 25 * 60);
    const scan = () => scanLive({ claudeRoot: root, codexRoot: join(tmpdir(), "switchyard-none"), now });
    expect((await scan())[0]).toMatchObject({ state: "working", activity: "In the background: Wait for the release build" });
    // The command reports back and the session answers: now it waits for the user, and after a while it is no longer listed.
    writeFileSync(file, lines(...entries, { type: "queue-operation", content: "<task-notification><tool-use-id>toolu_build</tool-use-id></task-notification>" }, assistant(-60, "end_turn", [{ type: "text", text: "Released." }])).join("\n") + "\n");
    touch(file, 60);
    expect((await scan())[0]).toMatchObject({ state: "waiting" });
    touch(file, 25 * 60);
    expect(await scan()).toEqual([]);
  });

  test("a session that is silent because its sub-agent is busy is working, not stalled", async () => {
    const root = mkdtempSync(join(tmpdir(), "switchyard-live-"));
    mkdirSync(join(root, "p", "s", "subagents"), { recursive: true });
    const main = join(root, "p", "s.jsonl");
    writeFileSync(main, lines(assistant(-600, "tool_use", [{ type: "tool_use", name: "Agent", input: { description: "Do the work" } }])).join("\n"));
    touch(main, 20 * 60);
    const sub = join(root, "p", "s", "subagents", "agent-x.jsonl");
    writeFileSync(sub, lines(assistant(590, "tool_use", [{ type: "tool_use", name: "Bash", input: { command: "npm test" } }])).join("\n"));
    touch(sub, 10);
    const agents = await scanLive({ claudeRoot: root, codexRoot: join(tmpdir(), "switchyard-none"), now });
    expect(agents.find((a) => a.kind === "session")).toMatchObject({ state: "working" });
    expect(agents.find((a) => a.kind === "subagent")).toMatchObject({ state: "working" });
  });

  test("finds a Codex session from its rollout, and nothing at all when the folders do not exist", async () => {
    const root = mkdtempSync(join(tmpdir(), "switchyard-live-"));
    const day = new Date(now);
    const folder = join(root, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
    mkdirSync(folder, { recursive: true });
    const file = join(folder, "rollout-2026-12-16T22-00-00-cx1.jsonl");
    writeFileSync(file, lines(
      { type: "session_meta", timestamp: at(0), payload: { id: "cx1", cwd: "C:\\work\\shop", originator: "codex_cli_rs", git: { branch: "dev" } } },
      { type: "event_msg", timestamp: at(1), payload: { type: "task_started" } },
      { type: "response_item", timestamp: at(2), payload: { type: "function_call", name: "shell", arguments: JSON.stringify({ command: "cargo test" }) } },
    ).join("\n"));
    touch(file, 5);
    const agents = await scanLive({ claudeRoot: join(tmpdir(), "switchyard-none"), codexRoot: root, now });
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({ id: "codex:cx1", provider: "codex", kind: "session", state: "working", cwd: "C:\\work\\shop", source: "terminal", branch: "dev", activity: "shell cargo test" });
    expect(await scanLive({ claudeRoot: join(tmpdir(), "switchyard-none"), codexRoot: join(tmpdir(), "switchyard-none"), now })).toEqual([]);
  });
});

describe("who delegated a task", () => {
  const use = (at: number, id: string, task: string, name = "mcp__switchyard__delegate") => JSON.stringify({ type: "assistant", timestamp: new Date(at).toISOString(), message: { content: [{ type: "tool_use", id, name, input: { task, title: "A title" } }] } });
  const answer = (at: number, id: string, text: string) => JSON.stringify({ type: "user", timestamp: new Date(at).toISOString(), message: { content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }] } });
  const task = { id: "tmxum0ioq0", prompt: "Audit the phone screens", createdAt: 10_000 };

  test("the session whose call was answered with the task's id is the one", () => {
    const found = readDelegations([use(9_000, "call1", "Audit the phone screens"), answer(9_500, "call1", "Task tmxum0ioq0 started on codex (chosen by manager).")]);
    expect(delegationOf(task, found.values())?.call).toBe("call1");
    // The same words were asked elsewhere and made another task: not this one.
    const other = readDelegations([use(9_000, "call2", "Audit the phone screens"), answer(9_500, "call2", "Task tmxother01 [done] - codex")]);
    expect(delegationOf(task, other.values())).toBeUndefined();
  });

  test("a call that still waits for its answer counts when it asked for exactly this, at that time", () => {
    expect(delegationOf(task, readDelegations([use(9_800, "call1", "Audit the phone screens")]).values())?.call).toBe("call1");
    expect(delegationOf(task, readDelegations([use(9_800, "call1", "Audit the desktop screens")]).values())).toBeUndefined();
    // Asked long before the task existed, or after it: another delegation of the same words.
    expect(delegationOf(task, readDelegations([use(10_000 - 31 * 60_000, "call1", "Audit the phone screens")]).values())).toBeUndefined();
    expect(delegationOf(task, readDelegations([use(60_000, "call1", "Audit the phone screens")]).values())).toBeUndefined();
  });

  test("a session that only read or listed the task is not taken for the one that delegated it", () => {
    const lines = [
      JSON.stringify({ type: "assistant", timestamp: new Date(9_000).toISOString(), message: { content: [{ type: "tool_use", id: "list1", name: "mcp__switchyard__task_list", input: {} }] } }),
      answer(9_100, "list1", "tmxum0ioq0 [running] claude -> codex: Audit (3m)"),
      JSON.stringify({ type: "user", timestamp: new Date(9_200).toISOString(), message: { content: "why is tmxum0ioq0 under the wrong session? it was delegated elsewhere" } }),
    ];
    expect(delegationOf(task, readDelegations(lines).values())).toBeUndefined();
  });

  test("a Codex log is read the same way", () => {
    const lines = [
      JSON.stringify({ type: "response_item", timestamp: new Date(9_000).toISOString(), payload: { type: "function_call", name: "switchyard__delegate", call_id: "c1", arguments: JSON.stringify({ task: "Audit the phone screens" }) } }),
      JSON.stringify({ type: "response_item", timestamp: new Date(9_400).toISOString(), payload: { type: "function_call_output", call_id: "c1", output: "Task tmxum0ioq0 [done] - claude" } }),
    ];
    expect(delegationOf(task, readDelegations(lines).values())?.call).toBe("c1");
  });

  test("a log is read once, and only what was added to it after that", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-delegations-"));
    const log = join(dir, "session.jsonl");
    writeFileSync(log, `${use(9_000, "call1", "Audit the phone screens")}\n`);
    const reader = new DelegationReader();
    expect(delegationOf(task, await reader.read(log))?.result).toBeUndefined();
    // The answer arrives in two writes, the first ending in the middle of the line.
    const line = `${answer(9_500, "call1", "Task tmxum0ioq0 started on codex — ок")}\n`;
    appendFileSync(log, line.slice(0, 40));
    await reader.read(log);
    appendFileSync(log, line.slice(40));
    expect(delegationOf(task, await reader.read(log))?.result).toContain("tmxum0ioq0");
    expect(await reader.read(join(dir, "missing.jsonl"))).toEqual([]);
  });
});
