// The user's own browser through the extension: who may connect, which tabs an agent gets, and
// that the browser tools work on them as they do in a private browser. The extension is played by
// a client of its own here, which carries the commands to a second headless browser on a throwaway
// profile; no browser of the user's is touched. The real extension is tried by dev/browser-extension-test.ts.
import { TEST_HOME } from "./home";
import { afterAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserService } from "../src/toolbox/browser";
import { browserRoute } from "../src/toolbox/browser-routes";
import { LINK_PATH, type LinkData } from "../src/toolbox/browser-user";
import { findBrowser, launchBrowser, type BrowserProcess } from "../src/toolbox/cdp";
import type { Caller } from "../src/toolbox/outputs";
import type { Toolbox } from "../src/toolbox/service";

const failure = (call: Promise<unknown>): Promise<string> => call.then(() => "it did not fail", (err) => String(err?.message ?? err));
const until = async (what: () => unknown, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (await what()) return;
  throw new Error("it did not happen");
};
const browserTest = findBrowser() ? test : test.skip;
const hmac = (token: string, text: string) => createHmac("sha256", token).update(text).digest("hex");

/** Speaks the extension's side of the protocol, with its rule that only tabs it knows may be used. */
class FakeExtension {
  tabs = new Map<number, { owner: string; how: string; targetId: string; sessionId?: string }>();
  agents: any[] = [];
  asked: any[] = [];
  trusted = false;
  refused = "";
  closed = false;
  private seq = 100;
  private constructor(private ws: WebSocket, private browser?: BrowserProcess) {
    browser?.cdp.on((method, params, sessionId) => {
      for (const [tab, entry] of this.tabs) if (sessionId && entry.sessionId === sessionId) this.tell({ event: "cdp", tab, method, params });
    });
  }
  static async connect(url: string, token: string, options: { browser?: BrowserProcess; install?: string; tabs?: any[]; origin?: string } = {}): Promise<FakeExtension> {
    const ws = new WebSocket(url, { headers: { origin: options.origin ?? "chrome-extension://abcdefghijklmnop" } } as any);
    const it = new FakeExtension(ws, options.browser);
    const nonce = "feedbeef";
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.type === "challenge") {
        ws.send(JSON.stringify({ type: "hello", nonce, proof: hmac(token, `extension:${message.nonce}:${nonce}`), install: options.install ?? "one", browser: "edge", version: "1.0", tabs: options.tabs ?? [] }));
        (it as any).theirs = message.nonce;
      } else if (message.type === "refused") it.refused = message.reason;
      else if (message.type === "welcome") {
        it.trusted = message.proof === hmac(token, `switchyard:${nonce}:${(it as any).theirs}`);
        it.agents = message.agents;
      } else if (message.type === "agents") it.agents = message.agents;
      else if (message.id !== undefined) void it.answer(message);
    });
    ws.addEventListener("close", () => (it.closed = true));
    ws.addEventListener("error", () => (it.closed = true));
    await until(() => it.trusted || it.closed);
    return it;
  }
  tell(message: unknown) { if (!this.closed) this.ws.send(JSON.stringify(message)); }
  close() { this.ws.close(); }
  /** A tab of the user's, which nobody has until it is shared. */
  async userTab(url: string): Promise<{ tab: number; targetId: string }> {
    const { targetId } = await this.browser!.cdp.send("Target.createTarget", { url });
    // Loaded, as a tab the user shares is.
    await until(async () => (await this.browser!.cdp.send("Target.getTargets")).targetInfos.some((one: any) => one.targetId === targetId && one.url === url && one.title), 15_000);
    return { tab: this.seq++, targetId };
  }
  share(tab: { tab: number; targetId: string }, owner: string) {
    this.tabs.set(tab.tab, { owner, how: "shared", targetId: tab.targetId });
    this.tell({ event: "shared", tab: tab.tab, owner });
  }
  private async answer(message: any) {
    this.asked.push(message);
    try {
      this.tell({ id: message.id, result: await this.act(message) });
    } catch (err) {
      this.tell({ id: message.id, error: (err as Error).message });
    }
  }
  private async act(message: any): Promise<any> {
    const cdp = this.browser!.cdp;
    if (message.do === "open") {
      const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
      const tab = this.seq++;
      this.tabs.set(tab, { owner: message.owner, how: "opened", targetId });
      return { tab };
    }
    const entry = this.tabs.get(message.tab);
    if (!entry) throw new Error("That tab is not one an agent may use.");
    switch (message.do) {
      case "claim": entry.owner = message.owner; return {};
      case "attach": entry.sessionId = (await cdp.send("Target.attachToTarget", { targetId: entry.targetId, flatten: true })).sessionId; return {};
      case "command": return cdp.send(message.method, message.params, entry.sessionId);
      case "close": this.tabs.delete(message.tab); if (entry.how === "opened") await cdp.send("Target.closeTarget", { targetId: entry.targetId }); return {};
      case "release": this.tabs.delete(message.tab); return {};
      case "show": return {};
    }
    throw new Error(`unknown: ${message.do}`);
  }
}

