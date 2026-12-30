// Reports for sessions Switchyard did not start (src/turnlog.ts): a turn read back from a Claude
// Code or Codex log, when a turn counts as ended (busy, then waiting for a while), that sub-agents
// and plain question-and-answer turns get no report, and the report made from such a turn.
import "./home";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHome, type AgentConfig, type Config } from "../src/config";
import { Hub } from "../src/hub";
import type { LiveAgent } from "../src/live";
import { Reports } from "../src/report";
import { TurnWatch, readClaudeTurn, readCodexTurn, turnOrigin, turnTask, worthReporting, type Turn } from "../src/turnlog";

setDefaultTimeout(60_000);

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 23, 10, 0, seconds)).toISOString();
const line = (entry: unknown) => `${JSON.stringify(entry)}\n`;

/** A Claude Code session folder: the session's log, and the project folder it edits. */
function claudeSession() {
  const root = mkdtempSync(join(tmpdir(), "turn-claude-"));
  const project = join(root, "shop");
  mkdirSync(join(project, "src"), { recursive: true });
  const logs = join(root, "projects", "C--shop");
  mkdirSync(logs, { recursive: true });
  const log = join(logs, "s1.jsonl");
  const cart = join(project, "src", "cart.ts");
  const before = "export function total(items, coupon) {\n  let sum = 0;\n  for (const item of items) sum += item.price;\n  return sum;\n}\n";
  const after = before.replace("  return sum;", "  const off = coupon ? sum * coupon.rate : 0;\n  return sum - off;");
  writeFileSync(cart, after);
  writeFileSync(join(project, "README.md"), "# Shop\n");
  writeFileSync(log, [
    line({ type: "user", timestamp: at(0), cwd: project, message: { role: "user", content: "An earlier question" } }),
    line({ type: "assistant", timestamp: at(1), message: { content: [{ type: "text", text: "An earlier answer." }] } }),
    line({ type: "user", timestamp: at(10), cwd: project, message: { role: "user", content: "The cart total ignores the coupon. Fix it." } }),
    line({ type: "assistant", timestamp: at(11), message: { model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: "text", text: "Looking." }, { type: "tool_use", id: "e1", name: "Edit", input: { file_path: cart, old_string: "  return sum;", new_string: "  const off = coupon ? sum * coupon.rate : 0;\n  return sum - off;" } }] } }),
    line({ type: "user", timestamp: at(12), message: { content: [{ type: "tool_result", tool_use_id: "e1", content: "The file was updated." }] }, toolUseResult: { filePath: cart, originalFile: before, oldString: "  return sum;", newString: "x" } }),
    line({ type: "assistant", timestamp: at(13), message: { content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789 bun test" } }] } }),
    line({ type: "user", timestamp: at(20), message: { content: [{ type: "tool_result", tool_use_id: "b1", content: "3 pass\n0 fail" }] }, toolUseResult: { stdout: "3 pass\n0 fail", stderr: "" } }),
    line({ type: "assistant", timestamp: at(21), message: { content: [{ type: "tool_use", id: "t1", name: "Task", input: { description: "Update the readme", prompt: "..." } }] } }),
    line({ type: "user", timestamp: at(40), message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "Done." }] } }),
    line({ type: "assistant", timestamp: at(41), message: { model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 80 }, content: [{ type: "text", text: "Fixed the cart total. The cause was that the coupon was never subtracted from the sum.\n\nTo check: add a coupon in the cart and see the total drop." }] } }),
  ].join(""));
  // Its sub-agent, in its own log.
  const subs = join(logs, "s1", "subagents");
  mkdirSync(subs, { recursive: true });
  const readme = join(project, "README.md");
  writeFileSync(readme, "# Shop\n\nCoupons now apply to the total.\n");
  writeFileSync(join(subs, "agent-a1.jsonl"), [
    line({ type: "user", isSidechain: true, timestamp: at(22), message: { content: "Update the readme" } }),
    line({ type: "assistant", isSidechain: true, timestamp: at(23), message: { content: [{ type: "tool_use", id: "w1", name: "Write", input: { file_path: readme, content: "# Shop\n\nCoupons now apply to the total.\n" } }] } }),
    line({ type: "user", isSidechain: true, timestamp: at(24), message: { content: [{ type: "tool_result", tool_use_id: "w1", content: "ok" }] }, toolUseResult: { type: "update", filePath: readme, content: "x", originalFile: "# Shop\n" } }),
    line({ type: "assistant", isSidechain: true, timestamp: at(25), message: { content: [{ type: "text", text: "Added a line about coupons to the readme." }] } }),
  ].join(""));
  writeFileSync(join(subs, "agent-a1.meta.json"), JSON.stringify({ description: "Update the readme", agentType: "general-purpose" }));
  const agent: LiveAgent = { id: "claude:s1", provider: "claude", kind: "session", sessionId: "s1", cwd: project, project, title: "Fix the cart", state: "working", lastAt: 1000, source: "editor", log };
  return { root, project, log, cart, before, after, agent };
}

