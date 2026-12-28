// What the phone may see of a task and decide about it: its changes file by file, its conversation
// and steps, the list of tasks, the computer, and stopping every agent. Every route is also asked
// the wrong way, because a phone can be lost.
import "./home";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHome, type AgentConfig, type Config } from "../src/config";
import { Hub } from "../src/hub";
import { editedFile, parseDiff, textDiff } from "../src/phonediff";
import { Remote, type RemoteSources } from "../src/remote";
import type { Task } from "../src/types";

setDefaultTimeout(300_000);
ensureHome();
process.env.FAKE_AGENT_STATE = mkdtempSync(join(tmpdir(), "switchyard-fake-"));
const agent = (over: Partial<AgentConfig>): AgentConfig => ({ enabled: true, label: "", description: "", kinds: [], never: [], options: {}, permissions: "allow", command: [process.execPath, join(import.meta.dir, "fake-agent.ts")], ...over });
const config: Config = {
  port: 47987, default_agent: "alpha", max_depth: 2, max_concurrent: 4, idle_minutes: 1, usage_refresh_seconds: 30, read_usage: false, turn_timeout_minutes: 0, stuck_minutes: 0,
  wait_for_reset: true, notify_outside: true, auto_update: true, auto_resume: false, utility_agent: "alpha", notify_url: "https://ntfy.example/secret-topic", notify_token: "tk_secret",
  budget: { enabled: false, protect: "alpha", keep_kinds: [], effort: "" },
  remote: { enabled: false, port: 47986, screen: false, roots: [], device_days: 30 },
  agents: { alpha: agent({ label: "Alpha", options: { model: "big", api_key: "sk-never-shown" } }), beta: agent({ label: "Beta" }) },
};
const hub = new Hub(config, { command: "bun", args: [] });
afterAll(() => hub.shutdown());

const none: RemoteSources = { live: () => [], usage: () => [], alerts: () => [], digest: async () => ({ date: "", projects: [], totals: { sessions: 0, tasks: 0, commits: 0, tokens: 0 } }) } as any;
const asker = (phone: Remote) => (method: "GET" | "POST", path: string, body: object = {}) => phone.api(new URL(`http://phone${path}`), method === "POST", body) as Promise<any>;
const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString();
};
function newRepo(files: Record<string, string> = { "README.md": "# demo\n" }): string {
  const repo = mkdtempSync(join(tmpdir(), "switchyard-seeing-"));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@localhost");
  // Lines end the way the test wrote them, whatever this computer's git makes of them.
  git(repo, "config", "core.autocrlf", "false");
  for (const [name, text] of Object.entries(files)) { mkdirSync(join(repo, name, ".."), { recursive: true }); writeFileSync(join(repo, name), text); }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}
async function finished(task: Task): Promise<Task> {
  const end = Date.now() + 90_000;
  while (!["done", "failed", "cancelled", "interrupted"].includes(hub.get(task.id)!.status)) {
    if (Date.now() > end) throw new Error("the task did not finish");
    await Bun.sleep(30);
  }
  return hub.get(task.id)!;
}
/** A task as the hub would hold it, for the answers that only read one. */
const made = (over: Partial<Task> = {}): Task => ({ id: "t1", title: "Fix the cart", prompt: "Fix it", agent: "alpha", routeReason: "You chose it.", status: "done", manager: "you", depth: 0, cwd: "C:\\code\\shop", createdAt: 1000, turns: 1, output: "", filesChanged: [], toolCalls: 0, log: [], changes: [], ...over }) as Task;
const fakeHub = (tasks: Task[], over: object = {}) => ({ list: () => tasks, get: (id: string) => tasks.find((t) => t.id === id), getProjects: () => [], getConfig: () => config, agents: () => [], ...over }) as any;

