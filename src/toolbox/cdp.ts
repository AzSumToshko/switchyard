// Talks to a browser over the Chrome DevTools Protocol, and starts the browser it talks to.
//
// The browser is the Edge or Chrome already on this computer, run without a window. Nothing is
// downloaded and no library sits in between: the protocol is JSON over one WebSocket, which Bun
// speaks by itself, so this ships inside the one executable like everything else.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { guard, release } from "../procguard";
import { existsSync, mkdirSync, rmSync, which } from "../files";
import { APART_FLAGS, offFeatures } from "./browser-flags";

export type CdpHandler = (method: string, params: any, sessionId?: string) => void;

export class CdpError extends Error {}

/**
 * A way to a browser's tabs, whatever carries it: the socket of a browser started here (Cdp), or
 * the extension in the user's own browser (browser-user.ts). The browser tools know only this.
 */
export interface CdpConnection {
  readonly closed: boolean;
  onClose: () => void;
  send<T = any>(method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs?: number): Promise<T>;
  on(handler: CdpHandler): () => void;
  close(): void;
}

/** How long messages are handled before the daemon gets a turn, in milliseconds. */
const TURN_MS = 8;
/** Messages that may wait at once before a page's logging and network news are left out. */
const MAX_INBOX = 20_000;
/** How those events begin, as the browser writes them (the method first). */
const NOISY = ['{"method":"Runtime.consoleAPICalled"', '{"method":"Network.', '{"method":"Log.entryAdded"', '{"method":"Runtime.exceptionThrown"'];

/** One connection to a browser. Commands for a tab carry that tab's session id. */
export class Cdp implements CdpConnection {
  private next = 1;
  private waiting = new Map<number, { resolve: (value: any) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private handlers = new Set<CdpHandler>();
  closed = false;
  onClose: () => void = () => {};

  /** Messages come in, not yet handled, in the order they came. */
  private inbox: string[] = [];
  private draining = false;
  /** Events left out because too many waited, counted for the record. */
  dropped = 0;

  private constructor(private socket: WebSocket) {
    // A page that logs or sends requests without pause sends thousands of messages; handled all at
    // once they kept the daemon from anything else for up to about 2 s on a busy computer. They are
    // handled in order, a few milliseconds at a time, and the daemon takes its turn in between.
    socket.addEventListener("message", (event) => {
      const text = typeof event.data === "string" ? event.data : Buffer.from(event.data as ArrayBuffer).toString("utf8");
      // Too many waiting: a page's logging and network news are left out; answers and every other event are kept.
      if (this.inbox.length >= MAX_INBOX && NOISY.some((start) => text.startsWith(start))) {
        this.dropped++;
        return;
      }
      this.inbox.push(text);
      if (!this.draining) {
        this.draining = true;
        setImmediate(() => this.drain());
      }
    });
    const ended = () => {
      if (this.closed) return;
      this.closed = true;
      this.inbox = [];
      for (const pending of this.waiting.values()) {
        clearTimeout(pending.timer);
        pending.reject(new CdpError("The browser closed."));
      }
      this.waiting.clear();
      this.onClose();
    };
    socket.addEventListener("close", ended);
    socket.addEventListener("error", ended);
  }

  private drain(): void {
    const until = performance.now() + TURN_MS;
    let at = 0;
    while (at < this.inbox.length && performance.now() < until) this.handle(this.inbox[at++]!);
    this.inbox.splice(0, at);
    if (this.inbox.length && !this.closed) setImmediate(() => this.drain());
    else this.draining = false;
  }

  private handle(text: string): void {
    let message: any;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message.id !== undefined) {
      const pending = this.waiting.get(message.id);
      if (!pending) return;
      this.waiting.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new CdpError(message.error.message ?? "the browser refused the command"));
      else pending.resolve(message.result);
      return;
    }
    for (const handler of this.handlers) {
      try {
        handler(message.method, message.params ?? {}, message.sessionId);
      } catch (err) {
        console.error("a browser event could not be handled:", err);
      }
    }
  }

  static connect(url: string, timeoutMs = 10_000): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      const timer = setTimeout(() => {
        reject(new CdpError("The browser did not accept the connection."));
        socket.close();
      }, timeoutMs);
      socket.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new Cdp(socket));
      });
      socket.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new CdpError("Could not connect to the browser."));
      });
    });
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 30_000): Promise<T> {
    if (this.closed) return Promise.reject(new CdpError("The browser closed."));
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new CdpError(`The browser did not answer ${method} within ${Math.round(timeoutMs / 1000)} seconds.`));
      }, timeoutMs);
      this.waiting.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  on(handler: CdpHandler): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  close(): void {
    try {
      this.socket.close();
    } catch {
      // already closed
    }
  }
}

/** The Edge or Chrome on this computer. `SWITCHYARD_BROWSER` names another one. */
export function findBrowser(): string | undefined {
  const named = process.env.SWITCHYARD_BROWSER;
  if (named) return existsSync(named) ? named : undefined;
  const roots = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean) as string[];
  const candidates = [
    ...roots.flatMap((root) => [join(root, "Microsoft", "Edge", "Application", "msedge.exe"), join(root, "Google", "Chrome", "Application", "chrome.exe")]),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  ];
  return candidates.find((path) => existsSync(path)) ?? which("msedge") ?? which("chrome") ?? which("google-chrome") ?? which("chromium") ?? which("chromium-browser") ?? undefined;
}

export interface BrowserProcess {
  cdp: CdpConnection;
  pid: number;
  /** Its profile folder. */
  dir: string;
  product: string;
  kill(): void;
}

