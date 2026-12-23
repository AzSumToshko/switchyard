// The live view of an agent's browser: frames as the page draws them, for the app, and the user's
// clicks and keys going the other way. While the user drives a tab, the agent's actions on it wait
// (BrowserService.yieldTab). Only the desktop app reaches this; a worker's token does not.
import { ToolError } from "./outputs";
import type { BrowserService, Session, Tab } from "./browser";

export interface LiveFrame {
  /** A JPEG, base64. */
  data: string;
  /** The page's size in CSS pixels, which is what clicks are measured in. */
  width: number;
  height: number;
}

/** How long after the user's last click or key the tab is still theirs. */
const USER_MS = 4000;
/** "take" keeps a tab for the user this long without a click, so a closed app cannot hold it for ever. */
const TAKE_MS = 120_000;

export interface LiveInput {
  key?: string;
  tab?: string;
  type?: string;
  x?: number;
  y?: number;
  button?: "left" | "right" | "middle";
  double?: boolean;
  dx?: number;
  dy?: number;
  /** For type "key": a key or shortcut, as browser_press takes it. */
  keys?: string;
  text?: string;
}

export class Live {
  constructor(private browser: BrowserService) {}

  private find(key: string, tabId?: string): { session: Session; tab: Tab } | undefined {
    const session = this.browser.sessions.get(key);
    const tab = session && (tabId ? session.tabs.find((candidate) => candidate.id === tabId) : session.active);
    return session && tab ? { session, tab } : undefined;
  }

  /**
   * Server-sent events: "frame" with the picture, "page" when the address, the title or who holds
   * the tab changes, "end" when the browser is gone. Without a tab it follows the agent from one
   * tab to the next. A slow reader gets the newest frame, not all of them.
   */
  stream(key: string, tabId?: string): Response | undefined {
    if (!this.find(key, tabId)) return undefined;
    const encoder = new TextEncoder();
    let watching: { session: Session; tab: Tab } | undefined;
    let latest: LiveFrame | undefined;
    let sentAt = 0;
    let told = "";
    let timer: ReturnType<typeof setInterval> | undefined;
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const event = (name: string, data: unknown) => controller.enqueue(encoder.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
    const flush = () => {
      if (!latest || (controller.desiredSize ?? 0) <= 0) return;
      const frame = latest;
      latest = undefined;
      sentAt = Date.now();
      event("frame", frame);
    };
    const viewer = (frame: LiveFrame) => {
      latest = frame;
      flush();
    };
    const drop = () => {
      if (!watching) return;
      watching.tab.viewers.delete(viewer);
      void this.browser.uncast(watching.session, watching.tab);
      watching = undefined;
    };
    const stop = () => {
      clearInterval(timer);
      drop();
    };
    let looking = false;
    const look = async () => {
      if (looking) return;
      looking = true;
      try {
        const now = this.find(key, tabId);
        if (!now) {
          if (this.browser.sessions.has(key) && !tabId) return; // between two tabs
          stop();
          event("end", {});
          controller.close();
          return;
        }
        if (now.tab !== watching?.tab) {
          drop();
          watching = now;
          now.tab.viewers.add(viewer);
          sentAt = 0;
          await this.browser.cast(now.session, now.tab, { maxSide: 1280, every: 1 });
        }
        const state = { tab: now.tab.id, url: this.browser.scrub(now.session, now.tab.url), title: this.browser.scrub(now.session, now.tab.title), width: now.tab.viewport.width, height: now.tab.viewport.height, user: this.browser.userActive(now.tab), handoff: now.tab.handoff, lastAction: now.session.lastAction };
        const text = JSON.stringify(state);
        if (text !== told) event("page", state);
        told = text;
        // The browser sends a frame when the page is drawn. One that stands still is asked for its first,
        // and so is a tab in the background of the user's own browser, which is never drawn.
        if (Date.now() - sentAt > (now.session.mode === "user" ? 1000 : sentAt ? Infinity : 0)) {
          const shot = await this.browser.grab(now.session, now.tab, { format: "jpeg", quality: 60, maxSide: 1280 }).catch(() => undefined);
          if (shot && now.tab === watching?.tab) viewer({ data: shot.data.toString("base64"), width: now.tab.viewport.width, height: now.tab.viewport.height });
        }
        flush();
      } catch {
        // the page is going away; the next look says so
      } finally {
        looking = false;
      }
    };
    const body = new ReadableStream<Uint8Array>({
      start: (given) => {
        controller = given;
        timer = setInterval(() => void look(), 250);
        void look();
      },
      pull: () => flush(),
      cancel: stop,
    }, { highWaterMark: 2 });
    return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
  }

  /** What the user did on the picture: x and y in the page's own pixels. */
  async input(args: LiveInput): Promise<{ ok: true; user: boolean }> {
    const found = this.find(String(args.key ?? ""), args.tab);
    if (!found) throw new ToolError("That browser tab is no longer open.");
    const { session, tab } = found;
    if (args.type === "release") {
      tab.userUntil = undefined;
      return { ok: true, user: false };
    }
    const cdp = session.proc.browser.cdp;
    const until = Date.now() + (args.type === "take" ? TAKE_MS : USER_MS);
    // A click does not cut short what "take" asked for.
    tab.userUntil = Math.max(tab.userUntil ?? 0, until);
    const point = () => {
      const [x, y] = [Number(args.x), Number(args.y)];
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new ToolError("Give x and y, in the page's pixels.");
      return { x: Math.min(Math.max(x, 0), tab.viewport.width - 1), y: Math.min(Math.max(y, 0), tab.viewport.height - 1) };
    };
    switch (args.type) {
      case "take":
        break;
      case "click": {
        const { x, y } = point();
        await this.browser.mouse(session, tab, x, y, { button: args.button, count: args.double ? 2 : 1, byUser: true });
        break;
      }
      // Pressing, moving and letting go one by one, for dragging and for selecting text.
      case "down":
      case "up":
      case "move": {
        const held = args.type === "move" ? args.button : args.button ?? "left";
        const buttons = args.type === "up" || !held ? 0 : held === "left" ? 1 : held === "right" ? 2 : 4;
        await cdp.send("Input.dispatchMouseEvent", { ...point(), type: args.type === "down" ? "mousePressed" : args.type === "up" ? "mouseReleased" : "mouseMoved", ...(held ? { button: held } : {}), buttons, ...(args.type === "move" ? {} : { clickCount: 1 }) }, tab.sessionId);
        break;
      }
      case "wheel":
        await cdp.send("Input.dispatchMouseEvent", { ...point(), type: "mouseWheel", deltaX: Number(args.dx) || 0, deltaY: Number(args.dy) || 0 }, tab.sessionId);
        break;
      case "key":
        await this.browser.key(session, tab, String(args.keys ?? ""), true);
        break;
      case "text":
        await cdp.send("Input.insertText", { text: String(args.text ?? "").slice(0, 20_000) }, tab.sessionId);
        break;
      default:
        throw new ToolError(`"${String(args.type)}" is not something to do. Use click, move, down, up, wheel, key, text, take or release.`);
    }
    return { ok: true, user: true };
  }
}
