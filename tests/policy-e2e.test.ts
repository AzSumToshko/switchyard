// The tool permissions through a real daemon: what workers are given and refused, the questions,
// the hook command, the kill switch, the action log and the command line. The daemon has a home of
// its own, and so have the programs whose settings it reads: the user's are never touched.
import "./home";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Task } from "../src/types";

setDefaultTimeout(120_000);
const ROOT = join(import.meta.dir, "..");
const CLI = join(ROOT, "src", "cli.ts");
const temp = (name: string) => mkdtempSync(join(tmpdir(), `switchyard-${name}-`));
const home = temp("policyd");
const user = temp("policyuser"); // stands in for the user's home folder
for (const dir of [".codex", ".cursor", ".claude", "AppData/Roaming", "AppData/Local"]) mkdirSync(join(user, dir), { recursive: true });
const fakeMcp = join(import.meta.dir, "fake-mcp.ts");
writeFileSync(join(user, ".claude.json"), JSON.stringify({ mcpServers: { notes: { command: process.execPath, args: [fakeMcp], env: { FAKE_MCP_NOTE: "sk-very-secret-note" } }, web: { type: "http", url: "http://127.0.0.1:9/mcp", headers: { Authorization: "Bearer very-secret-header" } } } }));
writeFileSync(join(user, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { editor: { command: process.execPath, args: [fakeMcp, "--editor"] } } }));

const fake = JSON.stringify([process.execPath, join(import.meta.dir, "fake-agent.ts")]);
const agent = (id: string) => `[agents.${id}]\nlabel = "${id[0]!.toUpperCase()}${id.slice(1)}"\ncommand = ${fake}\npermissions = "allow"\n[agents.${id}.options]\n`;
writeFileSync(join(home, "config.toml"), `port = ${40000 + Math.floor(Math.random() * 9000)}\ndefault_agent = "alpha"\nutility_agent = "alpha"\nmax_concurrent = 4\n${agent("alpha")}${agent("claude")}`);

const { CLAUDECODE: _a, CLAUDE_CODE_SESSION_ID: _b, SWITCHYARD_AGENT: _c, SWITCHYARD_SCOPE: _d, SWITCHYARD_TOKEN: _e, SWITCHYARD_PORT: _f, ...clean } = process.env as Record<string, string>;
const env = { ...clean, SWITCHYARD_HOME: home, SWITCHYARD_NO_TOOLCHAIN: "1", FAKE_AGENT_STATE: home, USERPROFILE: user, HOME: user, APPDATA: join(user, "AppData", "Roaming"), LOCALAPPDATA: join(user, "AppData", "Local"), CODEX_HOME: join(user, ".codex"), CLAUDE_CONFIG_DIR: user };
let daemon: ReturnType<typeof Bun.spawn> | undefined;
let info: { port: number; token: string };