describe("a diff cut into files", () => {
  test("git's own output, whatever the files are called", () => {
    const repo = newRepo({ "a b/old name.txt": "one\ntwo\nthree\nfour\nfive\n", "gone.txt": "bye\n", "crlf.txt": "x\r\ny\r\n" });
    git(repo, "mv", "a b/old name.txt", "a b/new name.txt");
    git(repo, "rm", "-q", "gone.txt");
    writeFileSync(join(repo, "crlf.txt"), "x\r\nz\r\n");
    writeFileSync(join(repo, "кафе.txt"), "-- not a removed line\n++ nor an added one\n");
    writeFileSync(join(repo, "my picture.png"), new Uint8Array([0x89, 0x50, 0, 1, 2, 0, 3]));
    writeFileSync(join(repo, "снимка.png"), new Uint8Array([0x89, 0x50, 0, 1, 2, 0, 3]));
    writeFileSync(join(repo, "empty b"), "");
    git(repo, "add", "-A");
    const files = Object.fromEntries(parseDiff(git(repo, "diff", "--cached", "-M")).map((file) => [file.path, file]));
    expect(Object.keys(files).sort()).toEqual(["a b/new name.txt", "crlf.txt", "empty b", "gone.txt", "my picture.png", "кафе.txt", "снимка.png"].sort());
    expect(files["a b/new name.txt"]).toMatchObject({ change: "renamed", from: "a b/old name.txt", added: 0, removed: 0 });
    expect(files["gone.txt"]).toMatchObject({ change: "removed", removed: 1 });
    expect(files["empty b"]).toMatchObject({ change: "added", added: 0, lines: [] });
    expect(files["my picture.png"]).toMatchObject({ change: "added", binary: true });
    expect(files["снимка.png"]).toMatchObject({ binary: true });
    // A line that itself begins with "--" or "++" is a line, not a file's name.
    expect(files["кафе.txt"]!.lines.slice(1)).toEqual([["add", "-- not a removed line"], ["add", "++ nor an added one"]]);
    expect(files["crlf.txt"]!.lines.slice(1)).toEqual([["", "x"], ["del", "y"], ["add", "z"]]);
  });

  test("two versions of a text, with only the lines around a change", () => {
    const before = Array.from({ length: 40 }, (_, i) => `line ${i}`);
    const after = [...before];
    after[20] = "changed";
    const { lines, added, removed } = textDiff(before.join("\n"), after.join("\n"));
    expect([added, removed]).toEqual([1, 1]);
    expect(lines[0]).toEqual(["hunk", "⋯"]);
    expect(lines.filter(([kind]) => kind === "").length).toBe(6);
    expect(textDiff("", "a\nb")).toMatchObject({ added: 2, removed: 0 });
    expect(textDiff("same", "same")).toMatchObject({ added: 0, removed: 0 });
    expect(editedFile({ path: "x", oldText: null, newText: "", truncated: true }, "x")).toMatchObject({ change: "added", truncated: true, lines: [] });
    // One line of megabytes is not sent as it is.
    expect(textDiff("", "x".repeat(50_000)).lines[0]![1].length).toBeLessThan(2100);
  });
});

