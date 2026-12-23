// Talks to a browser over the Chrome DevTools Protocol, and starts the browser it talks to.
//
// The browser is the Edge or Chrome already on this computer, run without a window. Nothing is
// downloaded and no library sits in between: the protocol is JSON over one WebSocket, which Bun
// speaks by itself, so this ships inside the one executable like everything else.
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { guard, release } from "../procguard";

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

/** One connection to a browser. Commands for a tab carry that tab's session id. */
export class Cdp implements CdpConnection {
  private next = 1;
  private waiting = new Map<number, { resolve: (value: any) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private handlers = new Set<CdpHandler>();
  closed = false;
  onClose: () => void = () => {};

  private constructor(private socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      let message: any;
      try {
        message = JSON.parse(typeof event.data === "string" ? event.data : Buffer.from(event.data as ArrayBuffer).toString("utf8"));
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
    });
    const ended = () => {
      if (this.closed) return;
      this.closed = true;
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
  return candidates.find((path) => existsSync(path)) ?? Bun.which("msedge") ?? Bun.which("chrome") ?? Bun.which("google-chrome") ?? Bun.which("chromium") ?? Bun.which("chromium-browser") ?? undefined;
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
 */
export async function launchBrowser(dir: string, options: { headed?: boolean; timeoutMs?: number } = {}): Promise<BrowserProcess> {
  // A browser that was just closed on the same profile can take a few seconds to let go of it (a
  // restart of the service, a slow machine). Until it has, a new one hands over to it and ends at
  // once, so that is tried again for a while before it counts as a failure.
  for (let attempt = 1; ; attempt++) {
    try {
      return await startBrowser(dir, options);
    } catch (err) {
      if (!(err instanceof ProfileBusy) || attempt >= 5) throw err;
      await Bun.sleep(500 * attempt);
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
    "--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-extensions", "--disable-component-update", "--disable-default-apps",
    "--disable-background-networking", "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--disable-features=Translate,msEdgeSidebarV2,msUndersideButton,EdgeCollections,msImplicitSignin,OptimizationHints,MediaRouter", "--disable-popup-blocking",
    // A window is for a person, who scrolls and listens.
    ...(options.headed ? [] : ["--hide-scrollbars", "--mute-audio"]),
    "--password-store=basic", "--use-mock-keychain", "--window-size=1280,800",
    "about:blank",
  ];
  const child = Bun.spawn([exe, ...args], { stdout: "ignore", stderr: "ignore", stdin: "ignore", windowsHide: !options.headed });
  // It ends with the daemon, like every process Switchyard starts.
  guard(child.pid, "browser");
  const kill = () => {
    try {
      if (process.platform === "win32") Bun.spawnSync(["taskkill", "/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdout: "ignore", stderr: "ignore" });
      else child.kill();
    } catch {
      // already gone
    }
    release(child.pid);
  };
  const deadline = Date.now() + (options.timeoutMs ?? 20_000);
  let exited = false;
  void child.exited.then(() => (exited = true));
  for (;;) {
    if (existsSync(portFile)) {
      const [port, path] = readFileSync(portFile, "utf8").trim().split(/\r?\n/);
      if (Number(port) > 0 && path) {
        try {
          const cdp = await Cdp.connect(`ws://127.0.0.1:${port}${path}`);
          const version = await cdp.send<{ product: string }>("Browser.getVersion");
          return { cdp, pid: child.pid, dir, product: version.product, kill };
        } catch (err) {
          if (Date.now() > deadline) {
            kill();
            throw err;
          }
        }
      }
    }
    if (exited) throw new ProfileBusy("The browser ended as soon as it started. Another browser may be using the same profile folder.");
    if (Date.now() > deadline) {
      kill();
      throw new CdpError("The browser did not start in time.");
    }
    await Bun.sleep(60);
  }
}
