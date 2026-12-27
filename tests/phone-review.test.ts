// What a paired phone may do, from the review of 0.23: an approval names what will run, and only
// one shown whole may be allowed outside the page; Deny from the phone is never "deny always";
// schedules made there name agents and kinds set up here; a picture from the phone is of this
// computer's own pages or the task's own files; and a report's page carries no link to another
// port of this computer's address, where the phone's cookie would go too.
import { TEST_HOME } from "./home";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, ensureHome, type Config } from "../src/config";
import type { Hub } from "../src/hub";
import { phoneWords } from "../src/notify-rules";
import { Remote, approvalWords, askWords, phoneCaptureRefused, withoutOwnLinks, type RemoteSources } from "../src/remote";

ensureHome();
void TEST_HOME;
const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "switchyard-review-work-")));
const outside = realpathSync.native(mkdtempSync(join(tmpdir(), "switchyard-review-outside-")));
writeFileSync(join(folder, "page.html"), "<p>ours</p>");
writeFileSync(join(outside, "secret.html"), "<p>not ours</p>");
// A junction inside the task's folder that leads out of it.
symlinkSync(outside, join(folder, "linked"), "junction");
mkdirSync(join(folder, "sub"), { recursive: true });

const quiet = { live: () => [], usage: () => [], alerts: () => [], digest: async () => ({ date: "", projects: [], totals: { sessions: 0, tasks: 0, commits: 0, tokens: 0 } }) } satisfies Partial<RemoteSources>;

/** A hub that writes down what it was told, with one task asking. */
function fakeHub(permission: any, config: Config = defaultConfig()) {
  const said: [string, ...any[]][] = [];
  const tasks: any[] = [{ id: "t1", title: "Clean the build", status: "needs_approval", agent: "claude", cwd: folder, prompt: "x", log: [], changes: [], filesChanged: [], createdAt: 1, turns: 1, pendingPermission: permission }];
  return {
    said, tasks,
    list: () => tasks, get: (id: string) => tasks.find((task) => task.id === id),
    agents: () => [{ id: "alpha", label: "Alpha", enabled: true, available: true, kinds: ["backend"], choices: [], defaults: {}, permissions: "allow" }],
    getProjects: () => [{ name: "Work", path: folder }],
    getConfig: () => config,
    profile: () => ({ preview: "http://127.0.0.1:5173/app" }),
    resolvePermission: (...args: any[]) => said.push(["resolvePermission", ...args]),
    captureFor: async (...args: any[]) => { said.push(["captureFor", ...args]); return { file: "page.png" }; },
  };
}
const phoneFor = (hub: ReturnType<typeof fakeHub>, sources: Partial<RemoteSources> = {}) => {
  const remote = new Remote(hub as unknown as Hub, { ...quiet, ...sources });
  remote.configure({ ...defaultConfig(), remote: { ...defaultConfig().remote, enabled: false } });
  return { remote, call: (method: "GET" | "POST", path: string, body: object = {}) => remote.api(new URL(`http://phone${path}`), method === "POST", body) as Promise<any> };
};
const options = (...kinds: string[]) => kinds.map((kind) => ({ optionId: `o-${kind}`, name: kind, kind }));

