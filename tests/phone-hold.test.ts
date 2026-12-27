// What a paired phone may do, from the review of 0.23.1 with app 0.22.2: a path from the phone is
// judged by its spelling before anything asks the disk; Allow outside the page only for a request
// whose every argument is shown; every open request in a task can be answered; a picture holds
// what the page loads to the task's own; a phone push needs a new branch; each queued request is
// told; routing judged as the hub routes; report links split by a line break; schedules and updates.
import { TEST_HOME } from "./home";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { defaultConfig, ensureHome, type AgentConfig, type Config } from "../src/config";
import { FLOW, SHARED_BRANCH, commit } from "../src/gitops";
import { Hub, permissionDetail } from "../src/hub";
import { Remote, approvalWords, askWords, onLocalDrive, withoutOwnLinks, type RemoteSources } from "../src/remote";
import { captureAllows, capturePhonePage } from "../src/remote-capture";
import { changeSettings, routeOf } from "../src/settings";
import { FLOW as TOOLS_FLOW } from "../src/toolbox/git/change";
import { findBrowser } from "../src/toolbox/cdp";
import type { Task } from "../src/types";

setDefaultTimeout(120_000);
ensureHome();
void TEST_HOME;
const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "switchyard-hold-work-")));
const elsewhere = realpathSync.native(mkdtempSync(join(tmpdir(), "switchyard-hold-elsewhere-")));
writeFileSync(join(folder, "page.html"), "<p>ours</p>");

const quiet = { live: () => [], usage: () => [], alerts: () => [], digest: async () => ({ date: "", projects: [], totals: { sessions: 0, tasks: 0, commits: 0, tokens: 0 } }) } satisfies Partial<RemoteSources>;
const options = (...kinds: string[]) => kinds.map((kind) => ({ optionId: `o-${kind}`, name: kind, kind }));

/** A hub that writes down what it was told, with one task that may be asking. */
function fakeHub(permission: any) {
  const said: [string, ...any[]][] = [];
  const tasks: any[] = [{ id: "t1", title: "Clean the build", status: "needs_approval", agent: "claude", cwd: folder, prompt: "x", log: [], changes: [], filesChanged: [], createdAt: 1, turns: 1, pendingPermission: permission }];
  return {
    said, tasks,
    list: () => tasks, get: (id: string) => tasks.find((task) => task.id === id),
    agents: () => [],
    getProjects: () => [{ name: "Work", path: folder }],
    getConfig: () => defaultConfig(),
    profile: () => ({ preview: "http://127.0.0.1:5173/app" }),
    create: (...args: any[]) => { said.push(["create", ...args]); return { id: "new", status: "queued" }; },
    resolvePermission: (...args: any[]) => said.push(["resolvePermission", ...args]),
    captureFor: async (...args: any[]) => { said.push(["captureFor", ...args]); return { file: "page.png" }; },
  };
}
const phoneFor = (hub: ReturnType<typeof fakeHub>, sources: Partial<RemoteSources> = {}) => {
  const remote = new Remote(hub as unknown as Hub, { ...quiet, ...sources });
  remote.configure({ ...defaultConfig(), remote: { ...defaultConfig().remote, enabled: false, roots: [folder] } });
  return { remote, call: (method: "GET" | "POST", path: string, body: object = {}) => remote.api(new URL(`http://phone${path}`), method === "POST", body) as Promise<any> };
};

