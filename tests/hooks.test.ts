// The hook command agents run before and after edits (src/hook.ts), and the installer that puts it
// into Claude Code's, Codex's and Cursor's settings (src/hooksetup.ts). Everything works on copies
// in temporary folders shaped like the real files; nobody's own settings are read or written.
import "./home";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { entriesFor, hookStatus, installHooks, isOurs, removeHooks } from "../src/hooksetup";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

/** Runs the hook command with this input, against the daemon named in `home`. */
async function runHook(home: string, args: string[], input: unknown, budgetMs?: number, late?: { inputAfterMs: number; send?: boolean }): Promise<{ out: string; code: number; ms: number }> {
  const started = performance.now();
  // A loaded test machine (a virus scanner looking at every new process) can take longer than the
  // real budget just to start; tests of what is printed give it more time. The budget itself is tested with its default.
  const env = { ...process.env, SWITCHYARD_HOME: home, SWITCHYARD_HOOK_MS: budgetMs === undefined ? "8000" : budgetMs ? String(budgetMs) : "" };
  const child = Bun.spawn([process.execPath, CLI, "hook", ...args], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
  // A busy computer can hand the hook its input late; `send: false` never hands it over at all.
  const give = async () => {
    if (late) await Bun.sleep(late.inputAfterMs);
    try {
      if (late?.send !== false) child.stdin.write(JSON.stringify(input));
      child.stdin.end();
    } catch {
      // the hook already answered and closed its end
    }
  };
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited, give()]);
  return { out, code, ms: performance.now() - started };
}

const sample = { session_id: "s-1", transcript_path: "C:\\x.jsonl", cwd: "C:\\work\\shop", hook_event_name: "PreToolUse", permission_mode: "default", tool_name: "Edit", tool_input: { file_path: "C:\\work\\shop\\src\\a.ts", old_string: "a", new_string: "b" }, tool_use_id: "toolu_1" };

describe("the hook command", () => {
  const servers: ReturnType<typeof Bun.serve>[] = [];
  afterAll(() => servers.forEach((server) => server.stop(true)));
  /** A stand-in daemon on a free port, and a home folder that points at it. */
  const daemon = (answer: (body: any, req: Request) => Promise<Response> | Response) => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (req) => answer(await req.json().catch(() => ({})), req) });
    servers.push(server);
    const home = mkdtempSync(join(tmpdir(), "switchyard-hookhome-"));
    writeFileSync(join(home, "daemon.json"), JSON.stringify({ port: server.port, token: "secret", pid: 1 }));
    return home;
  };

  test("prints what the daemon says, passing it the tool, the event and the hook's input", async () => {
    let seen: any;
    const output = { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "Another agent claimed src/a.ts." } };
    const home = daemon((body, req) => {
      seen = { body, token: req.headers.get("x-switchyard-token"), path: new URL(req.url).pathname };
      return Response.json({ output });
    });
    const result = await runHook(home, ["claude", "PreToolUse"], sample);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual(output);
    expect(seen).toMatchObject({ path: "/coord/hook", token: "secret", body: { tool: "claude", event: "PreToolUse", input: { session_id: "s-1", tool_name: "Edit" } } });
  });

  test("with nothing to say, prints nothing; the event can also come from the input", async () => {
    let event = "";
    const home = daemon((body) => {
      event = body.event;
      return Response.json({ output: null });
    });
    const result = await runHook(home, ["codex"], { ...sample, hook_event_name: "PostToolUse" });
    expect(result).toMatchObject({ code: 0, out: "" });
    expect(event).toBe("PostToolUse");
  });

  test("fails open: no daemon, a refusing one, or a slow one, and it still exits 0 quickly with nothing printed", async () => {
    const nobody = mkdtempSync(join(tmpdir(), "switchyard-hookhome-"));
    const none = await runHook(nobody, ["claude", "PreToolUse"], sample);
    expect(none).toMatchObject({ code: 0, out: "" });

    const refusing = await runHook(daemon(() => Response.json({ error: "unauthorized" }, { status: 401 })), ["claude", "PreToolUse"], sample);
    expect(refusing).toMatchObject({ code: 0, out: "" });

    const slow = await runHook(daemon(async () => {
      await Bun.sleep(15_000);
      return Response.json({ output: { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "too late" } } });
    }), ["claude", "PreToolUse"], sample, 0);
    expect(slow).toMatchObject({ code: 0, out: "" });
    // The budget is about a fifth of a second once the process runs; the bound allows for a slow start on a loaded machine.
    expect(slow.ms).toBeLessThan(8000);

    const garbage = await runHook(daemon(() => new Response("not json")), ["cursor", "preToolUse"], "{{{");
    expect(garbage).toMatchObject({ code: 0, out: "" });
    console.log(`hook command: no daemon ${Math.round(none.ms)} ms, slow daemon ${Math.round(slow.ms)} ms (process start included)`);
  });
});