describe("reading a turn", () => {
  test("a Claude Code turn: prompt, answer, edits with what was there before, commands, and its sub-agent's work", async () => {
    const { log, cart, before, after, project } = claudeSession();
    const turn = (await readClaudeTurn(log))!;
    expect(turn.prompt).toBe("The cart total ignores the coupon. Fix it.");
    expect(turn.finalMessage).toStartWith("Fixed the cart total.");
    expect(turn.model).toBe("claude-opus-5-5");
    expect(turn.tokens).toBe(240);
    const change = turn.changes.find((c) => c.path === cart)!;
    expect(change).toMatchObject({ oldText: before, newText: after });
    expect(turn.changes.find((c) => c.path === join(project, "README.md"))).toMatchObject({ oldText: "# Shop\n" });
    expect(turn.helpers).toEqual([{ title: "Update the readme", status: "done", agent: "general-purpose", headline: "Added a line about coupons to the readme.", files: 1 }]);
    const command = turn.activity.find((entry) => entry.ev === "tool" && entry.kind === "execute")!;
    // The token in the command never reaches the report.
    expect(command.input).not.toContain("ghp_");
    expect(turn.activity.find((entry) => entry.ev === "tool_end" && entry.id === command.id)).toMatchObject({ exitCode: 0 });
    expect(worthReporting(turn)).toBe(true);
  });

  test("a turn that only answered a question is not worth a report", async () => {
    const { log } = claudeSession();
    appendFileSync(log, line({ type: "user", timestamp: at(50), message: { content: "What does total() return?" } }) + line({ type: "assistant", timestamp: at(51), message: { content: [{ type: "text", text: "The sum minus the coupon." }] } }));
    const turn = (await readClaudeTurn(log))!;
    expect(turn.prompt).toBe("What does total() return?");
    expect(turn.changes).toHaveLength(0);
    expect(worthReporting(turn)).toBe(false);
    // A deploy, even without edits, is.
    appendFileSync(log, line({ type: "user", timestamp: at(60), message: { content: "Deploy it" } })
      + line({ type: "assistant", timestamp: at(61), message: { content: [{ type: "tool_use", id: "d1", name: "Bash", input: { command: "vercel deploy --prod" } }] } })
      + line({ type: "user", timestamp: at(70), message: { content: [{ type: "tool_result", tool_use_id: "d1", content: "Production: https://shop.vercel.app" }] }, toolUseResult: { stdout: "Production: https://shop.vercel.app" } })
      + line({ type: "assistant", timestamp: at(71), message: { content: [{ type: "text", text: "Deployed to https://shop.vercel.app" }] } }));
    expect(worthReporting((await readClaudeTurn(log, { subagents: false }))!)).toBe(true);
  });

  test("a Codex turn: its patches worked back to the text before, its commands and its last message", async () => {
    const root = mkdtempSync(join(tmpdir(), "turn-codex-"));
    const file = join(root, "app.js");
    writeFileSync(file, "const a = 1;\nconst b = 3;\nconsole.log(a + b);\n");
    const log = join(root, "rollout.jsonl");
    writeFileSync(log, [
      line({ timestamp: at(0), type: "session_meta", payload: { cwd: root } }),
      line({ timestamp: at(1), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: 1000 } } } }),
      line({ timestamp: at(2), type: "event_msg", payload: { type: "user_message", message: "Make b three" } }),
      line({ timestamp: at(3), type: "turn_context", payload: { cwd: root, model: "gpt-5.5-codex" } }),
      line({ timestamp: at(4), type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", call_id: "p1", input: "*** Begin Patch\n*** Update File: app.js\n@@\n const a = 1;\n-const b = 2;\n+const b = 3;\n*** End Patch" } }),
      line({ timestamp: at(5), type: "response_item", payload: { type: "function_call", name: "shell", call_id: "c1", arguments: JSON.stringify({ command: ["bash", "-lc", "node app.js"] }) } }),
      line({ timestamp: at(6), type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: JSON.stringify({ output: "4\n", metadata: { exit_code: 0 } }) } }),
      line({ timestamp: at(7), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: 1600 } } } }),
      line({ timestamp: at(8), type: "event_msg", payload: { type: "task_complete", last_agent_message: "b is now 3; node app.js prints 4." } }),
    ].join(""));
    const turn = (await readCodexTurn(log))!;
    expect(turn).toMatchObject({ prompt: "Make b three", finalMessage: "b is now 3; node app.js prints 4.", model: "gpt-5.5-codex", tokens: 600 });
    expect(turn.changes).toEqual([{ path: file, oldText: "const a = 1;\nconst b = 2;\nconsole.log(a + b);\n", newText: "const a = 1;\nconst b = 3;\nconsole.log(a + b);\n" }]);
    expect(turn.activity.find((entry) => entry.ev === "tool" && entry.kind === "execute")?.input).toBe("node app.js");
    expect(turn.activity.find((entry) => entry.ev === "tool_end" && entry.id === "c1")).toMatchObject({ exitCode: 0, output: "4\n" });
  });
});