describe("an approval outside the page", () => {
  test("names what will run, and carries the id to allow it with only when that is shown whole", () => {
    expect(askWords("Run a command", "$ npm test")).toEqual({ title: "Run a command", command: "$ npm test", whole: true });
    // Cut by the agent's own side, too long, too many lines, a secret taken out, a title too long: not whole.
    expect(askWords("Run a command", `$ ${"x".repeat(598)}…`).whole).toBe(false);
    expect(askWords("Run a command", "x".repeat(601))).toMatchObject({ whole: false, command: "x".repeat(600) });
    expect(askWords("Run a command", Array.from({ length: 13 }, (_, i) => `line ${i}`).join("\n")).whole).toBe(false);
    const secret = askWords("Run a command", "$ curl -H 'Authorization: Bearer ghp_abcdefghijklmnopqrstuvwxyz0123456789' https://api.github.com");
    expect(secret.whole).toBe(false);
    expect(secret.command).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(askWords("x".repeat(201), "$ ls").whole).toBe(false);

    expect(approvalWords("a1", "Run a command", "$ npm test")).toEqual({ body: "Run a command", request: "a1", askId: "a1", command: "$ npm test", whole: true });
    expect(approvalWords("a2", "Run a command", "y".repeat(5000))).toMatchObject({ request: "a2", askId: undefined, whole: false });
  });

  test("the glance lists what a request will run, and the id to allow it with only when it is whole", () => {
    const short = phoneFor(fakeHub({ id: "p1", title: "Run a command", detail: "$ rm -rf build", options: [] })).remote.glance();
    expect(short.needs[0]).toMatchObject({ type: "ask", id: "t1", request: "p1", askId: "p1", command: "$ rm -rf build", whole: true, detail: "Clean the build" });
    const long = phoneFor(fakeHub({ id: "p2", title: "Run a command", detail: `$ ${"z".repeat(598)}…`, options: [] })).remote.glance();
    expect(long.needs[0]).toMatchObject({ type: "ask", request: "p2", whole: false });
    expect(long.needs[0]!.askId).toBeUndefined();
    // Words hidden on the phone: neither the request nor what it runs.
    const hiding = { ...defaultConfig(), notifications: { ...defaultConfig().notifications, hide_details: "phone" } } as Config;
    const hidden = phoneFor(fakeHub({ id: "p3", title: "Run a command", detail: "$ rm -rf build", options: [] }, hiding)).remote.glance();
    expect(JSON.stringify(hidden.needs)).not.toContain("rm -rf");
    expect(hidden.needs[0]!.request).toBeUndefined();
    const event = phoneWords(hiding, { kind: "approval", title: "Claude needs your approval", ...approvalWords("p3", "Run a command", "$ rm -rf build"), taskId: "t1" });
    expect(event).toMatchObject({ kind: "alert", askId: undefined, request: undefined, command: undefined, whole: undefined });
  });

  test("a plain Deny is denied once, never always: a request with no one-time deny is answered at the computer", async () => {
    const always = fakeHub({ id: "p1", title: "Run a command", options: options("allow_once", "reject_always") });
    const { call } = phoneFor(always);
    await expect(call("POST", "/api/tasks/t1/permission", { ask: "p1", allow: false })).rejects.toThrow(/only be denied at the computer/);
    expect(always.said).toEqual([]);
    const once = fakeHub({ id: "p1", title: "Run a command", options: options("allow_once", "reject_once", "reject_always") });
    await phoneFor(once).call("POST", "/api/tasks/t1/permission", { ask: "p1", allow: false });
    expect(once.said).toEqual([["resolvePermission", "t1", "o-reject_once", "p1"]]);
  });
});

describe("a schedule made on the phone", () => {
  test("names an agent and a kind of work set up here, as changing one does", async () => {
    const made: any[] = [];
    const { call } = phoneFor(fakeHub(undefined), { addSchedule: (schedule) => { made.push(schedule); return { id: "s1" } as any; } });
    const base = { name: "Nightly", prompt: "Check", cwd: folder, every: "day", time: "09:00" };
    await expect(call("POST", "/api/schedules", { ...base, agent: "mallory" })).rejects.toThrow(/agents in the list/);
    await expect(call("POST", "/api/schedules", { ...base, kind: "anything" })).rejects.toThrow(/kinds of work/);
    await expect(call("POST", "/api/schedules", { ...base, agent: { id: "alpha" } })).rejects.toThrow(/agents in the list/);
    expect(made).toEqual([]);
    await call("POST", "/api/schedules", { ...base, agent: "alpha", kind: "backend" });
    await call("POST", "/api/schedules", base);
    expect(made.map((one) => [one.agent, one.kind])).toEqual([["alpha", "backend"], ["auto", ""]]);
  });
});

