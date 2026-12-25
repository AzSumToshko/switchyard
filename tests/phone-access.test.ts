// What a paired phone may and may not do, from the 0.18 audit of phone access: the widgets keep to
// the phone's rule for hiding details, each phone answers for itself that it saw a notification,
// the event feed outlives a restart, a pairing code is guessed at per device, the page's answers
// are read only by the page, the app's own calls keep the cookie alive, and pairing the same phone
// again replaces its old pairing. Also the branches a phone does not commit onto, and the hooks.
import "./home";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOME, defaultConfig, ensureHome, type Config } from "../src/config";
import { commit, inspect } from "../src/gitops";
import { Remote, hideGlance } from "../src/remote";
import { PhoneVoice } from "../src/phone-voice";
import { changeSettings, SettingError } from "../src/settings";

setDefaultTimeout(60_000);
ensureHome();

const none = { live: () => [], usage: () => [], alerts: () => [], digest: async () => ({ date: "", projects: [], totals: { sessions: 0, tasks: 0, commits: 0, tokens: 0 } }) } as any;
const asking = { id: "t1", title: "Rename the billing module", status: "needs_approval", agent: "claude", cwd: "C:\\work\\shop", createdAt: 1, filesChanged: [], pendingPermission: { id: "p1", title: "Run rm -rf build", options: [] } } as any;
const withHiding = (hide: string): Config => {
  const config = defaultConfig();
  return { ...config, notifications: { ...(config.notifications ?? {}), hide_details: hide } } as Config;
};
const hubWith = (config: Config, tasks: any[] = [asking]) => ({ list: () => tasks, get: (id: string) => tasks.find((t) => t.id === id), getProjects: () => [], getConfig: () => config, agents: () => [] }) as any;

describe("the widgets' glance", () => {
  test("keeps to the phone's rule for hiding details: no words, and no request id to allow with", () => {
    const shown = new Remote(hubWith(withHiding("ntfy")), none).glance();
    expect(shown.hidden).toBeUndefined();
    expect(shown.needs[0]).toMatchObject({ type: "ask", askId: "p1", title: "Run rm -rf build" });

    for (const hide of ["phone", "all"]) {
      const glance = new Remote(hubWith(withHiding(hide)), none).glance();
      expect(glance.hidden).toBe(true);
      expect(glance.needs[0]).toMatchObject({ type: "ask", id: "t1", hidden: true, title: "An agent needs your approval" });
      expect(glance.needs[0]!.askId).toBeUndefined();
      const text = JSON.stringify(glance);
      expect(text).not.toContain("rm -rf");
      expect(text).not.toContain("billing");
      // What can be counted stays.
      expect(glance.counts.asks).toBe(1);
    }
  });

  test("hides titles, activities, goals, names and alerts", () => {
    const hidden = hideGlance({
      at: 1, counts: {} as any, usage: [], today: { sessions: 0, tasks: 0, commits: 0, tokens: 0, projects: [] },
      needs: [{ type: "plan", id: "p", title: "Secret plan", detail: "d" }],
      working: [{ id: "w", source: "task", title: "Secret task", agent: "Claude", project: "Shop", activity: "Reading secrets.txt", status: "running" }],
      recent: [{ id: "r", title: "Secret result", agent: "Claude", project: "Shop", status: "done", review: false }],
      plans: [{ id: "p", goal: "Secret goal", state: "ready", project: "Shop", done: 0, total: 1, running: 0 }],
      schedules: [{ id: "s", name: "Secret schedule", when: "Every day", project: "Shop", enabled: true }],
      alerts: [{ title: "Secret alert", body: "Secret body", at: 1, kind: "agent" }],
    });
    expect(JSON.stringify(hidden)).not.toContain("Secret");
    expect(hidden.working[0]!.project).toBe("Shop");
  });
});

