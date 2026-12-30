// browser_handoff: a page that needs the user (a login, a second factor, a captcha, a payment) is
// put in front of them, and the agent goes on afterwards with what they did.
//
// An agent's private browser has no window and cannot be given one while it runs. So the page is
// opened in a second browser that has one, on a profile of its own, with the cookies and the site
// storage the agent's browser has; when the user is done, those are carried back, the window is
// closed, and the agent's tab opens where the user ended. In the user's own browser (browser_attach)
// the tab is there already and is only brought to the front.
import { join } from "node:path";
import { launchBrowser, type BrowserProcess } from "./cdp";
import { ToolError, type Caller, type ToolResult } from "./outputs";
import { BROWSER_DIR, oneLine, type BrowserService, type Session, type Tab } from "./browser";
import { formatSnapshot } from "./snapshot";
import { rmSync } from "../files";

/** The toolbox's questions to the user (Asks in misc.ts), as far as they are needed here. */
export interface AskFlow {
  create(caller: Caller, args: { question: string; options?: string[]; detail?: string; free_text?: boolean; kind?: "handoff" }): { id: string };
  get(id: string): { answer?: string } | undefined;
  answer(id: string, answer: string): unknown;
  wait(id: string, ms: number): Promise<{ answer?: string } | undefined>;
}

interface SiteStorage {
  local: Record<string, string>;
  session: Record<string, string>;
}
/** What signs someone in: cookies, and each site's own storage. */
interface Carried {
  cookies: unknown[];
  storage: Record<string, SiteStorage>;
  url: string;
}

interface Handoff {
  id: string;
  /** The session's key: the caller's, with "@user" in the user's browser. */
  key: string;
  owner: string;
  label: string;
  taskId?: string;
  tab: string;
  reason: string;
  url: string;
  at: number;
  window?: Window;
  /** Settles once the user answered and what they did was carried back. */
  finished: Promise<ToolResult>;
  over: boolean;
  dropped?: boolean;
}

const DONE = "Done";
const CANCEL = "Cancel";
const READ_STORAGE = "(() => { const all = (s) => Object.fromEntries(Object.keys(s).map((k) => [k, s.getItem(k)])); try { return { origin: location.origin, local: all(localStorage), session: all(sessionStorage) }; } catch (err) { return null; } })()";
/** Fills a site's storage before any of its own scripts run. */
const seed = (storage: Record<string, SiteStorage>) =>
  `(() => { const all = ${JSON.stringify(storage).replace(/</g, "\\u003c")}; const mine = all[location.origin]; if (!mine) return; try { for (const [k, v] of Object.entries(mine.local)) localStorage.setItem(k, v); for (const [k, v] of Object.entries(mine.session)) sessionStorage.setItem(k, v); } catch (err) {} })()`;

/** The window the user works in: a browser of its own, looked at every second so that closing it loses nothing. */
class Window {
  private last: Carried;
  private timer?: ReturnType<typeof setInterval>;
  private pages = new Map<string, { sessionId: string }>();
  private front = "";
  private looking: Promise<void> | undefined;
  private closed = false;
  onClosed: () => void = () => {};

  private constructor(private browser: BrowserProcess, private dir: string, start: Carried, readonly userAgent: string) {
    this.last = start;
  }