describe("a task's changes on the phone", () => {
  test("an isolated task's files, one at a time, and applied from there", async () => {
    const repo = newRepo();
    const task = await finished(hub.create({ prompt: "FAKE write src/one.txt hello\nFAKE write two.txt there\nFAKE say ok", cwd: repo, manager: "you", isolate: true }));
    const call = asker(new Remote(hub));
    const list = await call("GET", `/api/tasks/${task.id}/changes`);
    expect(list).toMatchObject({ source: "copy", total: 2 });
    expect(list.files.map((f: any) => [f.path, f.change, f.added])).toEqual([["src/one.txt", "added", 1], ["two.txt", "added", 1]]);
    // The list carries counts; the lines come one file at a time.
    expect(typeof list.files[0].lines).toBe("number");
    const one = await call("GET", `/api/tasks/${task.id}/changes?file=0&stamp=${list.stamp}`);
    expect(one).toMatchObject({ path: "src/one.txt", start: 0, cap: 2000 });
    expect(one.lines.at(-1)).toEqual(["add", "hello"]);
    expect(await call("GET", `/api/tasks/${task.id}`)).toMatchObject({ canDecide: true, isolated: true, routeReason: expect.any(String) });

    await expect(call("GET", `/api/tasks/${task.id}/changes?file=9`)).rejects.toThrow(/not among the changes/);
    for (const wrong of ["-1", "1.5", "src/one.txt", "..%2F..%2Fx", "", "1e99x"]) await expect(call("GET", `/api/tasks/${task.id}/changes?file=${wrong}`)).rejects.toThrow(/whole number/);
    await expect(call("GET", `/api/tasks/${task.id}/changes?file=0&stamp=other`)).rejects.toThrow(/not the same any more/);
    await expect(call("GET", "/api/tasks/nope/changes")).rejects.toThrow(/no longer in the list/);
    expect(await call("POST", `/api/tasks/${task.id}/changes`)).toBeUndefined();
    await call("POST", `/api/tasks/${task.id}/apply`);
    expect(await call("GET", `/api/tasks/${task.id}`)).toMatchObject({ canDecide: false });
  });

  test("a long file comes a part at a time, and a task without a copy shows the edits it reported", async () => {
    const long = Array.from({ length: 4500 }, (_, i) => `row ${i}`).join("\n");
    const call = asker(new Remote(fakeHub([made({ changes: [
      { path: "C:\\code\\shop\\src\\Cart.ts", oldText: "a", newText: "b" },
      { path: "C:\\code\\shop-secrets\\deep\\keys.ts", oldText: null, newText: long },
    ] })])));
    const list = await call("GET", "/api/tasks/t1/changes");
    // A folder that merely begins with the same letters is another folder: only its last two parts are shown.
    expect(list).toMatchObject({ source: "edits", files: [{ path: "src/Cart.ts", added: 1, removed: 1 }, { path: "deep/keys.ts", change: "added", added: 4500 }] });
    const first = await call("GET", "/api/tasks/t1/changes?file=1");
    expect([first.lines.length, first.total]).toEqual([2000, 4500]);
    const rest = await call("GET", "/api/tasks/t1/changes?file=1&from=4000");
    expect([rest.lines.length, rest.lines[0][1]]).toEqual([500, "row 4000"]);
    await expect(call("GET", "/api/tasks/t1/changes?file=1&from=x")).rejects.toThrow(/whole number/);
  });

  test("an applied task's changes come from its report, and nothing is said when there are none", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "switchyard-seeing-")), "changes.diff");
    writeFileSync(path, "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n");
    const asked: string[] = [];
    const reports = { file: (id: string, name: string) => { asked.push(name); return id === "t1" ? { path, size: 60, type: "text/plain" } : undefined; }, read: () => undefined } as any;
    const call = asker(new Remote(fakeHub([made(), made({ id: "t2" })]), { ...none, reports }));
    expect(await call("GET", "/api/tasks/t1/changes?name=../../x")).toMatchObject({ source: "report", files: [{ path: "x.ts", added: 1, removed: 1 }] });
    expect(await call("GET", "/api/tasks/t2/changes")).toMatchObject({ source: "none", files: [] });
    // Which part of the report is read is never the phone's choice.
    expect(new Set(asked)).toEqual(new Set(["changes.diff"]));
  });
});