describe("notifications the phones say they showed", () => {
  const twoPhones = () => {
    const remote = new Remote(hubWith(withHiding("show"), []), none);
    remote.status = { url: "http://100.64.0.1:47617" };
    remote.unpair();
    remote.redeem(remote.pair().code);
    remote.redeem(remote.pair().code);
    const [a, b] = (remote as any).sessions.map((s: any) => s.id) as [string, string];
    const listen = (phone: string) => (remote as any).streams.add({ hash: "x", phone, send: () => {}, close: () => {} });
    const ack = (seq: number, phone: string) => remote.api(new URL("http://phone/api/events/ack"), true, { seq }, "A phone", phone);
    return { remote, a, b, listen, ack };
  };

  test("one phone's word does not stand for another's: ntfy goes unless every phone showed it", async () => {
    const { remote, a, b, listen, ack } = twoPhones();
    listen(a);
    // The second phone is not listening at all: ntfy at once, without waiting.
    const lone = remote.announce({ kind: "finished", title: "Done", body: "" });
    const started = Date.now();
    expect(await remote.delivered(lone.seq, 5000)).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);

    listen(b);
    const event = remote.announce({ kind: "finished", title: "Done again", body: "" });
    const waiting = remote.delivered(event.seq, 3000);
    await ack(event.seq, a);
    // A second word from the same phone counts once.
    await ack(event.seq, a);
    const early = await Promise.race([waiting, Bun.sleep(150).then(() => "still waiting")]);
    expect(early).toBe("still waiting");
    await ack(event.seq, b);
    expect(await waiting).toBe(true);
    // Without both words in time, ntfy steps in.
    const missed = remote.announce({ kind: "failed", title: "Failed", body: "" });
    const late = remote.delivered(missed.seq, 200);
    await ack(missed.seq, b);
    expect(await late).toBe(false);
    remote.unpair();
    remote.stop();
  });

  test("the recent events are kept on disk across a restart, and numbers go on rising", () => {
    const first = new Remote(hubWith(withHiding("show"), []), none);
    const made = first.announce({ kind: "finished", title: "Before the restart", body: "b", taskId: "t1" });
    first.stop();
    const kept = JSON.parse(readFileSync(join(HOME, "phone-events.json"), "utf8"));
    expect(kept.feed.at(-1)).toMatchObject({ seq: made.seq, title: "Before the restart" });
    const second = new Remote(hubWith(withHiding("show"), []), none);
    expect((second as any).feed.at(-1)).toMatchObject({ seq: made.seq });
    expect(second.announce({ kind: "finished", title: "After", body: "" }).seq).toBeGreaterThan(made.seq);
    second.stop();
    // Bounded, and stale ones are not brought back.
    writeFileSync(join(HOME, "phone-events.json"), JSON.stringify({ feed: [...Array.from({ length: 300 }, (_, i) => ({ seq: i + 1, at: Date.now(), kind: "finished", title: `n${i}`, body: "" })), { seq: 999, at: 1, kind: "finished", title: "old", body: "" }] }));
    const third = new Remote(hubWith(withHiding("show"), []), none);
    expect((third as any).feed).toHaveLength(100);
    expect((third as any).feed.some((event: any) => event.title === "old")).toBe(false);
  });
});

describe("pairing the same phone again", () => {
  test("replaces its old pairing, by the app's own name or by the cookie it still holds", () => {
    const remote = new Remote(hubWith(withHiding("show"), []), none);
    remote.status = { url: "http://100.64.0.1:47617" };
    remote.unpair();
    const device = "0123456789abcdef0123456789abcdef";
    const first = remote.redeem(remote.pair().code, "Phone", { device }) as { token: string };
    const other = remote.redeem(remote.pair().code, "Other") as { token: string };
    expect(remote.paired).toBe(2);
    const again = remote.redeem(remote.pair().code, "Phone", { device }) as { token: string };
    expect(remote.paired).toBe(2);
    const hashes = (remote as any).sessions.map((s: any) => s.hash);
    expect(hashes).toHaveLength(2);
    expect(JSON.stringify((remote as any).sessions)).not.toContain(device);
    // A browser has no such name: the cookie it still sends says the same.
    remote.redeem(remote.pair().code, "Other", { replaces: other.token });
    expect(remote.paired).toBe(2);
    // A made-up name is not taken.
    remote.redeem(remote.pair().code, "Third", { device: "not hex!" });
    expect(remote.paired).toBe(3);
    expect(first.token).not.toBe(again.token);
    remote.unpair();
  });
});

