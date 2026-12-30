// Tries the real extension (src/toolbox/extension/) in a real browser: loads it into a headless
// Edge or Chrome on a throwaway profile, pairs it through its own popup, and lets an agent work in
// tabs through it. The user's browser and profile are not touched, and no daemon is needed. The
// profile is not signed in to the user's Windows account and does not sync, and it is deleted when
// the test ends, however it ends (dev/throwaway-profile.ts).
// Prints what went wrong; with a folder as argument it keeps pictures of the popup there.
// Usage: bun dev/browser-extension-test.ts [folder for pictures]
import { mkdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LinkData } from "../src/toolbox/browser-user";
import type { CdpConnection } from "../src/toolbox/cdp";
import { browserApart, throwawayProfile } from "./throwaway-profile";

// Switchyard's folder for the test, the browser's profile inside it: deleted when the test ends.
const throwaway = throwawayProfile("switchyard-extension-");
const home = throwaway.dir;
process.env.SWITCHYARD_HOME = home;
let browser: CdpConnection | undefined;
const { BrowserService } = await import("../src/toolbox/browser");
const { Cdp, findBrowser } = await import("../src/toolbox/cdp");
const { LINK_PATH } = await import("../src/toolbox/browser-user");

const pictures = process.argv[2];
if (pictures) mkdirSync(pictures, { recursive: true });
let failures = 0;
const check = (what: string, ok: unknown, detail: unknown = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : `  ${String(detail).slice(0, 600)}`}`);
};
const until = async (what: () => unknown, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) {
    const found = await what();
    if (found) return found as any;
  }
  return undefined;
};

const site = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch: (req) => new Response(`<!doctype html><title>${new URL(req.url).pathname}</title><h1>Page ${new URL(req.url).pathname}</h1><label>Name <input id="n"></label><button onclick="document.querySelector('h1').textContent='hello '+document.getElementById('n').value">Greet</button><a href="/linked" target="_blank">New tab</a><button onclick="document.querySelector('h1').textContent=confirm('Sure?')?'yes':'no'">Ask</button>`, { headers: { "content-type": "text/html" } }),
});
const url = `http://127.0.0.1:${site.port}`;
const service = new BrowserService({ log: (text) => console.log(`     ${text}`) });
const server = Bun.serve<LinkData>({ hostname: "127.0.0.1", port: 0, websocket: service.user.websocket, fetch: (req, self) => (new URL(req.url).pathname === LINK_PATH ? service.user.upgrade(req, self) : new Response("no", { status: 404 })) });

const profile = join(home, "profile");
const caller = { key: "task-x", label: "Tidy the shop", taskId: "x", client: "claude", roots: [home], cwd: home };