describe("a task's conversation on the phone", () => {
  const log = [
    { t: 1, type: "user", text: "Fix it" }, { t: 2, type: "thought", text: "Hm" },
    { t: 3, type: "tool", text: "Run tests", toolId: "call/1", status: "completed", kind: "execute", detail: "API_TOKEN=abcdef123456 bun test", args: "{\"cwd\":\".\"}", result: "Authorization: Bearer abcdefghijklmnop1234\nok", endedAt: 9 },
    { t: 4, type: "text", text: "Done" },
  ] as Task["log"];

  test("the newest part first, what a step did only when asked, and no key leaves the computer", async () => {
    const call = asker(new Remote(fakeHub([made({ log, toolCalls: 1 })])));
    const talk = await call("GET", "/api/tasks/t1/log?last=2");
    expect(talk).toMatchObject({ total: 4, toolCalls: 1, entries: [{ type: "tool", step: "call/1", opens: true, endedAt: 9 }, { type: "text", text: "Done" }] });
    expect(JSON.stringify(talk)).not.toContain("abcdef");
    expect((await call("GET", "/api/tasks/t1/log")).entries).toHaveLength(4);
    const step = await call("GET", `/api/tasks/t1/step?id=${encodeURIComponent("call/1")}`);
    expect(step).toMatchObject({ kind: "execute", status: "completed", command: "API_TOKEN=[redacted] bun test" });
    expect(step.result).toContain("ok");
    expect(JSON.stringify(step)).not.toMatch(/abcdef/);
    await expect(call("GET", "/api/tasks/t1/step?id=nope")).rejects.toThrow(/no longer kept/);
    await expect(call("GET", "/api/tasks/t1/step")).rejects.toThrow(/no longer kept/);
    await expect(call("GET", "/api/tasks/t1/log?last=many")).rejects.toThrow(/whole number/);
    await expect(call("GET", "/api/tasks/gone/log")).rejects.toThrow(/no longer in the list/);
    await expect(call("GET", "/api/tasks/gone/step?id=x")).rejects.toThrow(/no longer in the list/);
  });

  test("a step's key that straddles where it is cut is hidden before the cut", async () => {
    const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    // The token starts just before each cut: cut first, its first characters would be too short to be known for one.
    const at = (max: number) => `${"a ".repeat((max - 10) / 2)}${token} and more`;
    const step = { t: 5, type: "tool", text: at(2000), toolId: "call/2", status: "completed", kind: "execute", detail: at(8000), args: at(8000), result: at(20_000) } as Task["log"][number];
    const call = asker(new Remote(fakeHub([made({ log: [step], toolCalls: 1 })])));
    const shown = await call("GET", `/api/tasks/t1/step?id=${encodeURIComponent("call/2")}`);
    expect(JSON.stringify(shown)).not.toContain("ghp_abc");
    expect(shown.command.length).toBeLessThanOrEqual(8000);
  });
});

describe("the list of tasks on the phone", () => {
  const tasks = [
    ...Array.from({ length: 35 }, (_, i) => made({ id: `d${i}`, title: `Old work ${i}`, createdAt: 100 + i })),
    made({ id: "run", title: "Checkout", prompt: "Change the PAYMENT form", status: "running", agent: "beta", createdAt: 900 }),
    made({ id: "copy", title: "Wait for me", createdAt: 901, worktree: { state: "active", repo: "C:\\code\\api", path: "x", branch: "b", base: "c" } as any }),
    made({ id: "off", title: "Stopped", status: "cancelled", createdAt: 902 }),
  ];
  const call = asker(new Remote(fakeHub(tasks)));
  const ids = async (query: string) => (await call("GET", `/api/tasks?${query}`)).tasks.map((t: any) => t.id);

  test("it can be narrowed and read a page at a time", async () => {
    const all = await call("GET", "/api/tasks");
    expect(all).toMatchObject({ total: 38, more: true, cap: 30, agents: ["alpha", "beta"], projects: ["api", "shop"] });
    expect(all.tasks[0].id).toBe("off");
    expect(await ids("from=30")).toHaveLength(8);
    expect(await ids("state=active")).toEqual(["run"]);
    expect(await ids("state=waiting")).toEqual(["copy"]);
    expect(await ids("state=stopped")).toEqual(["off"]);
    expect(await ids("agent=beta")).toEqual(["run"]);
    expect(await ids("project=api")).toEqual(["copy"]);
    // Words are looked for in the title and in what was asked, in any order.
    expect(await ids("q=payment%20checkout")).toEqual(["run"]);
    expect(await ids("q=nothing-like-it")).toEqual([]);
    await expect(call("GET", "/api/tasks?state=anything")).rejects.toThrow(/not one of the states/);
    await expect(call("GET", "/api/tasks?from=-1")).rejects.toThrow(/whole number/);
  });
});