describe("the phone page over the network", () => {
  test("its answers are read only by the page, and the app's own calls renew the cookie", async () => {
    process.env.SWITCHYARD_TAILNET_ADDRESS = "127.0.0.1";
    const port = 47971;
    const config = withHiding("show");
    const phone = new Remote(hubWith(config, []), none);
    try {
      phone.apply({ ...config, remote: { ...config.remote, enabled: true, port } });
      const base = phone.status.url!;
      const paired = await fetch(`${base}/api/pair`, { method: "POST", body: JSON.stringify({ code: phone.pair().code }) });
      const cookie = paired.headers.get("set-cookie")!.split(";")[0]!;
      const get = (path: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { headers: { cookie, ...headers } });
      expect((await get("/api/glance")).status).toBe(200);
      // Another site cannot read them, by fetch or as a script or picture.
      expect((await get("/api/glance", { origin: "http://evil.example" })).status).toBe(403);
      expect((await get("/api/state", { "sec-fetch-site": "cross-site" })).status).toBe(403);
      expect((await get("/api/state", { "sec-fetch-site": "same-site" })).status).toBe(403);
      expect((await get("/api/state", { "sec-fetch-site": "same-origin" })).status).toBe(200);
      expect((await get("/api/state", { "sec-fetch-site": "none" })).status).toBe(200);
      expect((await fetch(`${base}/api/pair`, { method: "POST", headers: { "sec-fetch-site": "cross-site" }, body: "{}" })).status).toBe(403);

      const session = (phone as any).sessions.at(-1);
      session.cookieAt = Date.now() - 2 * 86_400_000;
      // An app that does not say it keeps the cookie is not given one on its own calls (it would drop it).
      expect((await get("/api/glance")).headers.get("set-cookie")).toBeNull();
      const renewed = await get("/api/glance", { "x-switchyard-renew": "1" });
      expect(renewed.headers.get("set-cookie")).toBe(`${cookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${30 * 86400}`);
      expect((await get("/api/glance", { "x-switchyard-renew": "1" })).headers.get("set-cookie")).toBeNull();
      // The live connection too.
      session.cookieAt = Date.now() - 2 * 86_400_000;
      const controller = new AbortController();
      const events = await fetch(`${base}/api/events`, { headers: { cookie, "x-switchyard-renew": "1" }, signal: controller.signal });
      expect(events.headers.get("set-cookie")).toContain("Max-Age=");
      controller.abort();
    } finally {
      phone.unpair();
      phone.stop();
      delete process.env.SWITCHYARD_TAILNET_ADDRESS;
    }
  });
});

describe("settings a phone can only make more careful", () => {
  const config = () => ({ ...defaultConfig(), remote: { ...defaultConfig().remote, settings: true } }) as Config;
  const change = (base: Config, key: string, value: unknown) => changeSettings(base, [], [{ key, value }], true);

  test("hiding details only goes toward hiding more", () => {
    const base = withHiding("phone");
    expect(() => change(base, "notifications.hide_details", "show")).toThrow(SettingError);
    expect(() => change(base, "notifications.hide_details", "ntfy")).toThrow(SettingError);
    expect(change(base, "notifications.hide_details", "all").notifications?.hide_details).toBe("all");
    // Unset, the default (ntfy) is what counts.
    expect(() => change(config(), "notifications.hide_details", "show")).toThrow(SettingError);
  });

  test("agents, isolation, updates and limits", () => {
    const base = config();
    const id = Object.keys(base.agents)[0]!;
    const off = { ...base, agents: { ...base.agents, [id]: { ...base.agents[id]!, enabled: false } } } as Config;
    expect(() => change(off, `agents.${id}.enabled`, true)).toThrow(/only be granted at the computer/);
    expect(change(base, `agents.${id}.enabled`, false).agents[id]!.enabled).toBe(false);
    const isolated = { ...base, tasks: { ...base.tasks, isolate: "on" } } as Config;
    expect(() => change(isolated, "tasks.isolate", "off")).toThrow(SettingError);
    expect(() => change(isolated, "tasks.isolate", "last")).toThrow(SettingError);
    expect(change({ ...base, tasks: { ...base.tasks, isolate: "off" } } as Config, "tasks.isolate", "on").tasks?.isolate).toBe("on");
    expect(() => change({ ...base, auto_update: false } as Config, "auto_update", true)).toThrow(SettingError);
    expect(change({ ...base, auto_update: true } as Config, "auto_update", false).auto_update).toBe(false);
    expect(() => change(base, "updates.auto", true)).toThrow(SettingError);
    expect(() => change({ ...base, max_concurrent: 4 } as Config, "max_concurrent", 5)).toThrow(/only be made lower/);
    expect(change({ ...base, max_concurrent: 4 } as Config, "max_concurrent", 2).max_concurrent).toBe(2);
    const reserved = { ...base, tasks: { ...base.tasks, reserve_percent: 20 } } as Config;
    expect(() => change(reserved, "tasks.reserve_percent", 10)).toThrow(/only be raised/);
    expect(change(reserved, "tasks.reserve_percent", 30).tasks?.reserve_percent).toBe(30);
    // At the computer, anything.
    expect(changeSettings(reserved, [], [{ key: "tasks.reserve_percent", value: 0 }]).tasks?.reserve_percent).toBe(0);
  });
});

