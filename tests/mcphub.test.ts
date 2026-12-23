// The MCP hub: reading every program's own list (from made-up files, never the user's), telling the
// same server from two different ones, who is handed which, and asking a server for its tools.
import "./home";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpHub, expand, launchOf, maskArgs, maskUrl, readDef, wireName, type McpPaths, type WorkerPlace } from "../src/mcphub";

setDefaultTimeout(60_000);
const FAKE = join(import.meta.dir, "fake-mcp.ts");
const bun = process.execPath;

/** A made-up computer: a home with each program's settings, and one project. */
function setup(files: { claude?: object; settings?: object; codex?: string; cursor?: object; zed?: string; own?: object; project?: object } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-mcphub-"));
  const project = join(dir, "shop");
  mkdirSync(join(project, ".git"), { recursive: true });
  const paths: McpPaths = { claude: join(dir, "claude.json"), claudeSettings: join(dir, "settings.json"), codex: join(dir, "config.toml"), cursor: join(dir, "cursor.json"), zed: join(dir, "zed.json"), own: join(dir, "mcp.json"), cache: join(dir, "cache.json") };
  const write = (path: string, value: unknown) => value !== undefined && writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2));
  write(paths.claude, files.claude);
  write(paths.claudeSettings, files.settings);
  write(paths.codex, files.codex);
  write(paths.cursor, files.cursor);
  write(paths.zed, files.zed);
  write(paths.own, files.own);
  if (files.project) write(join(project, ".mcp.json"), files.project);
  return { dir, project, paths, hub: new McpHub(paths, () => [project]) };
}
const place = (project: string, agent: string, more: Partial<WorkerPlace> = {}): WorkerPlace => ({ agent, harness: agent, custom: false, cwd: project, project, ...more });
const names = (list: { name: string }[]) => list.map((one) => one.name).sort();

describe("reading the programs' settings", () => {
  test("servers of all four programs and of the project, each with where it comes from", () => {
    const { hub, project } = setup({
      claude: { mcpServers: { notes: { command: bun, args: [FAKE] }, "switchyard-tools": { command: "C:\\Switchyard\\switchyardd.exe", args: ["tools", "mcp"] } } },
      codex: `[mcp_servers.repo]\ncommand = ${JSON.stringify(bun)}\nargs = ["repo"]\nenv_vars = ["REPO_TOKEN"]\n[mcp_servers.off]\nurl = "https://off.example/mcp"\nenabled = false\n`,
      cursor: { mcpServers: { figma: { url: "http://127.0.0.1:3845/sse", type: "sse" } } },
      zed: `// my settings\n{ "context_servers": { "docs": { "command": { "path": ${JSON.stringify(bun)}, "args": ["docs"], "env": { "A": "1" } } }, }, }`,
      project: { mcpServers: { local: { command: bun, args: ["local"] } } },
    });
    expect(names(hub.list())).toEqual(["docs", "figma", "local", "notes", "off", "repo"]);
    expect(hub.find("figma")!.def).toEqual({ transport: "sse", url: "http://127.0.0.1:3845/sse" });
    expect(hub.find("docs")!.def).toMatchObject({ command: bun, args: ["docs"], env: { A: "1" } });
    expect(hub.find("repo")!.def.env).toEqual({ REPO_TOKEN: "${REPO_TOKEN}" });
    expect(hub.enabled(hub.find("off")!)).toBe(false);
    // A server a repository brings along is not started until the user has said yes to it.
    expect(hub.find("local")!.sources[0]).toMatchObject({ client: "claude", enabled: false });
    expect(hub.enabled(hub.find("local")!)).toBe(false);
    expect(hub.allows(hub.find("local")!, "codex", project)).toContain("not been approved");
  });

  test("a project's servers count once Claude Code was told to trust them", () => {
    const dir = setup({ settings: { enabledMcpjsonServers: ["local"], disabledMcpjsonServers: ["other"] }, project: { mcpServers: { local: { command: bun, args: ["a"] }, other: { command: bun, args: ["b"] } } } });
    expect(dir.hub.enabled(dir.hub.find("local")!)).toBe(true);
    expect(dir.hub.enabled(dir.hub.find("other")!)).toBe(false);
  });

  test("the same server under two names is one; two servers under one name keep the first and say so", () => {
    const { hub } = setup({
      claude: { mcpServers: { context7: { command: "npx", args: ["-y", "ctx"] }, search: { url: "https://one.example/mcp" } } },
      cursor: { mcpServers: { "Context 7": { command: "npx.cmd", args: ["-y", "ctx"] }, search: { url: "https://two.example/mcp" } } },
    });
    expect(hub.list()).toHaveLength(2);
    expect(hub.find("context7")).toMatchObject({ aliases: ["Context 7"] });
    expect(hub.find("Context_7")?.name).toBe("context7");
    expect(hub.find("search")!.def.url).toBe("https://one.example/mcp");
    expect(hub.find("search")!.conflicts[0]).toContain("cursor.json");
  });

  test("a file that cannot be read is reported, and the others still count; the files are never written", () => {
    const { hub, paths } = setup({ cursor: { mcpServers: { a: { command: bun } } } });
    writeFileSync(paths.codex, "a = = broken");
    hub.load();
    expect(names(hub.list())).toEqual(["a"]);
    expect(hub.view().problems[0]!.file).toBe(paths.codex);
    expect(readFileSync(paths.codex, "utf8")).toBe("a = = broken");
    // A change is seen without starting again.
    writeFileSync(paths.codex, `[mcp_servers.b]\ncommand = "b-server"\n`);
    hub.load();
    expect(names(hub.list())).toEqual(["a", "b"]);
  });

  test("other ways of writing a server down", () => {
    expect(readDef({ url: "https://x/mcp", http_headers: { A: "1" }, bearer_token_env_var: "TOKEN" })).toEqual({ transport: "http", url: "https://x/mcp", headers: { A: "1", Authorization: "Bearer ${TOKEN}" } });
    expect(readDef({ settings: {} })).toBeUndefined();
    expect(expand("${HOME_X:-fallback}/${env:NOPE}|${KEEP}", {})).toBe("fallback/|${KEEP}");
    expect(expand("${A}-${env:A}", { A: "v" })).toBe("v-v");
    expect(wireName("File System MCP")).toBe("file_system_mcp");
  });
});

