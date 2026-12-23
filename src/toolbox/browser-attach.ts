// browser_attach and browser_detach: letting a caller work in the user's own signed-in browser,
// and taking it back out. The connection itself is in browser-user.ts; this decides who works
// where. A caller has its private browser all along; attached, the same tools act on its tabs in
// the user's browser until it detaches, its task ends, or the user ends it.
import { ToolError, type Caller, type ToolResult } from "./outputs";
import type { BrowserService, Proc, Session } from "./browser";
import { ownerOf, type UserLink } from "./browser-user";
import { formatSnapshot } from "./snapshot";

const userKey = (key: string) => `${key}@user`;

const NOT_CONNECTED =
  "The user's own browser is not connected to Switchyard. That takes them a minute, once: in the Switchyard app, Settings, Tools for agents, Your own browser, they load the extension and paste the pairing code. " +
  "Ask them with ask_user if the task needs their sign-ins; otherwise go on in your private browser, or let them sign in there with browser_handoff.";

export class Attachments {
  /** Callers whose browser tools act in the user's browser now. Stays set when the connection drops, so nobody is moved without knowing. */
  private callers = new Set<string>();
  /** Callers taken out of the user's browser by someone else; told on their next call, before anything is done in the wrong browser. */
  private ended = new Set<string>();
  private procs = new Map<UserLink, Proc>();

  constructor(private browser: BrowserService) {}

  keyOf(key: string): string {
    return this.callers.has(key) ? userKey(key) : key;
  }

  /** The caller's session in the user's browser; undefined when it works in its own. */
  session(caller: Caller): Session | undefined {
    if (this.ended.delete(caller.key)) throw new ToolError("Your use of the user's browser ended: they ended it, or you had not used it for a long time. Nothing was done. From here on you are in your private browser; browser_attach asks for theirs again.");
    if (!this.callers.has(caller.key)) return undefined;
    const session = this.browser.sessions.get(userKey(caller.key));
    if (!session) throw new ToolError("The connection to the user's browser ended (it was closed, or the extension was turned off). browser_attach takes it up again when it is back; browser_detach goes back to your private browser.");
    if (session.proc.link!.blocked) throw new ToolError("The user ended your access to their browser. Do not try to get back in: ask them (ask_user) if you still need it. browser_detach goes back to your private browser.");
    session.caller = caller;
    session.lastAt = Date.now();
    return session;
  }

  private proc(link: UserLink): Proc {
    const have = this.procs.get(link);
    if (have) return have;
    const proc: Proc = { key: `user:${link.id}`, link, browser: { cdp: link, pid: 0, dir: "", product: link.browser, kill: () => {} }, byCdpSession: new Map(), sessions: new Set(), off: () => {} };
    proc.off = link.on((method, params, sessionId) => this.browser.onEvent(proc, method, params, sessionId));
    link.onClose = () => {
      this.procs.delete(link);
      for (const session of proc.sessions) this.browser.sessions.delete(session.key);
      proc.sessions.clear();
      proc.off();
      this.tellAgents();
    };
    this.procs.set(link, proc);
    return proc;
  }

  /** The extension's button offers to share a tab with the agents that are attached. */
  private tellAgents(): void {
    const agents = [...this.browser.sessions.values()].filter((session) => session.mode === "user").map((session) => ({ key: session.caller.key, label: `${ownerOf(session.caller).label}: ${session.caller.label}`.slice(0, 70) }));
    this.browser.user.setAgents(agents);
  }

  async attach(caller: Caller, args: { url?: string; browser?: "edge" | "chrome"; wait_seconds?: number }): Promise<ToolResult> {
    let link = this.browser.user.pick(args.browser);
    const deadline = Date.now() + Math.min(Math.max(args.wait_seconds ?? 0, 0), 300) * 1000;
    while (!link && Date.now() < deadline) {
      await Bun.sleep(300);
      link = this.browser.user.pick(args.browser);
    }
    if (!link) throw new ToolError(args.browser && this.browser.user.pick() ? `The user's ${args.browser === "edge" ? "Edge" : "Chrome"} is not connected; ${this.browser.user.pick()!.browser} is. Leave browser out to use that one.` : NOT_CONNECTED);
    if (link.blocked) throw new ToolError("The user keeps agents out of their browser right now. Do not try to get around that: ask them (ask_user); they let agents in again from the Switchyard button in the browser.");
    const already = this.browser.sessions.get(userKey(caller.key));
    if (already && already.proc.link !== link) await this.leave(already, { closeTabs: false });
    const proc = this.proc(link);
    let session = this.browser.sessions.get(userKey(caller.key));
    if (!session) {
      // A question a page asks there ("Delete this for good?") is about the user's real account: it is never answered by itself.
      session = this.browser.makeSession(caller, proc, { key: userKey(caller.key), mode: "user", dialogs: "hold" });
      this.browser.sessions.set(session.key, session);
      proc.sessions.add(session);
    }
    this.callers.add(caller.key);
    this.ended.delete(caller.key);
    this.tellAgents();
    const mine = session;
    return this.browser.run(caller, async () => {
      const problems: string[] = [];
      for (const target of await link.claim(ownerOf(caller))) {
        if (mine.tabs.some((tab) => tab.targetId === target)) continue;
        await this.browser.attach(mine, target).catch((err) => problems.push((err as Error).message));
      }
      if (args.url) {
        const url = this.browser.address(caller, args.url);
        if (!/^https?:/i.test(url)) throw new ToolError("The user's own browser opens web addresses only.");
        mine.active = await this.browser.newTab(mine, url);
      }
      mine.lastAction = "Started working in the user's browser";
      const name = link.browser === "edge" ? "Edge" : link.browser === "chrome" ? "Chrome" : "browser";
      const lines = [
        `You now work in the user's own ${name}, signed in as they are. Every browser_* tool acts there until browser_detach.`,
        "What you do there is done in the user's name: read before you click, and leave sending, buying, deleting and changing settings to them unless they asked for exactly that. You see only the tabs you open (in a tab group with your name) and those the user shares with you.",
        mine.tabs.length ? `Your tabs there: ${mine.tabs.map((tab) => `${tab.id} ${tab.title || tab.url}${link.how(tab.targetId) === "shared" ? " (shared by the user)" : ""}`).join("; ")}.` : "You have no tab there yet: browser_open opens one, or the user shares one with the Switchyard button in their browser.",
        ...problems,
      ];
      if (args.url && mine.active) lines.push(formatSnapshot(await this.browser.collect(mine, mine.active), { maxChars: 3000 }).text);
      const news = this.browser.news(mine, mine.active);
      return { text: [...lines, news].filter(Boolean).join("\n") };
    });
  }