/**
 * Starts a browser on `dir` as its profile, without a window unless `headed`, and connects to it.
 * It listens for the protocol on a port of its own choosing on 127.0.0.1, which it writes into its profile folder.
 *
 * A pipe (--remote-debugging-pipe) would let nobody else in at all, but the browser reads it from
 * file descriptors 3 and 4, and Bun on Windows cannot hand a child those (node:child_process's extra
 * pipes never arrive, Bun.spawn's give EBADF). So it is a port, kept as narrow as a port can be: on
 * 127.0.0.1 only; without --remote-allow-origins, so the browser turns away a WebSocket that a web
 * page opens (it carries the page's Origin); and the file that names the port is deleted as soon as
 * this side is connected, so a program looking in the profile folder does not find it.
 */
export async function launchBrowser(dir: string, options: { headed?: boolean; timeoutMs?: number } = {}): Promise<BrowserProcess> {
  // A browser that was just closed on the same profile can take a few seconds to let go of it (a
  // restart of the service, a slow machine). Until it has, a new one hands over to it and ends at
  // once, so that is tried again for a while before it counts as a failure.
  for (let attempt = 1; ; attempt++) {
    try {
      return await startBrowser(dir, options);
    } catch (err) {
      // Up to about 20 s in all: on a busy machine (the build machine) a closing browser has been
      // seen to hold its profile for more than the 5 s this allowed before.
      if (!(err instanceof ProfileBusy) || attempt >= 10) throw err;
      await Bun.sleep(Math.min(500 * attempt, 2500));
    }
  }
}

/** The browser ended right after it started: most likely another one still holds the profile. */
class ProfileBusy extends CdpError {}

async function startBrowser(dir: string, options: { headed?: boolean; timeoutMs?: number }): Promise<BrowserProcess> {
  const exe = findBrowser();
  if (!exe) throw new CdpError("No browser was found. Switchyard drives the Microsoft Edge or Google Chrome installed on this computer; install one, or set SWITCHYARD_BROWSER to its path.");
  mkdirSync(dir, { recursive: true });
  const portFile = join(dir, "DevToolsActivePort");
  rmSync(portFile, { force: true });
  const args = [
    ...(options.headed ? [] : ["--headless=new"]),
    "--remote-debugging-port=0", `--user-data-dir=${dir}`,
    // No sign-in to the user's Windows account, no sync: see browser-flags.ts.
    ...APART_FLAGS, offFeatures(),
    "--disable-extensions", "--disable-component-update", "--disable-default-apps",
    "--disable-background-networking", "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--disable-popup-blocking",
    // A window is for a person, who scrolls and listens.
    ...(options.headed ? [] : ["--hide-scrollbars", "--mute-audio"]),
    "--window-size=1280,800",
    "about:blank",
  ];
  const child = Bun.spawn([exe, ...args], { stdout: "ignore", stderr: "ignore", stdin: "ignore", windowsHide: !options.headed });
  // It ends with the daemon, like every process Switchyard starts.
  guard(child.pid, "browser");
  // Edge may hand the launch over to a second process and end the one started, with code 0, while
  // the browser runs on under another number and still writes its port file. Then that browser is
  // the one to watch and to end.
  let pid = child.pid;
  let cdp: CdpConnection | undefined;
  const kill = () => {
    try {
      void cdp?.send("Browser.close").catch(() => undefined);
    } catch {
      // the connection is already closed
    }
    for (const one of new Set([child.pid, pid])) {
      try {
        if (process.platform === "win32") Bun.spawnSync(["taskkill", "/PID", String(one), "/T", "/F"], { windowsHide: true, stdout: "ignore", stderr: "ignore" });
        else process.kill(one);
      } catch {
        // already gone
      }
      release(one);
    }
  };
  let deadline = Date.now() + (options.timeoutMs ?? 20_000);
  let exitCode: number | null | undefined;
  void child.exited.then((code) => (exitCode = code));
  let handedOver = false;
  for (;;) {
    if (existsSync(portFile)) {
      const [port, path] = readFileSync(portFile, "utf8").trim().split(/\r?\n/);
      if (Number(port) > 0 && path) {
        try {
          cdp = await Cdp.connect(`ws://127.0.0.1:${port}${path}`);
          const version = await cdp.send<{ product: string }>("Browser.getVersion");
          // Connected: nobody else needs to be told where it listens.
          try {
            rmSync(portFile, { force: true });
          } catch {
            // held by the browser for a moment; the next start deletes it
          }
          if (handedOver) {
            // The browser that runs is not the one started: find its number so it ends with the daemon too.
            const info = await cdp.send<{ processInfo?: { type: string; id: number }[] }>("SystemInfo.getProcessInfo").catch(() => undefined);
            const running = info?.processInfo?.find((one) => one.type === "browser")?.id;
            if (running && running !== child.pid) {
              pid = running;
              guard(pid, "browser");
            }
          }
          return { cdp, pid, dir, product: version.product, kill };
        } catch (err) {
          if (Date.now() > deadline) {
            kill();
            throw err;
          }
        }
      }
    }
    if (exitCode !== undefined && !handedOver) {
      // Ended with an error: another browser most likely holds the profile. Ended cleanly: handed over; wait for its port.
      if (exitCode !== 0) throw new ProfileBusy("The browser ended as soon as it started. Another browser may be using the same profile folder.");
      handedOver = true;
      deadline = Math.max(deadline, Date.now() + 10_000);
    }
    if (Date.now() > deadline) {
      kill();
      throw handedOver
        ? new ProfileBusy("The browser handed its start to another window of itself and never answered. Another browser may be using the same profile folder.")
        : new CdpError("The browser did not start in time.");
    }
    await Bun.sleep(60);
  }
}