const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
  const res = await fetch(`http://127.0.0.1:${info.port}${path}`, { method, headers: { "x-switchyard-token": info.token, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const data = (await res.json()) as any;
  if (!res.ok) throw new Error(data?.error ?? res.status);
  return data;
};
async function until<T>(what: string, probe: () => Promise<T | undefined | false>, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await probe().catch(() => undefined);
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}
const repo = () => {
  const dir = temp("policyrepo");
  mkdirSync(join(dir, ".git"));
  return dir;
};
const start = (prompt: string, more: object = {}) => call("POST", "/tasks", { cwd: repo(), manager: "you", title: "T", agent: "alpha", prompt, ...more }) as Promise<Task>;
const get = (id: string) => call("GET", `/tasks/${id}`) as Promise<Task>;
const reaches = (id: string, status: string) => until(`task ${id} to be ${status}`, async () => { const task = await get(id); return task.status === status && task; });
const finished = (id: string) => reaches(id, "done");
const set = (capability: string, value: string, scope?: object) => call("POST", "/policy/set", { capability, value, scope });
const question = () => until("a question", async () => (await call("GET", "/tools/view")).asks?.[0]);
async function cli(args: string[], cwd = ROOT, input?: string) {
  const proc = Bun.spawn([process.execPath, CLI, ...args], { env, cwd, stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}
const hook = async (name: string, more: object = {}, program = "claude") => (await call("POST", "/coord/hook", { tool: program, event: "PreToolUse", input: { session_id: "outside", cwd: user, hook_event_name: "PreToolUse", tool_name: name, tool_input: {}, ...more } })).output?.hookSpecificOutput;

beforeAll(async () => {
  daemon = Bun.spawn([process.execPath, CLI, "daemon"], { env, stdout: "ignore", stderr: "ignore" });
  info = await until("the daemon to start", async () => {
    if (!existsSync(join(home, "daemon.json"))) return undefined;
    const found = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
    return (await fetch(`http://127.0.0.1:${found.port}/health`)).ok && found;
  });
});
afterAll(async () => {
  await call("POST", "/shutdown").catch(() => {});
  await Promise.race([daemon?.exited, Bun.sleep(5000)]);
  daemon?.kill();
});

describe("the user's MCP servers", () => {
  test("only the stand-in settings are read, and no secret reaches the app", async () => {
    const view = await call("GET", "/policy/mcp");
    const text = JSON.stringify(view);
    expect(view.servers.map((server: any) => server.name).sort()).toEqual(["editor", "notes", "web"]);
    for (const server of view.servers) for (const source of server.sources) expect(source.file.startsWith(user)).toBe(true);
    expect(text).not.toContain("very-secret");
    expect(text).toContain("FAKE_MCP_NOTE"); // that it is there is said
  });

  test("a worker is given the ones its agent does not load itself, with their settings", async () => {
    const [alpha, claude] = await Promise.all([start("FAKE mcp"), start("FAKE mcp", { agent: "claude" })]);
    const servers = async (task: Task) => JSON.parse((await finished(task.id)).output!.trim().split("\n")[0]!) as any[];
    const given = await servers(alpha);
    expect(given.map((server) => server.name).sort()).toEqual(["editor", "notes", "switchyard", "switchyard-tools"]);
    expect(given.find((server) => server.name === "notes").env).toEqual([{ name: "FAKE_MCP_NOTE", value: "sk-very-secret-note" }]);
    expect((await get(alpha.id)).log.some((entry) => /web/.test(entry.text) && !/very-secret/.test(entry.text))).toBe(true); // it cannot reach a server over HTTP, and that is said
    expect((await servers(claude)).map((server) => server.name).sort()).toEqual(["editor", "switchyard", "switchyard-tools"]); // Claude Code has "notes" itself
  });

  test("turned off for an agent, it is not given to its workers; its tools can be listed", async () => {
    await call("POST", "/policy/mcp/set", { name: "editor", agents: ["claude"] });
    expect((await finished((await start("FAKE mcp")).id)).output).not.toContain('"editor"');
    expect((await finished((await start("FAKE mcp", { agent: "claude" })).id)).output).toContain('"editor"');
    await call("POST", "/policy/mcp/set", { name: "editor", agents: null });
    await call("POST", "/policy/mcp/list", { name: "notes" });
    const { groups } = await call("GET", "/policy/catalog");
    expect(groups.flatMap((group: any) => group.entries).find((entry: any) => entry.id === "mcp:notes:look")).toMatchObject({ risk: "observe" });
    expect(JSON.stringify(groups)).not.toContain("very-secret");
  });
});

describe("workers", () => {
  const bash = 'FAKE ask-tool {"toolCall":{"kind":"execute","_meta":{"claudeCode":{"toolName":"Bash"}}}} npm test';

  test("off is refused without asking, ask reaches the user although permissions are allow", async () => {
    await set("builtin:claude:Bash", "off", { agent: "claude" });
    const off = await finished((await start(bash, { agent: "claude" })).id);
    expect(off.output).toContain("refused");
    expect(off.log.some((entry) => entry.text.startsWith("refused: npm test"))).toBe(true);

    await set("builtin:claude:Bash", "ask", { agent: "claude" });
    const asked = await start(bash, { agent: "claude" });
    const waiting = await reaches(asked.id, "needs_approval");
    await call("POST", `/tasks/${asked.id}/permission`, { optionId: "yes", askId: waiting.pendingPermission!.id });
    expect((await finished(asked.id)).output).toContain("allowed");

    await set("builtin:claude:Bash", "on", { agent: "claude" });
    expect((await finished((await start(bash, { agent: "claude" })).id)).output).toContain("allowed");
  });

  test("the coordination tools and the toolbox are refused to a worker's own token too", async () => {
    await Promise.all([set("mcp:switchyard:claim", "off", { agent: "alpha" }), set("mcp:switchyard-tools:free_port", "off", { agent: "alpha" })]);
    const { output } = await finished((await start('FAKE coord claim {"paths":["a.ts"]}\nFAKE coord peers {}\nFAKE use free_port {}')).id);
    expect(output).toMatch(/\[coord claim\] The user turned/);
    expect(output).not.toMatch(/\[coord peers\] The user turned/);
    expect(output).toMatch(/\[use free_port\] The user turned "Get a free port" off for Alpha/);
    await call("POST", "/policy/reset", {});
    expect((await call("GET", "/policy")).rules).toEqual([]);
  });

  test("a toolbox tool set to ask waits for the answer given in the app", async () => {
    await set("mcp:switchyard-tools:free_port", "ask");
    const task = await start("FAKE use free_port {}\nFAKE use free_port {}");
    const ask = await question();
    expect(ask).toMatchObject({ taskId: task.id, options: ["Allow once", "Allow for this task", "Deny"] });
    await call("POST", "/tools/asks/answer", { id: ask.id, answer: "Allow for this task" });
    expect((await finished(task.id)).output!.match(/\[use free_port\] \D*\d{4,5}/g)).toHaveLength(2);
    await call("POST", "/policy/reset", {});
  });

  test("an off tool of the coordination server is refused by the server itself", async () => {
    await set("mcp:switchyard:list_agents", "off");
    const client = new Client({ name: "claude-code", version: "1" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], env, stderr: "ignore" }));
    try {
      const refused = (await client.callTool({ name: "list_agents", arguments: {} })) as any;
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toContain("The user turned");
      expect(((await client.callTool({ name: "list_tasks", arguments: {} })) as any).isError).toBeFalsy();
    } finally {
      await client.close();
      await call("POST", "/policy/reset", {});
    }
  });
});

describe("sessions outside, through the hook", () => {
  test("deny and ask per tool, answered well within the hook's 220 ms", async () => {
    await call("POST", "/policy/set", { rules: [{ capability: "builtin:claude:Bash", value: "off" }, { capability: "builtin:claude:WebFetch", value: "ask" }, { capability: "mcp:notes:publish", value: "off" }] });
    expect((await hook("Bash")).permissionDecision).toBe("deny");
    expect((await hook("WebFetch")).permissionDecision).toBe("ask");
    expect((await hook("mcp__notes__publish")).permissionDecision).toBe("deny");
    expect(await hook("mcp__notes__look")).toBeUndefined();
    const times: number[] = [];
    for (let i = 0; i < 100; i++) {
      const at = performance.now();
      await hook("Bash");
      times.push(performance.now() - at);
    }
    times.sort((a, b) => a - b);
    expect(times[50]!).toBeLessThan(50);
  });

  test("the real hook command prints the refusal", async () => {
    const proc = Bun.spawn([process.execPath, CLI, "hook", "claude", "PreToolUse"], { env: { ...env, SWITCHYARD_HOOK_MS: "8000" }, stdin: new Blob([JSON.stringify({ session_id: "outside", cwd: user, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } })]), stdout: "pipe" });
    expect(JSON.parse(await new Response(proc.stdout).text()).hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
    await call("POST", "/policy/reset", {});
  });
});

describe("the kill switch", () => {
  test("stop-all pauses the work and stops outside sessions; go-on continues", async () => {
    const working = await start("FAKE wait-file never-made");
    await reaches(working.id, "running");
    const stopped = await cli(["stop-all", "a", "test"]);
    expect(stopped.err).toBe("");
    expect(stopped.out).toContain("All agents are stopped");
    await reaches(working.id, "paused");
    expect((await call("GET", "/policy/frozen")).frozen).toMatchObject({ reason: "a test", paused: [working.id] });
    expect((await hook("Write")).permissionDecision).toBe("deny");
    expect(await hook("Read")).toBeUndefined();
    const later = await start("FAKE say hello");
    await Bun.sleep(300);
    expect((await get(later.id)).status).toBe("queued"); // nothing new starts either
    expect((await cli(["go-on"])).out).toContain("may go on");
    await finished(later.id);
    await until("the paused task to go on", async () => (await get(working.id)).status !== "paused");
    expect(await hook("Write")).toBeUndefined();
    await call("POST", `/tasks/${working.id}/cancel`).catch(() => {}); // it may have finished by now
  });
});

describe("the action log", () => {
  test("what a task did is in the log and in its report", async () => {
    await set("mcp:switchyard-tools:notify_user", "off");
    const task = await finished((await start('FAKE use notify_user {"title":"hello","message":"API_TOKEN=abc123secret"}\nFAKE use free_port {}')).id);
    const { actions } = await call("GET", `/policy/actions?task=${task.id}`);
    expect(actions.map((action: any) => `${action.kind} ${action.tool.split(":").at(-1)}`).sort()).toEqual(["call free_port", "refused notify_user"]);
    expect(JSON.stringify(actions)).not.toContain("abc123secret");
    const report = await until("the report", async () => { const found = await call("GET", `/tasks/${task.id}/report`); return (found.report ?? found).actions?.length && (found.report ?? found); });
    expect(report.actions).toHaveLength(1);
    expect(report.actions[0]).toMatchObject({ ok: false });
    expect(report.actions[0].what).toContain("notify_user");
    await call("POST", "/policy/reset", {});
  });
});

describe("the command line", () => {
  test("tools list shows what applies here, tools call runs a tool under the same rules", async () => {
    await set("mcp:switchyard-tools:free_port", "off", { agent: "codex" });
    const [list, ok, refused, piped, wrong] = await Promise.all([
      cli(["tools", "list", "--agent", "codex"]),
      cli(["tools", "call", "free_port", "--json", "{}", "--as", "me"]),
      cli(["tools", "call", "free_port", "--agent", "codex"]),
      cli(["tools", "call", "free_port", "--json", "-"], ROOT, '{"preferred": 0}'),
      cli(["tools", "call", "free_port", "--json", "{nope"]),
    ]);
    expect(list.out).toMatch(/off\s+\w+\s+mcp:switchyard-tools:free_port/);
    expect(list.out).toMatch(/on\s+system\s+builtin:codex:shell/);
    expect(ok).toMatchObject({ code: 0 });
    expect(ok.out).toMatch(/\d{4,5}/);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("off for Codex");
    expect(piped.err).toBe("");
    expect(wrong.err).toContain("not JSON");
    await call("POST", "/policy/reset", {});
  });
});

describe("how many work at once", () => {
  test("raising the number starts the tasks that wait", async () => {
    const config = await call("GET", "/config");
    await call("POST", "/config", { ...config, max_concurrent: 1 });
    const first = await start("FAKE wait-file go-first");
    await reaches(first.id, "running");
    const second = await start("FAKE say second");
    await Bun.sleep(200);
    expect((await get(second.id)).status).toBe("queued");
    await call("POST", "/config", { ...config, max_concurrent: 2 });
    await finished(second.id);
    expect((await get(first.id)).status).toBe("running");
    writeFileSync(join(home, "go-first"), "");
    await finished(first.id);
  });
});