describe("the computer from the phone", () => {
  test("what it shows holds no address, token or folder", async () => {
    const call = asker(new Remote(hub, { ...none, computer: () => ({ browsers: [{ label: "Alpha", lastAction: "clicked" }], servers: [{ name: "web", url: "http://localhost:5173" }] }) }));
    const seen = await call("GET", "/api/computer");
    expect(seen).toMatchObject({ frozen: null, canFreeze: false, push: true, open: { servers: [{ name: "web" }] } });
    expect(seen.agents.find((a: any) => a.id === "alpha")).toMatchObject({ permissions: "allow", defaults: { model: "big" } });
    const text = JSON.stringify(seen);
    for (const secret of ["sk-never-shown", "secret-topic", "tk_secret", "fake-agent"]) expect(text).not.toContain(secret);
    expect(await call("POST", "/api/computer", { permissions: "allow" })).toBeUndefined();
  });

  test("a phone stops every agent, and lets go only of its own stop", async () => {
    let frozen: { since: number; reason: string } | undefined;
    const call = asker(new Remote(hub, { ...none, frozen: () => frozen, freeze: (on, reason) => void (frozen = on ? { since: 1, reason } : undefined) }));
    for (const on of [undefined, "true", 1, null]) await expect(call("POST", "/api/freeze", { on })).rejects.toThrow(/Say whether/);
    await expect(call("POST", "/api/freeze", { on: false })).rejects.toThrow(/not stopped/);
    expect(await call("POST", "/api/freeze", { on: true, reason: "x".repeat(500) })).toEqual({ frozen: true });
    expect(frozen!.reason).toStartWith("From the phone: x");
    expect(frozen!.reason.length).toBeLessThan(150);
    expect((await call("GET", "/api/state")).frozen).toMatchObject({ byPhone: true });
    expect(await call("POST", "/api/freeze", { on: false })).toEqual({ frozen: false });
    // Stopped at the computer: a phone can neither lift it nor make it its own by stopping again.
    frozen = { since: 1, reason: "stopped from the app" };
    await expect(call("POST", "/api/freeze", { on: false })).rejects.toThrow(/on the computer/);
    await expect(call("POST", "/api/freeze", { on: true })).rejects.toThrow(/already stopped/);
    expect(frozen.reason).toBe("stopped from the app");
    await expect(asker(new Remote(hub, none))("POST", "/api/freeze", { on: true })).rejects.toThrow(/Not available/);
  });

  test("limits and versions are read again, but not without pause", async () => {
    const calls: string[] = [];
    const call = asker(new Remote(hub, { ...none, refreshUsage: async () => calls.push("usage"), checkVersions: async () => calls.push("versions") }));
    for (const path of ["/api/usage/refresh", "/api/toolchain/check"]) {
      expect(await call("POST", path)).toEqual({ ok: true });
      await expect(call("POST", path)).rejects.toThrow(/less than a minute ago/);
      await expect(asker(new Remote(hub, none))("POST", path)).rejects.toThrow(/Not available/);
    }
    expect(calls).toEqual(["usage", "versions"]);
  });

  test("where the tokens went names projects, never their folders", async () => {
    const count = { fresh: 10, cached: 5, turns: 1 };
    const call = asker(new Remote(hub, { ...none, insights: () => ({ scannedAt: 5, days: Array.from({ length: 40 }, (_, i) => ({ date: `d${i}`, claude: count, codex: count })), projects: [{ path: "C:\\private\\shop", name: "shop", claude: count, codex: count, lastActive: "d1" }] }), stats: () => ({ sample: 3, cells: [] }) }));
    const answer = await call("GET", "/api/insights");
    expect(answer.days).toHaveLength(30);
    expect(answer.projects).toEqual([{ name: "shop", claude: count, codex: count, lastActive: "d1" }]);
    expect(answer.delegated.find((sum: any) => sum.agent === "alpha").tasks).toBeGreaterThan(0);
    expect(JSON.stringify(answer)).not.toContain("private");
    expect(await asker(new Remote(hub, none))("GET", "/api/insights")).toMatchObject({ days: [], projects: [] });
  });

  test("everyone working on a project, with more of what they said than the state carries", async () => {
    const claims = [{ id: "c1", shown: "a.ts", until: 5 }];
    const messages = Array.from({ length: 100 }, (_, i) => ({ at: i, fromName: "A", toName: "B", text: `m${i}` }));
    const call = asker(new Remote(hub, { ...none, coord: () => ({ mode: "warn", projects: [{ root: "C:\\code\\shop", name: "shop", peers: [{ id: "p", tool: "claude", title: "Cart", state: "working", activity: "Edit a.ts", files: ["a.ts"], lastAt: 3, claims }], conflicts: [], messages }] }) }));
    const answer = await call("GET", "/api/coord");
    expect(answer).toMatchObject({ mode: "warn", projects: [{ claims: [{ agent: "p", shown: "a.ts" }], peers: [{ state: "working", activity: "Edit a.ts" }] }] });
    expect([answer.projects[0].messages.length, answer.projects[0].messages.at(-1).text]).toEqual([60, "m99"]);
    expect(await asker(new Remote(hub, none))("GET", "/api/coord")).toEqual({ projects: [] });
  });

  test("one earlier conversation, by its id", async () => {
    const session = { id: "claude:s1", provider: "claude", cwd: "C:\\private\\shop", project: "shop", startedAt: 1, lastAt: 2, tokens: 5, delegated: false, prompts: [{ t: 1, text: "hello" }] } as any;
    const call = asker(new Remote(hub, { ...none, session: (id) => (id === session.id ? session : undefined) }));
    const answer = await call("GET", "/api/session?id=claude%3As1");
    expect(answer).toMatchObject({ project: "shop", turns: 1, prompts: [{ text: "hello" }] });
    expect(answer.cwd).toBeUndefined();
    await expect(call("GET", "/api/session?id=other")).rejects.toThrow(/no longer in the history/);
    await expect(call("GET", "/api/session")).rejects.toThrow(/no longer in the history/);
  });
});

