// What a paired phone may and may not do, from the 0.18 audit of phone access: the widgets keep to
// the phone's rule for hiding details, each phone answers for itself that it saw a notification,
// the event feed outlives a restart, a pairing code is guessed at per device, the page's answers
// are read only by the page, the app's own calls keep the cookie alive, and pairing the same phone
// again replaces its old pairing. Also the branches a phone does not commit onto, and the hooks.
import "./home";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { HOME, defaultConfig, ensureHome, type Config } from "../src/config";
import { commit, inspect } from "../src/gitops";
import { Remote, STREAM_UNREAD_BYTES, hideGlance, readTailscaleName } from "../src/remote";
import { PhoneVoice } from "../src/phone-voice";
import { changeSettings, routeOf, SettingError } from "../src/settings";
import { Hub } from "../src/hub";
import type { UsageSnapshot } from "../src/usage";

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

  /** What a phone's live connection says first: the glance, then what it missed, up to "caught-up". */
  const replayed = async (remote: Remote, after: number, phone?: string): Promise<{ name: string; data: any }[]> => {
    const response = (remote as any).listen("x", after, phone) as Response;
    const reader = response.body!.getReader();
    let text = "";
    while (!text.includes("event: caught-up")) text += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    return text.split("\n\n").filter((block) => /^event: /m.test(block)).map((block) => ({ name: block.match(/^event: (.+)$/m)![1]!, data: JSON.parse(block.match(/^data: (.+)$/m)![1]!) }));
  };

  test("a browser pairing on a phone whose app is paired does not call for ntfy", async () => {
    const { remote, a, b, listen, ack } = twoPhones();
    const [app, browser] = (remote as any).sessions;
    app.app = 1901;
    app.address = browser.address = "100.64.0.5";
    listen(a);
    const event = remote.announce({ kind: "finished", title: "Done", body: "" });
    const waiting = remote.delivered(event.seq, 3000);
    await ack(event.seq, a);
    expect(await waiting).toBe(true);
    // A browser on another device still hears through ntfy, at once.
    browser.address = "100.64.0.6";
    const other = remote.announce({ kind: "finished", title: "Done elsewhere", body: "" });
    const started = Date.now();
    expect(await remote.delivered(other.seq, 3000)).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
    // Several words at once, as the app sends them after catching up.
    const more = [remote.announce({ kind: "finished", title: "One", body: "" }), remote.announce({ kind: "finished", title: "Two", body: "" })];
    browser.address = "100.64.0.5";
    await remote.api(new URL("http://phone/api/events/ack"), true, { seqs: more.map((one) => one.seq) }, "A phone", a);
    expect(await Promise.all(more.map((one) => remote.delivered(one.seq, 100)))).toEqual([true, true]);
    void b;
    remote.unpair();
    remote.stop();
  });

  test("ntfy is noted per phone: only the phones it was sent for skip it when they catch up", async () => {
    const { remote, a, b, listen, ack } = twoPhones();
    listen(a);
    const start = (remote as any).seq;
    const event = remote.announce({ kind: "finished", title: "Done", body: "", taskId: "t1" });
    await ack(event.seq, a);
    remote.pushed(event.seq);
    expect((remote as any).feed.at(-1).pushedTo).toEqual([b]);
    // The phone that showed it and the phone ntfy carried it for both skip it; a phone ntfy was not sent for gets it.
    expect((await replayed(remote, start, b)).filter((one) => one.name === "notify")).toEqual([]);
    const third = remote.redeem(remote.pair().code) as { token: string };
    const c = (remote as any).sessions.at(-1).id;
    expect((await replayed(remote, start, c)).filter((one) => one.name === "notify").map((one) => one.data.title)).toEqual(["Done"]);
    void third;
    remote.unpair();
    remote.stop();
  });

  test("a request answered while the phone was away is not brought back when it reconnects", async () => {
    const tasks = [{ ...asking }, { ...asking, id: "t2", pendingPermission: { id: "p2", title: "Run the tests", options: [] } }];
    const remote = new Remote(hubWith(withHiding("show"), tasks), none);
    const start = (remote as any).seq;
    remote.announce({ kind: "approval", title: "Needs you", body: "rm -rf build", taskId: "t1", askId: "p1" });
    remote.announce({ kind: "approval", title: "Needs you", body: "bun test", taskId: "t2", askId: "p2" });
    // p1 was answered at the computer meanwhile.
    tasks[0] = { ...asking, status: "running", pendingPermission: undefined };
    const said = await replayed(remote, start, "phone");
    expect(said.map((one) => one.name)).toEqual(["hello", "notify", "caught-up"]);
    expect(said[1]!.data.askId).toBe("p2");
    remote.stop();
  });

  test("the feed reaches the disk under a steady stream of events", async () => {
    const remote = new Remote(hubWith(withHiding("show"), []), none);
    const started = Date.now();
    let written = false;
    for (let i = 0; i < 12 && !written; i++) {
      remote.announce({ kind: "finished", title: `steady ${started}`, body: "" });
      await Bun.sleep(300);
      try {
        written = readFileSync(join(HOME, "phone-events.json"), "utf8").includes(`steady ${started}`);
      } catch {
        written = false;
      }
    }
    expect(written).toBe(true);
    expect(Date.now() - started).toBeLessThan(3000);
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
    process.env.SWITCHYARD_TAILNET_NAME = "mypc.tail1234.ts.net";
    const port = 47971;
    const config = withHiding("show");
    const phone = new Remote(hubWith(config, []), none);
    try {
      phone.apply({ ...config, remote: { ...config.remote, enabled: true, port } });
      const base = phone.status.url!;
      const paired = await fetch(`${base}/api/pair`, { method: "POST", body: JSON.stringify({ code: phone.pair().code }) });
      const cookie = paired.headers.get("set-cookie")!.split(";")[0]!;
      const { key } = (await paired.json()) as { key: string };
      const get = (path: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { headers: { cookie, "x-switchyard-key": key, ...headers } });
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
      const events = await fetch(`${base}/api/events`, { headers: { cookie, "x-switchyard-key": key, "x-switchyard-renew": "1" }, signal: controller.signal });
      expect(events.headers.get("set-cookie")).toContain("Max-Age=");
      controller.abort();
      // This machine's own MagicDNS name is as good as its address; any other name is turned away.
      expect((await get("/api/glance", { host: `mypc.tail1234.ts.net:${port}` })).status).toBe(200);
      expect((await get("/api/glance", { host: `MyPC.tail1234.ts.net:${port}` })).status).toBe(200);
      expect((await get("/api/glance", { host: `evil.example:${port}` })).status).toBe(421);
      expect((await get("/api/glance", { host: `mypc.tail1234.ts.net:1` })).status).toBe(421);
    } finally {
      phone.unpair();
      phone.stop();
      delete process.env.SWITCHYARD_TAILNET_ADDRESS;
      delete process.env.SWITCHYARD_TAILNET_NAME;
    }
  });

  test("a phone that stopped reading its event stream has it ended and its connection cut", async () => {
    process.env.SWITCHYARD_TAILNET_ADDRESS = "127.0.0.1";
    process.env.SWITCHYARD_TAILNET_NAME = "mypc.tail1234.ts.net";
    const port = 47972;
    const config = withHiding("show");
    const phone = new Remote(hubWith(config, []), none);
    let socket: Socket | undefined;
    try {
      phone.apply({ ...config, remote: { ...config.remote, enabled: true, port } });
      const base = phone.status.url!;
      const paired = await fetch(`${base}/api/pair`, { method: "POST", body: JSON.stringify({ code: phone.pair().code }) });
      const cookie = paired.headers.get("set-cookie")!.split(";")[0]!;
      const { key } = (await paired.json()) as { key: string };
      // A reader that sends its request and then never reads, as an app Android froze.
      let closed = false;
      socket = connect(port, "127.0.0.1");
      socket.on("close", () => (closed = true));
      socket.on("error", () => {});
      await new Promise<void>((done) => socket!.once("connect", () => done()));
      socket.write(`GET /api/events HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\ncookie: ${cookie}\r\nx-switchyard-key: ${key}\r\n\r\n`);
      socket.pause();
      const streams = (phone as any).streams as Set<{ send: (text: string) => void }>;
      for (let i = 0; i < 100 && !streams.size; i++) await Bun.sleep(50);
      expect(phone.listeners).toBe(1);
      const sendKB = (kb: number) => {
        for (let i = 0; i < kb / 50; i++) for (const stream of [...streams]) stream.send(`event: glance\ndata: ${"x".repeat(50 * 1000 - 30)}\n\n`);
      };
      sendKB(600);
      expect(phone.listeners).toBe(1);
      // A request of the phone's own says it is there: the stream may be sent as much again.
      expect((await fetch(`${base}/api/glance`, { headers: { cookie, "x-switchyard-key": key } })).status).toBe(200);
      sendKB(600);
      expect(phone.listeners).toBe(1);
      // Past STREAM_UNREAD_BYTES with no word from it, the stream is ended...
      sendKB(600);
      expect(phone.listeners).toBe(0);
      expect(STREAM_UNREAD_BYTES).toBe(1_000_000);
      // ...and its connection cut a moment later, which frees what was kept for it though it never
      // read. (Left open, it would stay for the server's idle time, two minutes.) This reader sees the
      // cut once it reads again.
      await Bun.sleep(3000);
      socket.resume();
      for (let i = 0; i < 100 && !closed; i++) await Bun.sleep(50);
      expect(closed).toBe(true);
    } finally {
      socket?.destroy();
      phone.unpair();
      phone.stop();
      delete process.env.SWITCHYARD_TAILNET_ADDRESS;
      delete process.env.SWITCHYARD_TAILNET_NAME;
    }
  });

  test("the MagicDNS name is read from Tailscale's own answer, only under the tailnet's suffix, and only as one DNS name", () => {
    const read = (name: unknown, suffix: unknown = typeof name === "string" ? name.replace(/^[^.]*\./, "").replace(/\.$/, "") : "ts.net") => readTailscaleName(JSON.stringify({ Self: { DNSName: name }, CurrentTailnet: { MagicDNSSuffix: suffix } }));
    expect(read("MyPC.tail1234.ts.net.")).toBe("mypc.tail1234.ts.net");
    expect(read("MyPC.tail1234.ts.net.", "tail1234.ts.net")).toBe("mypc.tail1234.ts.net");
    // A Headscale server's base domain (0.23.2 review), when Tailscale reports it as the suffix.
    expect(read("mypc.user.vpn.example.com.", "vpn.example.com")).toBe("mypc.user.vpn.example.com");
    expect(read("my-pc.hs", "hs")).toBe("my-pc.hs");
    // Round 10: a name with another ending than the tailnet's, or with no suffix said, is not taken.
    for (const [name, suffix] of [["mypc.example.com", "tail1234.ts.net"], ["mypc.tail1234.ts.net", ""], ["mypc.tail1234.ts.net", null], ["mypc.evil-ts.net", "ts.net"],
      ["mypc.tail1234.ts.net", "tail9999.ts.net"], ["tail1234.ts.net", "tail1234.ts.net"], ["mypc.tail1234.ts.net", "-x.ts.net"], ["mypc.tail1234.ts.net", 42]] as const) {
      expect(read(name, suffix), `${name} ${String(suffix)}`).toBeUndefined();
    }
    expect(readTailscaleName(JSON.stringify({ Self: { DNSName: "mypc.tail1234.ts.net." } }))).toBeUndefined();
    for (const bad of ["", "mypc", "mypc.", ".ts.net", "a..b.com", "-pc.example.com", "pc-.example.com", "pc.example.com,evil.com", "pc example.com", "pc.example.com:80", "100.64.0.1",
      "*.example.com", "pc/x.example.com", `${"a".repeat(64)}.example.com`, `${"a.".repeat(130)}com`, "p\u00e9c.example.com", 42, null]) {
      expect(read(bad, "example.com"), JSON.stringify(bad)).toBeUndefined();
    }
    expect(readTailscaleName(JSON.stringify({ Self: {} }))).toBeUndefined();
    expect(readTailscaleName("not json")).toBeUndefined();
    // A long name costs its length, however it is made.
    const started = performance.now();
    for (const long of ["a-".repeat(50_000), `${"a".repeat(62)}.`.repeat(2_000), "a.".repeat(50_000)]) read(long);
    expect(performance.now() - started).toBeLessThan(200);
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

describe("routing from the phone only goes toward agents that ask as often", () => {
  // alpha approves by itself, beta accepts edits unasked, gamma and delta ask each time.
  const routed = (): Config => {
    const base = { ...defaultConfig(), remote: { ...defaultConfig().remote, settings: true } } as Config;
    const one = (permissions: "ask" | "allow", options: Record<string, string> = {}) => ({ ...Object.values(base.agents)[0]!, enabled: true, permissions, options, kinds: ["docs"], never: ["deploy"] });
    return {
      ...base, default_agent: "gamma", utility_agent: "beta",
      agents: { alpha: one("allow"), beta: one("ask", { mode: "acceptEdits" }), gamma: one("ask", { effort: "high" }), delta: one("ask") },
      budget: { enabled: false, protect: "gamma", keep_kinds: ["review"], effort: "" },
    } as Config;
  };
  const change = (base: Config, key: string, value: unknown) => changeSettings(base, [], [{ key, value }], true);

  test("the default and helper agent, and the agent saved by budget mode", () => {
    const base = routed();
    expect(() => change(base, "default_agent", "alpha")).toThrow(/asks at least as often/);
    expect(() => change(base, "default_agent", "beta")).toThrow(/asks at least as often/);
    // Delta as the default would hand what it delegates itself to the next agent on the roster: alpha.
    expect(() => change(base, "default_agent", "delta")).toThrow(/when delta hands it on, would go to alpha instead of gamma/);
    const careful = { ...base, agents: { gamma: base.agents.gamma!, delta: base.agents.delta!, alpha: base.agents.alpha!, beta: base.agents.beta! } } as Config;
    expect(change(careful, "default_agent", "delta").default_agent).toBe("delta");
    // From a freer agent to one that asks more: always.
    expect(change(base, "utility_agent", "delta").utility_agent).toBe("delta");
    expect(() => change(base, "utility_agent", "alpha")).toThrow(/asks at least as often/);
    // Saving a freer agent than before hands the work of the one saved until now back out: fine. The other way: not.
    expect(change(base, "budget.protect", "alpha").budget.protect).toBe("alpha");
    expect(() => change({ ...base, budget: { ...base.budget, protect: "alpha" } }, "budget.protect", "gamma")).toThrow(/asks at least as often/);
    // At the computer, anything.
    expect(changeSettings(base, [], [{ key: "default_agent", value: "alpha" }]).default_agent).toBe("alpha");
  });

  test("budget mode, the kinds kept for the saved agent, and what each agent is preferred for", () => {
    const base = routed();
    // Saving gamma sends its work to the others, alpha among them.
    expect(() => change(base, "budget.enabled", true)).toThrow(/asks at least as often/);
    const savingAlpha = { ...base, budget: { ...base.budget, enabled: true, protect: "alpha" } } as Config;
    expect(change({ ...savingAlpha, budget: { ...savingAlpha.budget, enabled: false } }, "budget.enabled", true).budget.enabled).toBe(true);
    // Off, alpha's work would come back to it.
    expect(() => change(savingAlpha, "budget.enabled", false)).toThrow(/asks at least as often/);
    expect(() => change(savingAlpha, "budget.keep_kinds", ["review", "planning"])).toThrow(/asks at least as often/);
    expect(change(savingAlpha, "budget.keep_kinds", []).budget.keep_kinds).toEqual([]);
    expect(() => change(base, "agents.alpha.kinds", ["docs", "tests"])).toThrow(/asks at least as often/);
    expect(change(base, "agents.alpha.kinds", []).agents.alpha!.kinds).toEqual([]);
    expect(change(base, "agents.delta.kinds", ["docs", "tests"]).agents.delta!.kinds).toEqual(["docs", "tests"]);
    expect(() => change(base, "agents.delta.kinds", [])).toThrow(/asks at least as often/);
  });

  test("what an agent never receives only grows", () => {
    const base = routed();
    expect(change(base, "agents.alpha.never", ["deploy", "billing"]).agents.alpha!.never).toEqual(["deploy", "billing"]);
    expect(() => change(base, "agents.alpha.never", [])).toThrow(/only be added/);
    expect(() => change(base, "agents.delta.never", ["deploy", "billing"])).toThrow(/asks at least as often/);
    expect(changeSettings(base, [], [{ key: "agents.delta.never", value: [] }]).agents.delta!.never).toEqual([]);
  });
});

describe("where work goes after a change from the phone (0.22 audit)", () => {
  // alpha approves by itself and is first on the roster; gamma (the default) and delta ask each time.
  const roster = (): Config => {
    const base = { ...defaultConfig(), remote: { ...defaultConfig().remote, settings: true } } as Config;
    const one = (label: string, permissions: "ask" | "allow", kinds: string[] = []) => ({ ...Object.values(base.agents)[0]!, label, enabled: true, permissions, options: {}, kinds, never: [] });
    return {
      ...base, default_agent: "gamma", utility_agent: "gamma",
      agents: { alpha: one("Alpha", "allow", ["images"]), gamma: one("Gamma", "ask", ["backend"]), delta: one("Delta", "ask", ["docs"]) },
      budget: { enabled: true, protect: "delta", keep_kinds: ["review"], effort: "" },
      tasks: { ...base.tasks, reserve_percent: 0 },
    } as Config;
  };
  const facts = [{ id: "alpha", choices: [] }, { id: "gamma", choices: [], limit: { label: "Session", used: 0.6 } }, { id: "delta", choices: [] }];
  const change = (base: Config, changes: { key: string; value: unknown }[]) => changeSettings(base, facts, changes, true);

  test("saving another agent with budget mode does not hand its work to the one that approves by itself", () => {
    const base = roster();
    // Delta and gamma ask alike, so the rule for "Agent to save" alone lets it through; gamma's work would then go to alpha.
    expect(() => change(base, [{ key: "budget.protect", value: "gamma" }])).toThrow(/would go to Alpha instead of Gamma/);
    expect(() => change(base, [{ key: "budget.protect", value: "gamma" }])).toThrow(SettingError);
    // At the computer, anything.
    expect(changeSettings(base, facts, [{ key: "budget.protect", value: "gamma" }]).budget.protect).toBe("gamma");
  });

  test("turning the careful default agent off, or keeping more of its limit, does not move its work to a freer one", () => {
    const base = roster();
    expect(() => change(base, [{ key: "agents.gamma.enabled", value: false }])).toThrow(/would go to Alpha instead of Gamma/);
    // Gamma's limit is 60% used: keeping 50% back makes it count as used up.
    expect(() => change(base, [{ key: "tasks.reserve_percent", value: 50 }])).toThrow(/would go to Alpha instead of Gamma/);
    expect(change(base, [{ key: "tasks.reserve_percent", value: 30 }]).tasks?.reserve_percent).toBe(30);
    // Turning off the agent that approves by itself is always fine: its work goes to one that asks.
    expect(change(base, [{ key: "agents.alpha.enabled", value: false }]).agents.alpha!.enabled).toBe(false);
    // With careful agents next in line, also for what each of them hands on, gamma may be turned off.
    const careful = { ...roster(), agents: { gamma: base.agents.gamma!, delta: base.agents.delta!, epsilon: { ...base.agents.delta!, label: "Epsilon" }, alpha: base.agents.alpha! }, budget: { ...base.budget, enabled: false } } as Config;
    expect(change(careful, [{ key: "agents.gamma.enabled", value: false }]).agents.gamma!.enabled).toBe(false);
  });

  test("turning off reading the limits does not send work back to a freer agent kept off by its limit", () => {
    const base = { ...defaultConfig(), remote: { ...defaultConfig().remote, settings: true } } as Config;
    const one = (label: string, permissions: "ask" | "allow") => ({ ...Object.values(base.agents)[0]!, label, enabled: true, permissions, options: {}, kinds: [], never: [] });
    const config = {
      ...base, default_agent: "claude", utility_agent: "claude", read_usage: true,
      agents: { claude: one("Claude", "allow"), codex: one("Codex", "ask") },
      budget: { enabled: false, protect: "", keep_kinds: [], effort: "" },
      tasks: { ...base.tasks, reserve_percent: 30 },
    } as Config;
    // Claude has used 80%, and 30% is kept back: its work goes to Codex while the limits are read.
    const known = [{ id: "claude", choices: [], limit: { label: "Session", used: 0.8 } }, { id: "codex", choices: [] }];
    expect(routeOf(config, known, undefined, undefined)).toBe("codex");
    expect(() => changeSettings(config, known, [{ key: "read_usage", value: false }], true)).toThrow(SettingError);
    expect(() => changeSettings(config, known, [{ key: "read_usage", value: false }], true)).toThrow(/would go to Claude instead of Codex/);
    // With room left on Claude's limit nothing moves, and at the computer it is always allowed.
    const roomy = [{ id: "claude", choices: [], limit: { label: "Session", used: 0.2 } }, { id: "codex", choices: [] }];
    expect(changeSettings(config, roomy, [{ key: "read_usage", value: false }], true).read_usage).toBe(false);
    expect(changeSettings(config, known, [{ key: "read_usage", value: false }]).read_usage).toBe(false);
  });

  test("several changes in one request are judged together", () => {
    const base = { ...roster(), budget: { ...roster().budget, enabled: false } } as Config;
    // Each alone keeps work with an agent that asks; together gamma's work goes to alpha.
    expect(change(base, [{ key: "budget.protect", value: "gamma" }]).budget.protect).toBe("gamma");
    expect(() => change(base, [{ key: "budget.protect", value: "gamma" }, { key: "agents.delta.enabled", value: false }])).toThrow(/Alpha/);
  });

  test("is worked out the way the hub routes", () => {
    const limits = (used: number): UsageSnapshot[] => [{ provider: "gamma", status: "ok", fetchedAt: Date.now(), note: "", windows: [{ id: "session", label: "Session", used }] }];
    const variants: Config[] = [];
    for (const enabled of [true, false]) {
      for (const protect of ["alpha", "gamma", "delta"]) {
        for (const reserve of [0, 50]) {
          for (const off of ["", "gamma", "delta"]) {
            const config = roster();
            config.budget = { ...config.budget, enabled, protect };
            config.tasks = { ...config.tasks, reserve_percent: reserve } as Config["tasks"];
            if (off) config.agents[off] = { ...config.agents[off]!, enabled: false };
            variants.push(config);
          }
        }
      }
    }
    for (const config of variants) {
      for (const used of [0.2, 0.7, 1]) {
        const hub = new Hub(config, { command: "bun", args: [] }, () => limits(used));
        const known = hub.agents();
        for (const kind of [undefined, "images", "backend", "docs", "review", "other"]) {
          for (const manager of ["you", "alpha", "gamma", "delta"]) {
            let expected = "";
            try {
              expected = hub.route({ kind, manager }).agent;
            } catch {
              expected = "";
            }
            expect({ kind, manager, used, agent: routeOf(config, known, kind, manager) }).toEqual({ kind, manager, used, agent: expected });
          }
        }
      }
    }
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
    const voice = new PhoneVoice({ jarvis: () => jarvis, mayWorkIn: () => true, answers: () => undefined });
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
    await expect(commit(dir, ["a.txt"], { message: "Beside", newBranch: "switchyard/beside", fromPhone: true })).rejects.toThrow(/commit on switchyard\/beside was refused: no commits today/);
    expect(Bun.spawnSync(["git", "rev-parse", "--verify", "-q", "refs/heads/switchyard/beside"], { cwd: dir }).exitCode).not.toBe(0);
    // A commit-msg hook may change the message, as with git commit.
    writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(hooks, "commit-msg"), "#!/bin/sh\necho 'Signed: hook' >> \"$1\"\n", { mode: 0o755 });
    await commit(dir, ["a.txt"], { message: "Beside", newBranch: "switchyard/beside", fromPhone: true });
    expect(git(dir, "log", "-1", "--format=%B", "switchyard/beside")).toBe("Beside\nSigned: hook");
  });
  test("beside the branch is a plain git commit in a checkout of its own: every hook, the branch's name, nothing of the user's", async () => {
    const dir = repo("main");
    writeFileSync(join(dir, "mine.txt"), "the user's own edit\n");
    git(dir, "add", "mine.txt");
    writeFileSync(join(dir, "mine.txt"), "the user's own edit, changed again\n");
    // husky's way: a relative core.hooksPath to a folder that is not committed.
    const hooks = join(dir, ".husky", "_");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(dir, ".git", "info", "exclude"), ".husky/\nnode_modules/\nseen.txt\n");
    git(dir, "config", "core.hooksPath", ".husky/_");
    const log = join(dir, "seen.txt").replace(/\\/g, "/");
    // Each hook notes the branch it sees and whether the user's other files are where it runs.
    const note = (name: string) => writeFileSync(join(hooks, name), `#!/bin/sh\necho "${name} $(git rev-parse --abbrev-ref HEAD) $(test -e mine.txt && echo mine || echo clean) $(test -e node_modules && echo linked || echo own)" >> "${log}"\n`, { mode: 0o755 });
    for (const name of ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"]) note(name);
    mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, "node_modules", "tool.js"), "// a tool a hook runs\n");
    const head = git(dir, "rev-parse", "HEAD");
    const staged = git(dir, "diff", "--cached", "--name-only");
    await commit(dir, ["a.txt"], { message: "Beside", newBranch: "feature/from-phone", fromPhone: true });
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"].map((name) => `${name} feature/from-phone clean own`));
    // The checkout has no node_modules of its own and no link to the computer's (tests/phone-commit.test.ts: tools are found through PATH).
    // The computer: same branch and commit, the user's staged and unstaged edits as they were, its tools still there.
    expect([git(dir, "rev-parse", "--abbrev-ref", "HEAD"), git(dir, "rev-parse", "HEAD"), git(dir, "diff", "--cached", "--name-only")]).toEqual(["main", head, staged]);
    expect(readFileSync(join(dir, "mine.txt"), "utf8")).toBe("the user's own edit, changed again\n");
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("two\n");
    expect(existsSync(join(dir, "node_modules", "tool.js"))).toBe(true);
    expect(git(dir, "ls-tree", "--name-only", "feature/from-phone").split("\n")).toEqual(["a.txt"]);
    expect(git(dir, "show", "feature/from-phone:a.txt")).toBe("two");
    // No temporary checkout is left registered.
    expect(git(dir, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree "))).toHaveLength(1);
  });
});