describe("noticing a turn's end", () => {
  const turnOf = (over: Partial<Turn> = {}): Turn => ({ provider: "claude", prompt: "p", finalMessage: "", startedAt: 1, endedAt: 2, activity: [], changes: [{ path: "a.ts", oldText: "", newText: "x" }], pictures: [], helpers: [], toolCalls: 1, ...over });
  const session = (over: Partial<LiveAgent> = {}): LiveAgent => ({ id: "claude:s9", provider: "claude", kind: "session", sessionId: "s9", cwd: "C:/p", project: "C:/p", title: "t", state: "working", lastAt: 100, source: "editor", log: "C:/p/s9.jsonl", ...over });

  test("busy, then waiting and quiet for a while: one report", async () => {
    const fired: string[] = [];
    const watch = new TurnWatch({ settleMs: 20_000, read: async () => turnOf(), onTurn: (agent) => void fired.push(agent.id) });
    watch.look([session({ state: "working" })], 0);
    watch.look([session({ state: "waiting", lastAt: 200 })], 5_000);
    watch.look([session({ state: "waiting", lastAt: 200 })], 15_000);
    await watch.settled();
    expect(fired).toEqual([]);
    watch.look([session({ state: "waiting", lastAt: 200 })], 26_000);
    await watch.settled();
    expect(fired).toEqual(["claude:s9"]);
    // Still waiting later: nothing more.
    watch.look([session({ state: "waiting", lastAt: 200 })], 60_000);
    await watch.settled();
    expect(fired).toHaveLength(1);
  });

  test("a pause that turns out to be mid-turn starts the wait again", async () => {
    const fired: string[] = [];
    const watch = new TurnWatch({ settleMs: 20_000, read: async () => turnOf(), onTurn: (agent) => void fired.push(agent.id) });
    watch.look([session({ state: "working" })], 0);
    watch.look([session({ state: "waiting", lastAt: 200 })], 5_000);
    watch.look([session({ state: "working", lastAt: 300 })], 10_000);
    watch.look([session({ state: "waiting", lastAt: 400 })], 15_000);
    watch.look([session({ state: "waiting", lastAt: 400 })], 30_000);
    await watch.settled();
    expect(fired).toEqual([]);
    watch.look([session({ state: "waiting", lastAt: 400 })], 36_000);
    await watch.settled();
    expect(fired).toEqual(["claude:s9"]);
  });

  test("sub-agents, sessions Switchyard started, ones already idle and question-only turns get none", async () => {
    const fired: string[] = [];
    let turn = turnOf();
    const watch = new TurnWatch({ settleMs: 1000, read: async () => turn, onTurn: (agent) => void fired.push(agent.id) });
    const sub = session({ id: "claude:s9/a1", kind: "subagent", parentId: "claude:s9" });
    const task = session({ id: "claude:s8", sessionId: "s8", taskId: "t1" });
    const idle = session({ id: "claude:s7", sessionId: "s7", state: "waiting" });
    watch.look([sub, task, idle], 0);
    watch.look([{ ...sub, state: "done" }, { ...task, state: "waiting" }, idle], 5000);
    watch.look([{ ...sub, state: "done" }, { ...task, state: "waiting" }, idle], 10_000);
    await watch.settled();
    expect(fired).toEqual([]);
    // A session waits while its sub-agent works: that is still its turn.
    watch.look([session(), { ...sub, state: "working" }], 20_000);
    watch.look([session({ state: "waiting" }), { ...sub, state: "working" }], 30_000);
    watch.look([session({ state: "waiting" }), { ...sub, state: "working" }], 40_000);
    await watch.settled();
    expect(fired).toEqual([]);
    turn = turnOf({ changes: [] });
    watch.look([session({ state: "waiting" }), { ...sub, state: "done" }], 41_000);
    watch.look([session({ state: "waiting" }), { ...sub, state: "done" }], 43_000);
    await watch.settled();
    expect(fired).toEqual([]);
  });

  test("a session that closes right after its turn still gets its report", async () => {
    const fired: string[] = [];
    const watch = new TurnWatch({ settleMs: 20_000, read: async () => turnOf(), onTurn: (agent) => void fired.push(agent.id) });
    watch.look([session()], 0);
    watch.look([session({ state: "waiting" })], 5000);
    watch.look([], 10_000);
    await watch.settled();
    expect(fired).toEqual(["claude:s9"]);
  });
});

