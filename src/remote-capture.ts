// A picture of a page, taken for a paired phone. The phone may name only what is the task's own: a
// page on this computer (localhost), the project's preview address, or a file in the task's folder
// (phoneCaptureRefused in src/remote.ts). What that page loads in turn is held to the same rule
// here, as the browser loads it: a page in the task's folder that frames C:\Windows\win.ini, or a
// local page that sends the browser on to a machine on the network, must not end up in a picture
// that leaves the computer.
//
// The browser is the Edge or Chrome on this computer, started headless on a profile of its own for
// this one picture and driven over the DevTools protocol (src/toolbox/cdp.ts). Every request it
// makes is paused and let through only when the rule allows it (Fetch): what is not allowed is left
// out of the page, as a missing font or picture would be. Every request it reports is checked again
// (Network), and so is every frame and the final address, before the picture is taken: anything
// outside the rule that got through after all, or a page that ended up elsewhere, means no picture.
import { randomBytes } from "node:crypto";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SHOTS_DIR } from "./shots";
import { launchBrowser, type BrowserProcess } from "./toolbox/cdp";
import { mkdirSync, rmSync } from "./files";

/**
 * True when a path a phone sent names a place on one of this computer's own drives (C:\ or C:/),
 * judged by its spelling alone, before anything asks the disk. A network path (two slashes at the
 * start, either way round), a device path (\\?\ or \??\) and a path with no drive are refused:
 * Windows would go out to another machine to look one up, signed in as the user, and the daemon
 * would wait on it.
 */
export function onLocalDrive(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) && !/[\u0000-\u001f]/.test(path);
}

/** The hosts of this computer itself, as a browser spells them in an address. */
export const OWN_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** What a page captured for the phone may load: this computer's own pages, the preview's origin, and files in the task's folder. */
export interface CaptureRule {
  /** The project's preview address, when it is a web address: its origin is allowed, on its port only. */
  preview?: string;
  /** The task's folder: files inside it, by where they really are, are allowed. */
  folder?: string;
}

/** True when `path` really is inside `folder`: links and junctions followed, network paths never asked about. */
function inFolder(path: string, folder: string): boolean {
  if (!onLocalDrive(path) || !onLocalDrive(folder)) return false;
  try {
    const a = realpathSync.native(path).toLowerCase();
    const b = realpathSync.native(folder).toLowerCase().replace(/[\\/]+$/, "");
    return a === b || a.startsWith(`${b}\\`) || a.startsWith(`${b}/`);
  } catch {
    return false;
  }
}

