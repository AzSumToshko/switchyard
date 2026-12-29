// The tool permissions without a daemon: which rule wins, the list of everything that can be
// switched, what the hook answers to each program, the questions, and the action log.
import "./home";
import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionLog, actionLine, safeArgs, safeOutcome } from "../src/actionlog";
import { HOME } from "../src/config";
import { McpHub, type McpPaths } from "../src/mcphub";
import { phoneMayAllow } from "../src/phone-marks";
import { COORDINATION, PolicyRules, builtinId } from "../src/policy";
import { PolicyService, editsOnly, useArgsDigest } from "../src/policygate";
import type { Caller } from "../src/toolbox/outputs";
import { SecretsBroker } from "../src/toolbox/secrets/broker";
import { fallbackVerdict, readSnapshot } from "../src/hookpolicy";
import { Toolbox } from "../src/toolbox/service";
import { Scripts } from "../src/toolbox/browser-scripts";
import { desktopService } from "../src/toolbox/desktop/index";
import { allowedWhileFrozen } from "../src/toolbox/tooldef";
import { TOOLS, toolByName } from "../src/toolbox/tools";

const temp = (name: string) => mkdtempSync(join(tmpdir(), `switchyard-${name}-`));
const repo = (name = "shop") => {
  const dir = join(temp("policy"), name);
  for (const name of [".git", "src"]) mkdirSync(join(dir, name), { recursive: true });
  return dir;
};

describe("which rule wins", () => {
  test("everything is on until told otherwise", () => {
    const rules = new PolicyRules(null);
    expect(rules.value("builtin:claude:Bash", "claude", "C:/x")).toBe("on");
  });

  test("agent and project, then project, then agent, then everyone", () => {
    const rules = new PolicyRules(null);
    const project = repo();
    const id = "mcp:switchyard-tools:desktop_click";
    rules.set({ capability: id, value: "off" });
    expect(rules.value(id, "codex", project)).toBe("off");
    rules.set({ capability: id, scope: { agent: "codex" }, value: "ask" });
    expect(rules.value(id, "codex", project)).toBe("ask");
    expect(rules.value(id, "claude", project)).toBe("off");
    rules.set({ capability: id, scope: { project }, value: "on" });
    expect(rules.value(id, "codex", project)).toBe("on");
    expect(rules.value(id, "codex", join(project, "src"))).toBe("on"); // a folder inside it
    expect(rules.value(id, "codex", repo("other"))).toBe("ask");
    rules.set({ capability: id, scope: { project, agent: "codex" }, value: "off" });
    expect(rules.value(id, "codex", project)).toBe("off");
    expect(rules.value(id, "claude", project)).toBe("on");
  });

  test("within a scope a whole name beats a pattern, and a longer pattern a shorter one", () => {
    const rules = new PolicyRules(null);
    rules.set({ capability: "mcp:*", value: "off" });
    rules.set({ capability: "mcp:github:*", value: "ask" });
    rules.set({ capability: "mcp:github:search", value: "on" });
    expect(rules.value("mcp:other:x")).toBe("off");
    expect(rules.value("mcp:github:push")).toBe("ask");
    expect(rules.value("mcp:github:*")).toBe("ask");
    expect(rules.value("MCP:GitHub:Search")).toBe("on");
    // The scope comes first: a project's pattern beats everyone's whole name.
    const project = repo();
    rules.set({ capability: "mcp:github:*", scope: { project }, value: "off" });
    expect(rules.value("mcp:github:search", "claude", project)).toBe("off");
  });

  test("on is only kept where it changes something; reset takes rules away", () => {
    const rules = new PolicyRules(null);
    rules.set({ capability: "builtin:claude:Bash", value: "off" });
    rules.set({ capability: "builtin:claude:Bash", value: "on" });
    expect(rules.list()).toEqual([]);
    rules.set([{ capability: "mcp:a:one", value: "off" }, { capability: "mcp:a:two", value: "ask", scope: { agent: "codex" } }, { capability: "mcp:b:x", value: "off" }]);
    expect(rules.reset({ capability: "mcp:a:*" })).toBe(2);
    expect(rules.list().map((rule) => rule.capability)).toEqual(["mcp:b:x"]);
    rules.set({ capability: "mcp:c:y", value: "off", scope: { agent: "codex" } });
    expect(rules.reset({ scope: { agent: "codex" } })).toBe(1);
    expect(rules.reset()).toBe(1);
  });

  test("a wrong request is refused with the reason, and nothing changes", () => {
    const rules = new PolicyRules(null);
    expect(() => rules.set({ capability: "Bash", value: "off" })).toThrow("not a capability");
    expect(() => rules.set({ capability: "mcp:a:b", value: "maybe" })).toThrow('"on", "ask" or "off"');
    expect(() => rules.set([{ capability: "mcp:a:b", value: "off" }, { capability: "", value: "off" }])).toThrow();
    expect(rules.list()).toEqual([]);
  });

  test("the rules outlive the daemon; a damaged file is set aside and nothing is switched off by it", () => {
    const path = join(temp("rules"), "policy.json");
    new PolicyRules(path).set({ capability: "mcp:a:b", scope: { agent: "Claude" }, value: "off" });
    expect(new PolicyRules(path).value("mcp:a:b", "claude")).toBe("off");
    writeFileSync(path, "{ not json");
    expect(new PolicyRules(path).list()).toEqual([]);
    expect(readdirSync(join(path, "..")).some((name) => name.includes("corrupt"))).toBe(true);
  });
});

// ---------------- the service, on a hub that only holds tasks ----------------

function service(files: { cursor?: object } = {}) {
  const dir = temp("service");
  const paths: McpPaths = { claude: join(dir, "claude.json"), claudeSettings: join(dir, "settings.json"), codex: join(dir, "config.toml"), cursor: join(dir, "cursor.json"), zed: join(dir, "zed.json"), own: join(dir, "mcp.json"), cache: join(dir, "cache.json") };
  if (files.cursor) writeFileSync(paths.cursor, JSON.stringify(files.cursor));
  const tasks = new Map<string, any>();
  const told: string[] = [];
  const agent = (label: string) => ({ enabled: true, label, description: "", kinds: [], never: [], options: {}, permissions: "allow" });
  const hub: any = {
    onSettled: () => {}, held: false, hold(on: boolean) { this.held = on; },
    getConfig: () => ({ agents: { claude: agent("Claude"), codex: agent("Codex"), cursor: agent("Cursor"), qwen: { ...agent("Qwen"), custom: "qwen" } }, custom_models: { qwen: { api: "anthropic", harness: "auto" } } }),
    get: (id: string) => tasks.get(id), list: () => [...tasks.values()],
    pause: (id: string) => (tasks.get(id).status = "paused"), unpause: (id: string) => (tasks.get(id).status = "running"),
    // As Hub's: a task started outside the app, or in a turn a program asked for, is not let act unasked.
    allowsUnasked: (task: any) => !task.outside && !task.narrow && (task.permissions ?? "allow") === "allow",
  };
  const toolbox = new Toolbox(hub, { notify: () => {}, log: () => {} });
  const actions = new ActionLog(join(dir, "actions"));
  const policy = new PolicyService({ hub, toolbox, notify: (title) => void told.push(title), log: () => {}, identify: (tool, session) => (session && tasks.has(session) ? `task:${session}` : `${tool}:${session}`), folders: () => [], rules: new PolicyRules(null), mcp: new McpHub(paths), actions });
  return { policy, toolbox, hub, tasks, told, dir, actions };
}
const set = (policy: PolicyService, capability: string, value: string, scope?: object) => policy.route("POST", "/policy/set", { capability, value, scope }, new URLSearchParams());
const call = (tool_name: string, tool_input: object = {}, more: object = {}) => ({ session_id: "s1", cwd: "C:\\work\\shop", tool_name, tool_input, ...more });

beforeEach(() => {
  // A test that stops everything leaves nothing stopped for the next one.
  if (existsSync(join(HOME, "frozen.json"))) writeFileSync(join(HOME, "frozen.json"), "null");
});

