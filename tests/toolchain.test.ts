// Versions, install detection, the "only when idle" rule of automatic updates, which adapter copy a
// worker starts, and the model probe (against the fake agent).
import { TEST_HOME } from "./home";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { ADAPTERS, LEAN_LAUNCHER, adapterCopies, compareVersions, forgetAdapterChoice, nodeSatisfies, parseVersion, pickAdapter, type AdapterCopy } from "../src/adapters";
import { managesClaudeUpdates, newestSubdir, resolveLaunch, type AgentConfig } from "../src/config";
import { ModelCatalog, probeModels, readSessionChoices } from "../src/models";
import { workerCounts } from "../src/memuse";
import { ToolchainService, automaticTargets, classifyInstall, npmBefore, npmReleases, planAutomatic, readReleases, settledLongEnough, settledVersion, processesUnder, stateOf, updateBlocker, whichAll, zedCursorAgent, type ToolStatus } from "../src/toolchain";

const temp = (name: string) => mkdtempSync(join(tmpdir(), `switchyard-${name}-`));
const write = (path: string, text = "") => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};

describe("versions", () => {
  test("compares each part as a number", () => {
    expect(compareVersions("0.108.1", "0.99.0")).toBeGreaterThan(0);
    expect(compareVersions("0.99", "0.108")).toBeLessThan(0);
    expect(compareVersions("2.1.355", "2.1.352")).toBeGreaterThan(0);
    expect(compareVersions("1.2", "1.2.0")).toBe(0);
    expect(compareVersions("v0.119.0", "0.119.0")).toBe(0);
  });

  test("a pre-release is older than its release and newer than the one before", () => {
    expect(compareVersions("0.119.1-preview.3", "0.119.1")).toBeLessThan(0);
    expect(compareVersions("0.119.1-preview.3", "0.119.0")).toBeGreaterThan(0);
    expect(compareVersions("0.119.1-preview.10", "0.119.1-preview.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0-alpha", "1.0.0-alpha.1")).toBeLessThan(0);
  });

  test("reads the version out of what the tools print", () => {
    expect(parseVersion("2.1.352 (Claude Code)")).toBe("2.1.352");
    expect(parseVersion("codex-cli 0.169.0")).toBe("0.169.0");
    expect(parseVersion("v_0.108.1_54b4177512d6264c_e3a7637bf4d4d43d")).toBe("0.108.1");
    expect(parseVersion("2026.06.11-03-15-00-241fc09")).toBe("2026.06.11-03-15-00-241fc09");
    expect(parseVersion("command not found")).toBeUndefined();
  });

  test("checks Node.js against a package's engines", () => {
    expect(nodeSatisfies(">=22", "v24.16.0")).toBe(true);
    expect(nodeSatisfies(">=22", "v20.11.0")).toBe(false);
    expect(nodeSatisfies("^20.10.0 || >=22", "v20.12.0")).toBe(true);
    expect(nodeSatisfies(undefined, undefined)).toBe(true);
    expect(nodeSatisfies(">=22", undefined)).toBe(false);
  });

  test("the newest Zed folder is chosen by version, not by name or date", () => {
    const dir = temp("zed");
    for (const name of ["v_0.99.0_aa", "v_0.108.1_bb", "v_0.108.0_cc"]) mkdirSync(join(dir, name));
    // The oldest version was touched last: a date-based pick would take it.
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(dir, "v_0.99.0_aa"), later, later);
    expect(newestSubdir(dir)).toBe(join(dir, "v_0.108.1_bb"));
  });
});