describe("deciding from the phone", () => {
  test("a loop is stopped, and a task without one says so", async () => {
    const looping = made({ id: "loop", pipeline: { reviewer: "beta", maxRounds: 2, round: 1, state: "reviewing", reviewId: "r1" } });
    const call = asker(new Remote(fakeHub([looping, made()], { stopPipeline: (id: string) => { if (id !== "loop") throw new Error("Task t1 is not in a loop."); looping.pipeline!.state = "stopped"; return looping; } })));
    expect(await call("POST", "/api/tasks/loop/stop-loop")).toEqual({ state: "stopped" });
    await expect(call("POST", "/api/tasks/t1/stop-loop")).rejects.toThrow(/not in a loop/);
    await expect(call("POST", "/api/tasks/gone/stop-loop")).rejects.toThrow(/no longer in the list/);
    expect(await call("GET", "/api/tasks/loop")).toMatchObject({ reviewId: "r1" });
  });

  test("a pull request needs a branch, and two rivals are shown side by side", async () => {
    let committed = 0;
    const pair = [made({ id: "a", compareId: "g" }), made({ id: "b", compareId: "g", agent: "beta", createdAt: 2000, output: "The other way", worktree: { state: "active", repo: "r", path: "p", files: ["x", "y"], summary: "2 files changed" } as any })];
    const call = asker(new Remote(fakeHub(pair, { commitTask: async () => { committed++; return { committed: { sha: "1", branch: "b", pushed: true } }; } })));
    await expect(call("POST", "/api/tasks/a/commit", { message: "x", push: true, pullRequest: true })).rejects.toThrow(/needs a new branch/);
    await expect(call("POST", "/api/tasks/a/commit", { message: "x", push: true, pullRequest: true, newBranch: "  " })).rejects.toThrow(/needs a new branch/);
    expect(committed).toBe(0);
    await call("POST", "/api/tasks/a/commit", { message: "x", push: true, pullRequest: true, newBranch: "switchyard/x" });
    expect(committed).toBe(1);
    expect((await call("GET", "/api/tasks/a")).rivals).toMatchObject([{ id: "a", decide: false }, { id: "b", files: 2, decide: true, output: "The other way" }]);
  });
});