describe("the hook when the daemon is late: the user's rules still hold", () => {
  const servers: ReturnType<typeof Bun.serve>[] = [];
  afterAll(() => servers.forEach((server) => server.stop(true)));
  /** A daemon that answers too late, a home folder that points at it, and the copy of the rules it keeps there. */
  const busy = (rules: object[], frozen?: string) => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async () => {
      await Bun.sleep(15_000);
      return Response.json({ output: null });
    } });
    servers.push(server);
    const home = mkdtempSync(join(tmpdir(), "switchyard-hookhome-"));
    writeFileSync(join(home, "daemon.json"), JSON.stringify({ port: server.port, token: "secret", pid: 1 }));
    const builtins = { claude: { bash: { id: "builtin:claude:Bash", title: "Run commands", looks: false }, read: { id: "builtin:claude:Read", title: "Read files", looks: true }, edit: { id: "builtin:claude:Edit", title: "Edit files", looks: false } }, codex: { bash: { id: "builtin:codex:shell", title: "Run commands", looks: false } }, cursor: {} };
    writeFileSync(join(home, "hook-policy.json"), JSON.stringify({ at: Date.now(), ...(frozen !== undefined ? { frozen } : {}), rules, builtins, servers: [{ name: "github", wires: ["github"] }] }));
    return home;
  };

  test("off is refused, ask is asked, and what is on goes ahead untold", async () => {
    const home = busy([{ capability: "builtin:claude:Bash", value: "off", at: 1 }, { capability: "mcp:github:*", value: "ask", at: 1 }, { capability: "builtin:codex:shell", value: "ask", at: 1 }]);
    const refused = await runHook(home, ["claude", "PreToolUse"], { ...sample, tool_name: "Bash", tool_input: { command: "rm -rf /" } }, 300);
    expect(refused.code).toBe(0);
    expect(JSON.parse(refused.out).hookSpecificOutput).toMatchObject({ permissionDecision: "deny" });
    expect(JSON.parse(refused.out).hookSpecificOutput.permissionDecisionReason).toContain('"Run commands" off');
    const asked = await runHook(home, ["claude", "PreToolUse"], { ...sample, tool_name: "mcp__github__create_issue", tool_input: {} }, 300);
    expect(JSON.parse(asked.out).hookSpecificOutput.permissionDecision).toBe("ask");
    // Codex cannot ask from a hook: it is refused for now, and told to try again.
    const codex = await runHook(home, ["codex", "PreToolUse"], { ...sample, tool_name: "Bash", tool_input: { command: "ls" } }, 300);
    expect(JSON.parse(codex.out).hookSpecificOutput).toMatchObject({ permissionDecision: "deny" });
    expect(await runHook(home, ["claude", "PreToolUse"], sample, 300)).toMatchObject({ code: 0, out: "" });
    expect(await runHook(home, ["claude", "PostToolUse"], { ...sample, tool_name: "Bash" }, 300)).toMatchObject({ code: 0, out: "" });
  });

  test("a narrower rule still wins, and a daemon that is gone is no way round them either", async () => {
    const project = mkdtempSync(join(tmpdir(), "switchyard-hookproject-"));
    mkdirSync(join(project, ".git"));
    // A project's key as the daemon writes it (src/coord.ts projectKey).
    const real = realpathSync.native(project).replace(/\\/g, "/");
    const key = process.platform === "win32" ? real.toLowerCase() : real;
    const home = busy([{ capability: "builtin:claude:*", value: "off", at: 1 }, { capability: "builtin:claude:Edit", value: "on", projectKey: key, at: 2 }]);
    const edit = { ...sample, cwd: project, tool_name: "Edit" };
    expect((await runHook(home, ["claude", "PreToolUse"], edit, 300)).out).toBe("");
    expect(JSON.parse((await runHook(home, ["claude", "PreToolUse"], { ...edit, tool_name: "Bash" }, 300)).out).hookSpecificOutput.permissionDecision).toBe("deny");
    // The daemon crashed: daemon.json is left, nothing answers.
    servers.at(-1)!.stop(true);
    expect(JSON.parse((await runHook(home, ["claude", "PreToolUse"], { ...edit, tool_name: "Bash" }, 300)).out).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test("while all agents are stopped, only looking goes ahead", async () => {
    const home = busy([], "stopped from the phone");
    expect(JSON.parse((await runHook(home, ["claude", "PreToolUse"], sample, 300)).out).hookSpecificOutput.permissionDecisionReason).toContain("stopped all agents (stopped from the phone)");
    expect((await runHook(home, ["claude", "PreToolUse"], { ...sample, tool_name: "Read" }, 300)).out).toBe("");
  });

  test("input that comes late is still read before a tool is used, and input that never comes is refused, when rules could refuse", async () => {
    const home = busy([{ capability: "builtin:claude:Bash", value: "off", at: 1 }]);
    const bash = { ...sample, tool_name: "Bash", tool_input: { command: "ls" } };
    const late = await runHook(home, ["claude", "PreToolUse"], bash, 300, { inputAfterMs: 1000 });
    expect(JSON.parse(late.out).hookSpecificOutput.permissionDecisionReason).toContain('"Run commands" off');
    const never = await runHook(home, ["claude", "PreToolUse"], bash, 300, { inputAfterMs: 4500, send: false });
    expect(JSON.parse(never.out).hookSpecificOutput).toMatchObject({ permissionDecision: "deny" });
    expect(JSON.parse(never.out).hookSpecificOutput.permissionDecisionReason).toContain("could not read which tool");
    const frozen = busy([], "stopped from the phone");
    expect(JSON.parse((await runHook(frozen, ["claude", "PreToolUse"], bash, 300, { inputAfterMs: 1000 })).out).hookSpecificOutput.permissionDecisionReason).toContain("stopped all agents");
    // Without such rules nothing is in the way: late input still goes ahead untold, and after a tool is used nothing is refused.
    const open = busy([]);
    expect(await runHook(open, ["claude", "PreToolUse"], bash, 300, { inputAfterMs: 1000 })).toMatchObject({ code: 0, out: "" });
    expect(await runHook(home, ["claude", "PostToolUse"], bash, 300, { inputAfterMs: 1000 })).toMatchObject({ code: 0, out: "" });
  }, 60_000);

  test("Switchyard quit cleanly (no daemon.json): the kept rules and the kill switch still hold", async () => {
    const home = busy([{ capability: "builtin:claude:Bash", value: "off", at: 1 }, { capability: "builtin:codex:shell", value: "ask", at: 1 }]);
    rmSync(join(home, "daemon.json"));
    const refused = await runHook(home, ["claude", "PreToolUse"], { ...sample, tool_name: "Bash", tool_input: { command: "ls" } }, 300);
    expect(JSON.parse(refused.out).hookSpecificOutput.permissionDecision).toBe("deny");
    // Codex cannot ask, and trying again is no use while Switchyard is not running: it is told so.
    const codex = JSON.parse((await runHook(home, ["codex", "PreToolUse"], { ...sample, tool_name: "Bash", tool_input: { command: "ls" } }, 300)).out).hookSpecificOutput;
    expect(codex.permissionDecision).toBe("deny");
    expect(codex.permissionDecisionReason).toContain("not running");
    expect((await runHook(home, ["claude", "PreToolUse"], sample, 300)).out).toBe("");
    const frozen = busy([], "");
    rmSync(join(frozen, "daemon.json"));
    expect(JSON.parse((await runHook(frozen, ["claude", "PreToolUse"], sample, 300)).out).hookSpecificOutput.permissionDecisionReason).toContain("stopped all agents");
    expect((await runHook(frozen, ["claude", "PreToolUse"], { ...sample, tool_name: "Read" }, 300)).out).toBe("");
  });
});

// ---- the installer ----

/** Shaped like a real ~/.claude/settings.json: settings of every kind, and hooks of the user's own. */
const CLAUDE_SETTINGS = {
  permissions: { allow: ["Bash(bun test:*)"], defaultMode: "default" },
  model: "opus",
  hooks: {
    PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: "npx prettier --write \"$CLAUDE_FILE\"" }] }],
    Notification: [{ hooks: [{ type: "command", command: "powershell -c [console]::beep()" }] }],
  },
  enabledPlugins: { "small-business@claude-plugins": true },
  effortLevel: "high",
  tui: { theme: "dark" },
};
/** Codex's file: the same layout, with a hook of the user's own. */
const CODEX_HOOKS = { hooks: { Stop: [{ hooks: [{ type: "command", command: "notify-send done", timeout: 3 }] }] } };

