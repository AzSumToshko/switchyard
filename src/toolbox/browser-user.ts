// The user's own browser, with their sign-ins, as something an agent can work in.
//
// A browser refuses remote control of the profile a person uses, and rightly: whoever holds that
// connection holds every tab. So the way in is a small extension (src/toolbox/extension/) the user
// loads once and pairs with a code. It connects here over a WebSocket on 127.0.0.1 and passes
// commands on to single tabs: those an agent opened itself, in a tab group with its name on it,
// and those the user shared from the extension's button. Both sides keep that rule.
//
// To the rest of the browser tools a connected browser is one more CdpConnection, so clicking,
// typing and reading run through the same code as in an agent's private browser.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import { HOME } from "../config";
import { readJson, writeJson } from "../store";
import { CdpError, type CdpConnection, type CdpHandler } from "./cdp";
import MANIFEST from "./extension/manifest.json.txt";
import POPUP_HTML from "./extension/popup.html.txt";
import POPUP_JS from "./extension/popup.js.txt";
import WORKER_JS from "./extension/worker.js.txt";
import type { Caller } from "./outputs";
import { existsSync, mkdirSync } from "../files";

export const LINK_PATH = "/tools/browser/link";
const EXTENSION_FILES: Record<string, string> = { "manifest.json": MANIFEST, "worker.js": WORKER_JS, "popup.html": POPUP_HTML, "popup.js": POPUP_JS };

/** Commands about one page. Everything about the browser as a whole, and every cookie, is the user's. */
const ALLOWED = /^(Page|Runtime|DOM|Input|Network|Emulation|Log)\.\w+$/;
const REFUSED = /cookie|^Page\.setDownloadBehavior$|^Network\.(clearBrowserCache|loadNetworkResource)$|^Page\.setBypassCSP$/i;

export interface Owner {
  key: string;
  label: string;
  color: string;
}

/** How a caller is named on its tab group: the kind of agent, in a colour of its own. */
export function ownerOf(caller: Caller): Owner {
  const client = (caller.client ?? "").toLowerCase();
  const kind = client.includes("claude") ? "Claude" : client.includes("codex") ? "Codex" : client.includes("cursor") ? "Cursor" : caller.client || "Agent";
  const color = kind === "Claude" ? "orange" : kind === "Codex" ? "cyan" : kind === "Cursor" ? "blue" : "purple";
  return { key: caller.key, label: kind.slice(0, 40), color };
}

interface TabMark {
  owner: string;
  how: "opened" | "shared";
  /** A dialog is open: the page answers nothing until it is closed, which is not the tab being starved. */
  dialog?: boolean;
  wokenAt?: number;
}

export type LinkSocket = ServerWebSocket<LinkData>;
export interface LinkData {
  nonce: string;
  timer?: ReturnType<typeof setTimeout>;
  link?: UserLink;
}

/** A command unanswered for this long makes us look whether the tab gets any time at all. */
const STARVED_MS = 3000;

const tabTarget = (id: number) => `tab-${id}`;
const tabNumber = (target: unknown) => Number(/^tab-(\d+)$/.exec(String(target))?.[1] ?? NaN);