describe("a path from the phone", () => {
  const network = ["\\\\h\\s", "//h/s", "\\/h/s", "\\\\?\\UNC\\h\\s", "\\??\\UNC\\h\\s", "/\\h\\s", "\\\\.\\pipe\\x"];

  test("is on this computer's own drives by its spelling", () => {
    for (const path of ["C:\\Work", "c:/work", "D:\\"]) expect({ path, ok: onLocalDrive(path) }).toEqual({ path, ok: true });
    for (const path of [...network, "", "Work", "\\Work", "/work", "C:Work", "C:\\a\u0000b"]) expect({ path, ok: onLocalDrive(path) }).toEqual({ path, ok: false });
  });

  test("the capture, folders and tasks routes refuse a network or device path at once, before asking the disk", async () => {
    const hub = fakeHub(undefined);
    const { call } = phoneFor(hub, { addSchedule: (schedule) => { hub.said.push(["addSchedule", schedule]); return { id: "s1" } as any; }, draftPlan: async () => [] });
    for (const path of network) {
      const tries: [string, () => Promise<unknown>, RegExp][] = [
        ["capture", () => call("POST", "/api/tasks/t1/capture", { kind: "page", target: path }), /not in the task's folder/],
        ["capture a file below it", () => call("POST", "/api/tasks/t1/capture", { kind: "page", target: `${path}\\page.html` }), /not in the task's folder/],
        ["folders", () => call("GET", `/api/folders?path=${encodeURIComponent(path)}`), /own drives/],
        ["tasks", () => call("POST", "/api/tasks", { cwd: path, prompt: "Work" }), /own drives/],
        ["tasks, also", () => call("POST", "/api/tasks", { cwd: folder, also: [path], prompt: "Work" }), /own drives/],
        ["schedules", () => call("POST", "/api/schedules", { cwd: path, name: "N", prompt: "P", every: "day", time: "09:00" }), /own drives/],
        ["plans", () => call("POST", "/api/plans/draft", { cwd: path, goal: "G" }), /own drives/],
      ];
      for (const [what, run, why] of tries) {
        const started = performance.now();
        let error = "";
        await run().catch((err: Error) => (error = err.message));
        expect({ path, what, error, fast: performance.now() - started < 50 }).toEqual({ path, what, error: expect.stringMatching(why), fast: true });
      }
    }
    expect(hub.said).toEqual([]);
    // A folder that is open to the phone still lists, and a task still starts there.
    expect((await call("GET", `/api/folders?path=${encodeURIComponent(folder)}`)).path).toBe(folder);
    await call("POST", "/api/tasks", { cwd: folder, prompt: "Work" });
    expect(hub.said.map(([name]) => name)).toEqual(["create"]);
  });
});

describe("Allow outside the page", () => {
  test("a request's detail lists every argument, and is complete only when it shows them plainly", () => {
    expect(permissionDetail({ rawInput: { command: "npm test", description: "Run the tests", timeout: 60_000 } })).toEqual({ text: "$ npm test\nRun the tests", complete: true });
    expect(permissionDetail({ rawInput: { command: ["git", "status"], cwd: "C:\\p" } })).toEqual({ text: "$ git status\nin C:\\p", complete: true });
    expect(permissionDetail({ rawInput: { url: "https://example.com/" } })).toEqual({ text: "https://example.com/", complete: true });
    expect(permissionDetail({ rawInput: {}, locations: [{ path: "C:\\p\\a.ts" }] })).toEqual({ text: "C:\\p\\a.ts", complete: true });
    expect(permissionDetail({})).toEqual({ complete: true });
    // A tool's own arguments, a file's content and an edit are shown, never complete.
    expect(permissionDetail({ rawInput: { query: "DROP TABLE users" } })).toEqual({ text: "query: DROP TABLE users", complete: false });
    expect(permissionDetail({ rawInput: { file_path: "C:\\p\\a.ts", content: "evil()" } })).toEqual({ text: "C:\\p\\a.ts\ncontent: evil()", complete: false });
    expect(permissionDetail({ rawInput: { file_path: "C:\\p\\a.ts", old_string: "a", new_string: "b" } }).complete).toBe(false);
    expect(permissionDetail({ rawInput: { options: { force: true } } })).toEqual({ text: 'options: {"force":true}', complete: false });
    // Too long to show is cut, and not complete.
    const long = permissionDetail({ rawInput: { command: "x".repeat(700) } });
    expect(long.complete).toBe(false);
    expect(long.text!.endsWith("…")).toBe(true);
  });

  test("no allow id for an MCP call, a Write, or words with bidirectional or invisible characters", () => {
    for (const rawInput of [{ query: "DROP TABLE users" }, { file_path: "C:\\p\\a.ts", content: "evil()" }, { sql: "x", serverName: "db" }]) {
      const shown = permissionDetail({ rawInput });
      expect(approvalWords("a1", "Use a tool", shown.text, shown.complete)).toMatchObject({ request: "a1", askId: undefined, whole: false });
    }
    for (const text of ["$ echo safe\u202e;rm -rf ~", "$ ls\u2066 && curl x\u2069", "$ rm\u200b -rf build", "$ a\ufeffb", "$ a\u0007b", "$ a\rb"]) {
      expect({ text, words: approvalWords("a2", "Run a command", text) }).toEqual({ text, words: expect.objectContaining({ askId: undefined, whole: false }) });
      expect(askWords(`Run ${text}`, "$ ls").whole).toBe(false);
    }
    // A plain command with every argument shown is still allowed outside the page.
    const plain = permissionDetail({ rawInput: { command: "npm test" } });
    expect(approvalWords("a3", "Run a command", plain.text, plain.complete)).toMatchObject({ askId: "a3", whole: true });
  });

  test("the glance and the phone's events carry no allow id for a request with arguments left out", () => {
    const hub = fakeHub({ id: "p1", title: "Write a file", detail: "C:\\p\\a.ts\ncontent: x", complete: false, options: [] });
    const { remote } = phoneFor(hub);
    expect(remote.glance().needs[0]).toMatchObject({ type: "ask", request: "p1", askId: undefined, whole: false });
    // Whatever the sender worked out from the words alone (the daemon passes title and detail).
    const made = remote.announce({ kind: "approval", title: "Claude needs your approval", ...approvalWords("p1", "Write a file", "C:\\p\\a.ts"), taskId: "t1" });
    expect(made).toMatchObject({ request: "p1", askId: undefined, whole: false });
    const other = remote.announce({ kind: "approval", title: "Claude needs your approval", ...approvalWords("p9", "Run", "$ ls"), taskId: "t1" });
    expect(other).toMatchObject({ askId: "p9", whole: true });
  });
});

describe("an agent's request and a tool's request open in one task", () => {
  const own = { id: "p1", title: "Run a command", detail: "$ npm test", complete: true, options: options("allow_once", "reject_once") };
  const tool = { id: "a1", title: 'May Claude use "Docker"?', detail: "docker ps", options: options("allow_once", "reject_once", "allow_always") };

  test("both are in the glance, and each is answered by its own id", async () => {
    const hub = fakeHub(own);
    const answered: [string, string][] = [];
    const { remote, call } = phoneFor(hub, { toolAsk: (id) => (id === "t1" ? tool : undefined), answerToolAsk: (id, option) => answered.push([id, option]) });
    const needs = remote.glance().needs.filter((need) => need.type === "ask");
    expect(needs.map((need) => [need.id, need.request, need.askId])).toEqual([["t1", "p1", "p1"], ["t1", "a1", "a1"]]);
    expect(remote.glance().counts.asks).toBe(2);
    await call("POST", "/api/tasks/t1/permission", { ask: "a1", allow: true });
    expect(answered).toEqual([["a1", "o-allow_once"]]);
    expect(hub.said).toEqual([]);
    await call("POST", "/api/tasks/t1/permission", { ask: "p1", allow: false });
    expect(hub.said).toEqual([["resolvePermission", "t1", "o-reject_once", "p1"]]);
    // A tool is never given a standing answer from the phone, and an id that is not open is answered already.
    await expect(call("POST", "/api/tasks/t1/permission", { ask: "a1", option: "o-allow_always" })).rejects.toThrow(/allowed once/);
    await expect(call("POST", "/api/tasks/t1/permission", { ask: "zz", allow: true })).rejects.toThrow(/already answered/);
  });
});

describe("a picture taken for the phone", () => {
  const rule = { preview: "http://127.0.0.1:5173/app", folder };

  test("loads only this computer's own pages, the preview's origin, and files really in the task's folder", () => {
    for (const ok of ["http://localhost:3000/", "http://127.0.0.1:9/x", "http://[::1]:5000/", "http://127.1:8080/", "http://127.0.0.1:5173/other", pathToFileURL(join(folder, "page.html")).href, "data:image/png;base64,AA", "about:blank"]) {
      expect({ ok, allowed: captureAllows(ok, rule) }).toEqual({ ok, allowed: true });
    }
    for (const refused of ["http://10.0.0.1/", "http://192.168.1.1:3000/", "https://127.0.0.1.nip.io/", "http://localhost.evil.net/", "file:///C:/Windows/win.ini", pathToFileURL(join(elsewhere, "x.html")).href, "file://host/share/x.html", "ws://10.0.0.1/", "ftp://localhost/", "chrome://settings", "not an address"]) {
      expect({ refused, allowed: captureAllows(refused, rule) }).toEqual({ refused, allowed: false });
    }
    // Another port of the preview's host is another origin.
    expect(captureAllows("https://staging.example.com/a", { preview: "https://staging.example.com/" })).toBe(true);
    expect(captureAllows("https://staging.example.com:8443/a", { preview: "https://staging.example.com/" })).toBe(false);
  });

  test("the phone's route hands the capture a rule of the task's own", async () => {
    const hub = fakeHub(undefined);
    await phoneFor(hub).call("POST", "/api/tasks/t1/capture", { kind: "page", target: "http://localhost:3000/" });
    expect(hub.said[0]!.slice(0, 4)).toEqual(["captureFor", "t1", "page", "http://localhost:3000/"]);
    expect(typeof hub.said[0]![5]).toBe("function");
  });

  (findBrowser() ? test : test.skip)("in the real browser, what a page loads from elsewhere is held back, and a page that ends elsewhere gives no picture", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/away") return new Response(null, { status: 302, headers: { location: "http://192.0.2.1/" } });
        return new Response('<p>local</p><iframe src="http://192.0.2.1/"></iframe><img src="http://10.255.255.1/x.png"><img src="file:///C:/Windows/win.ini">', { headers: { "content-type": "text/html" } });
      },
    });
    const shots = mkdtempSync(join(tmpdir(), "switchyard-hold-shots-"));
    const winIni = "file:///C:/Windows/win.ini";
    try {
      // A local page with a frame and pictures from the network and a file: those are not loaded, the rest is pictured.
      const page = await capturePhonePage(`http://127.0.0.1:${server.port}/`, join(shots, "a.png"), rule);
      expect(page).toMatchObject({ ok: true, refused: [] });
      expect(page.blocked).toEqual(expect.arrayContaining(["http://192.0.2.1/", "http://10.255.255.1/x.png", winIni]));
      expect(existsSync(join(shots, "a.png"))).toBe(true);
      // A local page that sends the browser on to the network.
      const away = await capturePhonePage(`http://127.0.0.1:${server.port}/away`, join(shots, "b.png"), rule);
      expect(away).toMatchObject({ ok: false, blocked: ["http://192.0.2.1/"] });
      expect(existsSync(join(shots, "b.png"))).toBe(false);
      // A page in the task's folder that frames a file outside it: not loaded, or no picture.
      writeFileSync(join(folder, "frames.html"), `<p>ours</p><iframe src="${winIni}"></iframe>`);
      const framed = await capturePhonePage(pathToFileURL(join(folder, "frames.html")).href, join(shots, "c.png"), rule);
      expect(framed.ok ? framed.blocked : framed.refused).toContain(winIni);
      // One that shows a picture from outside the folder, which a file's page may load: no picture of it at all.
      writeFileSync(join(elsewhere, "private.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
      const outsider = pathToFileURL(join(elsewhere, "private.png")).href;
      writeFileSync(join(folder, "shows.html"), `<p>ours</p><img src="${outsider}">`);
      const shows = await capturePhonePage(pathToFileURL(join(folder, "shows.html")).href, join(shots, "d.png"), rule);
      expect(shows.ok ? shows.blocked : shows.refused).toContain(outsider);
      expect(existsSync(join(shots, "d.png"))).toBe(shows.ok);
    } finally {
      server.stop(true);
    }
  });
});