describe("the assistant for several phones", () => {
  test("each phone has its own busy and its own history", async () => {
    let release = () => {};
    let state = "idle";
    const recent: { at: number; heard: string; reply: string; action: string | null; outcome: string | null }[] = [];
    const jarvis = {
      muted: false,
      status: () => ({ name: "Vera", enabled: true, state, show: null, recent, pending: null }),
      command: async (text: string) => {
        state = "thinking";
        if (text === "slow") await new Promise<void>((done) => { release = done; });
        recent.push({ at: Date.now(), heard: text, reply: `Heard ${text}`, action: null, outcome: null });
        state = "idle";
      },
      confirm: async () => {},
      setMuted: () => false,
    };
    const voice = new PhoneVoice({ jarvis: () => jarvis, mayWorkIn: () => true });
    const first = voice.command("slow", "en", "a");
    expect(first.busy).toBe(true);
    expect(voice.view("b").busy).toBe(false);
    expect(() => voice.command("hello", "en", "b")).toThrow(/another phone/);
    expect(() => voice.command("again", "en", "a")).toThrow(/still on the last one/);
    release();
    await first.settled;
    expect(voice.view("a").busy).toBe(false);
    // Thirty each: one phone typing a lot does not push the other's out.
    for (let i = 0; i < 40; i++) await voice.command(`a${i}`, "en", "a").settled;
    for (let i = 0; i < 5; i++) await voice.command(`b${i}`, "en", "b").settled;
    for (let i = 0; i < 40; i++) await voice.command(`a${i + 40}`, "en", "a").settled;
    expect(voice.view("a").exchanges).toHaveLength(30);
    expect(voice.view("b").exchanges.map((one) => one.text)).toEqual(["b0", "b1", "b2", "b3", "b4"]);
  });
});

describe("a commit from the phone", () => {
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const repo = (branch: string) => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-phone-branch-"));
    git(dir, "init", "-q", "-b", branch);
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "user.email", "test@localhost");
    git(dir, "config", "core.autocrlf", "false");
    writeFileSync(join(dir, "a.txt"), "one\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "init");
    writeFileSync(join(dir, "a.txt"), "two\n");
    return dir;
  };

  test("does not land on shared branches, the configured default, or the one the remote names", async () => {
    for (const shared of ["develop", "trunk", "release", "release/1.2", "release-2"]) expect((await inspect(repo(shared), ["a.txt"])).onDefault).toBe(true);
    expect((await inspect(repo("feature/x"), ["a.txt"])).onDefault).toBe(false);
    const configured = repo("mainline");
    git(configured, "config", "init.defaultBranch", "mainline");
    expect((await inspect(configured, ["a.txt"])).onDefault).toBe(true);
    // The remote's HEAD, asked of the remote itself when the local copy does not know it.
    const bare = mkdtempSync(join(tmpdir(), "switchyard-phone-bare-"));
    git(bare, "init", "-q", "--bare", "-b", "production-line");
    const local = repo("production-line");
    git(local, "remote", "add", "origin", bare);
    git(local, "push", "-q", "origin", "production-line");
    expect(Bun.spawnSync(["git", "symbolic-ref", "-q", "refs/remotes/origin/HEAD"], { cwd: local }).exitCode).not.toBe(0);
    expect((await inspect(local, ["a.txt"])).onDefault).toBe(true);
    await expect(commit(local, ["a.txt"], { message: "x", fromPhone: true })).rejects.toThrow(/not committed onto production-line/);
  });

  test("runs the repository's hooks on both ways of committing", async () => {
    const dir = repo("feature");
    const hooks = mkdtempSync(join(tmpdir(), "switchyard-phone-hooks-"));
    git(dir, "config", "core.hooksPath", hooks.replace(/\\/g, "/"));
    writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\necho 'no commits today' >&2\nexit 1\n", { mode: 0o755 });
    await expect(commit(dir, ["a.txt"], { message: "Here", fromPhone: true })).rejects.toThrow(/no commits today|hook/);
    await expect(commit(dir, ["a.txt"], { message: "Beside", newBranch: "switchyard/beside", fromPhone: true })).rejects.toThrow(/pre-commit hook refused the commit: no commits today/);
    expect(Bun.spawnSync(["git", "rev-parse", "--verify", "-q", "refs/heads/switchyard/beside"], { cwd: dir }).exitCode).not.toBe(0);
    // A commit-msg hook may change the message, as with git commit.
    writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(hooks, "commit-msg"), "#!/bin/sh\necho 'Signed: hook' >> \"$1\"\n", { mode: 0o755 });
    await commit(dir, ["a.txt"], { message: "Beside", newBranch: "switchyard/beside", fromPhone: true });
    expect(git(dir, "log", "-1", "--format=%B", "switchyard/beside")).toBe("Beside\nSigned: hook");
  });
});