/** One connected browser of the user's. A tab's target id and session id are both `tab-<number>`. */
export class UserLink implements CdpConnection {
  closed = false;
  onClose: () => void = () => {};
  readonly since = Date.now();
  /** The tabs the extension says agents have, by its tab number. */
  readonly tabs = new Map<number, TabMark>();
  private next = 1;
  private waiting = new Map<number, { resolve: (value: any) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private handlers = new Set<CdpHandler>();
  private pinger: ReturnType<typeof setInterval>;

  constructor(private socket: Pick<LinkSocket, "send" | "close">, readonly id: string, readonly browser: string, readonly version: string, public blocked: boolean, private hooks: { onShared: (link: UserLink, tab: number, owner: string) => void }) {
    // Traffic also keeps the extension's worker awake: the browser puts one to sleep after half a minute without any.
    this.pinger = setInterval(() => this.say({ type: "ping" }), 20_000);
  }

  private say(message: unknown): void {
    try {
      this.socket.send(JSON.stringify(message));
    } catch {
      // closing; its close event does the rest
    }
  }

  private request<T = any>(what: Record<string, unknown>, timeoutMs = 30_000): Promise<T> {
    if (this.closed) return Promise.reject(new CdpError("The user's browser is no longer connected."));
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new CdpError(`The user's browser did not answer ${String(what.method ?? what.do)} within ${Math.round(timeoutMs / 1000)} seconds.${what.do === "command" && this.tabs.get(Number(what.tab))?.how === "shared" ? " A tab the user is not looking at gets no time when the computer is busy: ask them to bring it to the front." : ""}`));
      }, timeoutMs);
      this.waiting.set(id, { resolve, reject, timer });
      this.say({ id, ...what });
    });
  }

  /** What the extension sent. */
  receive(message: any): void {
    if (message.id !== undefined) {
      const pending = this.waiting.get(message.id);
      if (!pending) return;
      this.waiting.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error !== undefined) pending.reject(new CdpError(plainError(String(message.error))));
      else pending.resolve(message.result ?? {});
      return;
    }
    const tab = Number(message.tab);
    switch (message.event) {
      case "cdp":
        {
          const mark = this.tabs.get(tab);
          if (!mark) break;
          if (message.method === "Page.javascriptDialogOpening") mark.dialog = true;
          else if (message.method === "Page.javascriptDialogClosed") mark.dialog = false;
          this.emit(String(message.method), message.params ?? {}, tabTarget(tab));
        }
        break;
      case "shared":
        this.tabs.set(tab, { owner: String(message.owner), how: "shared" });
        this.hooks.onShared(this, tab, String(message.owner));
        break;
      case "opened": {
        const opener = this.tabs.get(Number(message.opener));
        if (!opener) break;
        this.tabs.set(tab, { owner: opener.owner, how: "opened" });
        this.emit("Target.targetCreated", { targetInfo: { type: "page", targetId: tabTarget(tab), openerId: tabTarget(Number(message.opener)) } });
        break;
      }
      case "gone":
        this.tabs.delete(tab);
        this.emit("Target.targetDestroyed", { targetId: tabTarget(tab), byUser: message.reason === "user" });
        break;
      case "blocked":
        this.blocked = Boolean(message.blocked);
        break;
    }
  }

  private emit(method: string, params: any, sessionId?: string): void {
    for (const handler of this.handlers) {
      try {
        handler(method, params, sessionId);
      } catch (err) {
        console.error("an event of the user's browser could not be handled:", err);
      }
    }
  }

  /** Opens a tab for a caller, in its own group. Returns its target id. */
  async openTab(owner: Owner): Promise<string> {
    const { tab } = await this.request<{ tab: number }>({ do: "open", owner: owner.key, label: owner.label, color: owner.color });
    this.tabs.set(tab, { owner: owner.key, how: "opened" });
    return tabTarget(tab);
  }

  /** The tabs a caller has or may take: its own from before, and those offered to the next agent that asks. */
  async claim(owner: Owner): Promise<string[]> {
    const out: string[] = [];
    for (const [tab, mark] of this.tabs) {
      if (mark.owner !== owner.key && mark.owner !== "next") continue;
      if (mark.how === "shared") {
        await this.request({ do: "claim", tab, owner: owner.key, label: owner.label, color: owner.color });
        mark.owner = owner.key;
      }
      out.push(tabTarget(tab));
    }
    return out;
  }

  how(targetId: string): TabMark["how"] | undefined {
    return this.tabs.get(tabNumber(targetId))?.how;
  }

  /** Brings a tab to the front of the user's screen. */
  async show(targetId: string): Promise<void> {
    await this.request({ do: "show", tab: tabNumber(targetId) });
  }

  /** Gives a tab back to the user, as it is. */
  async release(targetId: string): Promise<void> {
    this.tabs.delete(tabNumber(targetId));
    await this.request({ do: "release", tab: tabNumber(targetId) }, 5000).catch(() => {});
  }

  /** Who the extension's button offers to share a tab with. */
  offer(agents: { key: string; label: string }[]): void {
    this.say({ type: "agents", agents });
  }

  async send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 30_000): Promise<T> {
    if (!sessionId) {
      const tab = tabNumber(params.targetId);
      switch (method) {
        case "Target.attachToTarget":
          await this.request({ do: "attach", tab });
          return { sessionId: tabTarget(tab) } as T;
        case "Target.closeTarget":
          this.tabs.delete(tab);
          await this.request({ do: "close", tab });
          return {} as T;
        // Which tab the user looks at is theirs to choose.
        case "Target.activateTarget":
        case "Target.setDiscoverTargets":
          return {} as T;
      }
      throw new CdpError(`${method} is not offered in the user's own browser.`);
    }
    const tab = tabNumber(sessionId);
    if (!this.tabs.has(tab)) throw new CdpError("That tab of the user's browser is not yours any more.");
    if (!ALLOWED.test(method) || REFUSED.test(method)) throw new CdpError(`${method} is not offered in the user's own browser.`);
    const late = setTimeout(() => void this.wake(tab), STARVED_MS);
    return this.request<T>({ do: "command", tab, method, params }, timeoutMs).finally(() => clearTimeout(late));
  }

  /**
   * A tab in the background runs at the lowest priority, and on a computer that is busy it may not
   * get a turn for minutes. When one answers not even a trifle, the extension puts it in a window of its own.
   */
  private async wake(tab: number): Promise<void> {
    const mark = this.tabs.get(tab);
    if (!mark || mark.dialog || mark.how !== "opened" || Date.now() - (mark.wokenAt ?? 0) < 30_000) return;
    mark.wokenAt = Date.now();
    const alive = await this.request({ do: "command", tab, method: "Runtime.evaluate", params: { expression: "1" } }, 1500).then(() => true, () => false);
    if (!alive && !mark.dialog) await this.request({ do: "wake", tab }, 10_000).catch(() => {});
  }

  on(handler: CdpHandler): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  /** The connection ended: every call that waits is told, and whoever works in it. */
  ended(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.pinger);
    for (const pending of this.waiting.values()) {
      clearTimeout(pending.timer);
      pending.reject(new CdpError("The connection to the user's browser ended."));
    }
    this.waiting.clear();
    this.onClose();
  }

  close(): void {
    try {
      this.socket.close();
    } catch {
      // already closed
    }
    this.ended();
  }
}