describe("a picture taken for the phone", () => {
  test("is of this computer's own pages, the project's preview, or a file really inside the task's folder", () => {
    for (const ok of ["http://localhost:3000/", "http://127.0.0.1:8080/x", "http://[::1]:5000/", "http://127.1:5173/", "http://127.0.0.1:5173/app/other", "page.html", join(folder, "page.html"), "sub"]) {
      expect({ ok, why: phoneCaptureRefused(ok, folder, "http://127.0.0.1:5173/app") }).toEqual({ ok, why: "" });
    }
    const preview = "https://staging.example.com/";
    expect(phoneCaptureRefused("https://staging.example.com/login", folder, preview)).toBe("");
    for (const refused of ["http://192.168.1.1/", "http://intranet/", "https://staging.example.com.evil.net/", "http://localhost@evil.net/", "file:///C:/Windows/win.ini", "linked/secret.html", join(outside, "secret.html"), "..\\outside.html", "missing.html"]) {
      expect({ refused, why: phoneCaptureRefused(refused, folder, preview) }).toEqual({ refused, why: expect.stringMatching(/./) });
    }
  });

  test("the phone's route refuses another address before anything is captured", async () => {
    const hub = fakeHub(undefined);
    const { call } = phoneFor(hub);
    await expect(call("POST", "/api/tasks/t1/capture", { kind: "page", target: "http://10.0.0.1/admin" })).rejects.toThrow(/only pages on this computer/);
    await expect(call("POST", "/api/tasks/t1/capture", { kind: "page", target: "linked/secret.html" })).rejects.toThrow(/not in the task's folder/);
    expect(hub.said).toEqual([]);
    await call("POST", "/api/tasks/t1/capture", { kind: "page", target: "http://localhost:3000/" });
    await call("POST", "/api/tasks/t1/capture", { kind: "page" });
    // The fifth is the capture that holds what the page loads to the task's own (src/remote-capture.ts).
    expect(hub.said.map((said) => said.slice(0, 4))).toEqual([["captureFor", "t1", "page", "http://localhost:3000/"], ["captureFor", "t1", "page", undefined]]);
  });
});

describe("a report's page served to the phone", () => {
  const own = ["100.64.0.7", "pc.tail1234.ts.net"];

  test("keeps no link to another port of this computer's address, however it is written", () => {
    const html = [
      '<a href="http://100.64.0.7:3000/">dev</a>',
      "<a href='https://100.64.0.7:8443/x'>tls</a>",
      "<a href=http://100.64.0.7:5173>bare</a>",
      '<a href="//100.64.0.7:9000/">relative to the scheme</a>',
      '<a href="http://1681915911:3000/">as a number</a>',
      '<a href="http://PC.Tail1234.TS.NET:4000/">by name</a>',
      '<a href="http&#58;//100.64.0.7&#x3a;3000/">escaped</a>',
      '<a title="x"href="http://100.64.0.7:3001/">glued</a>',
      '<a/href="http://100.64.0.7:3002/">slashed</a>',
      '<meta http-equiv="refresh" content="0; url=http://100.64.0.7:3000/">',
      '<svg><a xlink:href="http://100.64.0.7:3003/"><text>svg</text></a></svg>',
      '<a href="https://github.com/acme/shop/pull/7">kept</a>',
      '<a href="http://localhost:3000/">the phone itself</a>',
    ].join("\n");
    const served = withoutOwnLinks(html, own);
    expect(served).not.toMatch(/100\.64\.0\.7|1681915911|tail1234|&#58;|refresh/i);
    for (const text of ["dev", "tls", "bare", "relative to the scheme", "as a number", "by name", "escaped", "glued", "slashed", "svg"]) expect(served).toContain(`>${text}<`);
    expect(served).toContain('href="https://github.com/acme/shop/pull/7"');
    expect(served).toContain('href="http://localhost:3000/"');
    expect(withoutOwnLinks(html, [])).toBe(html);
  });

  test("its page and its list of links leave them out", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-review-report-"));
    const page = join(dir, "report.html");
    writeFileSync(page, '<a href="http://100.64.0.7:3000/">dev server</a> <a href="https://example.com/">site</a>');
    const report = { state: "ready", title: "T", files: [], tests: [], commits: [], images: [], parts: [], links: [{ url: "http://100.64.0.7:3000/", label: "Dev", kind: "preview" }, { url: "https://example.com/", label: "Site", kind: "live" }] };
    const { remote, call } = phoneFor(fakeHub(undefined), { reports: { read: () => ({ report, summary: "", canMake: true }), file: () => ({ path: page, type: "text/html; charset=utf-8", size: 1 }), regenerate: () => {}, sessions: () => [] } as any });
    remote.status = { url: "http://100.64.0.7:47617" };
    const served = (await call("GET", "/api/tasks/t1/report/file?name=report.html")) as Response;
    expect(await served.text()).toBe('<a >dev server</a> <a href="https://example.com/">site</a>');
    expect(served.headers.get("content-security-policy")).toContain("sandbox");
    expect((await call("GET", "/api/tasks/t1/report")).report.links.map((link: any) => link.label)).toEqual(["Site"]);
  });
});