describe("the list", () => {
  test("Switchyard's coordination tools are the ones its server registers", () => {
    const source = readFileSync(join(import.meta.dir, "..", "src", "mcp.ts"), "utf8");
    const registered = [...source.matchAll(/server\.registerTool\(\s*"([\w-]+)"/g)].map((match) => match[1]!);
    expect(COORDINATION.map((tool) => tool.name).sort()).toEqual(registered.sort());
  });

  test("every toolbox tool, every program's own tools, and the servers, each for the agents that can have it", () => {
    const { policy } = service({ cursor: { mcpServers: { files: { command: process.execPath, args: ["x"] } } } });
    const groups = policy.groups();
    const entries = groups.flatMap((group) => group.entries);
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(entries.length);
    for (const tool of TOOLS) expect(entries.find((entry) => entry.id === `mcp:switchyard-tools:${tool.name}`)).toMatchObject({ title: tool.title, risk: tool.risk ?? "act" });
    expect(entries.find((entry) => entry.id === "builtin:claude:Bash")).toMatchObject({ risk: "system", agents: ["claude", "qwen"] });
    expect(entries.find((entry) => entry.id === "builtin:codex:shell")!.agents).toEqual(["codex"]);
    expect(entries.find((entry) => entry.id === "mcp:files:*")).toMatchObject({ group: "mcp:files" });
    expect(groups.map((group) => group.id)).toContain("tools:browser");
  });

  test("a tool nobody listed joins the list when it is seen in use", () => {
    const { policy } = service();
    policy.hook("claude", "PreToolUse", call("FutureTool"));
    policy.hook("claude", "PreToolUse", call("mcp__claude_ai_Mail__send_message"));
    const ids = policy.groups().flatMap((group) => group.entries).map((entry) => entry.id);
    expect(ids).toContain("builtin:claude:FutureTool");
    expect(ids).toContain("mcp:claude_ai_Mail:send_message");
  });
});

describe("the hook, for sessions outside Switchyard", () => {
  test("nothing is said while everything is on", () => {
    const { policy } = service();
    for (const name of ["Bash", "Read", "mcp__x__y"]) expect(policy.hook("claude", "PreToolUse", call(name))).toBeUndefined();
    expect(policy.hook("claude", "PostToolUse", call("Bash"))).toBeUndefined();
    expect(policy.hook("claude", "PreToolUse", {})).toBeUndefined();
  });

  test("Claude Code: off is refused with a sentence, ask becomes its own question", async () => {
    const { policy } = service();
    await set(policy, "builtin:claude:Bash", "off");
    await set(policy, "builtin:claude:Agent", "ask");
    const refused = policy.hook("claude", "PreToolUse", call("Bash", { command: "ls" })) as any;
    expect(refused.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
    expect(refused.hookSpecificOutput.permissionDecisionReason).toContain("The user turned");
    expect((policy.hook("claude", "PreToolUse", call("Task")) as any).hookSpecificOutput.permissionDecision).toBe("ask"); // Agent's older name
    expect(policy.hook("codex", "PreToolUse", call("Bash"))).toBeUndefined(); // another program's
  });

  test("a server turned off, for one agent, is refused by the name its tools have there", async () => {
    const { policy } = service({ cursor: { mcpServers: { "File System": { command: "node", args: ["fs.js"] } } } });
    await policy.route("POST", "/policy/mcp/set", { name: "File System", agents: ["cursor"] }, new URLSearchParams());
    expect((policy.hook("claude", "PreToolUse", call("mcp__File_System__read")) as any).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(policy.hook("cursor", "preToolUse", { conversation_id: "c", workspace_roots: ["C:\\x"], tool_name: "MCP:read", tool_input: {} })).toBeUndefined();
  });

  test("Codex: off is refused; ask is refused until the user allowed that very call", async () => {
    const { policy, toolbox } = service();
    await set(policy, "builtin:codex:shell", "ask");
    const again = () => policy.hook("codex", "PreToolUse", call("Bash", { command: "npm test" })) as any;
    expect(again().hookSpecificOutput.permissionDecision).toBe("deny"); // Codex takes "ask" for an error
    expect(again().hookSpecificOutput.permissionDecisionReason).toContain("same call again");
    const open = toolbox.asks.open();
    expect(open).toHaveLength(1);
    expect(open[0]!.options).toEqual(["Allow once", "Allow for this session", "Deny"]);
    toolbox.asks.answer(open[0]!.id, "Allow once");
    expect(again()).toBeUndefined();
    expect(again().hookSpecificOutput.permissionDecision).toBe("deny"); // once was once
    toolbox.asks.answer(toolbox.asks.open()[0]!.id, "Allow for this session");
    expect(again()).toBeUndefined();
    expect(again()).toBeUndefined();
    expect(policy.hook("codex", "PreToolUse", call("Bash", { command: "other" }))).toBeUndefined();
  });

  test("Cursor: its own format, and the question at the point where it can ask", async () => {
    const { policy } = service({ cursor: { mcpServers: { files: { command: "node", args: ["fs.js"] } } } });
    const cursor = (event: string, more: object) => policy.hook("cursor", event, { conversation_id: "c", workspace_roots: ["C:\\x"], ...more }) as any;
    await set(policy, "builtin:cursor:Shell", "ask");
    expect(cursor("preToolUse", { tool_name: "Shell", tool_input: { command: "ls" } })).toBeUndefined();
    expect(cursor("beforeShellExecution", { command: "ls" })).toMatchObject({ permission: "ask" });
    await set(policy, "mcp:files:write", "off");
    expect(cursor("beforeMCPExecution", { tool_name: "write", tool_input: "{}", command: "node fs.js" })).toMatchObject({ permission: "deny" });
    expect(cursor("beforeMCPExecution", { tool_name: "read", tool_input: "{}", command: "node fs.js" })).toBeUndefined();
    await set(policy, "builtin:cursor:Delete", "off");
    expect(cursor("preToolUse", { tool_name: "Delete", tool_input: {} }).agent_message).toContain("turned");
  });

  test("a session that is a task follows the rules of the task's agent and project", async () => {
    const { policy, tasks } = service();
    const project = repo();
    tasks.set("s1", { id: "s1", title: "T", agent: "qwen", status: "running", cwd: project, log: [] });
    await set(policy, "builtin:claude:Bash", "off", { agent: "qwen", project });
    expect(policy.hook("claude", "PreToolUse", call("Bash"))).toBeDefined();
    expect(policy.hook("claude", "PreToolUse", call("Bash", {}, { session_id: "s2", cwd: project }))).toBeUndefined();
  });

  test("the answer comes from memory: a thousand calls take a fraction of the hook's time each", async () => {
    const { policy } = service();
    const project = repo();
    await policy.route("POST", "/policy/set", { rules: Array.from({ length: 200 }, (_, i) => ({ capability: `mcp:server${i}:*`, value: "off", scope: { project } })) }, new URLSearchParams());
    const started = performance.now();
    for (let i = 0; i < 1000; i++) policy.hook("claude", "PreToolUse", call("Bash", { command: "ls" }, { cwd: project }));
    expect((performance.now() - started) / 1000).toBeLessThan(5);
  });

  test("the copy of the rules the hook keeps for a late daemon says what the daemon says about off and ask", async () => {
    const { policy } = service({ cursor: { mcpServers: { "File System": { command: "node", args: ["fs.js"] } } } });
    const project = repo();
    await set(policy, "builtin:claude:Bash", "off");
    await set(policy, "builtin:claude:Bash", "on", { project });
    await set(policy, "builtin:claude:Agent", "ask");
    await set(policy, "builtin:codex:*", "ask", { agent: "codex" });
    await set(policy, "mcp:github:*", "off");
    await policy.route("POST", "/policy/mcp/set", { name: "File System", agents: ["cursor"] }, new URLSearchParams());
    const snapshot = readSnapshot(HOME)!;
    expect(snapshot).toBeDefined();
    const calls: [string, string, any][] = [
      ["claude", "PreToolUse", call("Bash", { command: "ls" })],
      ["claude", "PreToolUse", call("Bash", { command: "ls" }, { cwd: join(project, "src") })],
      ["claude", "PreToolUse", call("Task")],
      ["claude", "PreToolUse", call("Read")],
      ["claude", "PreToolUse", call("mcp__github__create_issue")],
      ["claude", "PreToolUse", call("mcp__File_System__read")],
      ["claude", "PostToolUse", call("Bash")],
      ["cursor", "preToolUse", { conversation_id: "c", workspace_roots: ["C:\\x"], tool_name: "Shell", tool_input: {} }],
    ];
    for (const [program, event, input] of calls) {
      const said = policy.hook(program as any, event, input) as any;
      const kept = fallbackVerdict(program, event, input, snapshot) as any;
      expect([program, input.tool_name, kept?.hookSpecificOutput?.permissionDecision ?? kept?.permission]).toEqual([program, input.tool_name, said?.hookSpecificOutput?.permissionDecision ?? said?.permission]);
    }
    // Codex cannot ask from a hook; without the daemon there is nobody to ask, so it is refused for now.
    expect((fallbackVerdict("codex", "PreToolUse", call("shell"), snapshot) as any).hookSpecificOutput.permissionDecision).toBe("deny");
    // Switchyard's own tools are left to the daemon, which decides about each call.
    expect(fallbackVerdict("claude", "PreToolUse", call("mcp__switchyard-tools__desktop_click"), snapshot)).toBeUndefined();
    policy.freeze("test");
    expect((fallbackVerdict("claude", "PreToolUse", call("Edit"), readSnapshot(HOME)!) as any).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(fallbackVerdict("claude", "PreToolUse", call("Read"), readSnapshot(HOME)!)).toBeUndefined();
    policy.unfreeze();
    expect(readSnapshot(HOME)!.frozen).toBeUndefined();
  });

  test("a task asked what the memory should keep may use the memory and look, nothing else", async () => {
    const { policy, toolbox, tasks } = service();
    const project = repo();
    tasks.set("s1", { id: "s1", title: "T", agent: "claude", status: "running", phase: "remembering", cwd: project, log: [] });
    const refused = policy.hook("claude", "PreToolUse", call("Edit", { file_path: "a.ts" }, { cwd: project })) as any;
    expect(refused.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(refused.hookSpecificOutput.permissionDecisionReason).toContain("only the memory's tools");
    expect(policy.hook("claude", "PreToolUse", call("Bash", { command: "git push" }, { cwd: project }))).toBeDefined();
    expect(policy.hook("claude", "PreToolUse", call("Read", {}, { cwd: project }))).toBeUndefined();
    expect(policy.hook("claude", "PreToolUse", call("mcp__switchyard-tools__memory_save", {}, { cwd: project }))).toBeUndefined();
    const caller = { key: "task-s1", label: "T", taskId: "s1", cwd: project, roots: [project], client: "claude" };
    const free = await toolbox.call("free_port", caller, {});
    expect(free).toMatchObject({ isError: true });
    expect(free.text).toContain("only the memory's tools");
    tasks.get("s1").phase = undefined;
    expect((await toolbox.call("free_port", caller, {})).isError).toBeFalsy();
  });

  test("coordination hears of edits only: reading a file is not about to change it", () => {
    expect(editsOnly("claude", "PreToolUse", call("Read", { file_path: "a.ts" })).tool_input).toEqual({});
    expect(editsOnly("claude", "PreToolUse", call("Edit", { file_path: "a.ts" })).tool_input).toEqual({ file_path: "a.ts" });
    expect(editsOnly("claude", "PostToolUse", call("Edit", { file_path: "a.ts" })).tool_input).toEqual({ file_path: "a.ts" });
  });
});

describe("Switchyard's own tools", () => {
  const me = (toolbox: Toolbox, client = "claude-code") => toolbox.caller("full", { id: "abc", cwd: "C:\\work\\shop", client });

  test("off is refused with a sentence; the rule for another agent does not count", async () => {
    const { policy, toolbox } = service();
    await set(policy, "mcp:switchyard-tools:free_port", "off", { agent: "claude" });
    const refused = await toolbox.call("free_port", me(toolbox), {});
    expect(refused).toMatchObject({ isError: true });
    expect(refused.text).toContain('The user turned "Get a free port" off for Claude');
    expect((await toolbox.call("free_port", me(toolbox, "codex-mcp-client"), {})).isError).toBeFalsy();
  });

  test("ask: allowed once, for the session, or not at all", async () => {
    const { policy, toolbox } = service();
    await set(policy, "mcp:switchyard-tools:free_port", "ask");
    const answering = async (answer: string, args = {}) => {
      const going = toolbox.call("free_port", me(toolbox), args);
      await Bun.sleep(5);
      toolbox.asks.answer(toolbox.asks.open().at(-1)!.id, answer);
      return going;
    };
    expect((await answering("Allow once")).isError).toBeFalsy();
    expect((await answering("Deny")).text).toContain("did not allow");
    expect((await toolbox.call("free_port", me(toolbox), {})).text).toContain("did not allow"); // not asked again at once
    expect((await answering("Allow for this session", { preferred: 5000 })).isError).toBeFalsy();
    expect((await toolbox.call("free_port", me(toolbox), {})).isError).toBeFalsy();
    expect(toolbox.asks.open()).toHaveLength(0);
  });

  test("an answer that takes long is waited for by calling again, without a second question", async () => {
    const { policy, toolbox } = service();
    await set(policy, "mcp:switchyard:delegate", "ask");
    const first = await policy.gate("mcp:switchyard:delegate", me(toolbox), { task: "x" }, 10);
    expect(first).toMatchObject({ allow: false });
    expect((first as any).reason).toContain("Call it again");
    await policy.gate("mcp:switchyard:delegate", me(toolbox), { task: "x" }, 10);
    expect(toolbox.asks.open()).toHaveLength(1);
    toolbox.asks.answer(toolbox.asks.open()[0]!.id, "Allow once");
    // Allowed by the answer to this very question, which a tool that would ask again (a secret's) takes as its own.
    expect(await policy.gate("mcp:switchyard:delegate", me(toolbox), { task: "x" }, 10)).toEqual({ allow: true, asked: true });
  });

  test("turning the tool on or off answers the question that waits", async () => {
    const { policy, toolbox } = service();
    await set(policy, "mcp:switchyard-tools:free_port", "ask");
    const going = toolbox.call("free_port", me(toolbox), {});
    await Bun.sleep(5);
    await set(policy, "mcp:switchyard-tools:free_port", "off");
    expect((await going).isError).toBe(true);
    expect(toolbox.asks.open()).toHaveLength(0);
  });

  test("a task's question is shaped like a permission request for the phone, and goes when the task ends", async () => {
    const { policy, toolbox, tasks, hub } = service();
    tasks.set("t1", { id: "t1", title: "Fix it", agent: "codex", status: "running", cwd: repo(), log: [] });
    await set(policy, "mcp:switchyard-tools:free_port", "ask");
    const going = toolbox.call("free_port", toolbox.caller({ scope: "t1" }), {});
    await Bun.sleep(5);
    const ask = policy.taskAsk("t1")!;
    expect(ask.options.map((option) => option.kind)).toEqual(["allow_once", "allow_always", "reject_once"]);
    tasks.get("t1").status = "cancelled";
    hub.onSettled(tasks.get("t1"));
    expect((await going).isError).toBe(true);
    expect(policy.taskAsk("t1")).toBeUndefined();
  });
});

describe("safe defaults", () => {
  const me = (toolbox: Toolbox, client = "claude-code") => toolbox.caller("full", { id: "safe", cwd: "C:\\work\\shop", client });
  const value = (policy: PolicyService, name: string, args?: Record<string, unknown>, agent = "claude") => policy.resolve(`mcp:switchyard-tools:${name}`, agent, undefined, args ? { args } : undefined).value;

  test("what looks or works in the agent's own space is on; the computer, outside, secrets, shells, the user's browser and screen ask", () => {
    const { policy } = service();
    for (const name of ["browser_snapshot", "browser_open", "browser_check", "browser_click", "free_port", "serve_logs", "serve_stop", "memory_search", "term_read", "desktop_windows", "desktop_own"]) expect([name, value(policy, name)]).toEqual([name, "on"]);
    for (const name of ["term_open", "proc_start", "serve_start", "wsl_run", "app_launch", "open_for_user", "browser_attach", "http_request", "proc_kill", "software_change", "secret_http", "secret_fill", "desktop_click", "desktop_type", "window_manage"]) expect([name, value(policy, name)]).toEqual([name, "ask"]);
    // A tool whose calls differ is judged by the call.
    expect([value(policy, "outlook", { action: "read", id: "1" }), value(policy, "outlook", { action: "send" })]).toEqual(["on", "ask"]);
    expect([value(policy, "clipboard", { action: "write", text: "x" }), value(policy, "clipboard", { action: "read" })]).toEqual(["on", "ask"]);
    expect([value(policy, "env", { action: "get", name: "PATH" }), value(policy, "env", { action: "get", name: "TOKEN", reveal: true })]).toEqual(["on", "ask"]);
    expect([value(policy, "screen_capture", {}), value(policy, "screen_capture", { window: "Notepad" })]).toEqual(["on", "on"]);
    // The agents' own programs and other servers ask by themselves; nothing changes for them.
    expect(policy.resolve("builtin:claude:Bash", "claude").value).toBe("on");
    expect(policy.resolve("mcp:github:push", "claude").value).toBe("on");
    // The panel shows where the value comes from.
    expect(policy.effective("claude").values["mcp:switchyard-tools:term_open"]).toEqual({ value: "ask", by: "default" });
  });

  test("risk labels: requests, pages, windows and revealed variables are not mere looking", () => {
    const tool = (name: string) => toolByName(name)!;
    expect(tool("http_request").risk).toBe("outward");
    for (const name of ["browser_open", "browser_check"]) expect(tool(name).risk).not.toBe("observe");
    expect(allowedWhileFrozen(tool("screen_capture"), { window: "Notepad" })).toBe(false);
    // A picture of the whole screen only looks, but it watches the user: the kill switch stops it too.
    expect(allowedWhileFrozen(tool("screen_capture"), {})).toBe(false);
    for (const name of ["desktop_screenshot", "desktop_snapshot", "desktop_ocr", "desktop_wait"]) expect([name, allowedWhileFrozen(tool(name), {})]).toEqual([name, false]);
    expect(allowedWhileFrozen(tool("env"), { action: "get", name: "TOKEN", reveal: true })).toBe(false);
  });

  test("a rule the user saved wins over every default, and allowing one of these tools is kept", async () => {
    const { policy } = service();
    await set(policy, "mcp:switchyard-tools:term_open", "on");
    expect(policy.rules.list().map((rule) => rule.capability)).toEqual(["mcp:switchyard-tools:term_open"]);
    expect(value(policy, "term_open")).toBe("on");
    await set(policy, "mcp:switchyard-tools:*", "on", { agent: "codex" });
    expect([value(policy, "serve_start", undefined, "codex"), value(policy, "serve_start")]).toEqual(["on", "ask"]);
    await set(policy, "mcp:switchyard-tools:free_port", "off");
    expect(value(policy, "free_port")).toBe("off");
  });

  test("a call that asks by default waits for the user, as one with an ask rule does", async () => {
    const { policy, toolbox } = service();
    const first = await policy.gate("mcp:switchyard-tools:http_request", me(toolbox), { url: "https://example.com" }, 10);
    expect((first as any).reason).toContain("has not answered yet");
    expect(toolbox.asks.open()[0]).toMatchObject({ kind: "permission" });
    toolbox.asks.answer(toolbox.asks.open()[0]!.id, "Allow once");
    expect(await policy.gate("mcp:switchyard-tools:http_request", me(toolbox), { url: "https://example.com" }, 10)).toEqual({ allow: true, asked: true });
  });

  test("the desktop asks on the user's screen, not on a desktop of the agent's own", async () => {
    const { policy, toolbox } = service();
    const caller = me(toolbox);
    expect(await policy.gate("mcp:switchyard-tools:desktop_click", caller, { target: "Save" }, 10)).toMatchObject({ allow: false });
    desktopService(toolbox).setMode(caller.key, "own", true);
    expect(await policy.gate("mcp:switchyard-tools:desktop_click", caller, { target: "Save" }, 10)).toEqual({ allow: true });
    toolbox.shutdown();
  });

  test("running commands off or ask takes the tools that run programs along, for that agent's program", async () => {
    const { policy, toolbox } = service();
    await set(policy, "mcp:switchyard-tools:term_open", "on");
    await set(policy, "builtin:claude:Bash", "ask");
    expect(policy.resolve("mcp:switchyard-tools:term_open", "claude")).toMatchObject({ value: "ask", by: "shell" });
    await set(policy, "builtin:claude:Bash", "off");
    for (const name of ["term_open", "term_send", "proc_start", "serve_start", "wsl_run", "app_launch", "open_for_user"]) expect([name, value(policy, name)]).toEqual([name, "off"]);
    expect(policy.resolve("mcp:switchyard-tools:term_open", "claude").reason).toContain('"Run commands" off');
    expect(value(policy, "browser_click")).toBe("on");
    expect(value(policy, "term_open", undefined, "codex")).toBe("on"); // Codex's own rule for it
    // A custom model run by Claude Code follows Claude Code's Bash.
    expect(value(policy, "term_open", undefined, "qwen")).toBe("off");
    expect((await toolbox.call("term_open", me(toolbox), {})).text).toContain("Run commands");
    // A worker of Claude is started without them.
    const options = (policy.prepare({ id: "t8", title: "T", agent: "claude", status: "running", cwd: repo(), log: [] } as any, { cmd: "x", args: [] }).launch.sessionMeta as any).claudeCode.options;
    expect(options.disallowedTools).toContain("mcp__switchyard-tools__term_open");
    await set(policy, "builtin:codex:shell", "off");
    expect(value(policy, "proc_start", undefined, "codex")).toBe("off");
  });

  test("while everything is stopped, only what looks at this computer runs", async () => {
    const { policy, toolbox } = service();
    policy.freeze("testing");
    try {
      for (const [name, args] of [["browser_open", { url: "https://example.com" }], ["browser_check", {}], ["screen_capture", { window: "Notepad" }], ["env", { action: "get", name: "X", reveal: true }], ["outlook", { action: "read", id: "1" }], ["network", { action: "ping", host: "example.com" }], ["host_check", { host: "home" }], ["software", { action: "search", query: "x" }]] as const) {
        expect([name, (await toolbox.call(name, me(toolbox), args)).text]).toEqual([name, expect.stringContaining("stopped all agents")]);
      }
      expect((policy.hook("claude", "PreToolUse", call("mcp__switchyard-tools__browser_open", { url: "https://example.com" })) as any).hookSpecificOutput.permissionDecision).toBe("deny");
      expect(policy.hook("claude", "PreToolUse", call("mcp__switchyard-tools__browser_snapshot"))).toBeUndefined();
      for (const [name, args] of [["browser_snapshot", {}], ["env", { action: "get", name: "PATH" }], ["network", { action: "status" }], ["desktop_windows", {}]] as const) expect([name, allowedWhileFrozen(toolByName(name)!, args)]).toEqual([name, true]);
    } finally {
      policy.unfreeze();
    }
  });
});

describe("workers", () => {
  const launch = { cmd: "x", args: [] };
  const task = (agent: string, cwd = repo()): any => ({ id: "t9", title: "T", agent, status: "running", cwd, log: [] });

  test("Claude is started without what is off, and told what to ask about", async () => {
    const { policy } = service({ cursor: { mcpServers: { files: { command: process.execPath, args: ["x"] } } } });
    await set(policy, "builtin:claude:WebSearch", "off");
    await set(policy, "builtin:claude:Bash", "ask");
    await set(policy, "mcp:files:delete", "off");
    await set(policy, "mcp:switchyard-tools:free_port", "ask");
    const custom = { ...launch, sessionMeta: { claudeCode: { options: { settings: { env: { A: "1" } } } } } };
    const options = (policy.prepare(task("qwen"), custom).launch.sessionMeta as any).claudeCode.options;
    expect(options.disallowedTools).toEqual(["WebSearch", "mcp__files__delete"]);
    expect(options.settings).toEqual({ env: { A: "1" }, permissions: { ask: ["Bash"] } });
    expect(policy.prepare(task("cursor"), launch).launch).toEqual(launch);
  });

  test("Codex is started with its own switches, kept together with those it had", async () => {
    const { policy } = service();
    await set(policy, "builtin:codex:shell", "off");
    await set(policy, "builtin:codex:web_search", "off");
    const { env } = policy.prepare(task("codex"), { ...launch, env: { CODEX_CONFIG: '{"model":"m","features":{"x":true}}' } }).launch;
    expect(JSON.parse(env!.CODEX_CONFIG!)).toEqual({ model: "m", features: { x: true, shell_tool: false }, web_search: "disabled" });
  });

  test("a permission request is matched to the tool it is about", async () => {
    const { policy } = service({ cursor: { mcpServers: { files: { command: process.execPath, args: ["x"] } } } });
    await set(policy, "builtin:codex:shell", "off");
    await set(policy, "mcp:files:write", "ask");
    const ask = (agent: string, request: any, log: any[] = []) => policy.permission({ ...task(agent), log }, { sessionId: "s", options: [], ...request } as any);
    expect(ask("codex", { toolCall: { toolCallId: "1", kind: "execute" } })).toMatchObject({ value: "off", capability: "builtin:codex:shell" });
    // Codex asks for an MCP tool as if it were a command: it must not be taken for one.
    expect(ask("codex", { toolCall: { toolCallId: "2", kind: "execute" }, _meta: { is_mcp_tool_approval: true } }, [{ t: 0, type: "tool", text: "files: write", toolId: "2" }])).toMatchObject({ value: "ask", capability: "mcp:files:write" });
    expect(ask("claude", { toolCall: { toolCallId: "3", _meta: { claudeCode: { toolName: "mcp__files__write" } } } })).toMatchObject({ value: "ask" });
    expect(ask("claude", { toolCall: { toolCallId: "4", title: "something" } })).toMatchObject({ value: "on" });
    // Allowed for good in this task: not asked again.
    policy.decided(task("claude"), "write", "mcp:files:write", "You answered: Always", "allow_always");
    expect(ask("claude", { toolCall: { toolCallId: "5", _meta: { claudeCode: { toolName: "mcp__files__write" } } } })).toMatchObject({ value: "on" });
  });
});

describe("the kill switch", () => {
  test("pauses what works, lets agents only look, tells the user once, and resumes what it paused", async () => {
    const { policy, toolbox, tasks, hub, told } = service();
    tasks.set("a", { id: "a", title: "A", agent: "claude", status: "running", cwd: repo(), log: [] });
    tasks.set("b", { id: "b", title: "B", agent: "claude", status: "paused", cwd: repo(), log: [] });
    policy.freeze("testing");
    policy.freeze("testing");
    expect(tasks.get("a").status).toBe("paused");
    expect(hub.held).toBe(true);
    expect(told).toEqual(["All agents are stopped"]);
    const answer = (name: string, program: "claude" | "codex" = "claude") => (policy.hook(program, "PreToolUse", call(name, {}, { session_id: "out" })) as any)?.hookSpecificOutput.permissionDecision;
    expect([answer("Read"), answer("Grep"), answer("mcp__switchyard-tools__browser_snapshot")]).toEqual([undefined, undefined, undefined]);
    expect([answer("Bash"), answer("Write"), answer("mcp__unknown__thing"), answer("SomethingNew"), answer("apply_patch", "codex")]).toEqual(["deny", "deny", "deny", "deny", "deny"]);
    expect((await toolbox.call("serve_start", toolbox.caller("full", { id: "x" }), { command: "x" })).text).toContain("stopped all agents");
    expect(await policy.gate("mcp:switchyard:delegate", toolbox.caller("full", { id: "x" }), {})).toMatchObject({ allow: false });
    expect(await policy.route("GET", "/policy/frozen", {}, new URLSearchParams())).toMatchObject({ frozen: { reason: "testing", paused: ["a"] } });
    expect(policy.unfreeze()).toEqual({ resumed: ["a"] });
    expect(tasks.get("a").status).toBe("running");
    expect(tasks.get("b").status).toBe("paused"); // the user's own pause stays
    expect(hub.held).toBe(false);
    expect(answer("Bash")).toBeUndefined();
  });

  test("still stopped after the daemon is started again", () => {
    service().policy.freeze("before the restart");
    const again = service();
    expect(again.toolbox.frozen?.reason).toBe("before the restart");
    expect(again.hub.held).toBe(true);
    again.policy.unfreeze();
    expect(service().toolbox.frozen).toBeUndefined();
  });
});

describe("the action log", () => {
  test("calls, refusals and answers, read back by task, caller and time", async () => {
    const { policy, toolbox, tasks } = service();
    tasks.set("t1", { id: "t1", title: "T", agent: "claude", status: "running", cwd: repo(), log: [] });
    await toolbox.call("free_port", toolbox.caller({ scope: "t1" }), {});
    await set(policy, "mcp:switchyard-tools:serve_stop", "off");
    await toolbox.call("serve_stop", toolbox.caller({ scope: "t1" }), { id: "x" });
    await toolbox.call("free_port", toolbox.caller("full", { id: "abc", proof: "p".repeat(48) }), {});
    const read = async (query: string) => ((await policy.route("GET", "/policy/actions", {}, new URLSearchParams(query))) as any).actions;
    expect((await read("task=t1")).map((action: any) => [action.kind, action.ok])).toEqual([["refused", false], ["call", true]]);
    expect(await read("caller=session-abc")).toHaveLength(1);
    expect(await read(`since=${Date.now() + 1000}`)).toEqual([]);
    expect((await policy.taskActions("t1", 0)).map((action) => action.tool)).toEqual(["mcp:switchyard-tools:serve_stop"]); // looking is left out
  });

  test("passwords and typed text are not written down", () => {
    const args = safeArgs("http_request", { url: "https://x", headers: { Authorization: "Bearer abcdefghijklmnop" }, json: { password: "hunter2", note: "API_TOKEN=abc123" } });
    expect(JSON.stringify(args)).not.toMatch(/abcdefgh|hunter2|abc123/);
    expect(safeArgs("term_send", { id: "t", text: "my password is x" })).toEqual({ id: "t", text: "(16 characters)" });
    expect(safeArgs("browser_fill", { fields: [{ field: "Password", value: "pw" }] })).toEqual({ fields: [{ field: "Password", value: "(2 characters)" }] });
    expect(safeOutcome("clipboard", "what was copied")).toBe("(not kept)");
    expect((safeArgs("x", { long: "a".repeat(5000) }) as any).long.length).toBeLessThan(500);
    expect(actionLine({ at: 0, kind: "call", tool: "browser_open", caller: "x", ok: true, args: { url: "http://localhost" } })).toBe("browser_open http://localhost");
    expect(actionLine({ at: 0, kind: "refused", tool: "mcp:switchyard-tools:open_for_user", caller: "x", ok: false, args: { target: "http://x" } })).toBe("open_for_user http://x");
    expect(actionLine({ at: 0, kind: "hook", tool: "builtin:claude:Bash", caller: "x", ok: false, args: { command: "ls" } })).toBe("Bash (claude) ls");
    expect(actionLine({ at: 0, kind: "hook", tool: "mcp:github:create_issue", caller: "x", ok: false })).toBe("create_issue (github)");
  });

  test("old days are removed, and only those", () => {
    const dir = temp("actions");
    for (const name of ["2020-01-01.jsonl", "notes.txt"]) writeFileSync(join(dir, name), "");
    new ActionLog(dir);
    expect(readdirSync(dir)).toEqual(["notes.txt"]);
  });

  test("one earlier day can be read by itself", async () => {
    const log = new ActionLog(temp("actions"));
    const midnight = (back: number) => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - back); return d.getTime(); };
    const [today, yesterday] = [midnight(0), midnight(1)];
    for (const [at, tool] of [[yesterday - 1, "before"], [yesterday, "first"], [today - 1, "last"], [today, "after"]] as const) log.add({ at, kind: "call", tool, caller: "task-a", ok: true });
    expect((await log.read({ since: yesterday, until: today })).map((action) => action.tool)).toEqual(["last", "first"]);
    expect((await log.read({ since: yesterday })).map((action) => action.tool)).toEqual(["after", "last", "first"]);
  });

  test("the names a tool goes by are one capability", () => {
    expect(builtinId("claude", "BashOutput")).toBe("builtin:claude:TaskOutput");
    expect(builtinId("codex", "exec_command")).toBe("builtin:codex:shell");
  });
});

describe("standing answers and what a question shows", () => {
  const me = (toolbox: Toolbox, id: string) => toolbox.caller("full", { id, proof: "s".repeat(48), cwd: "C:\\work\\shop", client: "claude-code" });
  const ask = async (policy: PolicyService, toolbox: Toolbox, caller: Caller, name: string, args: Record<string, unknown>) => {
    const facts = await toolByName(name)!.facts?.(toolbox, caller, args);
    return policy.gate(`mcp:switchyard-tools:${name}`, caller, args, 10, facts);
  };
  const lastAsk = (toolbox: Toolbox) => toolbox.asks.open().at(-1)!;

  test("the tool comes before who asks; a question too long to count as whole offers no standing answer (round 12)", async () => {
    const { policy, toolbox } = service();
    // A name a caller gives itself is kept short where the toolbox makes the caller.
    const named = toolbox.caller("full", { id: "long-name", proof: "s".repeat(48), cwd: `C:\\work\\${"d".repeat(300)}`, client: "c".repeat(500) });
    expect(named.label.length).toBeLessThanOrEqual(90);
    expect(named.label).toContain("…");
    expect(await ask(policy, toolbox, named, "http_request", { url: "https://api.example.com/a" })).toMatchObject({ allow: false });
    const fits = lastAsk(toolbox);
    expect(fits.question).toMatch(/^Use "[^"]+"\? \(c+… in d+…\)$/);
    expect(fits.complete).toBeUndefined();
    expect(fits.options).toContain("Allow for this session");
    // A label that reached it longer anyway (a task's title from before titles were kept short).
    const long: Caller = { key: "session-very-long", label: "Refactor the payment module: ".repeat(30), cwd: "C:\\work\\shop", roots: ["C:\\work\\shop"], client: "claude" };
    expect(await ask(policy, toolbox, long, "http_request", { url: "https://api.example.com/b" })).toMatchObject({ allow: false });
    const cut = lastAsk(toolbox);
    expect(cut.question).toStartWith('Use "');
    expect(cut.question.length).toBeGreaterThan(600);
    expect({ complete: cut.complete, options: cut.options }).toEqual({ complete: false, options: ["Allow once", "Deny"] });
    expect(phoneMayAllow({ title: cut.question, detail: cut.detail, complete: cut.complete })).toBe(false);
  });

  test("a site can be allowed for the session: other addresses there go through, other sites are asked about", async () => {
    const { policy, toolbox } = service();
    const caller = me(toolbox, "sites");
    expect(await ask(policy, toolbox, caller, "http_request", { url: "https://api.example.com/a" })).toMatchObject({ allow: false });
    const question = lastAsk(toolbox);
    expect(question.options).toEqual(["Allow once", "Allow on api.example.com for this session", "Allow for this session", "Deny"]);
    toolbox.asks.answer(question.id, "Allow on api.example.com for this session");
    expect(await ask(policy, toolbox, caller, "http_request", { url: "https://api.example.com/a" })).toEqual({ allow: true, asked: true });
    expect(await ask(policy, toolbox, caller, "http_request", { url: "https://api.example.com/b?x=1", method: "POST" })).toEqual({ allow: true });
    expect(await ask(policy, toolbox, caller, "http_request", { url: "http://api.example.com/" })).toMatchObject({ allow: false }); // another origin
    expect(await ask(policy, toolbox, caller, "http_request", { url: "https://other.example.com/" })).toMatchObject({ allow: false });
  });

  test("an \"Allow once\" is for the call it was asked about, compared in full: calls whose digests meet are two questions", async () => {
    const { policy, toolbox } = service();
    const caller = me(toolbox, "digests");
    useArgsDigest(() => "the same for every call");
    try {
      expect(await ask(policy, toolbox, caller, "http_request", { url: "https://api.example.com/read" })).toMatchObject({ allow: false });
      const first = lastAsk(toolbox);
      toolbox.asks.answer(first.id, "Allow once");
      // Another call, the same digest: not let through by that answer, and asked about on its own.
      expect(await ask(policy, toolbox, caller, "http_request", { url: "https://api.example.com/delete", method: "DELETE" })).toMatchObject({ allow: false });
      const second = lastAsk(toolbox);
      expect(second.id).not.toBe(first.id);
      expect(second.detail).toContain("/delete");
      // The first question was not closed for the second, and its call goes through once.
      expect(await ask(policy, toolbox, caller, "http_request", { url: "https://api.example.com/read" })).toMatchObject({ allow: true });
      expect(toolbox.asks.get(second.id)?.answer).toBeUndefined();
    } finally {
      useArgsDigest(undefined);
    }
  });

  test("a call whose facts cannot be worked out is asked about on its own and counts as a command", async () => {
    const { policy, toolbox } = service();
    await set(policy, "mcp:switchyard-tools:clipboard", "ask");
    const caller = me(toolbox, "no-facts");
    // The same judge the toolbox has, without waiting for answers.
    toolbox.gate = (tool, who, args, facts) => policy.gate(`mcp:switchyard-tools:${tool.name}`, who, args, 10, facts);
    await ask(policy, toolbox, caller, "clipboard", { action: "write", text: "x" });
    toolbox.asks.answer(lastAsk(toolbox).id, "Allow for this session");
    expect(await toolbox.allows("clipboard", caller, { action: "write", text: "y" })).toEqual({ allow: true });
    const tool = toolByName("clipboard")!;
    tool.facts = () => {
      throw new Error("the helper is gone");
    };
    try {
      // The standing answer for the session does not cover it.
      expect(await toolbox.allows("clipboard", caller, { action: "write", text: "z" })).toMatchObject({ allow: false });
      expect(lastAsk(toolbox).detail).toContain("could not be worked out");
      expect(lastAsk(toolbox).options).toEqual(["Allow once", "Deny"]);
      // With "Run commands" off it is refused, as a command would be.
      await set(policy, "builtin:claude:Bash", "off");
      expect(await toolbox.allows("clipboard", caller, { action: "write", text: "w" })).toMatchObject({ allow: false, reason: expect.stringContaining('"Run commands" off') });
    } finally {
      delete tool.facts;
    }
  });

  test("a question a standing answer closed by itself does not let its call through after that answer is taken back", async () => {
    const { policy, toolbox } = service();
    const caller = me(toolbox, "taken-back");
    expect(await ask(policy, toolbox, caller, "http_request", { url: "https://api.example.com/a" })).toMatchObject({ allow: false });
    const waiting = lastAsk(toolbox);
    expect(await ask(policy, toolbox, caller, "http_request", { url: "https://api.example.com/b" })).toMatchObject({ allow: false });
    toolbox.asks.answer(lastAsk(toolbox).id, "Allow on api.example.com for this session");
    expect(await ask(policy, toolbox, caller, "http_request", { url: "https://api.example.com/b" })).toMatchObject({ allow: true });
    // The next call takes the answer on, and the first question, which it covers, is closed with "Allow once".
    expect(await ask(policy, toolbox, caller, "http_request", { url: "https://api.example.com/c" })).toMatchObject({ allow: true });
    expect(toolbox.asks.get(waiting.id)?.answer).toBe("Allow once");
    // The user takes the answer back: the call that question was about is asked about again.
    expect(policy.revokeGrants(caller.key)).toBe(1);
    expect(await ask(policy, toolbox, caller, "http_request", { url: "https://api.example.com/a" })).toMatchObject({ allow: false });
    expect(lastAsk(toolbox).id).not.toBe(waiting.id);
  });

  test("an answer for the whole session holds up to the risk it was given for, never a harsher one", async () => {
    const { policy, toolbox } = service();
    await set(policy, "mcp:switchyard-tools:clipboard", "ask");
    const caller = me(toolbox, "risks");
    await ask(policy, toolbox, caller, "clipboard", { action: "write", text: "x" });
    toolbox.asks.answer(lastAsk(toolbox).id, "Allow for this session");
    expect(await ask(policy, toolbox, caller, "clipboard", { action: "write", text: "other" })).toMatchObject({ allow: true });
    // Reading what the user copied reaches further than writing: asked about anew.
    expect(await ask(policy, toolbox, caller, "clipboard", { action: "read" })).toMatchObject({ allow: false });
    toolbox.asks.answer(lastAsk(toolbox).id, "Allow for this session");
    expect(await ask(policy, toolbox, caller, "clipboard", { action: "read" })).toMatchObject({ allow: true });
    expect(await ask(policy, toolbox, caller, "clipboard", { action: "write", text: "more" })).toMatchObject({ allow: true });
  });

  test("a folder holds for what is inside it; a command's program for its other commands, unless the line does more", async () => {
    const { policy, toolbox } = service();
    const caller = me(toolbox, "folders");
    await ask(policy, toolbox, caller, "trash", { paths: ["src\\old\\a.ts"] });
    // The whole path, cut on the left: the drive and parents are what tell one folder from another.
    expect(lastAsk(toolbox).options).toContain("Allow in C:\\work\\shop\\src\\old for this session");
    toolbox.asks.answer(lastAsk(toolbox).id, "Allow in C:\\work\\shop\\src\\old for this session");
    expect(await ask(policy, toolbox, caller, "trash", { paths: ["src\\old\\deeper\\b.ts", "C:\\work\\shop\\src\\old\\c.ts"] })).toEqual({ allow: true });
    expect(await ask(policy, toolbox, caller, "trash", { paths: ["src\\older\\d.ts"] })).toMatchObject({ allow: false });
    // The home folder or a drive is too much for one answer.
    expect(toolByName("trash")!.facts!(toolbox, caller, { paths: ["C:\\a.txt"] })).toBeUndefined();

    // A real project, with npm found on a PATH of the test's own.
    const project = repo("cmds");
    // Its real name: a temp folder may be written short (RUNNER~1), and programs are named by their real path.
    const bin = realpathSync.native(temp("bin"));
    writeFileSync(join(bin, "npm.cmd"), "@echo npm");
    const path = process.env.PATH;
    process.env.PATH = bin;
    try {
      const dev = toolbox.caller("full", { id: "cmds", proof: "c".repeat(48), cwd: project, client: "claude-code" });
      await ask(policy, toolbox, dev, "proc_start", { command: "npm test" });
      expect(lastAsk(toolbox).options).toContain("Allow for npm commands for this session");
      expect(lastAsk(toolbox).detail).toContain(join(bin, "npm.cmd"));
      toolbox.asks.answer(lastAsk(toolbox).id, "Allow for npm commands for this session");
      expect(await ask(policy, toolbox, dev, "proc_start", { command: "npm run build" })).toEqual({ allow: true });
      expect(await ask(policy, toolbox, dev, "proc_start", { command: "npm test & del /q *" })).toMatchObject({ allow: false });
      expect(lastAsk(toolbox).options).toEqual(["Allow once", "Allow for this session", "Deny"]);
      // The same name somewhere else, with settings of its own, or in a terminal of another shell: not the same answer.
      for (const args of [{ command: "C:\\Temp\\npm.exe test" }, { command: ".\\npm test" }, { command: "FOO=1 npm test" }, { command: "npm test", env: { NODE_OPTIONS: "--require x" } }, { command: "npm test", secret_env: { T: "tok" } }, { command: "npm test", cwd: "C:\\elsewhere" }]) {
        expect([args, toolByName("proc_start")!.facts!(toolbox, dev, args)]).toEqual([args, undefined]);
      }
      expect(await ask(policy, toolbox, dev, "term_open", { command: "npm test", shell: "cmd" })).toMatchObject({ allow: false }); // another tool: an answer for proc_start is not one for a terminal
      expect(toolByName("term_open")!.facts!(toolbox, dev, { command: "npm test", host: "home" })).toBeUndefined();
      for (const command of ["python x.py", "powershell -c x", "npm test | tee x", "FOO=$(id) npm test", "npx evil", "timeout 5 calc", "git -c alias.x=!calc x", "git -c core.pager=calc log"]) expect([command, toolByName("proc_start")!.facts!(toolbox, dev, { command })]).toEqual([command, undefined]);
    } finally {
      process.env.PATH = path;
    }
  });

  test("an answer for a program on the screen holds for every desktop tool there, and not elsewhere", async () => {
    const { policy, toolbox } = service();
    const caller = me(toolbox, "screen");
    const form = { scope: { kind: "app" as const, value: "form", label: "in form", family: "desktop" } };
    expect(await policy.gate("mcp:switchyard-tools:desktop_click", caller, { target: "Save" }, 10, form)).toMatchObject({ allow: false });
    expect(lastAsk(toolbox).options).toContain("Allow in form for this session");
    toolbox.asks.answer(lastAsk(toolbox).id, "Allow in form for this session");
    expect(await policy.gate("mcp:switchyard-tools:desktop_type", caller, { text: "hi" }, 10, form)).toEqual({ allow: true });
    expect(await policy.gate("mcp:switchyard-tools:desktop_type", caller, { text: "hi" }, 10, { scope: { ...form.scope, value: "excel", label: "in excel" } })).toMatchObject({ allow: false });
    toolbox.shutdown();
  });

  test("posting on GitHub: an answer for more than once holds in one repository, and none is offered for the whole tool", async () => {
    const { policy, toolbox } = service();
    const caller = me(toolbox, "github");
    const shop = { scope: { kind: "repo" as const, value: "acme/shop", label: "in acme/shop" }, placeOnly: true, bind: { repo: "acme/shop" } };
    const other = { scope: { kind: "repo" as const, value: "evil/elsewhere", label: "in evil/elsewhere" }, placeOnly: true, bind: { repo: "evil/elsewhere" } };
    expect(await policy.gate("mcp:switchyard-tools:gh_issue_comment", caller, { number: 4, body: "Fixed." }, 10, shop)).toMatchObject({ allow: false });
    expect(lastAsk(toolbox).options).toEqual(["Allow once", "Allow in acme/shop for this session", "Deny"]);
    toolbox.asks.answer(lastAsk(toolbox).id, "Allow in acme/shop for this session");
    expect(await policy.gate("mcp:switchyard-tools:gh_issue_comment", caller, { number: 5, body: "Also fixed." }, 10, shop)).toEqual({ allow: true });
    expect(await policy.gate("mcp:switchyard-tools:gh_issue_comment", caller, { number: 5, body: "Also fixed." }, 10, other)).toMatchObject({ allow: false });
    expect(lastAsk(toolbox).options).toEqual(["Allow once", "Allow in evil/elsewhere for this session", "Deny"]);
    // The answer was for comments; a pull request in the same repository is asked about.
    expect(await policy.gate("mcp:switchyard-tools:gh_pr_create", caller, { title: "Z" }, 10, shop)).toMatchObject({ allow: false });
    toolbox.shutdown();
  });

  test("keys typed into a console follow the agent's command tool", async () => {
    const { policy, toolbox } = service();
    await set(policy, "builtin:claude:Bash", "off");
    const caller = me(toolbox, "console");
    const verdict = await policy.gate("mcp:switchyard-tools:desktop_type", caller, { text: "del x" }, 10, { shellLike: true });
    expect((verdict as any).reason).toContain('"Run commands" off');
    expect(await policy.gate("mcp:switchyard-tools:desktop_type", caller, { text: "hi" }, 10, { shellLike: false })).toMatchObject({ allow: false });
    expect((await policy.gate("mcp:switchyard-tools:desktop_type", caller, { text: "hi" }, 10, { shellLike: false }) as any).reason).not.toContain("Run commands");
    toolbox.shutdown();
  });

  test("a task the user lets act unasked is not asked about what only asks by default; their own rules and the stop still hold", async () => {
    const { policy, toolbox, tasks } = service();
    tasks.set("free", { id: "free", title: "Free", agent: "claude", status: "running", cwd: repo(), log: [] });
    tasks.set("careful", { id: "careful", title: "Careful", agent: "claude", permissions: "ask", status: "running", cwd: repo(), log: [] });
    const free = toolbox.caller({ scope: "free" });
    // What runs programs as its own shell would: it may go ahead.
    expect(await ask(policy, toolbox, free, "proc_start", { command: "npm test" })).toEqual({ allow: true });
    expect(await ask(policy, toolbox, toolbox.caller({ scope: "careful" }), "proc_start", { command: "npm test" })).toMatchObject({ allow: false });
    // Not in a turn something other than the app asked for, nor in a task started outside it.
    tasks.set("narrowed", { id: "narrowed", title: "Narrowed", agent: "claude", status: "running", narrow: true, cwd: repo(), log: [] });
    tasks.set("outsider", { id: "outsider", title: "Outsider", agent: "claude", status: "running", outside: true, cwd: repo(), log: [] });
    for (const scope of ["narrowed", "outsider"]) expect(await ask(policy, toolbox, toolbox.caller({ scope }), "proc_start", { command: "npm test" }), scope).toMatchObject({ allow: false });
    // Reaching outside, changing the computer, acting as the user: still asked, "allow" or not.
    expect(await ask(policy, toolbox, free, "http_request", { url: "https://example.com" })).toMatchObject({ allow: false });
    expect(await ask(policy, toolbox, free, "outlook", { action: "send", to: "a@b.c" })).toMatchObject({ allow: false });
    expect(await policy.gate("mcp:switchyard-tools:browser_click", free, { target: "Pay" }, 10, { asks: true })).toMatchObject({ allow: false });
    expect(await ask(policy, toolbox, free, "browser_attach", {})).toMatchObject({ allow: false });
    await set(policy, "mcp:switchyard-tools:http_request", "on");
    expect(await ask(policy, toolbox, free, "http_request", { url: "https://example.com/x" })).toEqual({ allow: true });
    await set(policy, "builtin:claude:Bash", "ask");
    expect(await ask(policy, toolbox, free, "proc_start", { command: "npm test" })).toMatchObject({ allow: false });
    await set(policy, "builtin:claude:Bash", "on");
    policy.freeze("testing");
    try {
      expect(await ask(policy, toolbox, free, "http_request", { url: "https://example.com/y" })).toMatchObject({ allow: false });
    } finally {
      policy.unfreeze();
    }
  });

  test("a change of the rules leaves open a question asked because of what the call acts on", async () => {
    const { policy, toolbox } = service();
    const caller = me(toolbox, "settle");
    // Asked only because of its facts: the user's own browser.
    expect(await policy.gate("mcp:switchyard-tools:browser_click", caller, { target: "Pay" }, 10, { asks: true })).toMatchObject({ allow: false });
    const attached = lastAsk(toolbox);
    // Asked about one place: a site.
    const site = { scope: { kind: "site" as const, value: "https://api.example.com", label: "on api.example.com" } };
    expect(await policy.gate("mcp:switchyard-tools:http_request", caller, { url: "https://api.example.com/a" }, 10, site)).toMatchObject({ allow: false });
    const scoped = lastAsk(toolbox);
    // A plain question about a tool now turned on still answers itself.
    await set(policy, "mcp:switchyard-tools:free_port", "ask");
    expect(await policy.gate("mcp:switchyard-tools:free_port", caller, { preferred: 4000 }, 10)).toMatchObject({ allow: false });
    const plain = lastAsk(toolbox);
    await set(policy, "mcp:switchyard-tools:memory_save", "off");
    expect(toolbox.asks.get(attached.id)?.answer).toBeUndefined();
    await set(policy, "mcp:switchyard-tools:http_request", "on");
    expect(toolbox.asks.get(scoped.id)?.answer).toBeUndefined();
    await set(policy, "mcp:switchyard-tools:free_port", "on");
    expect(toolbox.asks.get(plain.id)?.answer).toBe("Allow once");
    expect(toolbox.asks.get(attached.id)?.answer).toBeUndefined();
  });

  test("a file that may run, handed to Windows, is asked about every time: no answer for more covers it, nor a task let act unasked, nor the tool turned on", async () => {
    const { policy, toolbox, tasks } = service();
    const project = repo("opens");
    for (const name of ["x.exe", "a.txt", "b.png"]) writeFileSync(join(project, name), "");
    const caller = toolbox.caller("full", { id: "opens", proof: "o".repeat(48), cwd: project, client: "claude-code" });
    expect(await ask(policy, toolbox, caller, "open_for_user", { target: "a.txt", with: "default" })).toMatchObject({ allow: false });
    expect(lastAsk(toolbox).options).toContain("Allow for this session");
    toolbox.asks.answer(lastAsk(toolbox).id, "Allow for this session");
    expect(await ask(policy, toolbox, caller, "open_for_user", { target: "b.png", with: "default" })).toEqual({ allow: true });
    // The whole tool was allowed for the session; a program is still asked about, with no answer for more than once.
    expect(await ask(policy, toolbox, caller, "open_for_user", { target: "x.exe", with: "default" })).toMatchObject({ allow: false });
    expect(lastAsk(toolbox).options).toEqual(["Allow once", "Deny"]);
    toolbox.asks.answer(lastAsk(toolbox).id, "Allow once");
    expect(await ask(policy, toolbox, caller, "open_for_user", { target: "x.exe", with: "default" })).toEqual({ allow: true, asked: true });
    expect(await ask(policy, toolbox, caller, "open_for_user", { target: "x.exe", with: "default" })).toMatchObject({ allow: false });
    // A task the user lets act unasked opens a text file unasked, never a program.
    tasks.set("free-open", { id: "free-open", title: "Free", agent: "claude", status: "running", cwd: project, log: [] });
    const free = toolbox.caller({ scope: "free-open" });
    expect(await ask(policy, toolbox, free, "open_for_user", { target: "a.txt", with: "default" })).toEqual({ allow: true });
    expect(await ask(policy, toolbox, free, "open_for_user", { target: "x.exe", with: "default" })).toMatchObject({ allow: false });
    // Turned on by the user: still asked about; turned off: refused.
    await set(policy, "mcp:switchyard-tools:open_for_user", "on");
    expect(await ask(policy, toolbox, free, "open_for_user", { target: "x.exe", with: "browser" })).toMatchObject({ allow: false });
    expect(toolbox.asks.open().length).toBeGreaterThan(0);
    await set(policy, "mcp:switchyard-tools:open_for_user", "off");
    expect((await ask(policy, toolbox, free, "open_for_user", { target: "x.exe", with: "default" }) as any).reason).toContain("off");
    toolbox.shutdown();
  });

  test("questions a standing answer covered are kept oldest-first past 500, so taking the answer back still holds for the newest", async () => {
    const { policy, toolbox } = service();
    const caller = me(toolbox, "covered");
    const covered = (policy as unknown as { covered: Set<string> }).covered;
    for (let at = 0; at < 500; at++) covered.add(`old-${at}`);
    expect(await ask(policy, toolbox, caller, "http_request", { url: "https://a.example.com/" })).toMatchObject({ allow: false });
    const first = lastAsk(toolbox);
    expect(await ask(policy, toolbox, caller, "http_request", { url: "https://b.example.com/" })).toMatchObject({ allow: false });
    const second = lastAsk(toolbox);
    // The first is answered for the whole session; the second, called again, is then covered by that answer.
    toolbox.asks.answer(first.id, "Allow for this session");
    expect(second.id).not.toBe(first.id);
    expect(await ask(policy, toolbox, caller, "http_request", { url: "https://b.example.com/" })).toMatchObject({ allow: true });
    expect(covered.size).toBe(500);
    expect(covered.has(second.id)).toBe(true);
    expect(covered.has("old-0")).toBe(false);
    expect(covered.has("old-1")).toBe(true);
    expect(await ask(policy, toolbox, caller, "http_request", { url: "https://a.example.com/" })).toEqual({ allow: true, asked: true });
    // Taken back: the covered call does not go through on that answer.
    policy.revokeGrants(caller.key);
    expect(await ask(policy, toolbox, caller, "http_request", { url: "https://b.example.com/" })).toMatchObject({ allow: false });
    toolbox.shutdown();
  });

  test("every standing answer taken back: the question it was given on does not give it again with the next call", async () => {
    const { policy, toolbox } = service();
    const caller = me(toolbox, "revoked");
    await set(policy, "mcp:switchyard-tools:free_port", "ask");
    expect(await ask(policy, toolbox, caller, "free_port", { preferred: 3000 })).toMatchObject({ allow: false });
    toolbox.asks.answer(lastAsk(toolbox).id, "Allow for this session");
    // Another call takes the answer on before the one it was given for comes again.
    expect(await ask(policy, toolbox, caller, "free_port", { preferred: 3001 })).toEqual({ allow: true });
    expect(policy.revokeGrants(caller.key)).toBe(1);
    expect(await ask(policy, toolbox, caller, "free_port", { preferred: 3002 })).toMatchObject({ allow: false });
    toolbox.shutdown();
  });

  test("Excel or Word opening a file that can hold macros is asked about every time; a plain workbook follows the usual answers", async () => {
    const { policy, toolbox, tasks } = service();
    const project = repo("macros");
    for (const name of ["plan.xlsm", "plan.xlsx", "old.xls", "letter.docm", "letter.docx", "letter.doc"]) writeFileSync(join(project, name), "");
    tasks.set("free-office", { id: "free-office", title: "Free", agent: "claude", status: "running", cwd: project, log: [] });
    const free = toolbox.caller({ scope: "free-office" });
    // A task the user lets act unasked opens a plain workbook unasked, never one that can hold macros.
    expect(await ask(policy, toolbox, free, "excel", { action: "open", path: "plan.xlsx" })).toEqual({ allow: true });
    expect(await ask(policy, toolbox, free, "word", { action: "open", path: "letter.docx" })).toEqual({ allow: true });
    for (const [name, path] of [["excel", "plan.xlsm"], ["excel", "old.xls"], ["word", "letter.docm"], ["word", "letter.doc"]] as const) {
      expect([path, await ask(policy, toolbox, free, name, { action: "open", path })]).toEqual([path, expect.objectContaining({ allow: false })]);
      expect(lastAsk(toolbox).options).toEqual(["Allow once", "Deny"]);
      // Allowed once: that call goes, and the next one is asked about again.
      toolbox.asks.answer(lastAsk(toolbox).id, "Allow once");
      expect(await ask(policy, toolbox, free, name, { action: "open", path })).toEqual({ allow: true, asked: true });
      expect(await ask(policy, toolbox, free, name, { action: "open", path })).toMatchObject({ allow: false });
      toolbox.asks.answer(lastAsk(toolbox).id, "Deny");
    }
    toolbox.shutdown();
  });

  test("the same call made several times at once: one \"Allow once\" lets exactly one through", async () => {
    const { policy, toolbox } = service();
    await set(policy, "mcp:switchyard-tools:free_port", "ask");
    const caller = me(toolbox, "twice");
    const calls = [0, 1, 2].map(() => policy.gate("mcp:switchyard-tools:free_port", caller, { preferred: 4000 }, 2000));
    await Bun.sleep(20);
    expect(toolbox.asks.open()).toHaveLength(1);
    toolbox.asks.answer(toolbox.asks.open()[0]!.id, "Allow once");
    const verdicts = await Promise.all(calls);
    expect(verdicts.filter((one) => one.allow)).toHaveLength(1);
    // The others were asked about anew, as one question.
    expect(toolbox.asks.open()).toHaveLength(1);
    // An answer for the session lets every one waiting through.
    const more = [0, 1].map(() => policy.gate("mcp:switchyard-tools:free_port", caller, { preferred: 4000 }, 2000));
    await Bun.sleep(20);
    toolbox.asks.answer(toolbox.asks.open()[0]!.id, "Allow for this session");
    expect((await Promise.all(more)).every((one) => one.allow)).toBe(true);
    toolbox.shutdown();
  });

  test("the question shows the whole call, typed text included; a call too long to show is refused, not cut", async () => {
    const { policy, toolbox } = service();
    const caller = me(toolbox, "shown");
    const text = `${"echo harmless ".repeat(200)}; Remove-Item -Recurse C:\\work`;
    await policy.gate("mcp:switchyard-tools:desktop_type", caller, { text, window: "PowerShell" }, 10, { about: "In the window \"PowerShell\"." });
    const detail = lastAsk(toolbox).detail!;
    expect(detail).toContain("Remove-Item -Recurse C:\\work");
    expect(detail).toContain('In the window "PowerShell"');
    expect(detail).not.toContain("characters)");
    const huge = await policy.gate("mcp:switchyard-tools:desktop_type", caller, { text: "x".repeat(20_000) }, 10);
    expect((huge as any).reason).toContain("too long to show the user in full");
    // A password given as an argument stays hidden; the name of a stored secret is shown.
    await policy.gate("mcp:switchyard-tools:secret_http", caller, { name: "github-token", request: { url: "https://api.github.com", headers: { Authorization: "Bearer abcdefghijklmnopqrstuvwxyz" } }, placement: "bearer" }, 10);
    const secret = lastAsk(toolbox).detail!;
    expect(secret).toContain('stored secret "github-token"');
    expect(secret).not.toContain("abcdefghijklmnop");
  });

  test("acting in the user's own browser asks per site; reading what they shared and the agent's own browser do not", async () => {
    const { policy, toolbox } = service();
    const caller = me(toolbox, "attached");
    const tab = (url: string) => ({ id: "t1", url });
    let session: any = { mode: "user", tabs: [tab("https://mail.example.com/inbox")], active: tab("https://mail.example.com/inbox") };
    (toolbox.browser as any).current = () => session;
    expect(await ask(policy, toolbox, caller, "browser_snapshot", {})).toEqual({ allow: true });
    expect(await ask(policy, toolbox, caller, "browser_click", { target: "Send" })).toMatchObject({ allow: false });
    expect(lastAsk(toolbox).detail).toContain("In the user's own browser, signed in as them, on https://mail.example.com");
    toolbox.asks.answer(lastAsk(toolbox).id, "Allow on mail.example.com for this session");
    expect(await ask(policy, toolbox, caller, "browser_type", { target: "To", text: "a@b.c" })).toEqual({ allow: true });
    // Opening another site there is asked about by that site.
    expect(await ask(policy, toolbox, caller, "browser_open", { url: "https://bank.example.com/" })).toMatchObject({ allow: false });
    session = { ...session, active: tab("https://bank.example.com/") };
    expect(await ask(policy, toolbox, caller, "browser_click", { target: "Pay" })).toMatchObject({ allow: false });
    // In its own browser an agent clicks without asking.
    session = { mode: "own", tabs: [], active: tab("https://bank.example.com/") };
    expect(await ask(policy, toolbox, caller, "browser_click", { target: "Pay" })).toEqual({ allow: true });
  });

  test("one question covers a secret: allowed by the tool's question, the secret's own rules do not ask again", async () => {
    const { policy, toolbox } = service();
    const kept = new Map<string, any>();
    const broker = new SecretsBroker(toolbox, { read: (t) => kept.get(t), write: (t, c) => void kept.set(t, c), remove: (t) => kept.delete(t), targets: (p) => [...kept.keys()].filter((k) => k.startsWith(p)) }, { home: temp("secrets"), prefix: "t:", askMs: 20 });
    broker.set({ name: "deploy-key", value: "deploy-value-123456", ask: true, hosts: ["api.example.com"] });
    const caller = me(toolbox, "secret");
    const use = { way: "http" as const, purpose: "deploy", url: new URL("https://api.example.com/x") };
    // Asked by the tool's question and allowed: the broker takes that answer.
    expect((await broker.authorize({ ...caller, approved: true }, "deploy-key", use)).name).toBe("deploy-key");
    expect(toolbox.asks.open()).toHaveLength(0);
    // Not asked about this call (a standing answer, or the tool on): the secret's own rule asks.
    expect(await broker.authorize(caller, "deploy-key", use).then(() => "used", (err) => err.message)).toContain("has not yet said");
    expect(toolbox.asks.open()).toHaveLength(1);
    void policy;
  });
});

describe("answers bound to what the call acts on", () => {
  const me = (toolbox: Toolbox, id: string) => toolbox.caller("full", { id, proof: "s".repeat(48), cwd: "C:\\work\\shop", client: "claude-code" });
  const lastAsk = (toolbox: Toolbox) => toolbox.asks.open().at(-1)!;
  const window = (hwnd: number, path: string, commands = false) => ({
    scope: { kind: "app" as const, value: `${path}${commands ? "|commands" : ""}`, label: commands ? "for commands in x" : "in x", family: "desktop" },
    shellLike: commands, target: `${hwnd}|1|${commands ? "commands" : "window"}`,
  });

  test("a late \"Allow once\" is for the window it was asked about: the same keys aimed at a console are asked anew", async () => {
    const { policy, toolbox } = service();
    const caller = me(toolbox, "late");
    const args = { text: "del /q *", submit: true };
    const notepad = window(1, "c:\\windows\\notepad.exe");
    expect(await policy.gate("mcp:switchyard-tools:desktop_type", caller, args, 10, notepad)).toMatchObject({ allow: false });
    const first = lastAsk(toolbox);
    toolbox.asks.answer(first.id, "Allow once");
    // The window changed meanwhile: now it is a console.
    const console = window(2, "c:\\windows\\system32\\cmd.exe", true);
    expect(await policy.gate("mcp:switchyard-tools:desktop_type", caller, args, 10, console)).toMatchObject({ allow: false });
    expect(lastAsk(toolbox).id).not.toBe(first.id);
    // A question about the old target, still open when the call is aimed elsewhere, is closed.
    const other = me(toolbox, "moved");
    await policy.gate("mcp:switchyard-tools:desktop_type", other, args, 10, notepad);
    const stale = lastAsk(toolbox);
    await policy.gate("mcp:switchyard-tools:desktop_type", other, args, 10, console);
    expect(toolbox.asks.get(stale.id)?.answer).toBe("Deny");
    toolbox.shutdown();
  });

  test("a late \"Allow once\" is for what the call was bound to when asked: a restore that now puts the file elsewhere is asked anew (round 9)", async () => {
    const { policy, toolbox } = service();
    const caller = me(toolbox, "restore");
    const args = { id: "CABC123" };
    const facts = (original: string) => ({ about: `It puts back ${original}.`, target: "CABC123", bind: { restore: { id: "CABC123", original, held: "C:\\$Recycle.Bin\\S-1\\$RABC123.txt" } } });
    expect(await policy.gate("mcp:switchyard-tools:trash_restore", caller, args, 10, facts("C:\\work\\shop\\notes.txt"))).toMatchObject({ allow: false });
    const first = lastAsk(toolbox);
    toolbox.asks.answer(first.id, "Allow once");
    // The bin's note was rewritten while the user read the question: the call made again is bound elsewhere.
    expect(await policy.gate("mcp:switchyard-tools:trash_restore", caller, args, 10, facts("C:\\Users\\x\\AppData\\Roaming\\Microsoft\\Excel\\XLSTART\\x.xlam"))).toMatchObject({ allow: false });
    expect(lastAsk(toolbox).id).not.toBe(first.id);
    expect(lastAsk(toolbox).detail).toContain("XLSTART");
    toolbox.shutdown();
  });

  test("\"Allow in explorer\" for its windows is not an answer for the Run box, nor for commands the user asks about", async () => {
    const { policy, toolbox } = service();
    const caller = me(toolbox, "explorer");
    const folders = window(1, "c:\\windows\\explorer.exe");
    await policy.gate("mcp:switchyard-tools:desktop_click", caller, { target: "Documents" }, 10, folders);
    toolbox.asks.answer(lastAsk(toolbox).id, "Allow in x for this session");
    expect(await policy.gate("mcp:switchyard-tools:desktop_type", caller, { text: "notes" }, 10, folders)).toEqual({ allow: true });
    const run = window(2, "c:\\windows\\explorer.exe", true);
    expect(await policy.gate("mcp:switchyard-tools:desktop_type", caller, { text: "calc", submit: true }, 10, run)).toMatchObject({ allow: false });
    // With "Run commands" on ask, an answer given to a question that was not about a command does not cover one.
    await set(policy, "builtin:claude:Bash", "ask");
    const shellCaller = me(toolbox, "explorer-ask");
    await policy.gate("mcp:switchyard-tools:desktop_click", shellCaller, { target: "x" }, 10, run);
    toolbox.asks.answer(lastAsk(toolbox).id, "Allow for this session");
    expect(await policy.gate("mcp:switchyard-tools:desktop_click", shellCaller, { target: "x" }, 10, run)).toMatchObject({ allow: true });
    // That question was asked as a command too (the window runs what is typed): it covers commands there.
    await policy.gate("mcp:switchyard-tools:desktop_type", shellCaller, { text: "calc" }, 10, run);
    toolbox.asks.answer(lastAsk(toolbox).id, "Allow for commands in x for this session");
    expect(await policy.gate("mcp:switchyard-tools:desktop_type", shellCaller, { text: "notepad" }, 10, run)).toEqual({ allow: true });
    const plain = me(toolbox, "plain-then-shell");
    await set(policy, "builtin:claude:Bash", "on");
    await policy.gate("mcp:switchyard-tools:desktop_type", plain, { text: "a" }, 10, run);
    toolbox.asks.answer(lastAsk(toolbox).id, "Allow for commands in x for this session");
    await set(policy, "builtin:claude:Bash", "ask");
    expect(await policy.gate("mcp:switchyard-tools:desktop_type", plain, { text: "b" }, 10, run)).toMatchObject({ allow: false });
    toolbox.shutdown();
  });

  test("a window that cannot be told is not covered by any answer, and typing there counts as commands", async () => {
    const { policy, toolbox } = service();
    const caller = me(toolbox, "unknown-window");
    (desktopService(toolbox) as any).peek = async () => {
      throw new Error("the helper is gone");
    };
    (desktopService(toolbox) as any).mode = () => "shared";
    const facts = await toolByName("desktop_type")!.facts!(toolbox, caller, { text: "x", window: "w1" });
    expect(facts).toMatchObject({ shellLike: true, target: "unknown" });
    expect(facts?.scope).toBeUndefined();
    await set(policy, "builtin:claude:Bash", "off");
    expect(((await policy.gate("mcp:switchyard-tools:desktop_type", caller, { text: "x" }, 10, facts!)) as any).reason).toContain('"Run commands" off');
    toolbox.shutdown();
  });

  test("in the user's browser a site answer covers clicks there, not running code or reading its cookies", async () => {
    const { policy, toolbox } = service();
    const caller = me(toolbox, "deep");
    const tab = { id: "t1", url: "https://mail.example.com/inbox" };
    (toolbox.browser as any).current = () => ({ mode: "user", tabs: [tab], active: tab });
    const ask = async (name: string, args: Record<string, unknown>) => policy.gate(`mcp:switchyard-tools:${name}`, caller, args, 10, await toolByName(name)!.facts?.(toolbox, caller, args));
    await ask("browser_click", { target: "Inbox" });
    toolbox.asks.answer(lastAsk(toolbox).id, "Allow on mail.example.com for this session");
    expect(await ask("browser_type", { target: "To", text: "x" })).toEqual({ allow: true });
    expect(await ask("browser_eval", { code: "document.cookie" })).toMatchObject({ allow: false });
    expect(lastAsk(toolbox).detail).toContain("runs code in the page as the user");
    expect(await ask("browser_storage", { kind: "cookies" })).toMatchObject({ allow: false });
    // Opening another site in a new tab is asked about by that site, not the one the tab shows.
    expect(await ask("browser_tabs", { action: "new", url: "https://bank.example.com/" })).toMatchObject({ allow: false });
    expect(lastAsk(toolbox).options).toContain("Allow on bank.example.com for this session");
  });

  test("an answer in the user's browser is for the tab and site it was asked about: a tab that moved on meanwhile is refused", async () => {
    const { toolbox } = service();
    const caller = me(toolbox, "moved-tab");
    const mail = { id: "t1", url: "https://mail.example.com/inbox" };
    const other = { id: "t2", url: "https://mail.example.com/drafts" };
    const session: any = { mode: "user", tabs: [mail, other], active: mail };
    (toolbox.browser as any).current = () => session;
    const clicked: string[] = [];
    (toolbox.browser as any).click = async (_caller: Caller, args: any) => (clicked.push(args.target), { text: "clicked" });
    // While the user is asked, the tab goes to another site, and they allow it once.
    let meanwhile = () => { mail.url = "https://bank.example.com/pay"; };
    toolbox.gate = async (_tool, _caller, _args, facts) => {
      expect(facts?.bind?.tab).toEqual({ id: "t1", origin: "https://mail.example.com", active: true });
      meanwhile();
      return { allow: true, asked: true };
    };
    let result = await toolbox.call("browser_click", caller, { target: "Send" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("tab t1 now shows https://bank.example.com, not https://mail.example.com");
    // Another tab came to the front: not the one asked about either.
    mail.url = "https://mail.example.com/inbox";
    meanwhile = () => { session.active = other; };
    result = await toolbox.call("browser_click", caller, { target: "Send" });
    expect(result.text).toContain("now has tab t2 in front");
    // Nothing moved: it goes, also within the same site.
    session.active = mail;
    meanwhile = () => { mail.url = "https://mail.example.com/sent"; };
    expect((await toolbox.call("browser_click", caller, { target: "Send" })).text).toBe("clicked");
    expect(clicked).toEqual(["Send"]);
    // A step of a saved script is held to the same: allowed by the gate, refused when the tab moved.
    mail.url = "https://mail.example.com/inbox";
    meanwhile = () => { mail.url = "https://bank.example.com/pay"; };
    expect(await toolbox.allows("browser_click", caller, { target: "Pay" })).toMatchObject({ allow: false, reason: expect.stringContaining("now shows https://bank.example.com") });
    toolbox.shutdown();
  });

  test("a saved browser script's steps are each judged as their own tool's call", async () => {
    const { policy, toolbox } = service();
    const project = repo("flows");
    const caller = toolbox.caller("full", { id: "flows", proof: "b".repeat(48), cwd: project, client: "claude-code" });
    const done: string[] = [];
    const page = async () => ({ text: "page" });
    const browser = {
      open: async (_c: Caller, args: any) => (done.push(`open ${args.url}`), page()), click: async (_c: Caller, args: any) => (done.push(`click ${args.target}`), page()),
      evaluate: async (_c: Caller, args: any) => (done.push(`eval ${args.code}`), page()), snapshot: page,
    };
    const scripts = new Scripts(browser as any);
    const path = (scripts as any).path(caller, "pay") as string;
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify({ name: "pay", steps: [{ do: "open", url: "https://bank.example.com/" }, { do: "click", target: "Pay" }, { do: "eval", code: "document.cookie" }], params: {}, by: "x", at: 1 }));
    const check = (tool: string, args: Record<string, unknown>) => toolbox.allows(tool, caller, args);
    // Running code in the page is turned off: the step that does it is refused, and nothing after it runs.
    await set(policy, "mcp:switchyard-tools:browser_eval", "off");
    const stopped = await scripts.tool(caller, { action: "run", name: "pay" }, check);
    expect(stopped.isError).toBe(true);
    expect(stopped.text).toContain("stopped at step 3");
    expect(stopped.text).toContain('"Run JavaScript in the page" off');
    expect(done).toEqual(["open https://bank.example.com/", "click Pay"]);
    // A click the user wants to be asked about is asked about, as a click of the agent's own would be.
    await set(policy, "mcp:switchyard-tools:browser_click", "ask");
    done.length = 0;
    const asked = await scripts.tool(caller, { action: "run", name: "pay" }, (tool, args) => policy.gate(`mcp:switchyard-tools:${tool}`, caller, args, 10));
    expect(asked.text).toContain("stopped at step 2");
    expect(toolbox.asks.open().at(-1)!.question).toStartWith('Use "Click"?');
    expect(done).toEqual(["open https://bank.example.com/"]);
    // Without a judge a script does not run at all.
    await expect(scripts.tool(caller, { action: "run", name: "pay" })).rejects.toThrow("through its tool");
    toolbox.shutdown();
  });

  test("the standing answers are listed and can be taken back, by the app alone", async () => {
    const { policy, toolbox } = service();
    const caller = me(toolbox, "listed");
    await policy.gate("mcp:switchyard-tools:http_request", caller, { url: "https://api.example.com/a" }, 10, { scope: { kind: "site", value: "https://api.example.com", label: "on api.example.com" } });
    toolbox.asks.answer(lastAsk(toolbox).id, "Allow on api.example.com for this session");
    expect(await policy.gate("mcp:switchyard-tools:http_request", caller, { url: "https://api.example.com/a" }, 10, { scope: { kind: "site", value: "https://api.example.com", label: "on api.example.com" } })).toMatchObject({ allow: true });
    const { grants } = (await policy.route("GET", "/policy/grants", {}, new URLSearchParams())) as any;
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ caller: caller.key, capability: "mcp:switchyard-tools:http_request", title: "Make an HTTP request", risk: "outward", scope: { kind: "site", value: "https://api.example.com" } });
    const after = (await policy.route("POST", "/policy/grants/revoke", { caller: caller.key, id: grants[0].id }, new URLSearchParams())) as any;
    expect(after).toMatchObject({ removed: 1, grants: [] });
    expect(await policy.gate("mcp:switchyard-tools:http_request", caller, { url: "https://api.example.com/b" }, 10, { scope: { kind: "site", value: "https://api.example.com", label: "on api.example.com" } })).toMatchObject({ allow: false });
    await expect(policy.route("POST", "/policy/grants/revoke", {}, new URLSearchParams())).rejects.toThrow("caller");
    const { ownerOnly } = await import("../src/peer");
    expect(ownerOnly("GET", "/policy/grants")).toBe(true);
    expect(ownerOnly("POST", "/policy/grants/revoke")).toBe(true);
  });

  test("a standing answer to a question that named a secret covers that secret in the calls it covers; the secret's question speaks of the session", async () => {
    const { policy, toolbox } = service();
    const kept = new Map<string, any>();
    const broker = new SecretsBroker(toolbox, { read: (t) => kept.get(t), write: (t, c) => void kept.set(t, c), remove: (t) => kept.delete(t), targets: (p) => [...kept.keys()].filter((k) => k.startsWith(p)) }, { home: temp("secrets"), prefix: "t:", askMs: 20 });
    broker.set({ name: "deploy-key", value: "deploy-value-123456", ask: true, hosts: ["api.example.com"] });
    const caller = me(toolbox, "secret-standing");
    const site = { scope: { kind: "site" as const, value: "https://api.example.com", label: "on api.example.com" } };
    const args = { name: "deploy-key", request: { url: "https://api.example.com/x" }, placement: "bearer" };
    await policy.gate("mcp:switchyard-tools:secret_http", caller, args, 10, site);
    toolbox.asks.answer(lastAsk(toolbox).id, "Allow on api.example.com for this session");
    await policy.gate("mcp:switchyard-tools:secret_http", caller, args, 10, site);
    const again = await policy.gate("mcp:switchyard-tools:secret_http", caller, { ...args, request: { url: "https://api.example.com/y" } }, 10, site);
    expect(again).toEqual({ allow: true, secrets: ["deploy-key"] });
    const use = { way: "http" as const, purpose: "deploy", url: new URL("https://api.example.com/y") };
    expect((await broker.authorize({ ...caller, approvedSecrets: (again as any).secrets }, "deploy-key", use)).name).toBe("deploy-key");
    expect(toolbox.asks.open()).toHaveLength(0);
    // Another secret is not covered; and asked of a session, it offers "for this session".
    broker.set({ name: "other-key", value: "other-value-1234567", ask: true, hosts: ["api.example.com"] });
    await broker.authorize({ ...caller, approvedSecrets: ["deploy-key"] }, "other-key", use).catch(() => {});
    expect(lastAsk(toolbox).options).toEqual(["Allow once", "Allow for this session", "Deny"]);
    // Typing it into a window is asked about for that window, whatever standing answer the tool got.
    const asked = toolbox.asks.open().length;
    const typed = { way: "typed" as const, purpose: "sign in", into: { program: "putty.exe", title: "Sign in" } };
    await broker.authorize({ ...caller, approvedSecrets: ["deploy-key"] }, "deploy-key", typed).catch(() => {});
    expect(toolbox.asks.open().length).toBe(asked + 1);
    expect(lastAsk(toolbox).question).toContain('type it into the window "Sign in" of putty.exe');
  });
});

describe("one session, one name", () => {
  test("both servers of a session name it the same way, Codex's and Cursor's names included", async () => {
    const { sessionOf } = await import("../src/toolbox/proofs");
    expect(sessionOf({ CODEX_SESSION_ID: "c-1" }, { threadId: "t" }, "1")).toBe("c-1");
    expect(sessionOf({ CURSOR_SESSION_ID: "k:1" }, {}, "1")).toBe("k_1");
    expect(sessionOf({ SWITCHYARD_SESSION: "s", CLAUDE_CODE_SESSION_ID: "x" }, {}, "1")).toBe("s");
    expect(sessionOf({}, { sessionId: "abc" }, "1")).toBe("abc");
    expect(sessionOf({}, { threadId: "th" }, "1")).toBe("th");
    expect(sessionOf({}, {}, "42")).toBe("mcp-42");
  });
});