/** What the browser says when it cannot attach, in words an agent can act on. */
function plainError(text: string): string {
  if (/Cannot access a? ?chrome|Cannot access contents|cannot be scripted|Cannot attach to this target|chrome-extension:/i.test(text)) return "The browser does not let anyone work in that page (its own settings pages, the extension shop, and pages the user's organisation protects).";
  if (/Another debugger is already attached/i.test(text)) return "Developer tools or another program is already attached to that tab. Ask the user to close it.";
  if (/^\{.*"message"/.test(text)) {
    try {
      return JSON.parse(text).message;
    } catch {
      // as it is
    }
  }
  return text;
}

export interface UserBrowserHooks {
  /** A browser connected (again): someone may have been waiting for it. */
  onConnect?: (link: UserLink) => void;
  onShared?: (link: UserLink, tab: number, owner: string) => void;
  log?: (message: string) => void;
}

/** Every browser of the user's that is connected, the code they are paired with, and the extension's files. */
export class UserBrowsers {
  readonly links = new Map<string, UserLink>();
  private agents: { key: string; label: string }[] = [];
  private token: string;

  constructor(private hooks: UserBrowserHooks = {}, private dir = join(HOME, "browser")) {
    const kept = readJson<{ token?: string } | null>(this.file, null, () => {});
    this.token = /^[0-9a-f]{48}$/.test(kept?.token ?? "") ? kept!.token! : "";
  }

  private get file(): string {
    return join(this.dir, "pairing.json");
  }

  private secret(): string {
    if (!this.token) this.renew();
    return this.token;
  }

  /** A new code: browsers paired with the old one are disconnected and have to be paired again. */
  renew(): void {
    this.token = randomBytes(24).toString("hex");
    mkdirSync(this.dir, { recursive: true });
    writeJson(this.file, { token: this.token }, { mode: 0o600 });
    for (const link of [...this.links.values()]) link.close();
  }

  /** What the user copies into the extension once: where Switchyard listens, and the secret both sides prove they know. */
  code(port: number): string {
    return `${port}-${this.secret()}`;
  }

  /** Writes the extension's files where a browser can load them from, and returns the folder. */
  extensionFolder(): string {
    const folder = join(this.dir, "extension");
    mkdirSync(folder, { recursive: true });
    for (const [name, text] of Object.entries(EXTENSION_FILES)) {
      const path = join(folder, name);
      if (!existsSync(path) || readFileSync(path, "utf8") !== text) writeFileSync(path, text);
    }
    return folder;
  }

  /** The connected browser to use: the one named, or the only (or latest) one there is. */
  pick(name?: string): UserLink | undefined {
    const all = [...this.links.values()].filter((link) => !link.closed && (!name || link.browser === name));
    return all.sort((a, b) => b.since - a.since)[0];
  }

  setAgents(agents: { key: string; label: string }[]): void {
    this.agents = agents;
    for (const link of this.links.values()) link.offer(agents);
  }

  // ---- the socket ----

  /**
   * A browser's extension asks to connect. Web pages can reach 127.0.0.1 too, and their requests
   * carry their address as the origin, so only an extension's is let through; then it has to prove
   * it knows the code.
   */
  upgrade(req: Request, server: Pick<Server<LinkData>, "upgrade">): Response | undefined {
    if (!/^(chrome-)?extension:\/\/[\w-]+$/.test(req.headers.get("origin") ?? "")) return Response.json({ error: "Only the Switchyard browser extension connects here." }, { status: 403 });
    return server.upgrade(req, { data: { nonce: randomBytes(16).toString("hex") } }) ? undefined : Response.json({ error: "This address takes WebSocket connections." }, { status: 426 });
  }

  private proof(text: string): string {
    return createHmac("sha256", this.secret()).update(text).digest("hex");
  }

  readonly websocket = {
    // A full-page picture of a long page is large.
    maxPayloadLength: 128 * 1024 * 1024,
    idleTimeout: 60,
    open: (ws: LinkSocket) => {
      ws.send(JSON.stringify({ type: "challenge", nonce: ws.data.nonce }));
      ws.data.timer = setTimeout(() => ws.close(), 10_000);
    },
    message: (ws: LinkSocket, raw: string | Buffer) => {
      let message: any;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (ws.data.link) return ws.data.link.receive(message);
      if (message?.type !== "hello") return;
      const mine = Buffer.from(this.proof(`extension:${ws.data.nonce}:${String(message.nonce)}`));
      const given = Buffer.from(String(message.proof ?? ""));
      if (given.length !== mine.length || !timingSafeEqual(given, mine)) {
        ws.send(JSON.stringify({ type: "refused", reason: "The pairing code is not the current one. Copy it again from Switchyard." }));
        ws.close();
        return;
      }
      clearTimeout(ws.data.timer);
      const id = String(message.install || randomBytes(4).toString("hex")).replace(/[^\w-]/g, "").slice(0, 40);
      // The same browser connecting again takes the place of its earlier connection.
      this.links.get(id)?.close();
      const link = new UserLink(ws, id, ["edge", "chrome"].includes(message.browser) ? message.browser : "chromium", String(message.version ?? ""), Boolean(message.blocked), { onShared: (from, tab, owner) => this.hooks.onShared?.(from, tab, owner) });
      for (const entry of Array.isArray(message.tabs) ? message.tabs : []) if (Number.isInteger(entry?.tab)) link.tabs.set(entry.tab, { owner: String(entry.owner), how: entry.how === "shared" ? "shared" : "opened" });
      ws.data.link = link;
      this.links.set(id, link);
      ws.send(JSON.stringify({ type: "welcome", proof: this.proof(`switchyard:${String(message.nonce)}:${ws.data.nonce}`), agents: this.agents }));
      this.hooks.log?.(`the user's browser connected (${link.browser}, extension ${link.version})`);
      this.hooks.onConnect?.(link);
    },
    close: (ws: LinkSocket) => {
      clearTimeout(ws.data.timer);
      const link = ws.data.link;
      if (!link) return;
      if (this.links.get(link.id) === link) this.links.delete(link.id);
      link.ended();
    },
  };

  shutdown(): void {
    for (const link of [...this.links.values()]) link.close();
    this.links.clear();
  }
}