test("a phone that is not paired gets none of it", async () => {
  // On this computer alone: what stands in for the Tailscale address is the loopback one.
  process.env.SWITCHYARD_TAILNET_ADDRESS = "127.0.0.1";
  const port = 47985;
  const pressed: string[] = [];
  const phone = new Remote(hub, { ...none, frozen: () => undefined, freeze: () => void pressed.push("freeze"), refreshUsage: async () => pressed.push("usage"), checkVersions: async () => pressed.push("versions") });
  try {
    phone.apply({ ...config, remote: { ...config.remote, enabled: true, port } });
    expect(phone.status.url).toBe(`http://127.0.0.1:${port}`);
    const base = phone.status.url!;
    for (const path of ["/api/tasks", "/api/tasks/t1/changes", "/api/tasks/t1/changes?file=0", "/api/tasks/t1/log", "/api/tasks/t1/step?id=x", "/api/computer", "/api/coord", "/api/insights", "/api/session?id=x"]) {
      for (const cookie of ["", "sy=made-up"]) expect((await fetch(base + path, { headers: { cookie } })).status).toBe(401);
    }
    for (const path of ["/api/freeze", "/api/usage/refresh", "/api/toolchain/check", "/api/tasks/t1/stop-loop"]) expect((await fetch(base + path, { method: "POST", body: JSON.stringify({ on: true }) })).status).toBe(401);
    expect(pressed).toEqual([]);
    // The same with a paired one: answered, and a page of another site is still turned away.
    const { token } = phone.redeem(phone.pair().code) as { token: string };
    const paired = await fetch(`${base}/api/pair`, { method: "POST", body: JSON.stringify({ code: phone.pair().code }) });
    const cookie = paired.headers.get("set-cookie")!.split(";")[0]!;
    const { key } = (await paired.json()) as { key: string };
    expect(token).toBeTruthy();
    expect((await fetch(`${base}/api/tasks`, { headers: { cookie, "x-switchyard-key": key } })).status).toBe(200);
    expect((await fetch(`${base}/api/tasks/gone/changes`, { headers: { cookie, "x-switchyard-key": key } })).status).toBe(400);
    expect((await fetch(`${base}/api/freeze`, { method: "POST", headers: { cookie, "x-switchyard-key": key, origin: "http://elsewhere.example" }, body: JSON.stringify({ on: true }) })).status).toBe(403);
    expect(pressed).toEqual([]);
  } finally {
    phone.unpair();
    phone.stop();
    delete process.env.SWITCHYARD_TAILNET_ADDRESS;
  }
});