describe("the report of a turn", () => {
  const agent = (over: Partial<AgentConfig>): AgentConfig => ({ enabled: true, label: "", description: "", kinds: [], never: [], options: {}, permissions: "allow", command: ["bun"], ...over });
  const config: Config = {
    port: 47993, default_agent: "alpha", max_depth: 2, max_concurrent: 4, idle_minutes: 1, usage_refresh_seconds: 30, read_usage: false, turn_timeout_minutes: 0, stuck_minutes: 0,
    wait_for_reset: true, notify_outside: true, auto_update: true, auto_resume: false, utility_agent: "alpha", notify_url: "", notify_token: "",
    budget: { enabled: false, protect: "alpha", keep_kinds: [], effort: "" },
    remote: { enabled: false, port: 47992, screen: false, roots: [], device_days: 30 },
    agents: { alpha: agent({ label: "Alpha" }) },
  };
  ensureHome();
  const hub = new Hub(config, { command: "bun", args: [] });
  afterAll(() => hub.shutdown());

  test("keeps no secret: not in its title, its tool calls, its notification line, its files or turn.json", async () => {
    const root = mkdtempSync(join(tmpdir(), "turn-secret-"));
    const env = join(root, ".env");
    const config = join(root, "config.ts");
    writeFileSync(env, "DB_PASS=hunter2hunter2\n");
    writeFileSync(config, "export const settings = { password: \"letmein-now-42\", port: 80 };\n");
    const log = join(root, "s9.jsonl");
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    writeFileSync(log, [
      line({ type: "user", timestamp: at(0), cwd: root, message: { role: "user", content: `Use ${secret} to deploy and set the database password` } }),
      line({ type: "assistant", timestamp: at(1), message: { content: [{ type: "tool_use", id: "w1", name: "Write", input: { file_path: env, content: "DB_PASS=hunter2hunter2\n" } }, { type: "tool_use", id: "w2", name: "Write", input: { file_path: config, content: "x" } }] } }),
      line({ type: "user", timestamp: at(2), message: { content: [{ type: "tool_result", tool_use_id: "w1", content: "ok" }] }, toolUseResult: { type: "create", filePath: env } }),
      line({ type: "user", timestamp: at(2), message: { content: [{ type: "tool_result", tool_use_id: "w2", content: "ok" }] }, toolUseResult: { type: "create", filePath: config } }),
      line({ type: "assistant", timestamp: at(3), message: { content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: `curl -u admin:SuperSecret99 -H "Authorization: Bearer ${secret}" https://x.example.com` } }] } }),
      line({ type: "user", timestamp: at(4), message: { content: [{ type: "tool_result", tool_use_id: "b1", content: "ok" }] } }),
      line({ type: "assistant", timestamp: at(5), message: { content: [{ type: "text", text: "Set it up." }] } }),
    ].join(""));
    const turn = (await readClaudeTurn(log, { subagents: false }))!;
    const titles = turn.activity.map((entry) => entry.title ?? "").join("\n");
    expect(titles).not.toContain("SuperSecret99");
    expect(titles).not.toContain(secret);
    // The .env file is named, its text is not kept; the other file keeps its text without the password.
    expect(turn.changes.find((c) => c.path === env)).toMatchObject({ oldText: "", newText: "", truncated: true, secret: true });
    expect(turn.changes.find((c) => c.path === config)?.newText).not.toContain("letmein-now-42");
    const live: LiveAgent = { id: "claude:s9", provider: "claude", kind: "session", sessionId: "s9", cwd: root, project: root, title: "", state: "waiting", lastAt: 1, source: "editor", log };
    const task = turnTask(live, { ...turn, endedAt: Date.now(), startedAt: Date.now() - 30_000 });
    expect(task.title).not.toContain(secret);
    expect(task.prompt).not.toContain(secret);
    const reports = new Reports(hub, { delayMs: 10, shots: false, summarize: async () => "HEADLINE: Set up the deploy\nKIND: deploy\nSUMMARY:\nDone." });
    reports.fromTurn({ ...task, title: `Deploy with ${secret}`, error: `failed with ${secret}` }, turnOrigin(live), turn.activity);
    await reports.drain();
    const report = reports.get(task.id)!;
    expect(report.title).not.toContain(secret);
    for (const name of readdirSync(report.dir)) {
      if (!/\.(?:json|jsonl|md|html)$/.test(name)) continue;
      const text = readFileSync(join(report.dir, name), "utf8");
      for (const leak of [secret, "SuperSecret99", "hunter2hunter2", "letmein-now-42"]) expect(text, `${name} holds ${leak}`).not.toContain(leak);
    }
  });

  test("is made like a task's, lists under its session, and can be made again", async () => {
    const asked: string[] = [];
    const reports = new Reports(hub, { delayMs: 10, shots: false, summarize: async (prompt) => (asked.push(prompt), "HEADLINE: Fixed the coupon in the cart total\nKIND: bugfix\nSUMMARY:\nThe total now subtracts the coupon.\nCAUSE: The coupon was never subtracted.\nTRY:\n- Add a coupon in the cart and check the total") });
    const ready: string[] = [];
    reports.onReady = (report) => void ready.push(report.taskId);
    const { agent: live, log } = claudeSession();
    const turn = (await readClaudeTurn(log))!;
    // The turn ended just now, as far as the report is concerned.
    const task = turnTask(live, { ...turn, endedAt: Date.now(), startedAt: Date.now() - 30_000 });
    reports.fromTurn(task, turnOrigin(live), turn.activity, { pictures: turn.pictures, helpers: turn.helpers });
    await reports.drain();
    const report = reports.get(task.id)!;
    expect(report.state).toBe("ready");
    expect(report.origin).toMatchObject({ kind: "session", liveId: "claude:s1", provider: "claude" });
    expect(report.headline).toBe("Fixed the coupon in the cart total");
    expect(report.work?.kind).toBe("bugfix");
    expect(report.cause).toBe("The coupon was never subtracted.");
    expect(report.finalMessage).toStartWith("Fixed the cart total.");
    expect(report.files.map((f) => f.path).sort()).toEqual(["README.md", "src/cart.ts"]);
    expect(report.locations?.find((l) => l.path === "src/cart.ts")).toMatchObject({ start: 4, end: 5 });
    expect(report.helpers?.[0]?.title).toBe("Update the readme");
    expect(report.tests[0]).toMatchObject({ outcome: "passed" });
    expect(asked[0]).toContain("src/cart.ts");
    expect(asked[0]).not.toContain("ghp_");
    expect(ready).toEqual([task.id]);
    expect(reports.sessions({ liveId: "claude:s1" }).map((brief) => brief.id)).toEqual([task.id]);
    // The turn is kept with the report: asking for it again works with the log gone.
    expect(reports.read(task.id).canMake).toBe(true);
    reports.regenerate(task.id);
    await reports.drain();
    expect(reports.get(task.id)?.attempts).toBe(2);
    expect(ready).toHaveLength(1);
    expect(reports.turnCache().turns).toBe(1);
  });

  test("the turns kept in memory are capped by count and by the text they hold", () => {
    const reports = new Reports(hub, { delayMs: 10, shots: false, summarize: async () => "" });
    const keep = (id: string, chars: number) =>
      (reports as any).keepTurn(id, { task: { id, title: "t", prompt: "p", output: "", changes: [{ path: "a.ts", oldText: "", newText: "x".repeat(chars) }], log: [] }, origin: { kind: "session" }, pictures: [], helpers: [] });
    for (let n = 0; n < 250; n++) keep(`out-small-${n}`, 10);
    expect(reports.turnCache().turns).toBe(200);
    // Big ones push the oldest out, and the text among them stays under the cap.
    for (let n = 0; n < 5; n++) keep(`out-big-${n}`, 5_000_000);
    expect(reports.turnCache().chars).toBeLessThanOrEqual(16_000_000);
    expect((reports as any).turns.has("out-big-4")).toBe(true);
    expect((reports as any).turns.has("out-big-0")).toBe(false);
    // One larger than the whole allowance is not kept at all; it is read from its folder when needed.
    keep("out-huge", 20_000_000);
    expect((reports as any).turns.has("out-huge")).toBe(false);
    expect(reports.turnCache().chars).toBeLessThanOrEqual(16_000_000);
  });
});