describe("install detection", () => {
  test("finds every copy on PATH in order, and tells npm globals from native builds", () => {
    const first = temp("path1");
    const second = temp("path2");
    write(join(first, "codex.cmd"), "@echo off");
    write(join(first, "node_modules", "@openai", "codex", "package.json"), JSON.stringify({ version: "0.169.0" }));
    write(join(second, "codex.exe"));
    const found = whichAll("codex", [first, join(first, "missing"), second, first].join(delimiter));
    expect(found).toEqual([join(first, "codex.cmd"), join(second, "codex.exe")]);
    expect(classifyInstall(found[0]!, "@openai/codex")).toEqual({ method: "npm", prefix: first, version: "0.169.0" });
    expect(classifyInstall(found[1]!, "@openai/codex")).toEqual({ method: "native" });
  });

  test("finds the Cursor agent Zed installed for its agent panel, with the version from its folder", () => {
    const registry = temp("zed-registry");
    expect(zedCursorAgent(registry)).toBeUndefined();
    mkdirSync(join(registry, "cursor", "v_2026.11.2_aaaa_bbbb", "dist-package"), { recursive: true }); // an older one, half removed
    write(join(registry, "cursor", "v_2026.12.15_0a49edf50b8926e4_ba515ad7fa609461", "dist-package", "cursor-agent.cmd"), "@echo off");
    write(join(registry, "cursor", "install.lock"));
    expect(zedCursorAgent(registry)).toEqual({ path: join(registry, "cursor", "v_2026.12.15_0a49edf50b8926e4_ba515ad7fa609461", "dist-package", "cursor-agent.cmd"), version: "2026.12.15" });
  });

  test("a process counts as using a tool when it runs from its folder", () => {
    const procs = [
      { pid: 1, path: "C:\\nvm4w\\nodejs\\node_modules\\@openai\\codex\\vendor\\codex.exe", command: "codex" },
      { pid: 2, path: "C:\\nvm4w\\nodejs\\node.exe", command: "node C:/nvm4w/nodejs/node_modules/@openai/codex/bin/codex.js" },
      { pid: 3, path: "C:\\nvm4w\\nodejs\\node.exe", command: "node C:\\other\\server.js" },
    ];
    expect(processesUnder(procs, ["C:\\nvm4w\\nodejs\\node_modules\\@openai\\codex"]).map((p) => p.pid)).toEqual([1, 2]);
  });

  test("reads the models and choices a session offers", () => {
    const read = readSessionChoices({
      configOptions: [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: "opus", options: [{ group: "x", name: "Claude", options: [{ value: "opus", name: "Opus" }, { value: "sonnet", name: "Sonnet" }] }] },
        { id: "fast", name: "Fast", type: "boolean", currentValue: false },
      ],
      models: { availableModels: [{ modelId: "haiku", name: "Haiku" }, { modelId: "opus", name: "Opus" }], currentModelId: "opus" },
    });
    expect(read.models.map((m) => m.value)).toEqual(["opus", "sonnet", "haiku"]);
    expect(read.currentModel).toBe("opus");
    expect(read.options.map((o) => o.id)).toEqual(["model"]);
    // An adapter that only has the older field still gets a model choice.
    expect(readSessionChoices({ models: { availableModels: [{ modelId: "a", name: "A" }] } }).options[0]).toEqual({ id: "model", name: "Model", values: [{ value: "a", name: "A" }] });
  });
});