  static async open(id: string, start: Carried, launch: typeof launchBrowser): Promise<Window> {
    // Named like the shared browser's folder, so one that is left over is removed at the next start.
    const dir = join(BROWSER_DIR, `run-handoff-${id}`);
    const browser = await launch(dir, { headed: true });
    try {
      const { cdp } = browser;
      const version = await cdp.send<{ userAgent: string }>("Browser.getVersion");
      const window = new Window(browser, dir, start, version.userAgent.replace("HeadlessChrome", "Chrome"));
      cdp.onClose = () => window.gone();
      cdp.on((method, params) => {
        if (method === "Target.targetDestroyed" && window.pages.delete(params.targetId) && !window.pages.size) window.gone();
      });
      await cdp.send("Target.setDiscoverTargets", { discover: true });
      if (start.cookies.length) await cdp.send("Storage.setCookies", { cookies: start.cookies });
      const page = (await cdp.send<{ targetInfos: any[] }>("Target.getTargets")).targetInfos.find((target) => target.type === "page");
      if (!page) throw new ToolError("The window for the user opened without a page.");
      const { sessionId } = await window.page(page.targetId);
      await cdp.send("Page.enable", {}, sessionId);
      const { identifier } = await cdp.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", { source: seed(start.storage) }, sessionId);
      // Only the first page starts from the agent's storage; from then on it is the user's.
      const off = cdp.on((method, _params, from) => {
        if (method !== "Page.domContentEventFired" || from !== sessionId) return;
        off();
        void cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }, sessionId).catch(() => {});
      });
      await cdp.send("Page.navigate", { url: start.url }, sessionId).catch(() => {});
      await cdp.send("Page.bringToFront", {}, sessionId).catch(() => {});
      window.timer = setInterval(() => void window.look(), 1000);
      return window;
    } catch (err) {
      browser.cdp.onClose = () => {};
      browser.kill();
      throw err;
    }
  }

  private async page(targetId: string): Promise<{ sessionId: string }> {
    const have = this.pages.get(targetId);
    if (have) return have;
    const page = await this.browser.cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    this.pages.set(targetId, page);
    return page;
  }

  /** Reads the cookies and every open page's storage, as they are now. */
  look(): Promise<void> {
    this.looking ??= (async () => {
      const { cdp } = this.browser;
      const { cookies } = await cdp.send<{ cookies: unknown[] }>("Storage.getCookies", {}, undefined, 5000);
      const targets = (await cdp.send<{ targetInfos: any[] }>("Target.getTargets", {}, undefined, 5000)).targetInfos.filter((target) => target.type === "page" && /^https?:/.test(target.url));
      const storage = { ...this.last.storage };
      for (const target of targets) {
        const { sessionId } = await this.page(target.targetId);
        const read = await cdp.send<any>("Runtime.evaluate", { expression: READ_STORAGE, returnByValue: true }, sessionId, 3000).catch(() => undefined);
        const value = read?.result?.value;
        if (value?.origin) storage[value.origin] = { local: value.local, session: value.session };
      }
      // The page the user began in, as long as it is open; a sign-in window it opened closes again by itself.
      const main = targets.find((target) => target.targetId === this.front) ?? targets.at(-1);
      this.front = main?.targetId ?? this.front;
      this.last = { cookies, storage, url: main?.url ?? this.last.url };
    })().catch(() => {}).finally(() => (this.looking = undefined));
    return this.looking;
  }

  private gone(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.onClosed();
  }

  async take(): Promise<Carried> {
    if (!this.closed) {
      await this.looking;
      await this.look();
    }
    return this.last;
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    this.browser.cdp.onClose = () => {};
    this.browser.cdp.close();
    this.browser.kill();
    setTimeout(() => {
      try {
        rmSync(this.dir, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // removed at the next start
      }
    }, 1500);
  }
}

export class Handoffs {
  private list = new Map<string, Handoff>();
  /** How the window is started. Tests use one without a window. */
  launch: typeof launchBrowser = launchBrowser;

  constructor(private browser: BrowserService, private asks?: AskFlow) {}

  async tool(caller: Caller, args: { reason?: string; tab?: string; id?: string; wait_seconds?: number }): Promise<ToolResult> {
    let handoff = args.id ? this.list.get(args.id) : undefined;
    if (args.id && (!handoff || handoff.owner !== caller.key)) throw new ToolError(`You have no handoff with the id ${args.id}.`);
    if (!handoff) handoff = await this.start(caller, args);
    const waitMs = Math.min(Math.max(args.wait_seconds ?? 50, 0), 840) * 1000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const still = new Promise<undefined>((done) => (timer = setTimeout(() => done(undefined), waitMs)));
    const result = await Promise.race([handoff.finished, still]);
    clearTimeout(timer);
    if (result) {
      this.list.delete(handoff.id);
      return result;
    }
    return { text: `The user is not done yet (id ${handoff.id}). The page is open in front of them; tab ${handoff.tab} waits. Carry on with what does not depend on it, or call browser_handoff with id "${handoff.id}" to keep waiting.` };
  }

  private async start(caller: Caller, args: { reason?: string; tab?: string }): Promise<Handoff> {
    const asks = this.asks;
    if (!asks) throw new ToolError("Nobody can be asked here.");
    const reason = oneLine(args.reason ?? "", 300);
    if (!reason) throw new ToolError("Say what the user should do (reason), e.g. \"Sign in to GitHub, including the code from your phone\".");
    return this.browser.run(caller, async (session) => {
      const tab = this.browser.tab(session, args.tab);
      if (tab.handoff) throw new ToolError(`Tab ${tab.id} is with the user already. Wait for them with id "${tab.handoff}".`);
      if (session.mode === "own" && !/^https?:/.test(tab.url)) throw new ToolError("There is no web page in this tab to hand over. Open it first.");
      const url = tab.url;
      const ask = asks.create(caller, {
        question: `Your turn in the browser: ${reason}`, options: [DONE, CANCEL], free_text: false, kind: "handoff",
        detail: session.mode === "user"
          ? `The page is in front in your own browser: ${url}\nPress Done when you have finished, and the agent goes on from there.`
          : `A browser window opened at ${url}\nPress Done when you have finished (or close the window), and the agent goes on signed in as you left it.`,
      });
      const handoff: Handoff = { id: ask.id, key: session.key, owner: caller.key, label: caller.label, taskId: caller.taskId, tab: tab.id, reason, url, at: Date.now(), over: false, finished: undefined as never };
      tab.handoff = ask.id;
      try {
        if (session.mode === "user") await session.proc.link!.show(tab.targetId);
        else {
          handoff.window = await Window.open(ask.id, await this.read(session, tab), this.launch);
          // Closing the window says "done" as clearly as the button does.
          handoff.window.onClosed = () => this.settle(ask.id, DONE);
        }
      } catch (err) {
        tab.handoff = undefined;
        this.settle(ask.id, CANCEL);
        throw err;
      }
      handoff.finished = this.finish(caller, session, tab, handoff);
      handoff.finished.catch(() => {});
      this.list.set(ask.id, handoff);
      session.lastAction = `Waiting for you: ${reason}`;
      return handoff;
    });
  }

