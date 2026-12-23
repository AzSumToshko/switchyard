// Handing a page to the user: the question, the window with the agent's sign-in, and the user's
// sign-in coming back. The "window" is a second headless browser here; with
// SWITCHYARD_LIVE_BROWSER=1 a real one opens for a few seconds.
import { TEST_HOME } from "./home";
import { afterAll, describe, expect, test } from "bun:test";
import { BrowserService } from "../src/toolbox/browser";
import { findBrowser, launchBrowser, type BrowserProcess } from "../src/toolbox/cdp";
import { Asks } from "../src/toolbox/misc";
import type { Caller } from "../src/toolbox/outputs";

const failure = (call: Promise<unknown>): Promise<string> => call.then(() => "it did not fail", (err) => String(err?.message ?? err));
const until = async (what: () => unknown, ms = 25_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (await what()) return;
  throw new Error("it did not happen");
};
const browserTest = findBrowser() ? test : test.skip;

describe("handing a page to the user", () => {
  const site = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: (req) => {
      const url = new URL(req.url);
      const cookies = req.headers.get("cookie") ?? "";
      if (url.pathname === "/login") return new Response(null, { status: 303, headers: { location: "/home", "set-cookie": "session=ann; HttpOnly; Path=/" } });
      const who = /session=(\w+)/.exec(cookies)?.[1];
      return new Response(`<!doctype html><title>${who ? "Home" : "Sign in"}</title><h1>${who ? `Hello ${who}` : "Please sign in"}</h1><p id="cart"></p><p id="token"></p><p>${/seen=1/.test(cookies) ? "seen before" : ""}</p>
        <script>document.getElementById("cart").textContent = "cart " + localStorage.getItem("cart"); document.getElementById("token").textContent = "token " + localStorage.getItem("token"); if (location.pathname === "/home") localStorage.setItem("token", "t-1");</script>`, { headers: { "content-type": "text/html" } });
    },
  });
  const url = `http://127.0.0.1:${site.port}/`;
  const asks = new Asks();
  const told: string[] = [];
  asks.onAsk = (ask) => told.push(ask.question);
  const browser = new BrowserService({ asks });
  const windows: BrowserProcess[] = [];
  browser.handoffs.launch = async (dir) => {
    const made = await launchBrowser(dir);
    windows.push(made);
    return made;
  };
  const a: Caller = { key: "task-a", label: "A", taskId: "a", roots: [TEST_HOME], cwd: TEST_HOME };
  const b: Caller = { key: "task-b", label: "B", roots: [TEST_HOME], cwd: TEST_HOME };
  afterAll(() => {
    browser.shutdown();
    site.stop(true);
    for (const one of windows) one.kill();
  });
  const pageOf = async (window: BrowserProcess) => {
    const page = (await window.cdp.send("Target.getTargets")).targetInfos.find((one: any) => one.type === "page");
    const { sessionId } = await window.cdp.send("Target.attachToTarget", { targetId: page.targetId, flatten: true });
    return { url: page.url as string, targetId: page.targetId as string, run: async (expression: string) => (await window.cdp.send("Runtime.evaluate", { expression, returnByValue: true }, sessionId)).result.value };
  };

  browserTest("the user signs in, presses Done, and the agent goes on signed in", async () => {
    expect(await failure(browser.handoffs.tool(a, { reason: "x" }))).toContain("No page is open");
    await browser.open(a, { url, snapshot: false });
    await browser.evaluate(a, { code: "() => { localStorage.setItem('cart', '3'); document.cookie = 'seen=1'; }" });
    expect(await failure(browser.handoffs.tool(a, {}))).toContain("Say what the user should do");
    const waiting = await browser.handoffs.tool(a, { reason: "Sign in", wait_seconds: 0 });
    const id = /\(id (\w+)\)/.exec(waiting.text)![1]!;
    expect(told).toEqual(["Your turn in the browser: Sign in"]);
    expect(asks.open()).toMatchObject([{ id, options: ["Done", "Cancel"], freeText: false }]);
    expect(browser.extras().handoffs).toMatchObject([{ id, tab: "t1", reason: "Sign in" }]);
    // The tab is the user's until then; looking at it is allowed, acting is not, and nobody else may wait for it.
    expect(await failure(browser.press(a, { keys: "Enter" }))).toContain(`handoff ${id}`);
    expect((await browser.snapshot(a, {})).text).toContain("Please sign in");
    expect(await failure(browser.handoffs.tool(b, { id }))).toContain("no handoff");
    // The window starts with what the agent's browser had.
    await until(async () => (await pageOf(windows[0]!)).url === url);
    const page = await pageOf(windows[0]!);
    await until(async () => (await page.run("document.body?.innerText ?? ''")).includes("cart 3"));
    expect(await page.run("document.body.innerText")).toContain("seen before");
    await page.run("location.href = '/login'");
    await until(async () => (await page.run("document.title")) === "Home");
    const more = browser.handoffs.tool(a, { id, wait_seconds: 30 });
    asks.answer(id, "Done");
    const done = (await more).text;
    expect(done).toContain("The user is done (Sign in)");
    expect(done).toContain("Hello ann");
    expect(done).toContain("token t-1");
    expect(windows[0]!.cdp.closed).toBe(true);
    expect(browser.extras().handoffs).toEqual([]);
    expect((await browser.open(a, { url })).text).toContain("Hello ann");
  }, 60_000);

  browserTest("closing the window counts as done; cancelling leaves the tab as it was", async () => {
    const waiting = browser.handoffs.tool(a, { reason: "Look", wait_seconds: 30 });
    await until(() => windows.length === 2 && browser.extras().handoffs.length === 1);
    const page = await pageOf(windows[1]!);
    await page.run("document.cookie = 'closed=yes'; 1");
    await Bun.sleep(1500); // what is there is read every second
    await windows[1]!.cdp.send("Target.closeTarget", { targetId: page.targetId });
    expect((await waiting).text).toContain("The user is done (Look)");
    expect((await browser.storage(a, { kind: "cookies", name: "closed" })).text).toContain("closed = yes");

    const cancelled = browser.handoffs.tool(a, { reason: "Pay", wait_seconds: 30 });
    await until(() => browser.extras().handoffs.length === 1);
    asks.answer(asks.open()[0]!.id, "Cancel");
    expect((await cancelled).text).toContain("The user cancelled");
    expect((await browser.press(a, { keys: "Escape" })).text).toContain("Pressed Escape");
    // The browser closing ends the wait, and the question with it.
    const dropped = browser.handoffs.tool(a, { reason: "Pay", wait_seconds: 30 });
    await until(() => browser.extras().handoffs.length === 1);
    await browser.close("task-a");
    expect(await dropped).toMatchObject({ isError: true });
    expect(asks.open()).toEqual([]);
  }, 60_000);

  (process.env.SWITCHYARD_LIVE_BROWSER === "1" && findBrowser() ? test : test.skip)("a real window opens and is closed again", async () => {
    browser.handoffs.launch = async (dir, options) => {
      const made = await launchBrowser(dir, options);
      windows.push(made);
      return made;
    };
    const before = windows.length;
    await browser.open(b, { url, snapshot: false });
    const waiting = browser.handoffs.tool(b, { reason: "Nothing: this is a test of Switchyard and closes by itself", wait_seconds: 40 });
    await until(() => browser.extras().handoffs.length === 1, 20_000);
    const window = windows[before]!;
    const page = await pageOf(window);
    const { bounds } = await window.cdp.send("Browser.getWindowForTarget", { targetId: page.targetId });
    expect(bounds.width).toBeGreaterThan(400);
    expect(await page.run("navigator.userAgent")).not.toContain("Headless");
    await until(async () => (await page.run("document.visibilityState")) === "visible");
    await Bun.sleep(1200);
    asks.answer(asks.open()[0]!.id, "Done");
    expect((await waiting).text).toContain("The user is done");
  }, 60_000);
});