describe("the user's own browser", () => {
  const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => new Response(`<!doctype html><title>${new URL(req.url).pathname}</title><h1>Inbox</h1><label>Search <input id="q"></label><button onclick="document.querySelector('h1').textContent='found '+document.getElementById('q').value">Go</button><button onclick="document.querySelector('h1').textContent=confirm('Delete for good?')?'deleted':'kept'">Delete</button>`, { headers: { "content-type": "text/html", "set-cookie": "who=user" } }) });
  const url = `http://127.0.0.1:${site.port}`;
  const browser = new BrowserService({});
  const server = Bun.serve<LinkData>({ hostname: "127.0.0.1", port: 0, websocket: browser.user.websocket, fetch: (req, self) => browser.user.upgrade(req, self) });
  const link = `ws://127.0.0.1:${server.port}${LINK_PATH}`;
  const token = () => browser.user.code(server.port!).split("-")[1]!;
  const a: Caller = { key: "task-a", label: "Clean the inbox", taskId: "a", roots: [TEST_HOME], cwd: TEST_HOME, client: "claude" };
  const b: Caller = { key: "session-b", label: "B", roots: [TEST_HOME], cwd: TEST_HOME, client: "codex" };
  let theirs: BrowserProcess | undefined;
  let extension: FakeExtension;
  afterAll(() => {
    browser.shutdown();
    server.stop(true);
    site.stop(true);
    theirs?.cdp.close();
    theirs?.kill();
  });

  test("only an extension that knows the code gets in, and it is told who it talks to", async () => {
    // A web page can reach 127.0.0.1 too; its address gives it away.
    expect((await FakeExtension.connect(link, token(), { origin: "https://evil.example" })).trusted).toBe(false);
    const wrong = await FakeExtension.connect(link, "0".repeat(48));
    expect(wrong.trusted).toBe(false);
    expect(wrong.refused).toContain("pairing code");
    expect(browser.user.links.size).toBe(0);
    const right = await FakeExtension.connect(link, token());
    expect(right.trusted).toBe(true);
    expect(browser.extras().connected).toMatchObject([{ browser: "edge", version: "1.0", blocked: false }]);
    // The same browser connecting again takes the place of its earlier connection; a new code ends both.
    const again = await FakeExtension.connect(link, token());
    await until(() => right.closed);
    expect(browser.user.links.size).toBe(1);
    const old = token();
    browser.user.renew();
    await until(() => again.closed);
    expect(token()).not.toBe(old);
    expect(browser.user.links.size).toBe(0);
  });

  test("the app is given the folder to load, the code and the steps, and opening the browser starts nothing else", async () => {
    const box = { browser } as unknown as Toolbox;
    const ask = async (path: string, method = "GET", body: any = {}, open: (command: string[]) => void = () => {}) => browserRoute(box, { path, method, body, query: new URLSearchParams(), port: 4321, owner: true }, open);
    const info = await (await ask("/tools/browser/extension"))!.json() as any;
    expect(info.code).toBe(`4321-${token()}`);
    // Anyone else holding the token gets the steps, never the code (security audit C6).
    const other = await (await browserRoute(box, { path: "/tools/browser/extension", method: "GET", body: {}, query: new URLSearchParams(), port: 4321 }))!.json() as any;
    expect(other.code).toBeNull();
    expect(other.folder).toBe(info.folder);
    const manifest = JSON.parse(readFileSync(join(info.folder, "manifest.json"), "utf8"));
    expect(manifest).toMatchObject({ manifest_version: 3, permissions: ["debugger", "tabGroups", "storage", "alarms", "webNavigation"], background: { service_worker: "worker.js" }, action: { default_popup: "popup.html" } });
    // Nothing that reads the user's browsing: no history, no cookies, no list of tabs.
    expect(manifest.host_permissions).toBeUndefined();
    for (const file of ["worker.js", "popup.html", "popup.js"]) expect(existsSync(join(info.folder, file))).toBe(true);
    // Both sides refuse the same commands.
    const worker = readFileSync(join(info.folder, "worker.js"), "utf8");
    const ours = readFileSync(join(import.meta.dir, "..", "src", "toolbox", "browser-user.ts"), "utf8");
    for (const name of ["ALLOWED", "REFUSED"]) expect(new RegExp(`const ${name} = (.*);`).exec(worker)![1]).toBe(new RegExp(`const ${name} = (.*);`).exec(ours)![1]!);
    const opened: string[][] = [];
    const answer = await ask("/tools/browser/extension/open", "POST", { browser: "edge" }, (command) => opened.push(command));
    if (answer!.status === 200) expect(opened[0]![0]).toMatch(/msedge\.exe$/);
    expect(await ask("/tools/browser/unknown")).toBeUndefined();
  });

  test("without a connected browser the agent is told what the user has to do", async () => {
    expect(await failure(browser.attached.attach(a, {}))).toContain("switchyard tools browser");
    expect((await browser.attached.detach(a, {})).text).toContain("private browser already");
  });

  browserTest("the same tools work there, on the agent's own tabs and shared ones only", async () => {
    theirs = await launchBrowser(mkdtempSync(join(tmpdir(), "user-browser-")));
    extension = await FakeExtension.connect(link, token(), { browser: theirs, install: "two" });
    const secretTab = await extension.userTab(`${url}/bank`);
    const attached = await browser.attached.attach(a, { url: `${url}/mail` });
    expect(attached.text).toContain("user's own Edge");
    expect(attached.text).toContain("Inbox");
    expect(extension.asked[0]).toMatchObject({ do: "open", owner: "task-a", label: "Claude", color: "orange" });
    expect(extension.agents).toEqual([{ key: "task-a", label: "Claude: Clean the inbox" }]);
    expect((await browser.fill(a, { fields: [{ target: "Search", value: "bills" }], submit: "Go" })).text).toContain("found bills");
    expect((await browser.screenshot(a, {})).images).toHaveLength(1);
    // The window keeps the size the user gave it.
    expect(extension.asked.some((one) => one.method === "Emulation.setDeviceMetricsOverride")).toBe(false);
    expect((await browser.tabs(a, {})).text).not.toContain("bank");
    // The user's sign-ins stay unread, and nothing about the whole browser is passed on.
    expect(await failure(browser.storage(a, { kind: "cookies" }))).toContain("cannot be read");
    const session = browser.current("task-a")!;
    const cdp = session.proc.browser.cdp;
    for (const method of ["Network.getAllCookies", "Network.getCookies", "Storage.getCookies", "Browser.close", "Target.getTargets", "Network.clearBrowserCookies"]) expect(await failure(cdp.send(method, {}, session.active!.sessionId))).toContain("not offered");
    expect(await failure(cdp.send("Page.reload", {}, `tab-${secretTab.tab}`))).toContain("not yours");
    expect(await failure(browser.open(a, { url: "file:///C:/Windows/win.ini" }))).toMatch(/your own project only/);
    // A question about the user's account is not answered by itself.
    expect((await browser.click(a, { target: "Delete" })).text).toContain("waits for an answer");
    expect((await browser.dialog(a, { action: "dismiss" })).text).toContain("kept");

    // Shared by the user: the agent hears of it and may use it.
    extension.share(secretTab, "task-a");
    await until(() => session.notes.some((note) => note.includes("shared a tab")));
    const tabs = (await browser.tabs(a, { action: "select", id: "t2" })).text;
    expect(tabs).toContain("The user shared a tab");
    expect((await browser.snapshot(a, {})).text).toContain("/bank");
    expect(browser.extras().attached[0]).toMatchObject({ key: "task-a@user", browser: "edge", tabs: [{ shared: false }, { shared: true }] });
    // Closing it gives it back; the user's tab stays open.
    await browser.tabs(a, { action: "close", id: "t2" });
    expect((await theirs.cdp.send("Target.getTargets")).targetInfos.some((one: any) => one.url.endsWith("/bank"))).toBe(true);
  }, 60_000);

  browserTest("a tab offered to the next agent goes to the one that attaches, and to nobody else", async () => {
    const offered = await extension.userTab(`${url}/offered`);
    extension.share(offered, "next");
    await until(() => [...browser.user.links.values()][0]!.tabs.has(offered.tab));
    expect(browser.current("task-a")!.tabs.some((tab) => tab.url.endsWith("/offered"))).toBe(false);
    expect((await browser.attached.attach(b, {})).text).toMatch(/offered \(shared by the user\)/);
    expect(await failure(browser.snapshot(b, { tab: "t2" }))).toContain("You have no tab t2");
    // Its private browser is another one, and still there.
    expect((await browser.attached.detach(b, {})).text).toContain("theirs again");
    expect(extension.tabs.has(offered.tab)).toBe(false);
    expect((await browser.open(b, { url, snapshot: false })).text).toContain("in tab t1");
    expect(extension.asked.at(-1).do).toBe("release");
  }, 60_000);

  browserTest("the user ending it, and the connection dropping, never move an agent without telling it", async () => {
    // Stopped from the app: told once, nothing done, then private again.
    await browser.close("task-a@user");
    expect(await failure(browser.click(a, { target: "Go" }))).toContain("Nothing was done");
    expect(browser.current("task-a")).toBeUndefined();
    // Stopped in the browser: attaching again is refused until the user allows it.
    await browser.attached.attach(a, { url: `${url}/again` });
    const [tab] = [...extension.tabs.keys()];
    extension.tell({ event: "blocked", blocked: true });
    extension.tell({ event: "gone", tab, reason: "user" });
    await until(() => browser.extras().connected[0]!.blocked);
    expect(await failure(browser.snapshot(a, {}))).toContain("The user ended your access");
    expect(await failure(browser.attached.attach(a, {}))).toContain("keeps agents out");
    extension.tell({ event: "blocked", blocked: false });
    await until(() => !browser.extras().connected[0]!.blocked);
    await browser.attached.attach(a, { url: `${url}/again` });
    const kept = [...extension.tabs].map(([id, entry]) => ({ tab: id, owner: entry.owner, how: entry.how }));
    extension.close();
    await until(() => !browser.user.links.size);
    expect(await failure(browser.snapshot(a, {}))).toContain("browser_attach takes it up again");
    // The extension remembers whose tabs are whose, so attaching again finds them.
    const before = extension;
    extension = await FakeExtension.connect(link, token(), { browser: theirs, install: "two", tabs: kept });
    for (const [id, entry] of before.tabs) extension.tabs.set(id, entry);
    expect((await browser.attached.attach(a, {})).text).toMatch(/Your tabs there: t1 .*again/);
    // The task ends: the tab stays open for the user, and is no longer the agent's.
    browser.closeSoon("task-a");
    await until(() => !extension.tabs.size);
    expect(browser.sessions.has("task-a@user")).toBe(false);
    expect((await theirs!.cdp.send("Target.getTargets")).targetInfos.some((one: any) => one.url.endsWith("/again"))).toBe(true);
  }, 60_000);
});