describe("automatic updates", () => {
  const tool = (over: Partial<ToolStatus>): ToolStatus => ({
    id: "codex-cli", label: "Codex CLI", kind: "cli", agent: "codex", installed: [{ path: "x", version: "1.0.0", method: "npm", active: true }],
    current: "1.0.0", latest: "1.1.0", state: "update-available", notes: "", auto: true, canUpdate: true, ...over,
  });
  const updates = { auto: true, check_hours: 6, tools: {} };

  test("a CLI is updated only when no task and no process uses it", () => {
    expect(updateBlocker(tool({}), { tasks: 0, processes: 0 })).toBeUndefined();
    expect(updateBlocker(tool({}), { tasks: 1, processes: 0 })).toMatch(/1 Switchyard task is using it/);
    expect(updateBlocker(tool({}), { tasks: 0, processes: 2 })).toMatch(/running \(2 processes\)/);
    // Asking by hand does not change that for a CLI: its files cannot be replaced while it runs.
    expect(updateBlocker(tool({}), { tasks: 0, processes: 1 }, true)).toMatch(/running/);
  });

  test("an adapter installs beside the running one when asked, and waits for idle when automatic", () => {
    const adapter = tool({ id: "claude-agent-acp", kind: "adapter", label: "Claude adapter" });
    expect(updateBlocker(adapter, { tasks: 3, processes: 5 }, true)).toBeUndefined();
    expect(updateBlocker(adapter, { tasks: 3, processes: 0 })).toMatch(/3 Switchyard tasks/);
    expect(updateBlocker(adapter, { tasks: 0, processes: 5 })).toBeUndefined();
  });

  test("applies idle tools, keeps busy ones waiting, and leaves out what is off or rolled back", () => {
    const tools = [
      tool({ id: "codex-cli" }),
      tool({ id: "claude-code", label: "Claude Code", agent: "claude" }),
      tool({ id: "codex-acp", kind: "adapter", current: "2.0.0", latest: "2.0.0", state: "up-to-date" }),
      tool({ id: "claude-agent-acp", kind: "adapter", current: "0.118.1", latest: "0.119.0" }),
      tool({ id: "cursor-cli", installed: [], current: undefined, state: "not-installed" }),
    ];
    const plan = planAutomatic(tools, updates, { "claude-code": "Claude Code is running (3 processes)" });
    expect(plan.apply).toEqual(["codex-cli", "claude-agent-acp"]);
    expect(plan.wait).toEqual([{ id: "claude-code", reason: "Claude Code is running (3 processes)" }]);
    expect(planAutomatic(tools, { ...updates, auto: false }, {}).apply).toEqual([]);
    expect(planAutomatic(tools.map((t) => (t.id === "codex-cli" ? { ...t, auto: false } : t)), updates, {}).apply).not.toContain("codex-cli");
    expect(planAutomatic(tools, updates, {}, { "claude-agent-acp": "0.119.0" }).apply).not.toContain("claude-agent-acp");
  });

  test("states", () => {
    const installed = [{ path: "x", version: "1.0.0", method: "npm" as const, active: true }];
    expect(stateOf({ installed: [], latest: "1.0.0" })).toBe("not-installed");
    expect(stateOf({ installed, current: "1.0.0", latest: "1.0.0" })).toBe("up-to-date");
    expect(stateOf({ installed, current: "1.0.0", latest: "1.1.0" })).toBe("update-available");
    expect(stateOf({ installed, current: "1.0.0", latest: "1.1.0", failed: true })).toBe("failed");
    expect(stateOf({ installed, current: "1.0.0", latest: "1.1.0", waiting: "busy" })).toBe("waiting");
    expect(stateOf({ installed, current: "1.0.0", latest: "1.1.0", updating: true })).toBe("updating");
    expect(stateOf({ installed, current: "1.0.0" })).toBe("unknown");
  });

  test("the 48-hour wait counts from each release's own publish time, never from when the tool fell behind", () => {
    const hour = 3_600_000;
    const t0 = 1_000_000_000_000;
    const iso = (at: number) => new Date(at).toISOString();
    // 1.1.0 came out 60 hours ago, 1.2.0 an hour ago: the tool has been behind long enough, but 1.2.0 has not been out long enough.
    const doc = {
      "dist-tags": { latest: "1.2.0" },
      time: { created: iso(t0 - 900 * hour), modified: iso(t0), "1.0.0": iso(t0 - 300 * hour), "1.1.0": iso(t0 - 60 * hour), "1.2.0": iso(t0 - hour), "1.3.0-beta.1": iso(t0 - 100 * hour), "0.9.0": iso(t0 - 400 * hour) },
      versions: { "0.9.0": {}, "1.0.0": {}, "1.1.0": {}, "1.2.0": {}, "1.3.0-beta.1": {} },
    };
    const releases = readReleases(doc);
    expect(releases.latest).toBe("1.2.0");
    // Prereleases are left out, newest first.
    expect(releases.recent.map(([version]) => version)).toEqual(["1.2.0", "1.1.0", "1.0.0", "0.9.0"]);
    expect(settledVersion(releases.recent, t0)).toBe("1.1.0");
    expect(automaticTargets([{ id: "codex-cli", current: "1.0.0" }], () => releases.recent, t0)).toEqual({ "codex-cli": "1.1.0" });
    // 47 hours after its publish 1.2.0 still waits; at 48 it is the target.
    expect(settledVersion(releases.recent, t0 + 46 * hour)).toBe("1.1.0");
    expect(settledVersion(releases.recent, t0 + 47 * hour)).toBe("1.2.0");
    // Already on the settled version, or ahead of it: nothing to do unattended.
    expect(automaticTargets([{ id: "codex-cli", current: "1.1.0" }], () => releases.recent, t0)).toEqual({});
    expect(automaticTargets([{ id: "codex-cli", current: "1.2.0" }], () => releases.recent, t0)).toEqual({});
    // A release the publisher deprecated is never a target, and an unpublished one (in time, not in versions) neither.
    const withdrawn = readReleases({ ...doc, time: { ...doc.time, "1.1.5": iso(t0 - 50 * hour) }, versions: { ...doc.versions, "1.1.0": { deprecated: "broken install" } } });
    expect(withdrawn.recent.map(([version]) => version)).toEqual(["1.2.0", "1.0.0", "0.9.0"]);
    expect(settledVersion(withdrawn.recent, t0)).toBe("1.0.0");
    // Nothing known about the publish times: nothing is installed unattended.
    expect(settledVersion(undefined, t0)).toBeUndefined();
    expect(settledLongEnough(undefined, t0)).toBe(false);
    expect(settledLongEnough(t0 - 48 * hour, t0)).toBe(true);
    // The newest version is checked like before: only a plain one is taken.
    expect(() => readReleases({ "dist-tags": { latest: "1.0.0 && calc" }, versions: {} })).toThrow(/did not name a version/);
  });

  test("what an install pulls in waits too: npm is told to take nothing newer than the wait, or than the release itself", () => {
    const hour = 3_600_000;
    const t0 = 1_000_000_000_000;
    const recent: [string, number][] = [["1.2.0", t0 - hour], ["1.1.0", t0 - 60 * hour]];
    // A settled release: nothing it depends on may be newer than 48 hours either.
    expect(npmBefore(recent, "1.1.0", t0)).toBe(`--before=${new Date(t0 - 48 * hour).toISOString()}`);
    // The newest, asked for by hand: nothing newer than that release itself.
    expect(npmBefore(recent, "1.2.0", t0)).toBe(`--before=${new Date(t0 - hour + 1000).toISOString()}`);
    // A version whose time is not known: the wait alone.
    expect(npmBefore(recent, "0.5.0", t0)).toBe(`--before=${new Date(t0 - 48 * hour).toISOString()}`);
    expect(npmBefore(undefined, "0.5.0", t0)).toBe(`--before=${new Date(t0 - 48 * hour).toISOString()}`);
  });

  test("an unchanged registry document is neither downloaded nor read twice", async () => {
    let full = 0;
    let conditional = 0;
    const doc = JSON.stringify({ "dist-tags": { latest: "1.1.0" }, time: { "1.0.0": "2020-01-01T00:00:00.000Z", "1.1.0": "2020-02-01T00:00:00.000Z", "1.2.0-beta.1": "2020-03-01T00:00:00.000Z" }, versions: { "1.0.0": { deprecated: "no" }, "1.1.0": { big: "x".repeat(1000) }, "1.2.0-beta.1": {} } });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (req.headers.get("if-none-match") === '"v1"') {
          conditional++;
          return new Response(null, { status: 304 });
        }
        full++;
        return new Response(doc, { headers: { etag: '"v1"', "content-type": "application/json" } });
      },
    });
    try {
      const registry = `http://127.0.0.1:${server.port}`;
      const first = await npmReleases("some-tool", 10_000, registry);
      expect(first).toEqual({ latest: "1.1.0", recent: [["1.1.0", Date.parse("2020-02-01T00:00:00.000Z")]] });
      const again = await npmReleases("some-tool", 10_000, registry);
      expect(again).toEqual(first);
      expect({ full, conditional }).toEqual({ full: 1, conditional: 1 });
    } finally {
      server.stop(true);
    }
  });

  test("registry looks share one kept thread: Bun does not give an ended one's memory back", async () => {
    const doc = JSON.stringify({ "dist-tags": { latest: "2.0.0" }, time: { "2.0.0": "2021-01-01T00:00:00.000Z" }, versions: { "2.0.0": {} } });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(doc, { headers: { "content-type": "application/json" } }) });
    try {
      const registry = `http://127.0.0.1:${server.port}`;
      await npmReleases("warm-up", 10_000, registry);
      const before = workerCounts();
      // Several at once, as a check of every tool does, and then again.
      for (let round = 0; round < 3; round++) {
        const found = await Promise.all(["a", "b", "c", "d"].map((name) => npmReleases(`tool-${round}-${name}`, 10_000, registry)));
        expect(found.map((one) => one.latest)).toEqual(["2.0.0", "2.0.0", "2.0.0", "2.0.0"]);
      }
      expect(workerCounts()).toEqual(before);
    } finally {
      server.stop(true);
    }
  });

  test("Claude Code is told not to update itself only while Switchyard keeps it current", () => {
    expect(managesClaudeUpdates(undefined)).toBe(true);
    expect(managesClaudeUpdates({ auto: true, check_hours: 6, tools: {} })).toBe(true);
    expect(managesClaudeUpdates({ auto: false, check_hours: 6, tools: {} })).toBe(false);
    expect(managesClaudeUpdates({ auto: true, check_hours: 6, tools: { "claude-code": false } })).toBe(false);
  });

  test("an automatic update installs its settled version exactly, even with Claude Code's own updater", () => {
    const service = new ToolchainService({ updates: () => updates, agents: () => [], activeTasks: () => 0, alert: () => {} }, join(mkdtempSync(join(tmpdir(), "switchyard-toolchain-")), "toolchain.json"));
    const claude = tool({ id: "claude-code", label: "Claude Code", agent: "claude", installed: [{ path: "C:\\x\\claude.exe", version: "1.0.0", method: "native", active: true }], latest: "1.2.0" });
    // Update by hand: Claude Code's own "update".
    expect(service.plan(claude)?.command).toEqual(["C:\\x\\claude.exe", "update"]);
    // Automatic: "update" would take whatever is newest when it runs, so the settled version is named.
    expect(service.plan(claude, "1.2.0", true)?.command).toEqual(["C:\\x\\claude.exe", "install", "1.2.0"]);
    expect(service.plan(claude, "1.1.0", true)?.command).toEqual(["C:\\x\\claude.exe", "install", "1.1.0"]);
  });
});