describe("a phone takes freedom back, it never grants it", () => {
  test("Allow is the narrowest answer offered, even when a wider one is listed first", async () => {
    // How a plan's approval looks: "allow, and stop asking" comes before "allow once".
    const options = [{ optionId: "auto", name: "Yes, and use auto mode", kind: "allow_always" }, { optionId: "once", name: "Yes", kind: "allow_once" }, { optionId: "no", name: "No", kind: "reject_once" }];
    const answered: (string | null)[] = [];
    const task = made({ status: "needs_approval", pendingPermission: { id: "p1", title: "Exit plan", options } as any });
    const call = asker(new Remote(fakeHub([task], { resolvePermission: (_id: string, answer: string | null) => void answered.push(answer) })));
    await call("POST", "/api/tasks/t1/permission", { allow: true, ask: "p1" });
    await call("POST", "/api/tasks/t1/permission", { allow: false, ask: "p1" });
    expect(answered).toEqual(["once", "no"]);
  });

  test("Allow never falls back to a standing answer: without an \"allow once\" it is for the computer", async () => {
    const options = [{ optionId: "always", name: "Yes, always", kind: "allow_always" }, { optionId: "never", name: "No, never", kind: "reject_always" }];
    const answered: (string | null)[] = [];
    const task = made({ status: "needs_approval", pendingPermission: { id: "p1", title: "Use the network", options } as any });
    const call = asker(new Remote(fakeHub([task], { resolvePermission: (_id: string, answer: string | null) => void answered.push(answer) })));
    await expect(call("POST", "/api/tasks/t1/permission", { allow: true, ask: "p1" })).rejects.toThrow(/can only be allowed at the computer/);
    // Nothing offered at all is not an Allow either.
    task.pendingPermission = { id: "p1", title: "Use the network", options: [] } as any;
    await expect(call("POST", "/api/tasks/t1/permission", { allow: true, ask: "p1" })).rejects.toThrow(/can only be allowed at the computer/);
    // Nor is a plain Deny ever the standing "no" (0.23 review): that too is answered at the computer.
    task.pendingPermission = { id: "p1", title: "Use the network", options } as any;
    await expect(call("POST", "/api/tasks/t1/permission", { allow: false, ask: "p1" })).rejects.toThrow(/can only be denied at the computer/);
    expect(answered).toEqual([]);
  });

  test("run again from the phone, a task asks unless the computer lets that agent act by itself", async () => {
    const reruns: { agent?: string; ask?: boolean }[] = [];
    const phone = new Remote(fakeHub([made({ id: "t1", agent: "alpha", permissions: "allow" } as any)], { rerun: (_id: string, over: { agent?: string; ask?: boolean }) => (reruns.push(over), { id: "t9" }) }));
    phone.configure({ ...config, agents: { ...config.agents, beta: agent({ label: "Beta", permissions: "ask" }) } });
    const call = asker(phone);
    await call("POST", "/api/tasks/t1/rerun", {});
    await call("POST", "/api/tasks/t1/rerun", { agent: "beta" });
    expect(reruns.map((over) => over.ask)).toEqual([false, true]);
  });

  test("a standing answer is given at the computer, not from the phone", async () => {
    const options = [{ optionId: "auto", name: "Yes, and use auto mode", kind: "allow_always" }, { optionId: "once", name: "Yes", kind: "allow_once" }];
    const answered: (string | null)[] = [];
    const task = made({ status: "needs_approval", agent: "beta", pendingPermission: { id: "p1", title: "Exit plan", options } as any });
    const phone = new Remote(fakeHub([task], { resolvePermission: (_id: string, answer: string | null) => void answered.push(answer) }));
    phone.configure({ ...config, agents: { ...config.agents, beta: agent({ label: "Beta", permissions: "ask" }) } });
    const call = asker(phone);
    await expect(call("POST", "/api/tasks/t1/permission", { ask: "p1", option: "auto", allow: true })).rejects.toThrow(/allowed once/);
    await call("POST", "/api/tasks/t1/permission", { ask: "p1", option: "once", allow: true });
    expect(answered).toEqual(["once"]);
  });

  test("asking is switched off only for an agent the computer lets act by itself", async () => {
    const switched: string[] = [];
    const tasks = [made({ id: "t1", agent: "alpha" }), made({ id: "t2", agent: "beta" })];
    const phone = new Remote(fakeHub(tasks, { setPermissions: (id: string, mode: string) => void switched.push(`${id}:${mode}`) }));
    phone.configure({ ...config, agents: { ...config.agents, beta: agent({ label: "Beta", permissions: "ask" }) } });
    const call = asker(phone);
    await expect(call("POST", "/api/tasks/t2/permissions", { mode: "allow" })).rejects.toThrow(/only be made to ask more/);
    await call("POST", "/api/tasks/t2/permissions", { mode: "ask" });
    await call("POST", "/api/tasks/t1/permissions", { mode: "allow" });
    expect(switched).toEqual(["t2:ask", "t1:allow"]);
  });
});