try {
  const exe = findBrowser();
  if (!exe) throw new Error("no browser on this computer");
  // Loading an extension from the command line is a feature turned off, in the same flag as the sign-in.
  throwaway.started(Bun.spawn([exe, "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, `--load-extension=${service.user.extensionFolder()}`, ...browserApart("DisableLoadExtensionCommandLineSwitch"), "--window-size=1200,800", `${url}/users-own`], { stdout: "ignore", stderr: "ignore", windowsHide: true }));
  const portFile = join(profile, "DevToolsActivePort");
  await until(() => existsSync(portFile) && readFileSync(portFile, "utf8").includes("\n"));
  const [port, path] = readFileSync(portFile, "utf8").trim().split(/\r?\n/);
  const cdp = await Cdp.connect(`ws://127.0.0.1:${port}${path}`);
  browser = cdp;
  const targets = async (): Promise<any[]> => (await cdp.send("Target.getTargets")).targetInfos;
  const worker = await until(async () => (await targets()).find((one) => one.type === "service_worker" && one.url.endsWith("/worker.js")));
  check("the extension loads and its worker starts", worker, JSON.stringify((await targets()).map((one) => one.url)));
  const base = worker.url.replace(/worker\.js$/, "");

  // The popup, opened as a page: what a click on the button shows.
  const { targetId } = await cdp.send("Target.createTarget", { url: `${base}popup.html` });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const popup = async (expression: string) => {
    const answer = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId);
    return answer.exceptionDetails ? `threw ${answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text}` : answer.result.value;
  };
  const say = (message: Record<string, unknown>) => popup(`chrome.runtime.sendMessage(${JSON.stringify(message)}).then((a) => JSON.stringify(a))`);
  const text = () => popup("document.getElementById('main').innerText");
  const picture = async (name: string) => {
    if (!pictures) return;
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 300, height: Number(await popup("document.body.offsetHeight")), deviceScaleFactor: 2, mobile: false }, sessionId);
    writeFileSync(join(pictures, `${name}.png`), Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId)).data, "base64"));
  };
  const redraw = async () => { await popup("draw()"); return String(await text()); };
  const click = (label: string) => popup(`[...document.querySelectorAll('button')].find((b) => b.textContent.startsWith(${JSON.stringify(label)})).click()`);

  await until(async () => String(await text()).includes("Pair with Switchyard"));
  await picture("popup-pair");
  await popup("document.querySelector('input').value = 'nonsense'");
  await click("Pair");
  check("a wrong code is refused in words", await until(async () => String(await text()).includes("not a pairing code")), await text());
  await popup(`document.querySelector('input').value = ${JSON.stringify(service.user.code(server.port!))}`);
  await click("Pair");
  const link = await until(() => service.user.pick());
  check("it pairs with the code and connects", link);
  check("it says which browser it is", ["edge", "chrome"].includes(link.browser), link.browser);
  check("the popup offers to share with the next agent", /Share with the next agent/.test(await redraw()), await text());

  const attached = await service.attached.attach(caller, { url: `${url}/agent` });
  check("an agent opens a tab of its own", attached.text.includes("Page /agent"), attached.text);
  const groups = JSON.parse(await popup("chrome.tabGroups.query({}).then((g) => JSON.stringify(g))"));
  check("the tab is in a group with the agent's name and colour", groups[0]?.title === "Claude" && groups[0]?.color === "orange", JSON.stringify(groups));
  const greeted = await service.fill(caller, { fields: [{ target: "Name", value: "ann" }], submit: "Greet" });
  check("typing and clicking work in a tab in the background", greeted.text.includes("hello ann"), greeted.text);
  const started = Date.now();
  const shot = await service.screenshot(caller, {});
  console.log(`     the agent's tab is in ${JSON.parse(await popup(`chrome.tabs.get(${Number(/\d+/.exec(service.current("task-x")!.active!.targetId)![0])}).then((t) => chrome.tabs.query({ windowId: t.windowId })).then((all) => all.length)`)) > 1 ? "the user's window" : "a window of its own (the computer is busy)"}`);
  check(`a picture of it (${Date.now() - started} ms)`, shot.images?.length === 1 && Date.now() - started < 8000, shot.text);
  const asked = await service.click(caller, { target: "Ask" });
  check("a question is held for an answer", asked.text.includes("waits for an answer"), asked.text);
  check("and answered on purpose", (await service.dialog(caller, { action: "dismiss" })).text.includes("no"));
  await picture("popup-share");

  await service.click(caller, { target: "New tab" });
  check("a tab its page opened is the agent's too", await until(() => service.current("task-x")!.tabs.length === 2, 5000), (await service.tabs(caller, {})).text);
  const before = service.current("task-x")!.tabs.length;
  const agentTab = Number(/\d+/.exec(service.current("task-x")!.tabs[0]!.targetId)![0]);
  await popup(`chrome.tabs.create({ url: ${JSON.stringify(`${url}/ctrl-t`)}, openerTabId: ${agentTab}, active: false }).then(() => 1)`);
  await Bun.sleep(1200);
  check("a tab the user opens from there is not", service.current("task-x")!.tabs.length === before, (await service.tabs(caller, {})).text);

  const own = JSON.parse(await popup("chrome.tabs.query({}).then((t) => JSON.stringify(t.map((one) => ({ id: one.id, index: one.index, group: one.groupId }))))")).filter((one: any) => one.group === -1);
  const refusedAttach = await link.request?.({ do: "attach", tab: own[0].id }).then(() => "", (err: Error) => err.message);
  check("a tab of the user's is refused by the extension itself", /not one an agent may use/.test(refusedAttach), refusedAttach);
  const refusedCommand = await link.request?.({ do: "command", tab: agentTab, method: "Network.getAllCookies", params: {} }).then(() => "", (err: Error) => err.message);
  check("cookies are refused by the extension itself", /not offered/.test(refusedCommand), refusedCommand);

  // The popup shares the tab in front, so that is what this one is.
  await popup(`chrome.tabs.update(${own[0].id}, { active: true }).then(() => 1)`);
  await say({ do: "share", tab: own[0].id, agent: "task-x" });
  const note = await until(() => service.current("task-x")!.notes.find((one) => one.includes("shared a tab")), 6000);
  check("the user shares a tab with the agent", /users-own/.test(note), note);
  const popupStatus = JSON.parse(await say({ do: "status", tab: own[0].id }));
  check("the popup of a shared tab says with whom", popupStatus.result.tab?.label?.startsWith("Claude"), JSON.stringify(popupStatus));

  await say({ do: "stop" });
  await until(() => link.blocked);
  check("Stop all agents takes every tab back", !service.current("task-x")!.tabs.length, "tabs left");
  check("and keeps them out", /keeps agents out/.test(await service.attached.attach(caller, {}).then(() => "", (err) => err.message)));
  check("the popup says so", /Agents are kept out/.test(await redraw()), await text());
  await picture("popup-blocked");
  await say({ do: "allow" });
  await until(() => !link.blocked);
  check("until the user lets them in", (await service.attached.attach(caller, { url: `${url}/back` })).text.includes("Page /back"));
  const gone = await service.attached.detach(caller, { close_tabs: true });
  check("leaving closes only the agent's tab", gone.text.includes("closed") && (await targets()).some((one) => one.url.endsWith("/users-own")) && !(await targets()).some((one) => one.url.endsWith("/back")), gone.text);
} catch (err) {
  check("the test ran to its end", false, (err as Error).stack);
} finally {
  service.shutdown();
  server.stop(true);
  site.stop(true);
  // Edge may have handed the launch over to a second process, which only this closes.
  await browser?.send("Browser.close").catch(() => {});
  await Bun.sleep(500);
  throwaway.cleanUp();
}
console.log(failures ? `\n${failures} did not go as expected.` : "\nThe extension does what it should.");
process.exit(failures ? 1 : 0);