describe("which adapter a worker starts", () => {
  const copy = (version: string, source: AdapterCopy["source"], more: Partial<AdapterCopy> = {}): AdapterCopy => ({ version, source, dir: `${source}-${version}`, entry: "x", needsNode: source !== "zed", ...more });

  test("the newest copy that can run, Zed's binary on a tie, a pinned one when rolled back", () => {
    const copies = [copy("0.108.1", "zed"), copy("0.118.1", "zed-npx"), copy("0.119.0", "switchyard"), copy("0.117.0", "switchyard")];
    expect(pickAdapter(copies, {}, "v24.0.0")?.dir).toBe("switchyard-0.119.0");
    expect(pickAdapter(copies, { pinned: "0.117.0" }, "v24.0.0")?.dir).toBe("switchyard-0.117.0");
    expect(pickAdapter(copies, { pinned: "zed" }, "v24.0.0")?.dir).toBe("zed-npx-0.118.1");
    expect(pickAdapter(copies, { broken: ["switchyard@0.119.0"] }, "v24.0.0")?.dir).toBe("zed-npx-0.118.1");
    // Without Node.js only the binary can run.
    expect(pickAdapter(copies, {}, null)?.dir).toBe("zed-0.108.1");
    expect(pickAdapter([copy("1.0.0", "zed-npx"), copy("1.0.0", "zed")], {}, "v24.0.0")?.source).toBe("zed");
    // A copy whose package wants a newer Node.js is passed over.
    expect(pickAdapter([copy("2.0.0", "switchyard", { nodeRange: ">=30" }), copy("1.0.0", "zed")], {}, "v24.0.0")?.version).toBe("1.0.0");
  });

  test("a copy installed without its own Claude Code starts through its launcher, and only while that Claude Code exists", () => {
    const managed = temp("lean");
    const make = (version: string, cli: string) => {
      const pkg = join(managed, version, "node_modules", "@agentclientprotocol", "claude-agent-acp");
      write(join(pkg, "package.json"), JSON.stringify({ version, bin: "dist/index.js" }));
      write(join(pkg, "dist", "index.js"));
      write(join(managed, version, LEAN_LAUNCHER), `process.env.CLAUDE_CODE_EXECUTABLE ??= ${JSON.stringify(cli)};\nawait import("./node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js");\n`);
    };
    const cli = join(managed, "claude.exe");
    write(cli);
    make("0.119.0", cli);
    make("0.119.1", join(managed, "gone", "claude.exe"));
    const copies = adapterCopies(ADAPTERS.claude!, join(managed, "no-zed"), managed);
    expect(copies.map((c) => [c.version, c.entry])).toEqual([["0.119.0", join(managed, "0.119.0", LEAN_LAUNCHER)]]);
  });

  test("resolveLaunch takes Switchyard's newer copy over Zed's, and an explicit command over both", () => {
    if (!Bun.which("node")) return; // the npm copies need Node.js to run
    const local = temp("localappdata");
    const zedExe = join(local, "Zed", "external_agents", "registry", "claude-acp", "v_0.108.1_aa", "claude-agent-acp.exe");
    write(zedExe);
    const agent: AgentConfig = { enabled: true, label: "Claude", description: "", kinds: [], never: [], options: {}, permissions: "ask" };
    const before = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = local;
    try {
      forgetAdapterChoice();
      expect(resolveLaunch("claude", agent)).toEqual({ cmd: zedExe, args: [] });

      const pkg = join(TEST_HOME!, "adapters", "claude-agent-acp", "0.119.0", "node_modules", "@agentclientprotocol", "claude-agent-acp");
      write(join(pkg, "package.json"), JSON.stringify({ version: "0.119.0", bin: { "claude-agent-acp": "dist/index.js" }, engines: { node: ">=18" } }));
      write(join(pkg, "dist", "index.js"));
      // A folder still being installed is never used.
      write(join(TEST_HOME!, "adapters", "claude-agent-acp", "0.120.0.partial-1", "node_modules", "@agentclientprotocol", "claude-agent-acp", "package.json"), JSON.stringify({ version: "0.120.0" }));
      forgetAdapterChoice();
      const launch = resolveLaunch("claude", agent);
      expect("cmd" in launch && launch.args).toEqual([join(pkg, "dist", "index.js")]);

      expect(resolveLaunch("claude", { ...agent, command: ["my-adapter.exe", "--acp"] })).toEqual({ cmd: "my-adapter.exe", args: ["--acp"] });
    } finally {
      process.env.LOCALAPPDATA = before;
      forgetAdapterChoice();
    }
  });
});