/** True when the page may load this address under the rule. Anything it cannot read is refused. */
export function captureAllows(address: string, rule: CaptureRule): boolean {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  // Made by the page itself, from what it already has: nothing is fetched for them.
  if (url.protocol === "data:" || url.protocol === "blob:" || address === "about:blank" || address === "about:srcdoc") return true;
  if (url.protocol === "http:" || url.protocol === "https:") {
    if (OWN_HOSTS.has(url.hostname.toLowerCase())) return true;
    try {
      return Boolean(rule.preview && /^https?:\/\//i.test(rule.preview) && new URL(rule.preview).origin === url.origin);
    } catch {
      return false;
    }
  }
  if (url.protocol === "file:") {
    // A file on another machine (file://host/share) is never looked up.
    if (url.host || !rule.folder) return false;
    let path: string;
    try {
      path = fileURLToPath(url);
    } catch {
      return false;
    }
    return inFolder(path, rule.folder);
  }
  return false;
}

/** What the browser is set to reach when the address is not this computer: a port nothing listens on, so nothing outside the rule is reached even where a request is not paused (a WebSocket, a prefetch). */
const NOWHERE = "http://127.0.0.1:9";
const LOAD_MS = 20_000;
const SETTLE_MS = 800;

/** The outcome of one capture: whether the picture was written, and every address the page tried that the rule does not allow. */
export interface PhoneCapture {
  ok: boolean;
  /** Addresses the page asked for that were not loaded. */
  blocked: string[];
  /** Addresses outside the rule that were reached all the same, or where the page ended up: then there is no picture. */
  refused: string[];
  /** Why no picture was taken, in plain words. */
  why?: string;
}

/**
 * Captures `address` into `out` as a PNG under `rule`. What the page asks for outside the rule is
 * not loaded. No picture is written when the page ends on another address, a frame shows one, or
 * something outside the rule was loaded all the same.
 */
export async function capturePhonePage(address: string, out: string, rule: CaptureRule, size = { width: 1280, height: 800 }): Promise<PhoneCapture> {
  rmSync(out, { force: true });
  if (!captureAllows(address, rule)) return { ok: false, blocked: [], refused: [address], why: "That address is not the task's own." };
  const dir = join(SHOTS_DIR, `.phone-${randomBytes(6).toString("hex")}`);
  mkdirSync(dir, { recursive: true });
  const blocked = new Set<string>();
  // Requests outside the rule that the browser reported, by their id, until they are known to have failed.
  const seen = new Map<string, string>();
  const refused = new Set<string>();
  const result = (why?: string): PhoneCapture => ({ ok: false, blocked: [...blocked], refused: [...refused], why });
  let browser: BrowserProcess | undefined;
  try {
    browser = await launchBrowser(dir, { timeoutMs: 20_000 });
    const cdp = browser.cdp;
    let preview = "";
    try {
      preview = rule.preview && /^https?:\/\//i.test(rule.preview) ? new URL(rule.preview).host : "";
    } catch {
      // not an address: nothing to let through
    }
    // Its own context, which sends every connection but this computer's (and the preview's) to a dead port.
    const { browserContextId } = await cdp.send<{ browserContextId: string }>("Target.createBrowserContext", { disposeOnDetach: true, proxyServer: NOWHERE, proxyBypassList: ["localhost", "127.0.0.1", "[::1]", preview].filter(Boolean).join(";") });
    const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", browserContextId });
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    const sessions = new Set([sessionId]);
    let loaded = () => {};
    const load = new Promise<void>((resolve) => (loaded = resolve));
    // Every target the page starts (a frame in another process, a worker) is held until it is watched the same way.
    const watch = async (session: string, waiting: boolean) => {
      sessions.add(session);
      await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }, session).catch(() => undefined);
      await cdp.send("Network.enable", {}, session).catch(() => undefined);
      await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, session).catch(() => undefined);
      if (waiting) await cdp.send("Runtime.runIfWaitingForDebugger", {}, session).catch(() => undefined);
    };
    const off = cdp.on((method, params, from) => {
      if (!from || !sessions.has(from)) return;
      if (method === "Fetch.requestPaused") {
        const url = String(params.request?.url ?? "");
        if (captureAllows(url, rule)) void cdp.send("Fetch.continueRequest", { requestId: params.requestId }, from).catch(() => undefined);
        else {
          blocked.add(url);
          void cdp.send("Fetch.failRequest", { requestId: params.requestId, errorReason: "BlockedByClient" }, from).catch(() => undefined);
        }
      } else if (method === "Network.requestWillBeSent") {
        // What was not paused above (a file: the browser does not pause those) is seen here, and judged at the end.
        const url = String(params.request?.url ?? "");
        if (!captureAllows(url, rule)) seen.set(`${from}:${params.requestId}`, url);
      } else if (method === "Network.loadingFailed") {
        // Not loaded after all: held back above, or refused by the browser itself (a file named by a web page).
        const url = seen.get(`${from}:${params.requestId}`);
        if (url !== undefined) {
          seen.delete(`${from}:${params.requestId}`);
          blocked.add(url);
        }
      } else if (method === "Target.attachedToTarget") {
        void watch(String(params.sessionId), Boolean(params.waitingForDebugger));
      } else if (method === "Page.loadEventFired" && from === sessionId) {
        loaded();
      }
    });
    try {
      await watch(sessionId, false);
      await cdp.send("Page.enable", {}, sessionId);
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false }, sessionId);
      const went = await cdp.send<{ errorText?: string }>("Page.navigate", { url: address }, sessionId, LOAD_MS);
      if (went.errorText) return result(`The page could not be opened (${went.errorText}).`);
      await Promise.race([load, Bun.sleep(LOAD_MS)]);
      await Bun.sleep(SETTLE_MS);
      // Where it ended up, and every frame in it, by the same rule.
      const history = await cdp.send<{ currentIndex: number; entries: { url: string }[] }>("Page.getNavigationHistory", {}, sessionId);
      const final = history.entries[history.currentIndex]?.url ?? "";
      if (!captureAllows(final, rule)) refused.add(final);
      // A frame whose address was blocked shows the browser's own error page, which holds nothing of it.
      const tree = await cdp.send<{ frameTree: FrameTree }>("Page.getFrameTree", {}, sessionId);
      for (const url of frameUrls(tree.frameTree)) if (!captureAllows(url, rule) && !url.startsWith("chrome-error:")) refused.add(url);
      const shot = await cdp.send<{ data: string }>("Page.captureScreenshot", { format: "png" }, sessionId);
      // Anything outside the rule that did not fail, asked for at any time up to the picture.
      for (const url of seen.values()) refused.add(url);
      if (refused.size) return result("The page reaches outside the task's own pages and files, so no picture was taken.");
      writeFileSync(out, Buffer.from(shot.data, "base64"));
      return { ok: true, blocked: [...blocked], refused: [] };
    } finally {
      off();
    }
  } catch (err) {
    return result(err instanceof Error ? err.message : String(err));
  } finally {
    browser?.kill();
    // The profile held this page's cookies and cache: it goes with the picture. The browser may hold it a moment longer.
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        await Bun.sleep(300);
      }
    }
  }
}

interface FrameTree {
  frame: { url: string; urlFragment?: string };
  childFrames?: FrameTree[];
}

function frameUrls(tree: FrameTree): string[] {
  return [tree.frame.url, ...(tree.childFrames ?? []).flatMap(frameUrls)];
}