describe("tool names", () => {
  test("mcp__server__tool is split at the server's real name", () => {
    const { hub } = setup({ claude: { mcpServers: { git: { command: "a" }, "git__hub": { command: "b" }, "File System": { command: "c" } } } });
    expect(hub.parseTool("mcp__git__hub__push")).toEqual({ server: "git__hub", tool: "push" });
    expect(hub.parseTool("mcp__File_System__read__it")).toEqual({ server: "File System", tool: "read__it" });
    expect(hub.parseTool("mcp__switchyard-tools__desktop_click")).toEqual({ server: "switchyard-tools", tool: "desktop_click" });
    expect(hub.parseTool("mcp__plugin_x__do")).toEqual({ server: "plugin_x", tool: "do" });
    expect(hub.parseTool("Bash")).toBeUndefined();
  });
});

describe("what a worker is handed", () => {
  const files = {
    claude: { mcpServers: { notes: { command: bun, args: [FAKE], env: { FAKE_MCP_NOTE: "secret-note" } } } },
    codex: `[mcp_servers.repo]\ncommand = ${JSON.stringify(bun)}\nargs = ["repo"]\n`,
    cursor: { mcpServers: { web: { url: "https://web.example/mcp?key=abc", headers: { Authorization: "Bearer xyz" } }, gone: { command: "no-such-program-at-all" } } },
  };

  test("the servers its agent does not load itself; a custom model gets all of them", () => {
    const { hub, project } = setup(files);
    const claude = hub.forWorker(place(project, "claude"));
    expect(names(claude.servers)).toEqual(["repo", "web"]);
    expect(claude.skipped).toContainEqual({ name: "notes", reason: "the agent loads it from its own settings" });
    expect(claude.skipped.find((one) => one.name === "gone")!.reason).toContain("not found");
    expect(names(hub.forWorker(place(project, "codex")).servers)).toEqual(["notes", "web"]);
    expect(names(hub.forWorker(place(project, "cursor")).servers)).toEqual(["notes", "repo"]);
    expect(names(hub.forWorker(place(project, "qwen", { harness: "claude", custom: true })).servers)).toEqual(["notes", "repo", "web"]);
    // Commands by full path, and the settings as they are: the agent starts the server with them.
    const notes = hub.forWorker(place(project, "codex")).servers.find((one) => one.name === "notes")! as any;
    expect(notes).toEqual({ name: "notes", command: bun, args: [FAKE], env: [{ name: "FAKE_MCP_NOTE", value: "secret-note" }] });
    expect(hub.forWorker(place(project, "codex")).servers.find((one) => one.name === "web")).toEqual({ type: "http", name: "web", url: "https://web.example/mcp?key=abc", headers: [{ name: "Authorization", value: "Bearer xyz" }] });
  });

  test("turned off, for some agents, for some projects, and by a permission rule", () => {
    const { hub, project, dir } = setup(files);
    hub.choose("notes", { agents: ["cursor"] });
    hub.choose("web", { projects: [join(dir, "elsewhere")] });
    const given = (agent: string) => names(hub.forWorker(place(project, agent)).servers);
    expect(given("codex")).toEqual([]);
    expect(given("cursor")).toEqual(["notes", "repo"]);
    expect(hub.chosenOff("notes", "codex", project)).toBe(true);
    expect(hub.chosenOff("notes", "cursor", project)).toBe(false);
    hub.choose("notes", { agents: null, enabled: false });
    expect(given("cursor")).toEqual(["repo"]);
    hub.choose("notes", { enabled: null });
    hub.choose("web", { projects: null });
    expect(given("codex")).toEqual(["notes", "web"]);
    expect(names(hub.forWorker(place(project, "codex"), (server) => server === "web").servers)).toEqual(["notes"]);
  });

  test("a server set up for one project goes to that project only", () => {
    const at = setup();
    const other = join(at.dir, "other");
    mkdirSync(join(other, ".git"), { recursive: true });
    writeFileSync(at.paths.claude, JSON.stringify({ projects: { [at.project]: { mcpServers: { mine: { command: bun, args: ["mine"] } } } } }));
    expect(names(at.hub.forWorker(place(at.project, "codex")).servers)).toEqual(["mine"]);
    expect(names(at.hub.forWorker(place(other, "codex")).servers)).toEqual([]);
    // Claude Code finds it by its folder: in the project itself, not in an isolated copy of it.
    expect(names(at.hub.forWorker(place(at.project, "claude")).servers)).toEqual([]);
    expect(names(at.hub.forWorker(place(at.project, "claude", { cwd: join(at.dir, "copy") })).servers)).toEqual(["mine"]);
  });

  test.if(process.platform === "win32")("a .cmd is started through cmd.exe, by its full path", () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard cmd "));
    const shim = join(dir, "tool.cmd");
    writeFileSync(shim, "@echo off\r\necho %1\r\n");
    const launch = launchOf({ transport: "stdio", command: shim, args: ["a b"] })!;
    expect(launch.command.toLowerCase()).toEndWith("cmd.exe");
    expect(launch.args).toEqual(["/d", "/c", "call", shim, "a b"]);
  });
});

