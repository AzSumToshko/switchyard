// What a phone is trusted with, from the review of 0.23.1: the screen goes through the same gate
// as an agent's picture of it, and what agents answered reaches the phone redacted.
import { TEST_HOME } from "./home";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defaultConfig, ensureHome } from "../src/config";
import type { Hub } from "../src/hub";
import { Remote, type RemoteSources } from "../src/remote";

setDefaultTimeout(60_000);
ensureHome();
void TEST_HOME;
const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "switchyard-trust-work-")));
const quiet = { live: () => [], usage: () => [], alerts: () => [], digest: async () => ({ date: "", projects: [], totals: { sessions: 0, tasks: 0, commits: 0, tokens: 0 } }) } satisfies Partial<RemoteSources>;
const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

/** A hub that writes down what it was told, with tasks given by the test. */
function fakeHub(tasks: any[], more: Record<string, unknown> = {}) {
  const said: [string, ...any[]][] = [];
  return {
    said, tasks,
    list: () => tasks, get: (id: string) => tasks.find((task) => task.id === id),
    agents: () => [],
    getProjects: () => [{ name: "Work", path: folder }],
    getConfig: () => defaultConfig(),
    resolvePermission: (...args: any[]) => said.push(["resolvePermission", ...args]),
    screenGate: async () => {},
    ...more,
  };
}
const task = (over: Record<string, unknown> = {}) => ({ id: "t1", title: "Clean the build", status: "done", agent: "claude", cwd: folder, prompt: "x", log: [], changes: [], filesChanged: [], createdAt: 1, turns: 1, ...over });
const phoneFor = (hub: ReturnType<typeof fakeHub>, sources: Partial<RemoteSources> = {}, screen = false) => {
  const remote = new Remote(hub as unknown as Hub, { ...quiet, ...sources });
  remote.configure({ ...defaultConfig(), remote: { ...defaultConfig().remote, enabled: false, roots: [folder], screen } });
  return { remote, call: (method: "GET" | "POST", path: string, body: object = {}) => remote.api(new URL(`http://phone${path}`), method === "POST", body) as Promise<any> };
};

describe("the screen from the phone", () => {
  test("goes through the stop switch and the guard for private windows first", async () => {
    let gate: () => Promise<void> = async () => { throw new Error("The agents are stopped (testing), so the screen is not pictured until you let them go on."); };
    const hub = fakeHub([], { screenGate: () => gate() });
    const { remote, call } = phoneFor(hub, {}, true);
    let taken = 0;
    (remote as any).capture = async (out: string) => {
      taken++;
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, "jpeg");
      return true;
    };
    await expect(call("GET", "/api/screen")).rejects.toThrow(/agents are stopped/);
    expect(taken).toBe(0);
    // A password window on the screen: the guard says so, and nothing is taken.
    gate = async () => { throw new Error("A password window is open."); };
    await expect(call("GET", "/api/screen")).rejects.toThrow(/password window/);
    expect(taken).toBe(0);
    gate = async () => {};
    expect(((await call("GET", "/api/screen")) as Response).status).toBe(200);
    expect(taken).toBe(1);
  });
});

describe("what agents answered, on the phone", () => {
  test("a task's output, its conversation and its check are redacted", async () => {
    const log = [
      { type: "text", t: 1, text: `Here it is: ${TOKEN}` },
      { type: "thought", t: 2, text: `I read ${TOKEN} from .env` },
      { type: "info", t: 3, text: `export GITHUB_TOKEN=${TOKEN}` },
      { type: "tool", t: 4, text: `cat .env ${TOKEN}`, toolId: "s1" },
    ];
    const hub = fakeHub([task({ output: `Done. The token is ${TOKEN}.`, error: `failed with ${TOKEN}`, log, check: { status: "failed", command: "bun test", output: `token ${TOKEN}` } })]);
    const { call } = phoneFor(hub);
    const detail = JSON.stringify(await call("GET", "/api/tasks/t1"));
    const page = JSON.stringify(await call("GET", "/api/tasks/t1/log"));
    for (const text of [detail, page]) {
      expect(text).not.toContain(TOKEN);
      expect(text).toContain("redacted");
    }
    // What was written around the secret is still there.
    expect(detail).toContain("Done. The token is");
  });
});