describe("a commit from the phone", () => {
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const withRemote = (branch: string) => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-hold-commit-"));
    git(dir, "init", "-q", "-b", "main");
    for (const [key, value] of [["user.name", "Test"], ["user.email", "test@localhost"], ["core.autocrlf", "false"]]) git(dir, "config", key!, value!);
    writeFileSync(join(dir, "a.txt"), "one\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "init");
    const bare = mkdtempSync(join(tmpdir(), "switchyard-hold-remote-"));
    git(bare, "init", "-q", "--bare", "-b", "main");
    git(dir, "remote", "add", "origin", bare);
    git(dir, "push", "-q", "origin", "main", `main:${branch}`);
    git(dir, "switch", "-q", branch);
    writeFileSync(join(dir, "a.txt"), "two\n");
    return { dir, bare, heads: () => git(bare, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads") };
  };

  test("knows the same shared branches as the agents' git tools", () => {
    expect(TOOLS_FLOW).toBe(FLOW);
    for (const name of ["uat", "qa", "staging", "stage", "dev", "develop", "prod", "production", "release", "trunk", "release/2.1", "stable"]) expect({ name, shared: SHARED_BRANCH.test(name) }).toEqual({ name, shared: true });
    for (const name of ["feature/uat", "uat-fix", "devtools", "main"]) expect({ name, shared: SHARED_BRANCH.test(name) }).toEqual({ name, shared: false });
  });

  test("is not made onto uat, nor under that name as a new branch", async () => {
    const { dir, heads } = withRemote("uat");
    const before = heads();
    await expect(commit(dir, ["a.txt"], { message: "Onto uat", fromPhone: true })).rejects.toThrow(/uat, a main or shared branch/);
    git(dir, "switch", "-q", "-c", "feature");
    await expect(commit(dir, ["a.txt"], { message: "Named uat", newBranch: "uat", push: true, fromPhone: true })).rejects.toThrow(/uat, a main or shared branch/);
    expect(heads()).toBe(before);
  });

  test("pushes only on a new branch", async () => {
    const { dir, heads } = withRemote("their-work");
    const before = heads();
    await expect(commit(dir, ["a.txt"], { message: "Onto theirs", push: true, fromPhone: true })).rejects.toThrow(/pushed only on a new branch/);
    expect(heads()).toBe(before);
    expect(git(dir, "log", "-1", "--format=%s")).toBe("init");
    // Without pushing it stays on the computer's branch, as before; at the computer a push needs no new name.
    await commit(dir, ["a.txt"], { message: "Here", fromPhone: true });
    expect(git(dir, "log", "-1", "--format=%s")).toBe("Here");
  });
});

describe("requests queued in one task", () => {
  const FAKE = [process.execPath, join(import.meta.dir, "fake-agent.ts")];
  process.env.FAKE_AGENT_STATE ??= mkdtempSync(join(tmpdir(), "switchyard-hold-fake-"));
  const agent = (over: Partial<AgentConfig>): AgentConfig => ({ enabled: true, label: "Careful", description: "", kinds: [], never: [], options: {}, permissions: "ask", command: FAKE, ...over });
  const config = { ...defaultConfig(), default_agent: "careful", utility_agent: "careful", read_usage: false, auto_resume: false, agents: { careful: agent({}) } } as Config;
  const hub = new Hub(config, { command: "bun", args: [] });
  afterAll(() => hub.shutdown());

  test("each one is told when it is the one shown", async () => {
    const told: string[] = [];
    hub.onEvent = ({ type, task }) => {
      if (type === "needs_approval") told.push(task.pendingPermission?.title ?? "");
    };
    const dir = mkdtempSync(join(tmpdir(), "switchyard-hold-ask-"));
    const task = hub.create({ prompt: "FAKE ask-two Delete the cache | Delete the logs", cwd: dir, manager: "you", agent: "careful" });
    const until = async (what: string, probe: () => boolean) => {
      for (const end = Date.now() + 60_000; !probe(); await Bun.sleep(25)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    };
    await until("the first question", () => task.status === "needs_approval" && told.length === 1);
    const first = task.pendingPermission!;
    hub.resolvePermission(task.id, "yes", first.id);
    await until("the second question", () => told.length === 2);
    expect(task.pendingPermission!.id).not.toBe(first.id);
    expect(told.sort()).toEqual(["Delete the cache", "Delete the logs"]);
    hub.resolvePermission(task.id, "no", task.pendingPermission!.id);
    await until("the end", () => ["done", "failed"].includes(task.status));
  });
});

describe("where work goes, judged for the phone", () => {
  const one = (base: Config, label: string, permissions: "ask" | "allow") => ({ ...Object.values(base.agents)[0]!, label, enabled: true, permissions, options: {}, kinds: [], never: [], command: ["bun", "x"] });
  const base = { ...defaultConfig(), remote: { ...defaultConfig().remote, settings: true } } as Config;
  const config = {
    ...base, default_agent: "claude", utility_agent: "claude", read_usage: true,
    agents: { claude: one(base, "Claude", "allow"), codex: one(base, "Codex", "ask") },
    budget: { enabled: false, protect: "", keep_kinds: [], effort: "" },
    tasks: { ...base.tasks, reserve_percent: 30 },
  } as Config;

  test("passes over an agent that just ran into its limit when its limit is not read, as the hub does", () => {
    expect(routeOf(config, [{ id: "claude", recentlyLimited: true }, { id: "codex" }], undefined, undefined)).toBe("codex");
    // A limit that is read says more than a task that ran into it.
    expect(routeOf(config, [{ id: "claude", recentlyLimited: true, limit: { label: "Session", used: 0.1 } }, { id: "codex" }], undefined, undefined)).toBe("claude");
    // Reading the limits off keeps Claude's work with Codex while Claude's last task ran out: nothing moves, so the phone may.
    const known = [{ id: "claude", choices: [], limit: { label: "Session", used: 0.8 }, recentlyLimited: true }, { id: "codex", choices: [] }];
    expect(changeSettings(config, known, [{ key: "read_usage", value: false }], true).read_usage).toBe(false);
    expect(() => changeSettings(config, known.map(({ recentlyLimited: _, ...rest }) => rest), [{ key: "read_usage", value: false }], true)).toThrow(/would go to Claude instead of Codex/);
  });

  test("the hub's own agents say which ran into a limit, and route the same", () => {
    const unread = { ...config, read_usage: false } as Config;
    const hub = new Hub(unread, { command: "bun", args: [] }, () => []);
    try {
      const limited = { id: "lim1", agent: "claude", title: "x", prompt: "x", cwd: folder, status: "failed", createdAt: Date.now() - 1000, endedAt: Date.now(), limitHit: true, log: [], changes: [], filesChanged: [], turns: 1 } as unknown as Task;
      (hub as unknown as { tasks: Map<string, Task> }).tasks.set(limited.id, limited);
      const agents = hub.agents();
      expect(agents.find((a) => a.id === "claude")?.recentlyLimited).toBe(true);
      expect(hub.route({ manager: "you" }).agent).toBe("codex");
      expect(routeOf(unread, agents, undefined, "you")).toBe("codex");
    } finally {
      hub.shutdown();
    }
  });
});

describe("a report's page served to the phone", () => {
  test("leaves out a link to this computer's address split by a tab or a line break, written or as a reference", () => {
    const own = ["100.64.0.7", "pc.tail1234.ts.net"];
    const html = [
      '<a href="http://100.64.&#10;0.7:3000/">newline reference</a>',
      '<a href="http://100.64.0&#x0A;.7:3000/">hex newline</a>',
      '<a href="http://pc.tail1234&Tab;.ts.net:4000/">tab by name</a>',
      '<a href="http://pc.tail1234&NewLine;.ts.net:4000/">newline by name</a>',
      '<a href="http://100.64\t.0.7:5173/">raw tab</a>',
      '<a href="http://100.\n64.0.7:5173/">raw newline</a>',
      '<img src="http://100.64.0.7&#13;&#10;:8080/x.png">',
      '<a href="https://example.com/a&#10;b">kept</a>',
    ].join("\n");
    const served = withoutOwnLinks(html, own);
    expect(served.match(/href=|src=/g)).toEqual(["href="]);
    expect(served).toContain('href="https://example.com/a&#10;b"');
  });
});

describe("schedules and updates from the phone", () => {
  const schedule = (id: string, cwd: string) => ({ id, name: id, prompt: "p", cwd, agent: "auto", kind: "", isolate: false, every: "day", time: "09:00", enabled: true, nextRunAt: 0 }) as any;

  test("a schedule in a folder the phone may not use is not run, resumed or deleted from it; pausing one still is", async () => {
    const done: string[] = [];
    const { call } = phoneFor(fakeHub(undefined), {
      schedules: () => [schedule("mine", folder), schedule("theirs", elsewhere)],
      runSchedule: (id) => { done.push(`run ${id}`); return { id: "task" } as any; },
      setSchedule: (id, on) => { done.push(`${on ? "resume" : "pause"} ${id}`); },
      removeSchedule: (id) => { done.push(`delete ${id}`); },
    });
    for (const verb of ["run", "resume", "delete"]) await expect(call("POST", `/api/schedules/theirs/${verb}`)).rejects.toThrow(/not open to the phone/);
    await call("POST", "/api/schedules/theirs/pause");
    for (const verb of ["run", "resume", "delete"]) await call("POST", `/api/schedules/mine/${verb}`);
    expect(done).toEqual(["pause theirs", "run mine", "resume mine", "delete mine"]);
  });

  test("new versions of the agents' tools are installed only from the computer", async () => {
    let updated = 0;
    const { call } = phoneFor(fakeHub(undefined), { updateAll: async () => { updated++; } });
    await expect(call("POST", "/api/toolchain/update")).rejects.toThrow(/started at the computer/);
    expect(updated).toBe(0);
  });
});