describe("Switchyard's own list", () => {
  test("adding, changing and removing a server; secrets are never shown and a masked one is kept", () => {
    const { hub, paths, project } = setup({ cursor: { mcpServers: { taken: { command: bun } } } });
    hub.saveServer("mail", { command: bun, args: ["mail", "--api-key", "k-123456"], env: { MAIL_TOKEN: "s3cret-value" } });
    const shown = JSON.stringify(hub.view());
    expect(shown).not.toContain("s3cret-value");
    expect(shown).not.toContain("k-123456");
    expect(hub.view().servers.find((one) => one.name === "mail")).toMatchObject({ removable: true, enabled: true, env: { MAIL_TOKEN: "••••••" } });
    hub.saveServer("mail", { command: bun, args: ["mail2"], env: { MAIL_TOKEN: "••••••" } });
    expect(JSON.parse(readFileSync(paths.own, "utf8")).servers.mail).toMatchObject({ args: ["mail2"], env: { MAIL_TOKEN: "s3cret-value" } });
    expect(names(hub.forWorker(place(project, "claude")).servers)).toEqual(["mail", "taken"]);
    expect(() => hub.saveServer("taken", { command: "x" })).toThrow("already");
    expect(() => hub.saveServer("x", {})).toThrow("command");
    expect(() => hub.saveServer("x", { url: "ftp://x" })).toThrow("http");
    expect(() => hub.removeServer("taken")).toThrow("set up in");
    hub.removeServer("mail");
    expect(hub.find("mail")).toBeUndefined();
  });

  test("a server saved with what the window was shown keeps the keys among its arguments and in its address", () => {
    const { hub, paths } = setup({});
    const kept = () => JSON.parse(readFileSync(paths.own, "utf8")).servers;
    const seen = (name: string) => hub.view().servers.find((one) => one.name === name)!;
    hub.saveServer("two", { command: bun, args: ["run", "--api-key", "k-111111", "--token", "t-222222"], cwd: "C:/work" });
    hub.saveServer("two", { command: bun, args: [...seen("two").args!, "--loud"], cwd: seen("two").cwd });
    expect(kept().two).toMatchObject({ args: ["run", "--api-key", "k-111111", "--token", "t-222222", "--loud"], cwd: "C:/work" });
    // One of two goes: the other keeps its own key, not the first one's.
    hub.saveServer("two", { command: bun, args: ["run", ...seen("two").args!.slice(3)] });
    expect(kept().two.args).toEqual(["run", "--token", "t-222222", "--loud"]);
    hub.saveServer("web", { url: "https://example.com/mcp?key=abc123" });
    hub.saveServer("web", { url: seen("web").url, headers: { "X-A": "1" } });
    expect(kept().web.url).toBe("https://example.com/mcp?key=abc123");
    hub.saveServer("web", { url: "https://example.com/other" });
    expect(kept().web.url).toBe("https://example.com/other");
  });

  test("keys in arguments and addresses are masked", () => {
    expect(maskArgs(["--token=abcdef", "--api-key", "abc", "API_KEY=zzz", "plain", "https://u:pw@h/x?k=v"])).toEqual(["--token=••••••", "--api-key", "••••••", "API_KEY=••••••", "plain", expect.not.stringContaining("pw")]);
    expect(maskUrl("https://h/x?k=v&b=2")).toBe("https://h/x?k=hidden&b=hidden");
  });
});