  /** Answers the question for the user, when the answer came another way. */
  private settle(id: string, answer: string): void {
    try {
      if (this.asks?.get(id)?.answer === undefined) this.asks?.answer(id, answer);
    } catch {
      // answered in the same moment
    }
  }

  /** What the agent's tab is signed in with. */
  private async read(session: Session, tab: Tab): Promise<Carried> {
    const { cdp } = session.proc.browser;
    const { cookies } = await cdp.send<{ cookies: unknown[] }>("Storage.getCookies", session.contextId ? { browserContextId: session.contextId } : {});
    const read = await cdp.send<any>("Runtime.evaluate", { expression: READ_STORAGE, returnByValue: true }, tab.sessionId).catch(() => undefined);
    const value = read?.result?.value;
    return { cookies, url: tab.url, storage: value?.origin ? { [value.origin]: { local: value.local, session: value.session } } : {} };
  }

  private async finish(caller: Caller, session: Session, tab: Tab, handoff: Handoff): Promise<ToolResult> {
    try {
      let answer: string | undefined;
      // The wait is renewed for as long as the question is open; a day at a time is the most a timer takes well.
      while (answer === undefined && !handoff.dropped) answer = (await this.asks!.wait(handoff.id, 3_600_000))?.answer;
      const carried = answer === DONE && !handoff.dropped ? await handoff.window?.take() : undefined;
      handoff.window?.close();
      tab.handoff = undefined;
      if (handoff.dropped || this.browser.sessions.get(handoff.key) !== session) return { text: "Your browser was closed while the user had the page.", isError: true };
      if (answer !== DONE) return { text: `The user cancelled: they did not do what you asked (${handoff.reason}). Tab ${tab.id} is as it was. Do not ask again for the same thing unless something changed.` };
      return await this.browser.run(caller, async () => {
        if (!session.tabs.includes(tab)) return { text: "The user is done, but closed the tab. Open the page again with browser_open.", isError: true };
        if (carried) await this.bring(session, tab, carried, handoff.window!.userAgent);
        else await this.browser.quiet(session, tab, 2500);
        session.lastAction = "Went on after you were done";
        const page = await this.browser.collect(session, tab);
        const news = this.browser.news(session, tab);
        return { text: [`The user is done (${handoff.reason}). ${session.mode === "user" ? "" : "Their cookies and the site's storage are in your browser now. "}The page is now:`, formatSnapshot(page, { maxChars: 4000 }).text, news].filter(Boolean).join("\n") };
      });
    } finally {
      handoff.over = true;
      tab.handoff = undefined;
    }
  }

  /** Puts what the user ended with into the agent's browser, and opens the page they ended on. */
  private async bring(session: Session, tab: Tab, carried: Carried, userAgent: string): Promise<void> {
    const { cdp } = session.proc.browser;
    if (carried.cookies.length) await cdp.send("Storage.setCookies", { cookies: carried.cookies, ...(session.contextId ? { browserContextId: session.contextId } : {}) });
    // A site may tie a sign-in, or a passed captcha, to the browser it was done in: say the same name.
    session.userAgent = userAgent;
    for (const open of session.tabs) await cdp.send("Emulation.setUserAgentOverride", { userAgent }, open.sessionId).catch(() => {});
    const { identifier } = await cdp.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", { source: seed(carried.storage) }, tab.sessionId);
    try {
      await this.browser.navigate(session, tab, carried.url, "load", 20_000).catch((err) => session.notes.push((err as Error).message));
    } finally {
      await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }, tab.sessionId).catch(() => {});
    }
  }

  /** The browser it belongs to is closed, or its task ended: the user is not kept waiting for. */
  drop(key: string): void {
    for (const handoff of this.list.values()) {
      if (handoff.key !== key || handoff.over) continue;
      handoff.dropped = true;
      this.settle(handoff.id, CANCEL);
      handoff.window?.close();
    }
  }

  /** For the app: what waits for the user. The id answers it, at /tools/asks/answer with "Done" or "Cancel". */
  open(): { id: string; key: string; label: string; taskId?: string; tab: string; reason: string; url: string; at: number }[] {
    return [...this.list.values()].filter((one) => !one.over).map(({ id, key, label, taskId, tab, reason, url, at }) => ({ id, key, label, taskId, tab, reason, url, at }));
  }

  shutdown(): void {
    for (const handoff of this.list.values()) {
      if (handoff.over) continue;
      handoff.dropped = true;
      handoff.window?.close();
    }
  }
}