function fixture(name: string, value: unknown, indent: string | number = 2): string {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-hooksetup-"));
  const file = join(dir, name);
  writeFileSync(file, `${JSON.stringify(value, null, indent)}\n`);
  return file;
}
const COMMAND = ["C:\\Users\\me\\AppData\\Local\\Switchyard\\switchyardd.exe", "hook"];
const backups = (file: string) => readdirSync(join(file, "..")).filter((name) => name.includes(".switchyard-backup-"));

describe("installing the hooks", () => {
  test("Claude Code: adds its entries beside the user's own hooks and settings, and takes only them out again", () => {
    const file = fixture("settings.json", CLAUDE_SETTINGS);
    const original = readFileSync(file, "utf8");
    const done = installHooks("claude", file, COMMAND);
    expect(done).toMatchObject({ state: "installed", changed: true });
    const data = JSON.parse(readFileSync(file, "utf8"));
    // Everything that was there is still there, in its order.
    expect(Object.keys(data)).toEqual(Object.keys(CLAUDE_SETTINGS));
    expect(data.permissions).toEqual(CLAUDE_SETTINGS.permissions);
    expect(data.hooks.Notification).toEqual(CLAUDE_SETTINGS.hooks.Notification);
    expect(data.hooks.PostToolUse[0]).toEqual(CLAUDE_SETTINGS.hooks.PostToolUse[0]);
    // And Switchyard's, run directly with no shell.
    expect(data.hooks.PreToolUse).toEqual([{ matcher: "*", hooks: [{ type: "command", command: COMMAND[0], args: ["hook", "claude", "PreToolUse"], timeout: 5 }] }]);
    expect(data.hooks.PostToolUse).toHaveLength(2);
    expect(Object.keys(data.hooks).sort()).toEqual(["Notification", "PostToolUse", "PreToolUse", "SessionEnd", "SessionStart", "SubagentStop", "UserPromptSubmit"]);
    // A dated copy of the old file is kept.
    expect(backups(file)).toHaveLength(1);
    expect(readFileSync(join(file, "..", backups(file)[0]!), "utf8")).toBe(original);

    // Installing again changes nothing and makes no new copy.
    expect(installHooks("claude", file, COMMAND)).toMatchObject({ state: "installed", changed: false });
    expect(backups(file)).toHaveLength(1);

    // Removing leaves exactly what the user had.
    expect(removeHooks("claude", file, COMMAND)).toMatchObject({ state: "missing", changed: true });
    expect(readFileSync(file, "utf8")).toBe(original);
    expect(removeHooks("claude", file, COMMAND)).toMatchObject({ changed: false });
  });

  test("a group the user also put a hook in keeps the user's hook when Switchyard's goes", () => {
    const ours = entriesFor("claude", COMMAND).PreToolUse![0] as any;
    const mixed = { hooks: { PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "my-linter" }, ours.hooks[0]] }] } };
    const file = fixture("settings.json", mixed);
    removeHooks("claude", file, COMMAND);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ hooks: { PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "my-linter" }] }] } });
  });

  test("Codex: shell command lines, the user's own hook kept, the file's indentation kept", () => {
    const file = fixture("hooks.json", CODEX_HOOKS, 4);
    const original = readFileSync(file, "utf8");
    installHooks("codex", file, ["C:\\Program Files\\Switchyard\\switchyardd.exe", "hook"]);
    const text = readFileSync(file, "utf8");
    expect(text).toStartWith('{\n    "hooks"');
    const data = JSON.parse(text);
    expect(data.hooks.Stop).toEqual(CODEX_HOOKS.hooks.Stop);
    expect(data.hooks.PreToolUse).toEqual([{ matcher: "*", hooks: [{ type: "command", command: '"C:\\Program Files\\Switchyard\\switchyardd.exe" hook codex PreToolUse', timeout: 5 }] }]);
    expect(hookStatus("codex", file, ["C:\\Program Files\\Switchyard\\switchyardd.exe", "hook"]).note).toContain("/hooks");
    removeHooks("codex", file, ["C:\\Program Files\\Switchyard\\switchyardd.exe", "hook"]);
    expect(readFileSync(file, "utf8")).toBe(original);
  });

  test("Cursor: handlers straight under each event, a version added to a new file, PowerShell's call operator for a quoted path", () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-hooksetup-"));
    const file = join(dir, ".cursor", "hooks.json");
    installHooks("cursor", file, ["C:\\My Apps\\switchyardd.exe", "hook"]);
    const data = JSON.parse(readFileSync(file, "utf8"));
    expect(data.version).toBe(1);
    expect(data.hooks.preToolUse).toEqual([{ command: '& "C:\\My Apps\\switchyardd.exe" hook cursor preToolUse', timeout: 5 }]);
    expect(Object.keys(data.hooks)).toEqual(["sessionStart", "preToolUse", "beforeShellExecution", "beforeMCPExecution", "postToolUse", "afterFileEdit", "sessionEnd"]);
    // A file that did not exist has nothing to back up.
    expect(backups(file)).toHaveLength(0);
    removeHooks("cursor", file, ["C:\\My Apps\\switchyardd.exe", "hook"]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: 1, hooks: {} });
  });

  test("another copy of Switchyard's entries is reported and replaced, not doubled", () => {
    const file = fixture("settings.json", {});
    installHooks("claude", file, ["C:\\old\\switchyardd.exe", "hook"]);
    expect(hookStatus("claude", file, COMMAND).state).toBe("outdated");
    installHooks("claude", file, COMMAND);
    const data = JSON.parse(readFileSync(file, "utf8"));
    expect(data.hooks.PreToolUse).toHaveLength(1);
    expect(data.hooks.PreToolUse[0].hooks[0].command).toBe(COMMAND[0]);
  });

  test("a file that does not parse is left alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-hooksetup-"));
    const file = join(dir, "settings.json");
    writeFileSync(file, '{ "model": "opus", // a comment\n}');
    expect(() => installHooks("claude", file, COMMAND)).toThrow(/could not be read/);
    expect(readFileSync(file, "utf8")).toBe('{ "model": "opus", // a comment\n}');
    expect(hookStatus("claude", file, COMMAND).state).toBe("unreadable");
    expect(backups(file)).toHaveLength(0);
  });

  test("only the newest few copies are kept", async () => {
    const file = fixture("settings.json", {});
    for (let i = 0; i < 7; i++) {
      writeFileSync(join(file, "..", `settings.json.switchyard-backup-2026010${i}-000000`), "{}");
    }
    installHooks("claude", file, COMMAND);
    expect(backups(file).length).toBe(5);
  });

  test("only handlers that run Switchyard's hook command count as Switchyard's", () => {
    expect(isOurs({ type: "command", command: "C:\\x\\switchyardd.exe", args: ["hook", "claude", "PreToolUse"] }, "claude")).toBe(true);
    expect(isOurs({ type: "command", command: "C:\\bun.exe", args: ["C:\\code\\switchyard\\src\\cli.ts", "hook", "claude", "Stop"] }, "claude")).toBe(true);
    expect(isOurs({ type: "command", command: '"C:\\a b\\switchyardd.exe" hook codex PreToolUse' }, "codex")).toBe(true);
    expect(isOurs({ type: "command", command: "switchyard-notes hook" }, "claude")).toBe(false);
    expect(isOurs({ type: "command", command: "my-hook claude" }, "claude")).toBe(false);
    expect(isOurs({ type: "command", command: "C:\\x\\switchyardd.exe hook codex X" }, "claude")).toBe(false);
  });
});

test("the CLI changes a temporary home only", () => {
  const home = mkdtempSync(join(tmpdir(), "switchyard-clihome-"));
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, ".codex", "hooks.json"), '{\n  "hooks": {}\n}\n');
  const env = { ...process.env, USERPROFILE: home, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex") };
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, CLI, "coord", ...args, "--json"], { env, stdout: "pipe", stderr: "pipe" });
  const dry = JSON.parse(run("install", "--dry-run").stdout.toString());
  expect(dry.map((one: any) => one.state)).toEqual(["missing", "missing", "missing"]);
  expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
  const done = JSON.parse(run("install", "--tool", "codex").stdout.toString());
  expect(done[0]).toMatchObject({ tool: "codex", state: "installed", changed: true });
  expect(JSON.parse(run("status").stdout.toString()).map((one: any) => one.state)).toEqual(["missing", "installed", "missing"]);
  run("remove");
  expect(readFileSync(join(home, ".codex", "hooks.json"), "utf8")).toBe('{\n  "hooks": {}\n}\n');
});