describe("asking a server for its tools", () => {
  test("its tools with their risks, kept for the next start", async () => {
    const { hub, paths } = setup({ claude: { mcpServers: { notes: { command: bun, args: [FAKE], env: { FAKE_MCP_NOTE: "hello" } } } } });
    expect(hub.view().servers[0]!.tools).toEqual({ state: "unknown" });
    const listing = await hub.listTools("notes");
    expect(listing.state).toBe("ok");
    expect(listing.tools.map((tool) => [tool.name, tool.risk])).toEqual([["look", "observe"], ["publish", "outward"], ["change", "act"]]);
    expect(listing.tools[1]!.description).toContain("hello");
    expect(existsSync(paths.cache)).toBe(true);
    const again = new McpHub(paths);
    expect(again.listing(again.find("notes")!)?.tools).toHaveLength(3);
    expect(again.serverOfTool("publish")).toBe("notes");
  });

  test("a server that crashes, hangs, is missing, is off or wants a sign-in is an answer, not an error", async () => {
    using locked = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("no", { status: 401 }) });
    const { hub, project } = setup({ cursor: { mcpServers: { crash: { command: bun, args: [FAKE, "--crash"] }, hang: { command: bun, args: [FAKE, "--hang"] }, missing: { command: "no-such-program-at-all" }, off: { command: bun, args: [FAKE], disabled: true }, remote: { command: "npx", args: ["-y", "mcp-remote", "https://x"] }, locked: { url: `http://127.0.0.1:${locked.port}/mcp` } } } });
    const [crash, hang, missing, off, remote, signIn] = await Promise.all([hub.listTools("crash"), hub.listTools("hang", 1500), hub.listTools("missing"), hub.listTools("off"), hub.listTools("remote"), hub.listTools("locked")]);
    expect(crash.state).toBe("failed");
    expect(hang).toMatchObject({ state: "failed" });
    expect(hang.error).toMatch(/within|timed out/i);
    expect(missing.error).toContain("not found");
    expect(off.error).toContain("off");
    expect(remote.state).toBe("sign-in");
    expect(signIn.state).toBe("sign-in");
    expect(hub.forWorker(place(project, "claude")).skipped.find((one) => one.name === "locked")!.reason).toContain("signing in");
  });
});