  async detach(caller: Caller, args: { close_tabs?: boolean }): Promise<ToolResult> {
    this.ended.delete(caller.key);
    if (!this.callers.has(caller.key)) return { text: "You are in your private browser already." };
    const session = this.browser.sessions.get(userKey(caller.key));
    const opened = session?.tabs.filter((tab) => session.proc.link!.how(tab.targetId) === "opened").length ?? 0;
    if (session) await this.leave(session, { closeTabs: Boolean(args.close_tabs) });
    this.callers.delete(caller.key);
    return { text: `You are out of the user's browser and back in your private one.${opened ? (args.close_tabs ? ` The ${opened === 1 ? "tab" : `${opened} tabs`} you opened there ${opened === 1 ? "is" : "are"} closed.` : ` The ${opened === 1 ? "tab" : `${opened} tabs`} you opened there stay${opened === 1 ? "s" : ""} open for the user.`) : ""} Tabs they shared are theirs again.` };
  }

  /** Takes a session out of the user's browser. Tabs the user shared are never closed. */
  async leave(session: Session, options: { closeTabs: boolean; unasked?: boolean }): Promise<void> {
    const link = session.proc.link!;
    if (options.unasked) this.ended.add(session.caller.key);
    this.callers.delete(session.caller.key);
    this.browser.sessions.delete(session.key);
    this.browser.handoffs.drop(session.key);
    session.proc.sessions.delete(session);
    clearTimeout(session.closeTimer);
    for (const tab of session.tabs) {
      session.proc.byCdpSession.delete(tab.sessionId);
      if (options.closeTabs && link.how(tab.targetId) === "opened") await link.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
      else await link.release(tab.targetId);
    }
    this.tellAgents();
  }

  /** The caller's task ended: the user gets their browser back as it is. */
  async end(key: string): Promise<void> {
    this.callers.delete(key);
    this.ended.delete(key);
    const session = this.browser.sessions.get(userKey(key));
    if (session) await this.leave(session, { closeTabs: false });
  }

  openTab(session: Session): Promise<string> {
    return session.proc.link!.openTab(ownerOf(session.caller));
  }

  /** The user shared a tab with an agent that is attached. One offered to "the next agent that asks" waits for browser_attach. */
  shared(link: UserLink, tab: number, owner: string): void {
    const session = this.browser.sessions.get(userKey(owner));
    if (!session || session.proc.link !== link) return;
    void this.browser.attach(session, `tab-${tab}`).then((added) => {
      session.notes.push(`The user shared a tab of their browser with you: ${added.id}, ${added.url}. browser_tabs with action "select" switches to it.`);
    }).catch((err) => session.notes.push(`The user shared a tab with you, but it could not be used: ${(err as Error).message}`));
  }

  // ---- for the app ----

  connected(): { id: string; browser: string; version: string; since: number; blocked: boolean }[] {
    return [...this.browser.user.links.values()].map((link) => ({ id: link.id, browser: link.browser, version: link.version, since: link.since, blocked: link.blocked }));
  }

  view(): { key: string; label: string; taskId?: string; browser: string; tabs: { id: string; url: string; title: string; shared: boolean }[] }[] {
    return [...this.browser.sessions.values()].filter((session) => session.mode === "user").map((session) => ({
      key: session.key, label: session.caller.label, taskId: session.caller.taskId, browser: session.proc.link!.browser,
      tabs: session.tabs.map((tab) => ({ id: tab.id, url: tab.url, title: tab.title, shared: session.proc.link!.how(tab.targetId) === "shared" })),
    }));
  }
}