describe("model probe", () => {
  const fake = { cmd: process.execPath, args: [join(import.meta.dir, "fake-agent.ts")] };

  test("opens a session without a prompt and reads the models it offers", async () => {
    process.env.FAKE_AGENT_MODELS = "opus-5-6=Claude Opus 5.6,sonnet=Sonnet";
    try {
      const found = await probeModels(fake, 20_000);
      expect(found.models).toEqual([{ value: "opus-5-6", name: "Claude Opus 5.6" }, { value: "sonnet", name: "Sonnet" }]);
      expect(found.currentModel).toBe("opus-5-6");
      expect(found.options.map((o) => o.id)).toEqual(["model", "effort"]);
    } finally {
      delete process.env.FAKE_AGENT_MODELS;
    }
  });

  test("an adapter that dies is reported, not waited for", async () => {
    await expect(probeModels({ cmd: process.execPath, args: ["-e", "process.exit(4)"] }, 20_000)).rejects.toThrow(/exited|did not answer/);
  });

  test("the first probe sets the baseline; a model that appears later is new, once, and marked where models are chosen", () => {
    const catalog = new ModelCatalog(join(temp("models"), "models.json"));
    const options = (values: string[]) => [{ id: "model", name: "Model", values: values.map((value) => ({ value, name: value })) }];
    const result = (values: string[]) => ({ models: values.map((value) => ({ value, name: value })), options: options(values) });
    const now = Date.now();
    expect(catalog.record("claude", result(["opus-5-5", "sonnet"]), "claude-agent-acp 0.118.1", now)).toEqual([]);
    expect(catalog.record("claude", result(["opus-5-6", "opus-5-5", "sonnet"]), "claude-agent-acp 0.119.0", now + 1000).map((m) => m.value)).toEqual(["opus-5-6"]);
    expect(catalog.record("claude", result(["opus-5-6", "opus-5-5", "sonnet"]), undefined, now + 2000)).toEqual([]);
    // An alias that moves on to a newer model brings that model; the old one under a new id is not news.
    const aliases = new ModelCatalog(join(temp("models"), "models.json"));
    aliases.record("claude", { models: [{ value: "opus", name: "Opus 5.5" }], options: [] }, undefined, now);
    expect(aliases.record("claude", { models: [{ value: "opus", name: "Opus 5.6" }, { value: "claude-opus-5-5", name: "Opus 5.5" }], options: [] }, undefined, now + 1000).map((m) => m.name)).toEqual(["Opus 5.6"]);
    expect(aliases.isNew("claude", "opus", now + 2000)).toBe(true);
    expect(aliases.isNew("claude", "claude-opus-5-5", now + 2000)).toBe(false);
    // A failed probe keeps the list it had.
    catalog.record("claude", { error: "offline" }, undefined, now + 3000);
    expect(catalog.get("claude")?.models.length).toBe(3);

    const merged = catalog.merge("claude", [{ id: "model", name: "Model", values: [{ value: "old-model", name: "Old" }] }, { id: "mode", name: "Mode", values: [{ value: "plan", name: "Plan" }] }], now + 4000);
    expect(merged.find((o) => o.id === "model")!.values.map((v) => v.name)).toEqual(["opus-5-6 (new)", "opus-5-5", "sonnet", "Old"]);
    expect(merged.map((o) => o.id)).toEqual(["model", "mode"]);
    // After a few days it is just a model.
    expect(catalog.merge("claude", [], now + 5 * 86_400_000)[0]!.values[0]!.name).toBe("opus-5-6");
    // An agent never probed keeps what its tasks reported.
    expect(catalog.merge("codex", [{ id: "model", name: "Model", values: [] }])).toEqual([{ id: "model", name: "Model", values: [] }]);
  });
});
