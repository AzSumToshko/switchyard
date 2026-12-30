// The browser agents use: one headless Edge or Chrome, and inside it a separate browser context
// for every caller, with its own tabs, cookies and storage. One agent cannot see, steer or close
// what another has open, which a browser shared by every session could not promise.
//
// A caller can also be let into the user's own browser (browser-attach.ts, browser-user.ts): the
// same tools then work on the tabs it opened there or was given. Handing a tab to the user, downloads,
// the live view and recorded scripts are in files of their own beside this one (browser-*.ts).
//
// The service lives in the daemon. The MCP process an agent talks to is only a messenger, so a
// caller's pages stay open between its calls however that process comes and goes.
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import AXE from "axe-core/axe.min.js" with { type: "text" };
import { HOME } from "../config";
import { canonical } from "../gitops";
import { detach } from "../memuse";
import { inside } from "../shots";
import { readJson, writeJson } from "../store";
import { Attachments } from "./browser-attach";
import { Downloads } from "./browser-downloads";
import { Handoffs, type AskFlow } from "./browser-handoff";
import { Live, type LiveFrame } from "./browser-live";
import { Scripts, type Step, type StepTarget } from "./browser-scripts";
import { UserBrowsers, type UserLink } from "./browser-user";
import { CdpError, launchBrowser, type BrowserProcess } from "./cdp";
import HELPER from "./helper.js.txt";
import PAGE_SCRIPT from "./page.js.txt";
import { ToolError, callerDir, outputPath, saveCopy, safeKey, slug, type Caller, type ToolImage, type ToolResult } from "./outputs";
import { agentPattern, type AgentPattern } from "./saferegex";
import { remotePath, sensitiveFolder } from "./scopes";
import { diffPages, findItems, formatSnapshot, isInteractive, line, parseTarget, resolveTarget, type Item, type PageData, type Target } from "./snapshot";
import { existsSync, rmSync } from "../files";

export const BROWSER_DIR = join(HOME, "browser");
/** A caller that has not used its browser for this long has it closed. */
const IDLE_MS = 30 * 60_000;
const MAX_CONSOLE = 400;
const MAX_REQUESTS = 600;
/** The longest address kept for a request; a longer one is cut. */
const MAX_URL = 2000;

/**
 * A request's address as a tab keeps it. A data: URL carries what it shows (a picture can be
 * megabytes, and up to MAX_REQUESTS are kept for each tab), so only its type and its length are
 * kept. Any other address is cut at MAX_URL, as a copy (src/memuse.ts says why).
 */
/**
 * Removes the folder of a browser that was just closed. The browser can still hold it for a moment
 * (Windows says EBUSY), so it is tried again a minute later, unless `free` says a new browser uses
 * the folder by then; what is still held is left for the next start, which removes every run
 * folder (the constructor of BrowserService).
 */
export function removeLater(dir: string, free: () => boolean = () => true, tries = 2, waitMs = 60_000): void {
  if (!free()) return;
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    if (tries > 1) setTimeout(() => removeLater(dir, free, tries - 1, waitMs), waitMs).unref?.();
  }
}

export function keptUrl(url: string): string {
  if (url.startsWith("data:")) {
    const comma = url.indexOf(",");
    const type = url.slice(5, comma < 0 ? Math.min(url.length, 5 + 80) : Math.min(comma, 5 + 80));
    return detach(`data:${type},… (${url.length} characters)`);
  }
  return url.length > MAX_URL ? `${detach(url.slice(0, MAX_URL))}…` : url;
}
const MAX_FRAMES = 240;
const MAX_TABS = 12;

export const VIEWPORTS: Record<string, { width: number; height: number; mobile: boolean }> = {
  desktop: { width: 1280, height: 800, mobile: false },
  wide: { width: 1920, height: 1080, mobile: false },
  laptop: { width: 1440, height: 900, mobile: false },
  tablet: { width: 820, height: 1180, mobile: true },
  phone: { width: 390, height: 844, mobile: true },
};
/** Latency in ms, download and upload in bytes per second. */
const NETWORKS: Record<string, [number, number, number]> = { "slow-3g": [400, 50_000, 50_000], "fast-3g": [150, 200_000, 90_000], "4g": [40, 1_100_000, 400_000] };

export interface ConsoleEntry {
  at: number;
  level: "error" | "warning" | "info" | "log" | "debug";
  text: string;
  where?: string;
  count: number;
}

export interface NetRequest {
  id: string;
  n: number;
  method: string;
  url: string;
  type: string;
  at: number;
  status?: number;
  mime?: string;
  failed?: string;
  ms?: number;
  bytes?: number;
  done?: boolean;
  /** Its failure has been told to the caller already. */
  told?: boolean;
}

export interface Recording {
  dir: string;
  startedAt: number;
  frames: { file: string; at: number }[];
  steps: { at: number; text: string }[];
  dropped: number;
  name: string;
}

export interface Tab {
  id: string;
  targetId: string;
  sessionId: string;
  frameId: string;
  url: string;
  title: string;
  /** The script's own world in the page, while the document it was made for lives. */
  world?: number;
  mainWorld?: number;
  refCounter: number;
  last?: PageData;
  console: ConsoleEntry[];
  consoleTold: number;
  requests: NetRequest[];
  byId: Map<string, NetRequest>;
  inflight: Map<string, number>;
  loading: boolean;
  loadedAt: number;
  navigatedAt: number;
  crashed?: boolean;
  dialog?: { type: string; message: string; defaultPrompt?: string };
  /** `native`: the size the user's own window has, which is measured and never set. */
  viewport: { width: number; height: number; mobile: boolean; scale: number; native?: boolean };
  media: { scheme?: string; motion?: string; media?: string };
  recording?: Recording;
  requestCount: number;
  /** People looking on (browser-live.ts), and whether the browser is sending frames for them or a recording. */
  viewers: Set<(frame: LiveFrame) => void>;
  casting?: boolean;
  /** The user is clicking or typing in this tab, until then at least. Agents wait. */
  userUntil?: number;
  /** The tab is with the user (browser_handoff): that handoff's id. */
  handoff?: string;
}

export interface Session {
  /** The caller's key; for its session in the user's browser, that and "@user". */
  key: string;
  caller: Caller;
  proc: Proc;
  /** "own": a private browser. "user": tabs in the browser the user is signed in to. */
  mode: "own" | "user";
  /** Values put into the page for the caller that it must never read back (fillSecret). */
  secrets: string[];
  /** What it did that worked, for browser_script. */
  steps: { tab: string; step: Step }[];
  /** The browser it says it is, when a handoff's window has to be matched. */
  userAgent?: string;
  /** Its own context in the shared browser. A named profile uses that browser's own. */
  contextId?: string;
  profile?: string;
  tabs: Tab[];
  active?: Tab;
  helper?: Tab;
  nextTab: number;
  dir: string;
  lastAt: number;
  startedAt: number;
  dialogs: "accept" | "dismiss" | "hold";
  promptText?: string;
  /** Things that happened by themselves, told once with the next answer. */
  notes: string[];
  baselines: Map<string, { path: string; page?: PageData; tab: string }>;
  queue: Promise<unknown>;
  saveTimer?: ReturnType<typeof setTimeout>;
  closeTimer?: ReturnType<typeof setTimeout>;
  lastAction?: string;
}

export interface Proc {
  key: string;
  browser: BrowserProcess;
  byCdpSession: Map<string, { session: Session; tab: Tab }>;
  sessions: Set<Session>;
  off: () => void;
  /** Set when this is the user's own browser. */
  link?: UserLink;
}

/** What is kept about a caller's browser on disk, so a restart of Switchyard can put its tabs back. */
/** A tab's frames as the browser lists them (Page.getFrameTree). */
interface FrameTree { frame: { id: string; url: string }; childFrames?: FrameTree[] }

/** The address of every frame in a tree, the tab's own first. */
const frameUrls = (tree: FrameTree): string[] => [tree.frame.url, ...(tree.childFrames ?? []).flatMap(frameUrls)];

interface Saved {
  at: number;
  profile?: string;
  tabs: { url: string; active?: boolean }[];
  cookies?: unknown[];
  viewport?: Tab["viewport"];
}

/** The most of a page's height, in its own pixels, that a picture for someone looking on shows. */
const FRAME_HEIGHT = 1400;

export interface BrowserView {
  key: string;
  label: string;
  taskId?: string;
  client?: string;
  profile?: string;
  lastAt: number;
  startedAt: number;
  lastAction?: string;
  recording: boolean;
  /** "user": it works in the user's own signed-in browser. */
  where: "own" | "user";
  tabs: { id: string; url: string; title: string; active: boolean }[];
}

const KEYS: Record<string, { code: string; vk: number; text?: string }> = {
  Enter: { code: "Enter", vk: 13, text: "\r" }, Tab: { code: "Tab", vk: 9 }, Escape: { code: "Escape", vk: 27 }, Backspace: { code: "Backspace", vk: 8 }, Delete: { code: "Delete", vk: 46 },
  ArrowUp: { code: "ArrowUp", vk: 38 }, ArrowDown: { code: "ArrowDown", vk: 40 }, ArrowLeft: { code: "ArrowLeft", vk: 37 }, ArrowRight: { code: "ArrowRight", vk: 39 },
  Home: { code: "Home", vk: 36 }, End: { code: "End", vk: 35 }, PageUp: { code: "PageUp", vk: 33 }, PageDown: { code: "PageDown", vk: 34 }, " ": { code: "Space", vk: 32, text: " " }, Insert: { code: "Insert", vk: 45 },
};
const KEY_ALIASES: Record<string, string> = { esc: "Escape", return: "Enter", space: " ", spacebar: " ", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight", del: "Delete", pgup: "PageUp", pgdn: "PageDown", ctrl: "Control", cmd: "Meta", command: "Meta", option: "Alt", win: "Meta" };
const MODIFIERS: Record<string, { bit: number; vk: number; code: string }> = { Alt: { bit: 1, vk: 18, code: "AltLeft" }, Control: { bit: 2, vk: 17, code: "ControlLeft" }, Meta: { bit: 4, vk: 91, code: "MetaLeft" }, Shift: { bit: 8, vk: 16, code: "ShiftLeft" } };

export const short = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
export const oneLine = (text: string, max = 200) => short(text.replace(/\s+/g, " ").trim(), max);
export const ago = (ms: number) => (ms < 1000 ? `${Math.round(ms)}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 60_000)}m`);
export const kb = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1_048_576 ? `${(bytes / 1024).toFixed(bytes < 10_240 ? 1 : 0)} KB` : `${(bytes / 1_048_576).toFixed(1)} MB`);

/** A console argument as the page would print it, short. */
function printArg(arg: any): string {
  if (!arg) return "";
  if (arg.type === "string") return String(arg.value);
  if (arg.type === "undefined") return "undefined";
  if ("value" in arg && arg.type !== "object") return String(arg.value);
  if (arg.subtype === "null") return "null";
  if (arg.subtype === "error") return String(arg.description ?? "Error").split("\n").slice(0, 3).join(" ");
  if (arg.preview?.properties) {
    const inner = arg.preview.properties.map((p: any) => (arg.subtype === "array" ? p.value : `${p.name}: ${p.type === "string" ? JSON.stringify(p.value) : p.value}`)).join(", ");
    return arg.subtype === "array" ? `[${inner}${arg.preview.overflow ? ", …" : ""}]` : `{${inner}${arg.preview.overflow ? ", …" : ""}}`;
  }
  return String(arg.description ?? arg.value ?? arg.type);
}

/** Why a page could not be opened, in words rather than the browser's code. */
function explainNetError(code: string, url: string): string {
  const table: [RegExp, string][] = [
    [/CONNECTION_REFUSED/, "nothing is listening at that address. Is the server running? serve_start starts one and waits until it answers."],
    [/NAME_NOT_RESOLVED/, "that host name does not exist."],
    [/CONNECTION_TIMED_OUT|TIMED_OUT/, "the server did not answer in time."],
    [/CERT_/, "the site's certificate is not trusted."],
    [/INTERNET_DISCONNECTED/, "there is no network (was offline turned on with browser_emulate?)."],
    [/FILE_NOT_FOUND/, "there is no such file."],
    [/ABORTED/, "the page stopped the navigation (a download, or a redirect by script)."],
  ];
  return `Could not open ${url}: ${table.find(([rule]) => rule.test(code))?.[1] ?? code}`;
}

export interface BrowserHooks {
  /** Adds a picture to a task's report. Never throws. */
  attach?: (taskId: string, path: string, caption: string, folder: string) => string | undefined;
  log?: (message: string) => void;
  /** Puts a question to the user and waits for the answer (the toolbox's own ask flow). */
  asks?: AskFlow;
  /** The secrets broker's redactor, which marks a value by the secret's name; what it misses is shown as dots. */
  redact?: (text: string) => string;
}

/** The element went away between being found and being acted on. */
class GoneError extends ToolError {}

/**
 * A file the agent asks a page to upload: what the page then sends anywhere it likes. Only a file
 * of its own project (or its own folder, where downloads land) goes, never one on another computer
 * (which is not even looked at), and never one in a folder of settings, keys or programs below the
 * project (its home's AppData or dot folders, Windows, Program Files) when the project is wider.
 */
export function uploadPath(caller: Caller, given: string): string {
  const text = String(given ?? "").trim();
  if (!text) throw new ToolError("Give the path of the file to upload.");
  const base = caller.cwd ?? caller.roots[0];
  if (remotePath(text)) throw new ToolError(`${text} is not a file on this computer's drives. Only files in your project can be uploaded.`);
  if (!isAbsolute(text) && !base) throw new ToolError("Give the full path of the file to upload.");
  const full = resolve(isAbsolute(text) ? text : join(base!, text));
  if (remotePath(full)) throw new ToolError(`${full} is not a file on this computer's drives. Only files in your project can be uploaded.`);
  const allowed = [...new Set([...caller.roots, ...(caller.cwd ? [caller.cwd] : []), callerDir(caller)])];
  const root = allowed.find((folder) => inside(full, folder));
  if (!root) throw new ToolError(`Only files in your own project can be uploaded (${allowed.map((folder) => `"${folder}"`).join(", ")}), and ${full} is outside it.`);
  if (sensitiveFolder(canonical(full)) && !sensitiveFolder(canonical(root))) throw new ToolError(`${full} is in a folder of settings, keys or programs, so it is not uploaded. Copy what the page needs into your project first.`);
  if (!statSync(full, { throwIfNoEntry: false })?.isFile()) throw new ToolError(`There is no file at ${full}.`);
  return full;
}

export class BrowserService {
  // What is not marked private is for the browser-*.ts files beside this one, not for callers.
  private procs = new Map<string, Proc>();
  private starting = new Map<string, Promise<Proc>>();
  /** A caller's private browser while it is being made: a second call made at the same time waits for the same one. */
  private opening = new Map<string, Promise<Session>>();
  readonly sessions = new Map<string, Session>();
  private sweep: ReturnType<typeof setInterval>;
  /** The kill switch: nothing is clicked or typed while it is on. */
  frozen = false;
  /** The user's own browsers that are connected through the extension. */
  readonly user: UserBrowsers;
  readonly attached: Attachments;
  readonly handoffs: Handoffs;
  readonly downloads: Downloads;
  readonly live: Live;
  readonly scripts: Scripts;

  constructor(readonly hooks: BrowserHooks = {}) {
    this.attached = new Attachments(this);
    this.user = new UserBrowsers({ log: hooks.log, onShared: (link, tab, owner) => this.attached.shared(link, tab, owner) });
    this.handoffs = new Handoffs(this, hooks.asks);
    this.downloads = new Downloads(this);
    this.live = new Live(this);
    this.scripts = new Scripts(this);
    this.sweep = setInterval(() => this.closeIdle(), 60_000);
    // The shared browser's profile holds nothing worth keeping; one left by an earlier run is removed.
    try {
      for (const name of existsSync(BROWSER_DIR) ? readdirSync(BROWSER_DIR) : []) if (name.startsWith("run")) rmSync(join(BROWSER_DIR, name), { recursive: true, force: true });
    } catch {
      // still held by a browser that is on its way out
    }
  }

  // ---- browsers and callers ----

  private async proc(key: string, dir: string): Promise<Proc> {
    const have = this.procs.get(key);
    if (have && !have.browser.cdp.closed) return have;
    const pending = this.starting.get(key);
    if (pending) return pending;
    const start = (async () => {
      const browser = await launchBrowser(dir);
      const proc: Proc = { key, browser, byCdpSession: new Map(), sessions: new Set(), off: () => {} };
      proc.off = browser.cdp.on((method, params, sessionId) => this.onEvent(proc, method, params, sessionId));
      browser.cdp.onClose = () => this.procGone(proc);
      await browser.cdp.send("Target.setDiscoverTargets", { discover: true });
      this.procs.set(key, proc);
      this.hooks.log?.(`browser started (${browser.product}, pid ${browser.pid}) for ${key}`);
      return proc;
    })();
    this.starting.set(key, start);
    try {
      return await start;
    } finally {
      this.starting.delete(key);
    }
  }

  /** The browser ended (closed, crashed, killed): its callers start over on their next call. */
  private procGone(proc: Proc): void {
    if (this.procs.get(proc.key) === proc) this.procs.delete(proc.key);
    for (const session of proc.sessions) {
      this.sessions.delete(session.key);
      this.downloads.end(session);
      clearTimeout(session.saveTimer);
      clearTimeout(session.closeTimer);
    }
    proc.sessions.clear();
    proc.browser.kill();
  }

  private statePath = (caller: Pick<Caller, "key">) => join(callerDir(caller), "browser.json");

  /** The browser a caller works in now, if it has one open: its place in the user's browser, or its own. */
  current(key: string): Session | undefined {
    return this.sessions.get(this.attached.keyOf(key));
  }

  async session(caller: Caller, profile?: string): Promise<Session> {
    const user = this.attached.session(caller);
    if (!user) return this.ownSession(caller, profile);
    if (profile) throw new ToolError("You are working in the user's own browser, which has the user's profile. Go back to your private browser first (browser_detach), then open with a profile.");
    return user;
  }

  makeSession(caller: Caller, proc: Proc, extra: Partial<Session> = {}): Session {
    return {
      key: caller.key, caller, proc, mode: "own", secrets: [], steps: [], tabs: [], nextTab: 1, dir: callerDir(caller), lastAt: Date.now(), startedAt: Date.now(),
      dialogs: "accept", notes: [], baselines: new Map(), queue: Promise.resolve(), ...extra,
    };
  }

  /** The caller's private browser, started (and its earlier tabs put back) when it has none. */
  async ownSession(caller: Caller, profile?: string): Promise<Session> {
    const have = this.sessions.get(caller.key);
    if (have) {
      have.caller = caller;
      have.lastAt = Date.now();
      clearTimeout(have.closeTimer);
      have.closeTimer = undefined;
      if (profile && have.profile !== profile) throw new ToolError(`This browser was opened ${have.profile ? `with the profile "${have.profile}"` : "without a profile"}. Close it first (browser_tabs with action "close_all"), then open with profile "${profile}".`);
      return have;
    }
    const pending = this.opening.get(caller.key);
    if (pending) {
      const session = await pending;
      if (profile && session.profile !== profile) throw new ToolError(`This browser was opened ${session.profile ? `with the profile "${session.profile}"` : "without a profile"}. Close it first (browser_tabs with action "close_all"), then open with profile "${profile}".`);
      return session;
    }
    // Kept before the first wait, so that a call made at the same moment finds it.
    const opening = this.openSession(caller, profile);
    this.opening.set(caller.key, opening);
    try {
      return await opening;
    } finally {
      if (this.opening.get(caller.key) === opening) this.opening.delete(caller.key);
    }
  }

  private async openSession(caller: Caller, profile?: string): Promise<Session> {
    const saved = readJson<Saved | null>(this.statePath(caller), null, () => {});
    const recent = saved && Date.now() - saved.at < 12 * 3_600_000 ? saved : null;
    const named = profile ?? recent?.profile;
    if (named && !/^[\w-]{1,40}$/.test(named)) throw new ToolError("A profile name is letters, digits, dashes and underscores only.");
    const proc = named ? await this.proc(`profile:${named}`, join(BROWSER_DIR, "profiles", named)) : await this.proc("shared", join(BROWSER_DIR, `run-${process.pid}`));
    const raced = this.sessions.get(caller.key);
    if (raced) return raced;
    const session = this.makeSession(caller, proc, { profile: named });
    if (!named) session.contextId = (await proc.browser.cdp.send<{ browserContextId: string }>("Target.createBrowserContext", { disposeOnDetach: false })).browserContextId;
    await this.downloads.prepare(session);
    this.sessions.set(caller.key, session);
    proc.sessions.add(session);
    if (recent?.tabs.length) {
      // Switchyard was restarted since this caller last used its browser. Its pages are opened
      // again where they were, signed in as before; what was typed into them is gone.
      try {
        if (recent.cookies?.length && session.contextId) await proc.browser.cdp.send("Storage.setCookies", { cookies: recent.cookies, browserContextId: session.contextId });
        for (const tab of recent.tabs.slice(0, 6)) {
          const opened = await this.newTab(session, tab.url, recent.viewport);
          if (tab.active) session.active = opened;
        }
        session.notes.push(`Switchyard was restarted, so your browser was started again and your ${recent.tabs.length === 1 ? "page was" : `${recent.tabs.length} pages were`} reopened at the same address${recent.cookies?.length ? ", with the same cookies" : ""}. Anything typed into a page, and refs from earlier snapshots, are gone.`);
      } catch (err) {
        this.hooks.log?.(`could not restore the browser of ${caller.key}: ${(err as Error).message}`);
      }
    }
    return session;
  }

  /** Runs one call at a time for a caller: two calls sent together must not interleave their clicks. */
  run<T>(caller: Caller, work: (session: Session) => Promise<T>, profile?: string): Promise<T> {
    return this.session(caller, profile).then((session) => {
      const next = session.queue.then(() => work(session), () => work(session));
      session.queue = next.catch(() => {});
      const clean = next.then((result) => this.scrubResult(session, result), (err) => {
        if (session.secrets.length && err instanceof Error) err.message = this.scrub(session, err.message);
        throw err;
      });
      return clean.finally(() => {
        session.lastAt = Date.now();
        this.saveSoon(session);
      });
    });
  }

  // ---- values an agent may use and not see ----

  /** A text with every value fillSecret put into a page taken out, also where it was cut short or encoded. */
  scrub(session: Session, text: string): string {
    if (!session.secrets.length) return text;
    if (this.hooks.redact) text = this.hooks.redact(text);
    for (const secret of session.secrets) {
      for (const form of new Set([secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)])) if (form.length >= 4 || form === text) text = text.split(form).join("•••");
      if (text.endsWith("…")) {
        // Cut in the middle of the value: its beginning is still there.
        for (let length = Math.min(secret.length, text.length - 1); length >= 4; length--) {
          if (!text.endsWith(`${secret.slice(0, length)}…`)) continue;
          text = `${text.slice(0, text.length - 1 - length)}•••…`;
          break;
        }
      }
    }
    return text;
  }

  /**
   * From here on `value` is taken out of everything this caller's browser answers and writes down:
   * answers, the files it writes (response bodies, long eval results, reports), the app's view and
   * saved scripts. The toolbox's own redactor cleans answers; the files are this one's to clean.
   */
  hideValue(caller: Caller, value: string): void {
    for (const session of [this.sessions.get(caller.key), this.current(caller.key)]) if (session && value && !session.secrets.includes(value)) session.secrets = [...session.secrets, value].slice(-50);
  }

  private scrubResult<T>(session: Session, result: T): T {
    if (!session.secrets.length || typeof (result as any)?.text !== "string") return result;
    const answer = result as unknown as ToolResult;
    return { ...answer, text: this.scrub(session, answer.text), images: answer.images?.map((image) => ({ ...image, caption: image.caption && this.scrub(session, image.caption) })) } as T;
  }

  // ---- sharing a tab with the user ----

  userActive(tab: Tab): boolean {
    return (tab.userUntil ?? 0) > Date.now();
  }

  /** Before an agent changes anything in a tab: waits while the user is using it, and refuses when it is not the agent's turn. */
  async yieldTab(session: Session, tab: Tab, maxMs = 30_000): Promise<void> {
    this.mayAct(tab);
    if (!this.userActive(tab)) return;
    const since = Date.now();
    while (this.userActive(tab)) {
      if (Date.now() - since > maxMs) throw new ToolError(`The user is using this tab (${tab.id}) right now. Nothing was done. Try again in a moment, or work in another tab.`);
      await Bun.sleep(150);
      this.mayAct(tab);
      if (!session.tabs.includes(tab)) throw new ToolError(`The user closed tab ${tab.id}.`);
    }
    session.notes.push(`Waited ${ago(Date.now() - since)}: the user was using this tab. The page may not be as you left it.`);
  }

  private mayAct(tab: Tab): void {
    if (this.frozen) throw new ToolError("The user stopped all agents. Nothing is clicked or typed until they let you go on.");
    if (tab.handoff) throw new ToolError(`Tab ${tab.id} is with the user (handoff ${tab.handoff}). Wait for them with browser_handoff and that id, or work in another tab.`);
  }

  /** In the middle of an action: the user took the tab over, or stopped everything. */
  private mustStop(tab: Tab): void {
    this.mayAct(tab);
    if (this.userActive(tab)) throw new ToolError(`The user started using this tab (${tab.id}) in the middle of this, so it was not finished. Take a new snapshot before you go on.`);
  }

  /** Notes something that worked, so that browser_script can do it again. */
  remember(session: Session, tab: Tab, step: Step): void {
    session.steps.push({ tab: tab.id, step });
    if (session.steps.length > 300) session.steps.splice(0, session.steps.length - 300);
  }

  private saveSoon(session: Session): void {
    // What is open in the user's browser is theirs to keep, not ours to write down.
    if (session.saveTimer || session.mode === "user") return;
    session.saveTimer = setTimeout(() => {
      session.saveTimer = undefined;
      void this.save(session);
    }, 1500);
  }

  private async save(session: Session): Promise<void> {
    if (!this.sessions.has(session.key) || session.proc.browser.cdp.closed) return;
    const tabs = session.tabs.filter((tab) => /^(https?|file):/.test(tab.url)).map((tab) => ({ url: tab.url, ...(tab === session.active ? { active: true } : {}) }));
    let cookies: unknown[] | undefined;
    if (session.contextId) cookies = (await session.proc.browser.cdp.send<{ cookies: unknown[] }>("Storage.getCookies", { browserContextId: session.contextId }).catch(() => ({ cookies: [] }))).cookies.slice(0, 300);
    const saved: Saved = { at: Date.now(), profile: session.profile, tabs, cookies, viewport: session.active?.viewport };
    try {
      // Cookies can sign someone in; the file is for this user only.
      writeJson(this.statePath(session.caller), saved, { mode: 0o600 });
    } catch {
      // best effort
    }
  }

  async newTab(session: Session, url = "about:blank", viewport?: Tab["viewport"]): Promise<Tab> {
    if (session.tabs.length >= MAX_TABS) throw new ToolError(`You have ${MAX_TABS} tabs open, which is the most one caller may have. Close some with browser_tabs.`);
    const targetId = session.proc.link
      ? await this.attached.openTab(session)
      : (await session.proc.browser.cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", ...(session.contextId ? { browserContextId: session.contextId } : {}), newWindow: true })).targetId;
    const tab = await this.attach(session, targetId, viewport);
    if (url !== "about:blank") await this.navigate(session, tab, url, "load", 20_000).catch((err) => session.notes.push((err as Error).message));
    return tab;
  }

  /**
   * `adopted`: a tab the page opened by itself, which began to load before it was attached and its
   * requests held. It is listed only once its frames are known to hold no file outside the caller's
   * folders; one that does is closed instead.
   */
  async attach(session: Session, targetId: string, viewport?: Tab["viewport"], helper = false, adopted = false): Promise<Tab> {
    const cdp = session.proc.browser.cdp;
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    const tab: Tab = {
      id: helper ? "helper" : `t${session.nextTab++}`, targetId, sessionId, frameId: targetId, url: "about:blank", title: "", refCounter: 0,
      console: [], consoleTold: 0, requests: [], byId: new Map(), inflight: new Map(), loading: false, loadedAt: 0, navigatedAt: 0,
      viewport: viewport ?? { ...VIEWPORTS.desktop!, scale: 1 }, media: {}, requestCount: 0, viewers: new Set(),
    };
    if (session.mode === "user") tab.viewport = { ...tab.viewport, native: true };
    session.proc.byCdpSession.set(sessionId, { session, tab });
    const list = () => {
      session.tabs.push(tab);
      session.active ??= tab;
    };
    if (helper) session.helper = tab;
    else if (!adopted) list();
    await cdp.send("Page.enable", {}, sessionId);
    const tree = await cdp.send<{ frameTree: { frame: { id: string; url: string } } }>("Page.getFrameTree", {}, sessionId);
    tab.frameId = tree.frameTree.frame.id;
    tab.url = tree.frameTree.frame.url;
    await Promise.all([
      cdp.send("Runtime.enable", {}, sessionId),
      cdp.send("Page.setLifecycleEventsEnabled", { enabled: true }, sessionId),
      ...(helper ? [] : [cdp.send("Network.enable", { maxPostDataSize: 65_536 }, sessionId), cdp.send("Log.enable", {}, sessionId)]),
      // Every file the agent's own browser loads, a page's link or script included, is held until it
      // is known to be in the agent's own folders (Fetch.requestPaused): browser_open is not the only way there.
      ...(session.mode === "own" ? [cdp.send("Fetch.enable", { patterns: [{ urlPattern: "file:*", requestStage: "Request" }] }, sessionId)] : []),
    ]);
    if (adopted) {
      // What loaded before the requests were held, read now that they are: what loads from here on
      // is held, and a frame that moves to a file meanwhile is seen in Page.frameNavigated.
      const now = session.mode === "own" ? await cdp.send<{ frameTree: FrameTree }>("Page.getFrameTree", {}, sessionId) : undefined;
      if (now && frameUrls(now.frameTree).some((url) => this.strayFile(session, url))) {
        session.proc.byCdpSession.delete(sessionId);
        await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
        throw new ToolError("The page opened a file from outside your project in a new tab. That tab was closed.");
      }
      list();
    }
    await this.applyViewport(session, tab);
    if (session.userAgent) await cdp.send("Emulation.setUserAgentOverride", { userAgent: session.userAgent }, sessionId).catch(() => {});
    return tab;
  }

  /** Whether an address is a file the caller's own browser may not show: one outside its folders. */
  private strayFile(session: Session, url: string): boolean {
    return session.mode === "own" && /^file:/i.test(url) && !this.ownFile(session.caller, url);
  }

  private async applyViewport(session: Session, tab: Tab): Promise<void> {
    const cdp = session.proc.browser.cdp;
    if (tab.viewport.native) {
      // The user's window has the size the user gave it. The page is only told it is in front, so that
      // it draws and takes input in a tab the user is not looking at.
      await cdp.send("Emulation.clearDeviceMetricsOverride", {}, tab.sessionId).catch(() => {});
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }, tab.sessionId).catch(() => {});
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, tab.sessionId).catch(() => {});
      await this.measure(session, tab);
      return;
    }
    const { width, height, mobile, scale } = tab.viewport;
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile, screenWidth: width, screenHeight: height }, tab.sessionId);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: mobile }, tab.sessionId).catch(() => {});
  }

  private async measure(session: Session, tab: Tab): Promise<void> {
    const metrics = await session.proc.browser.cdp.send<any>("Page.getLayoutMetrics", {}, tab.sessionId).catch(() => undefined);
    const view = metrics?.cssLayoutViewport ?? {};
    if (view.clientWidth > 0 && view.clientHeight > 0) tab.viewport = { ...tab.viewport, width: view.clientWidth, height: view.clientHeight };
  }

  // ---- what the browser tells us ----

  onEvent(proc: Proc, method: string, params: any, sessionId?: string): void {
    if (!sessionId) {
      if (method === "Target.targetCreated") this.adopt(proc, params.targetInfo);
      else if (method === "Target.targetDestroyed" || method === "Target.targetCrashed") this.targetGone(proc, params.targetId, method.endsWith("Crashed"), params.byUser);
      else if (method === "Target.targetInfoChanged") {
        for (const { tab } of proc.byCdpSession.values()) if (tab.targetId === params.targetInfo?.targetId) tab.title = params.targetInfo.title ?? tab.title;
      } else if (method === "Browser.downloadWillBegin" || method === "Browser.downloadProgress") this.downloads.onEvent(proc, method, params);
      return;
    }
    const owner = proc.byCdpSession.get(sessionId);
    if (!owner) return;
    const { session, tab } = owner;
    switch (method) {
      case "Page.frameNavigated":
        // Only a file that was never held gets here (a tab the page opened, loading before it was
        // attached): the tab is closed before anything of it is read.
        if (this.strayFile(session, String(params.frame?.url ?? ""))) {
          void proc.browser.cdp.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
          session.notes.push(`A page opened a file from outside your project in tab ${tab.id}. That tab was closed.`);
          break;
        }
        if (!params.frame.parentId) {
          tab.url = params.frame.url;
          tab.world = undefined;
          tab.mainWorld = undefined;
          tab.navigatedAt = Date.now();
        }
        break;
      case "Page.navigatedWithinDocument":
        if (params.frameId === tab.frameId) tab.url = params.url;
        break;
      case "Page.frameStartedLoading":
        if (params.frameId === tab.frameId) tab.loading = true;
        break;
      case "Page.frameStoppedLoading":
        if (params.frameId === tab.frameId) tab.loading = false;
        break;
      case "Page.lifecycleEvent":
        if (params.frameId === tab.frameId && params.name === "load") {
          tab.loadedAt = Date.now();
          tab.loading = false;
        }
        break;
      case "Page.javascriptDialogOpening":
        this.onDialog(session, tab, params);
        break;
      case "Fetch.requestPaused": {
        const cdp = proc.browser.cdp;
        const allowed = session.mode === "own" && this.ownFile(session.caller, String(params.request?.url ?? ""));
        void (allowed ? cdp.send("Fetch.continueRequest", { requestId: params.requestId }, sessionId) : cdp.send("Fetch.failRequest", { requestId: params.requestId, errorReason: "BlockedByClient" }, sessionId)).catch(() => {});
        break;
      }
      case "Page.screencastFrame":
        this.onFrame(session, tab, params);
        break;
      case "Runtime.executionContextCreated": {
        const context = params.context;
        if (context.auxData?.frameId === tab.frameId && context.auxData?.isDefault) tab.mainWorld = context.id;
        break;
      }
      case "Runtime.executionContextDestroyed":
        if (params.executionContextId === tab.world) tab.world = undefined;
        if (params.executionContextId === tab.mainWorld) tab.mainWorld = undefined;
        break;
      case "Runtime.executionContextsCleared":
        tab.world = undefined;
        tab.mainWorld = undefined;
        break;
      case "Runtime.consoleAPICalled": {
        const level = params.type === "error" || params.type === "assert" ? "error" : params.type === "warning" ? "warning" : params.type === "info" ? "info" : params.type === "debug" ? "debug" : "log";
        const frame = params.stackTrace?.callFrames?.[0];
        this.addConsole(tab, level, (params.args ?? []).map(printArg).join(" "), frame ? `${basename(String(frame.url).split("?")[0] ?? "")}:${frame.lineNumber + 1}` : undefined);
        break;
      }
      case "Runtime.exceptionThrown": {
        const details = params.exceptionDetails ?? {};
        const text = details.exception?.description?.split("\n")[0] ?? details.text ?? "Uncaught error";
        this.addConsole(tab, "error", `Uncaught ${text}`.replace(/^Uncaught Uncaught/, "Uncaught"), details.url ? `${basename(String(details.url).split("?")[0] ?? "")}:${(details.lineNumber ?? 0) + 1}` : undefined);
        break;
      }
      case "Log.entryAdded": {
        const entry = params.entry ?? {};
        // A failed request is told as a request; the same thing again as a console line would be noise.
        if (entry.source === "network") break;
        if (entry.level === "error" || entry.level === "warning") this.addConsole(tab, entry.level, String(entry.text ?? ""), entry.url ? basename(String(entry.url).split("?")[0] ?? "") : undefined);
        break;
      }
      case "Network.requestWillBeSent": {
        // A redirect reuses the id: the earlier hop is finished by it.
        const earlier = tab.byId.get(params.requestId);
        if (earlier && params.redirectResponse) {
          earlier.status = params.redirectResponse.status;
          earlier.done = true;
        }
        const request: NetRequest = { id: params.requestId, n: ++tab.requestCount, method: params.request.method, url: keptUrl(String(params.request.url ?? "")), type: String(params.type ?? "other").toLowerCase(), at: Date.now() };
        tab.byId.set(request.id, request);
        tab.requests.push(request);
        if (tab.requests.length > MAX_REQUESTS) {
          const dropped = tab.requests.splice(0, tab.requests.length - MAX_REQUESTS);
          for (const old of dropped) if (tab.byId.get(old.id) === old) tab.byId.delete(old.id);
        }
        // Streams never end, so they never count as "the page is still loading".
        if (!["websocket", "eventsource"].includes(request.type) && !request.url.startsWith("data:")) tab.inflight.set(request.id, Date.now());
        break;
      }
      case "Network.responseReceived": {
        const request = tab.byId.get(params.requestId);
        if (request) {
          request.status = params.response.status;
          request.mime = params.response.mimeType;
          if (params.type) request.type = String(params.type).toLowerCase();
          if (request.type === "eventsource") tab.inflight.delete(request.id);
        }
        break;
      }
      case "Network.loadingFinished": {
        const request = tab.byId.get(params.requestId);
        if (request) {
          request.done = true;
          request.ms = Date.now() - request.at;
          request.bytes = params.encodedDataLength;
        }
        tab.inflight.delete(params.requestId);
        break;
      }
      case "Network.loadingFailed": {
        const request = tab.byId.get(params.requestId);
        if (request) {
          request.done = true;
          request.ms = Date.now() - request.at;
          // The page moving on cancels what it no longer needs; that is not a failure worth telling.
          if (!params.canceled) request.failed = String(params.blockedReason ? `blocked (${params.blockedReason})` : params.errorText ?? "failed").replace(/^net::ERR_/, "").toLowerCase().replace(/_/g, " ");
        }
        tab.inflight.delete(params.requestId);
        break;
      }
      case "Inspector.targetCrashed":
        tab.crashed = true;
        session.notes.push(`The page in tab ${tab.id} crashed. Open it again with browser_open.`);
        break;
    }
  }

  private addConsole(tab: Tab, level: ConsoleEntry["level"], text: string, where?: string): void {
    const clean = oneLine(text, 500);
    const last = tab.console.at(-1);
    if (last && last.text === clean && last.level === level) {
      last.count++;
      return;
    }
    tab.console.push({ at: Date.now(), level, text: clean, where, count: 1 });
    if (tab.console.length > MAX_CONSOLE) {
      const dropped = tab.console.length - MAX_CONSOLE;
      tab.console.splice(0, dropped);
      tab.consoleTold = Math.max(0, tab.consoleTold - dropped);
    }
  }

  private onDialog(session: Session, tab: Tab, params: any): void {
    const what = `${params.type} "${oneLine(params.message ?? "", 160)}"`;
    if (session.dialogs === "hold" && params.type !== "beforeunload") {
      tab.dialog = { type: params.type, message: params.message, defaultPrompt: params.defaultPrompt };
      session.notes.push(`The page is showing a ${what} and waits for an answer: browser_dialog with action "accept" or "dismiss".`);
      return;
    }
    const accept = session.dialogs !== "dismiss" || params.type === "beforeunload";
    void session.proc.browser.cdp.send("Page.handleJavaScriptDialog", { accept, promptText: params.type === "prompt" ? session.promptText ?? params.defaultPrompt ?? "" : undefined }, tab.sessionId).catch(() => {});
    if (params.type !== "beforeunload") session.notes.push(`The page showed a ${what}; it was ${accept ? (params.type === "alert" ? "closed" : "accepted") : "dismissed"}.`);
  }

  private onFrame(session: Session, tab: Tab, params: any): void {
    void session.proc.browser.cdp.send("Page.screencastFrameAck", { sessionId: params.sessionId }, tab.sessionId).catch(() => {});
    for (const viewer of tab.viewers) viewer({ data: params.data, width: params.metadata?.deviceWidth ?? tab.viewport.width, height: params.metadata?.deviceHeight ?? tab.viewport.height });
    const recording = tab.recording;
    if (!recording) return;
    if (recording.frames.length >= MAX_FRAMES) {
      recording.dropped++;
      return;
    }
    const file = join(recording.dir, `frame-${String(recording.frames.length + 1).padStart(4, "0")}.jpg`);
    try {
      writeFileSync(file, Buffer.from(params.data, "base64"));
      recording.frames.push({ file, at: Date.now() });
    } catch {
      recording.dropped++;
    }
  }

  /** The browser sends a frame whenever the page is drawn, while a recording or a viewer wants them. */
  async cast(session: Session, tab: Tab, options: { maxSide: number; every: number }): Promise<void> {
    if (tab.casting) return;
    tab.casting = true;
    await session.proc.browser.cdp.send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: options.maxSide, maxHeight: options.maxSide, everyNthFrame: options.every }, tab.sessionId).catch((err) => {
      tab.casting = false;
      throw err;
    });
  }

  async uncast(session: Session, tab: Tab): Promise<void> {
    if (!tab.casting || tab.recording || tab.viewers.size) return;
    tab.casting = false;
    await session.proc.browser.cdp.send("Page.stopScreencast", {}, tab.sessionId).catch(() => {});
  }

  /** A tab the page opened by itself (a link in a new tab, window.open) joins the tabs of whoever opened it. */
  private adopt(proc: Proc, info: any): void {
    if (info?.type !== "page") return;
    const known = [...proc.byCdpSession.values()];
    if (known.some(({ tab }) => tab.targetId === info.targetId)) return;
    const opener = known.find(({ tab }) => tab.targetId === info.openerId);
    const session = opener?.session ?? [...proc.sessions].find((candidate) => candidate.contextId && candidate.contextId === info.browserContextId && info.openerId);
    if (!session) return;
    // Tabs this service opens itself are attached where they are made; this is only for the page's own.
    setTimeout(() => {
      if ([...proc.byCdpSession.values()].some(({ tab }) => tab.targetId === info.targetId)) return;
      void this.attach(session, info.targetId, session.active?.viewport, false, true).then((tab) => {
        session.active = tab;
        session.notes.push(`The page opened a new tab, ${tab.id}, which is now the one you are working in. browser_tabs lists and switches tabs.`);
      }).catch((err) => {
        if (err instanceof ToolError) session.notes.push(err.message);
      });
    }, 150);
  }

  targetGone(proc: Proc, targetId: string, crashed: boolean, byUser = false): void {
    for (const [cdpSession, { session, tab }] of proc.byCdpSession) {
      if (tab.targetId !== targetId) continue;
      proc.byCdpSession.delete(cdpSession);
      if (session.helper === tab) {
        session.helper = undefined;
        continue;
      }
      session.tabs = session.tabs.filter((other) => other !== tab);
      if (session.active === tab) {
        session.active = session.tabs.at(-1);
        if (this.sessions.has(session.key)) session.notes.push(crashed ? `Tab ${tab.id} crashed.` : `${byUser ? `The user took tab ${tab.id} back` : `Tab ${tab.id} was closed`}${session.active ? `; you are now in ${session.active.id} (${oneLine(session.active.url, 80)})` : ""}.`);
      }
    }
  }

  // ---- running things in the page ----

  async world(session: Session, tab: Tab): Promise<number> {
    if (tab.world) return tab.world;
    const cdp = session.proc.browser.cdp;
    const { executionContextId } = await cdp.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: tab.frameId, worldName: "switchyard" }, tab.sessionId);
    const made = await cdp.send<any>("Runtime.evaluate", { expression: `(${PAGE_SCRIPT})(${tab.refCounter})`, contextId: executionContextId, returnByValue: true }, tab.sessionId);
    if (made.exceptionDetails) throw new CdpError(`The page could not be read: ${made.exceptionDetails.exception?.description ?? made.exceptionDetails.text}`);
    tab.world = executionContextId;
    return executionContextId;
  }

  /** Calls one of the page script's functions. A page that navigates in the middle is asked again. */
  async sy<T = any>(session: Session, tab: Tab, fn: string, args: unknown[] = [], timeoutMs = 30_000): Promise<T> {
    this.mustBeFree(tab);
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const contextId = await this.world(session, tab);
        const result = await session.proc.browser.cdp.send<any>("Runtime.evaluate", { expression: `__sy.${fn}(${args.map((arg) => JSON.stringify(arg ?? null)).join(", ")})`, contextId, returnByValue: true, awaitPromise: true }, tab.sessionId, timeoutMs);
        if (result.exceptionDetails) {
          const text = String(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "");
          if (/__sy is not defined|Execution context was destroyed|Cannot find context/i.test(text)) throw new CdpError("Cannot find context");
          throw new ToolError(`The page could not be read: ${text.split("\n")[0]}`);
        }
        return result.result?.value as T;
      } catch (err) {
        lastError = err;
        if (!(err instanceof CdpError) || !/context|navigat|destroyed|Inspected target/i.test(err.message)) throw err;
        tab.world = undefined;
        await Bun.sleep(120 * (attempt + 1));
      }
    }
    throw lastError;
  }

  mustBeFree(tab: Tab): void {
    if (tab.crashed) throw new ToolError(`The page in tab ${tab.id} crashed. Open it again with browser_open.`);
    if (tab.dialog) throw new ToolError(`The page is showing a ${tab.dialog.type} "${oneLine(tab.dialog.message, 160)}" and does nothing until it is answered: call browser_dialog with action "accept" or "dismiss".`);
  }

  async collect(session: Session, tab: Tab, options: { root?: string; text?: boolean } = {}): Promise<PageData> {
    const page = await this.sy<PageData>(session, tab, "collect", [{ root: options.root, text: options.text }]);
    tab.refCounter = Math.max(tab.refCounter, page.counter ?? 0);
    tab.url = page.url;
    tab.title = page.title;
    if (session.secrets.length) {
      const clean = (text: string | undefined) => text && this.scrub(session, text);
      page.items = page.items.map((item) => ({ ...item, name: clean(item.name) ?? "", value: clean(item.value), href: clean(item.href), hint: clean(item.hint) }));
      page.url = this.scrub(session, page.url);
      page.title = this.scrub(session, page.title);
    }
    if (!options.root) tab.last = page;
    return page;
  }

  /** Waits until the page stops changing and nothing is being fetched, or until `timeoutMs`. */
  async quiet(session: Session, tab: Tab, timeoutMs = 3000, quietMs = 160): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    await Bun.sleep(60);
    while (Date.now() < deadline) {
      if (tab.dialog || tab.crashed) return;
      if (tab.loading) {
        await Bun.sleep(80);
        continue;
      }
      const left = Math.max(100, deadline - Date.now());
      const calm = await this.sy<boolean>(session, tab, "settle", [quietMs, Math.min(left, 1500)]).catch(() => false);
      // A request that has been open for seconds is a long poll, not the page loading.
      const busy = [...tab.inflight.values()].some((since) => Date.now() - since < 4000);
      if (calm && !busy && !tab.loading) return;
      await Bun.sleep(60);
    }
  }

  async waitLoad(tab: Tab, since: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (tab.loadedAt >= since && !tab.loading) return true;
      if (tab.dialog || tab.crashed) return true;
      await Bun.sleep(40);
    }
    return false;
  }

  private async waitIdle(tab: Tab, timeoutMs: number, quietMs = 500): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    let calmSince = 0;
    while (Date.now() < deadline) {
      const busy = tab.loading || [...tab.inflight.values()].some((since) => Date.now() - since < 8000);
      if (busy) calmSince = 0;
      else if (!calmSince) calmSince = Date.now();
      else if (Date.now() - calmSince >= quietMs) return true;
      await Bun.sleep(50);
    }
    return false;
  }

  /** The folders the caller's own browser may open files from: its project, and Switchyard's folder for its outputs. */
  private fileFolders(caller: Caller): string[] {
    return [...caller.roots, ...(caller.cwd ? [caller.cwd] : []), callerDir(caller)];
  }

  /** Whether a file: address names a file in the caller's own folders, on this computer's drives. */
  ownFile(caller: Caller, url: string): boolean {
    let path: string;
    try {
      path = fileURLToPath(url);
    } catch {
      return false;
    }
    if (remotePath(path)) return false;
    const full = resolve(path);
    return this.fileFolders(caller).some((folder) => inside(full, folder));
  }

  /** An address as the caller wrote it, as one the browser can open. Files only from the caller's own folders. */
  address(caller: Caller, given: string): string {
    const text = given.trim();
    if (/^(https?|about|data|blob):/i.test(text)) return text;
    if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(text) || /^[\w-]+(\.[\w-]+)+(:\d+)?(\/|$)/.test(text) && !/\.(html?|svg|pdf)$/i.test(text)) return `http://${text}`;
    let path = text;
    if (/^file:/i.test(text)) {
      try {
        path = decodeURIComponent(new URL(text).pathname).replace(/^\/([A-Za-z]:)/, "$1");
      } catch {
        throw new ToolError(`"${text}" is not an address.`);
      }
    }
    const [file, hash = ""] = path.split(/(?=#)/, 2) as [string, string?];
    if (!isAbsolute(file) && !caller.cwd) throw new ToolError(`"${text}" is not an address. Give one that starts with http:// or https://, or the absolute path of a file in your project.`);
    const full = resolve(isAbsolute(file) ? file : join(caller.cwd!, file));
    const allowed = this.fileFolders(caller);
    if (!allowed.some((folder) => inside(full, folder))) throw new ToolError(`The browser opens files from your own project only (${allowed.map((folder) => `"${folder}"`).join(", ")}), and ${full} is outside it.`);
    if (!existsSync(full)) throw new ToolError(`There is no file at ${full}.`);
    return pathToFileURL(full).href + hash;
  }

  async navigate(session: Session, tab: Tab, url: string, wait: "load" | "idle" | "none", timeoutMs: number): Promise<string | undefined> {
    const cdp = session.proc.browser.cdp;
    const since = Date.now();
    tab.crashed = undefined;
    const result = await cdp.send<{ errorText?: string; loaderId?: string }>("Page.navigate", { url, frameId: tab.frameId }, tab.sessionId, timeoutMs + 5000);
    if (result.errorText && /^file:/i.test(url) && /ERR_BLOCKED_BY_CLIENT/.test(result.errorText)) throw new ToolError("The browser opens files from your own project only, and that file is outside it.");
    if (result.errorText && !/ERR_ABORTED/.test(result.errorText)) throw new ToolError(explainNetError(result.errorText, url));
    // No new document (only the part after # changed): there is no load to wait for, the page reacts in place.
    if (!result.loaderId) {
      tab.url = url;
      await this.quiet(session, tab, 2500);
      return undefined;
    }
    tab.last = undefined;
    if (wait === "none") return undefined;
    const loaded = await this.waitLoad(tab, since, timeoutMs);
    if (!loaded) return `It was still loading after ${Math.round(timeoutMs / 1000)} seconds; this is the page so far.`;
    if (wait === "idle") await this.waitIdle(tab, Math.max(1000, timeoutMs - (Date.now() - since)));
    await this.quiet(session, tab, 2500);
    return undefined;
  }

  // ---- finding and acting on elements ----

  /** Finds the element a target names, waiting a little for a page that is still drawing itself. */
  async locate(session: Session, tab: Tab, given: string, options: { nth?: number; want?: "field" | "any"; timeoutMs?: number } = {}): Promise<{ item?: Item; point?: [number, number]; page: PageData }> {
    const target = parseTarget(given);
    if (target.xy) return { point: target.xy, page: tab.last ?? (await this.collect(session, tab)) };
    const deadline = Date.now() + (options.timeoutMs ?? 3000);
    for (;;) {
      const page = await this.collect(session, tab);
      let found = await this.resolve(session, tab, page, target, given, options);
      if (found.item) return { item: found.item, page };
      // "Several match" is an answer; "nothing matches" may only mean "not yet".
      if (/elements match|only \d+ match/.test(found.error ?? "") || Date.now() >= deadline) throw new ToolError(found.error ?? "The element was not found.");
      await Bun.sleep(250);
      found = { error: found.error };
    }
  }

  async resolve(session: Session, tab: Tab, page: PageData, target: Target, given: string, options: { nth?: number; want?: "field" | "any" }): Promise<{ item?: Item; error?: string }> {
    if (target.css !== undefined) {
      const result = await this.sy<{ error?: string; total?: number; hidden?: number; items?: Item[]; counter?: number }>(session, tab, "query", [target.css]);
      tab.refCounter = Math.max(tab.refCounter, result.counter ?? 0);
      const explicit = /^css=/i.test(given.trim());
      if (result.error || !result.items?.length) {
        // Words that only looked like a selector are looked for as words.
        if (!explicit) {
          const asText = resolveTarget(page.items, { text: given.trim() }, options);
          if (asText.item) return asText;
        }
        return { error: result.error ? `"${target.css}" is not a selector the browser understands (${result.error}).` : `No element matches the selector ${target.css}.` };
      }
      const known = new Map(page.items.map((item) => [item.ref, item]));
      const items = result.items.map((item) => known.get(item.ref) ?? item);
      if (options.nth) return items[options.nth - 1] ? { item: items[options.nth - 1] } : { error: `There are only ${result.total} matches for ${target.css}, so there is no number ${options.nth}.` };
      if (items.length === 1) return { item: items[0] };
      return { error: `${result.total} elements match the selector ${target.css}: ${items.slice(0, 6).map((item) => line(item)).join("; ")}${items.length > 6 ? "; …" : ""}. Say which by its ref, or add nth.` };
    }
    const found = resolveTarget(page.items, target, options);
    if (!found.item && target.ref) {
      // A ref handed out by a query for a selector is real even when the snapshot does not list it.
      const about = await this.sy<string>(session, tab, "describe", [target.ref]).catch(() => "nothing");
      if (about && about !== "nothing") return { item: { ref: target.ref, role: "clickable", name: about, depth: 0, box: [0, 0, 0, 0], inView: true } };
    }
    return found;
  }

  /**
   * Finds what was meant and gets it ready, as one step. A page that draws itself again between the
   * two (an app still loading does) has a new element by the same words: it is looked for again,
   * so the caller is not told to take a new snapshot for something it named in words.
   */
  private async reach(session: Session, tab: Tab, given: string, verb: string, where: Parameters<BrowserService["locate"]>[3] = {}, how: Parameters<BrowserService["prepare"]>[4] = {}): Promise<{ item?: Item; point?: [number, number]; page: PageData; x: number; y: number }> {
    for (let tries = 0; ; tries++) {
      const found = await this.locate(session, tab, given, where);
      if (!found.item) return { ...found, x: found.point![0], y: found.point![1] };
      try {
        const at = await this.prepare(session, tab, found.item, verb, how);
        return { ...found, x: at.x, y: at.y };
      } catch (err) {
        if (!(err instanceof GoneError) || tries >= 3 || parseTarget(given).ref) throw err;
        await Bun.sleep(150);
      }
    }
  }

  label(item: Item | undefined, point?: [number, number]): string {
    if (!item) return `the point ${point?.[0]},${point?.[1]}`;
    return isInteractive(item) ? line(item).split(" [")[0]!.split(" = ")[0]! : `${item.ref} ${item.role === "text" ? "text" : item.role} "${short(item.name, 60)}"`;
  }

  private async prepare(session: Session, tab: Tab, item: Item, verb: string, options: { force?: boolean; timeoutMs?: number; allowDisabled?: boolean; offset?: [number, number] } = {}): Promise<{ x: number; y: number; box: number[]; tag: string; type: string }> {
    const ready = await this.sy<any>(session, tab, "prepare", [item.ref, { timeout: options.timeoutMs ?? 5000, force: options.force, allowDisabled: options.allowDisabled, offset: options.offset }], (options.timeoutMs ?? 5000) + 10_000);
    if (ready?.error === "gone") throw new GoneError(`Could not ${verb} ${this.label(item)}: it is no longer on the page. Take a new snapshot.`);
    if (ready?.error) throw new ToolError(`Could not ${verb} ${this.label(item)}: ${ready.error}.${/covered/.test(ready.error) ? " Close what is in the way first, or pass force to click through it." : ""}`);
    return ready;
  }

  /**
   * Sends one click or key. The browser answers only when the page has dealt with it, and a page that
   * opens a dialog which is held for the caller deals with nothing until that is answered: then the
   * dialog is the answer.
   */
  private async input(session: Session, tab: Tab, method: string, params: Record<string, unknown>): Promise<void> {
    let over = false;
    const sent = session.proc.browser.cdp.send(method, params, tab.sessionId).finally(() => (over = true));
    sent.catch(() => {}); // told below, unless the dialog came first
    const held = (async () => {
      while (!over && !tab.dialog) await Bun.sleep(25);
    })();
    await Promise.race([sent, held]);
    if (!tab.dialog) await sent;
  }

  async mouse(session: Session, tab: Tab, x: number, y: number, options: { button?: "left" | "right" | "middle"; count?: number; modifiers?: number; byUser?: boolean } = {}): Promise<void> {
    if (!options.byUser) this.mustStop(tab);
    const button = options.button ?? "left";
    const base = { x, y, modifiers: options.modifiers ?? 0, pointerType: "mouse" };
    await this.input(session, tab, "Input.dispatchMouseEvent", { ...base, type: "mouseMoved" });
    for (let click = 1; click <= (options.count ?? 1); click++) {
      await this.input(session, tab, "Input.dispatchMouseEvent", { ...base, type: "mousePressed", button, buttons: button === "left" ? 1 : button === "right" ? 2 : 4, clickCount: click });
      await this.input(session, tab, "Input.dispatchMouseEvent", { ...base, type: "mouseReleased", button, clickCount: click });
    }
  }

  async key(session: Session, tab: Tab, combo: string, byUser = false): Promise<void> {
    if (!byUser) this.mustStop(tab);
    const parts = combo.split("+").map((part) => part.trim()).filter(Boolean);
    if (combo.endsWith("++") || combo === "+") parts.push("+");
    const names = parts.map((part) => KEY_ALIASES[part.toLowerCase()] ?? (part.length === 1 ? part : part[0]!.toUpperCase() + part.slice(1)));
    const main = names.pop();
    if (!main) throw new ToolError("Name a key, for example Enter, Escape, ArrowDown or Control+A.");
    let modifiers = 0;
    for (const name of names) {
      const modifier = MODIFIERS[name];
      if (!modifier) throw new ToolError(`"${name}" is not a modifier key. Use Control, Shift, Alt or Meta, as in Control+Shift+K.`);
      modifiers |= modifier.bit;
      await this.input(session, tab, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: name, code: modifier.code, windowsVirtualKeyCode: modifier.vk, modifiers });
    }
    let def = KEYS[main];
    let key = main;
    if (!def) {
      const fn = /^F(\d{1,2})$/.exec(main);
      if (fn) def = { code: main, vk: 111 + Number(fn[1]) };
      else if (MODIFIERS[main]) def = { code: MODIFIERS[main]!.code, vk: MODIFIERS[main]!.vk };
      else if ([...main].length === 1) {
        const upper = main.toUpperCase();
        key = modifiers & 8 ? upper : main;
        def = { code: /[a-z]/i.test(main) ? `Key${upper}` : /\d/.test(main) ? `Digit${main}` : "", vk: upper.charCodeAt(0), text: key };
      } else throw new ToolError(`"${main}" is not a key this knows. Keys are named as in the browser: Enter, Tab, Escape, Backspace, Delete, ArrowUp, Home, PageDown, F5, or a single character; combine with +, as in Control+A.`);
    }
    // With Control, Alt or Meta held, a key is a shortcut and types nothing.
    const text = modifiers & 7 ? undefined : def.text;
    await this.input(session, tab, "Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key, code: def.code, windowsVirtualKeyCode: def.vk, modifiers, ...(text ? { text, unmodifiedText: text } : {}) });
    await this.input(session, tab, "Input.dispatchKeyEvent", { type: "keyUp", key, code: def.code, windowsVirtualKeyCode: def.vk, modifiers });
    for (const name of names.reverse()) {
      modifiers &= ~MODIFIERS[name]!.bit;
      await this.input(session, tab, "Input.dispatchKeyEvent", { type: "keyUp", key: name, code: MODIFIERS[name]!.code, windowsVirtualKeyCode: MODIFIERS[name]!.vk, modifiers });
    }
  }

  /** What happened by itself since the caller was last told: errors in the console, failed requests, dialogs, new tabs. */
  news(session: Session, tab: Tab | undefined, options: { all?: boolean } = {}): string {
    const out: string[] = [...session.notes.splice(0)];
    if (tab) {
      const fresh = tab.console.slice(options.all ? 0 : tab.consoleTold).filter((entry) => entry.level === "error");
      tab.consoleTold = tab.console.length;
      if (fresh.length) {
        const total = fresh.reduce((sum, entry) => sum + entry.count, 0);
        out.push(`Console: ${total} error${total === 1 ? "" : "s"}${options.all ? "" : " since your last call"}. ${fresh.slice(0, 3).map((entry) => `${short(entry.text, 160)}${entry.count > 1 ? ` (x${entry.count})` : ""}${entry.where ? ` [${entry.where}]` : ""}`).join(" | ")}${fresh.length > 3 ? ` | … browser_console shows all ${fresh.length}` : ""}`);
      }
      const failed = tab.requests.filter((request) => request.done && (options.all || !request.told) && (request.failed || (request.status ?? 0) >= 400) && !/favicon\.ico$/.test(request.url));
      for (const request of tab.requests) if (request.done) request.told = true;
      if (failed.length) out.push(`Requests: ${failed.length} failed. ${failed.slice(0, 3).map((request) => `${request.method} ${this.shortUrl(request.url, tab)} ${request.failed ?? request.status}`).join(" | ")}${failed.length > 3 ? ` | … browser_network shows all` : ""}`);
    }
    return out.join("\n");
  }

  private shortUrl(url: string, tab: Tab, max = 90): string {
    try {
      const parsed = new URL(url);
      const here = /^https?:/.test(tab.url) ? new URL(tab.url).origin : "";
      return short(parsed.origin === here ? `${parsed.pathname}${parsed.search}` : url, max);
    } catch {
      return short(url, max);
    }
  }

  /** The end of every action's answer: what the action changed on the page, and what happened by itself. */
  async outcome(session: Session, tab: Tab, done: string, before: PageData | undefined, options: { settleMs?: number; snapshot?: boolean } = {}): Promise<ToolResult> {
    session.lastAction = done;
    tab.recording?.steps.push({ at: Date.now(), text: done });
    // The page the action was done in may have been replaced by one it opened.
    const now = session.active && session.tabs.includes(session.active) ? session.active : tab;
    if (!tab.dialog) await this.quiet(session, now, options.settleMs ?? 3000);
    if (tab.dialog || now.dialog) return { text: [done, this.news(session, now)].filter(Boolean).join("\n") };
    const after = await this.collect(session, now);
    const parts = [done];
    if (now !== tab) parts.push(`Now in tab ${now.id}:\n${formatSnapshot(after, { maxChars: 3000 }).text}`);
    else {
      const diff = diffPages(before, after);
      if (diff.replaced) parts.push(`${diff.text ? `${diff.text}\n` : ""}The page is now:\n${formatSnapshot(after, { maxChars: 3500 }).text}`);
      else if (diff.same) parts.push("Nothing on the page changed.");
      else parts.push(`Changed:\n${diff.text}`);
    }
    const news = this.news(session, now);
    if (news) parts.push(news);
    return { text: parts.join("\n") };
  }

  tab(session: Session, id?: string): Tab {
    const tab = id ? session.tabs.find((candidate) => candidate.id === id) : session.active;
    if (!tab) throw new ToolError(id ? `You have no tab ${id}. Your tabs: ${session.tabs.map((one) => one.id).join(", ") || "none"}.` : "No page is open yet. Open one with browser_open.");
    return tab;
  }

  // ---- the tools ----

  open(caller: Caller, args: { url?: string; action?: "back" | "forward" | "reload"; new_tab?: boolean; wait?: "load" | "idle" | "none"; timeout_seconds?: number; profile?: string; viewport?: string; snapshot?: boolean; max_chars?: number }): Promise<ToolResult> {
    return this.run(caller, async (session) => {
      const timeoutMs = Math.min(Math.max(args.timeout_seconds ?? 20, 1), 120) * 1000;
      let tab = session.active;
      if (!tab || args.new_tab) {
        tab = await this.newTab(session);
        session.active = tab;
      }
      await this.yieldTab(session, tab);
      if (args.viewport) await this.setViewport(session, tab, args.viewport);
      let note: string | undefined;
      if (args.action) {
        const cdp = session.proc.browser.cdp;
        const since = Date.now();
        if (args.action === "reload") await cdp.send("Page.reload", {}, tab.sessionId);
        else {
          const history = await cdp.send<{ currentIndex: number; entries: { id: number; url: string }[] }>("Page.getNavigationHistory", {}, tab.sessionId);
          const entry = history.entries[history.currentIndex + (args.action === "back" ? -1 : 1)];
          if (!entry) throw new ToolError(`There is no page to go ${args.action} to.`);
          await cdp.send("Page.navigateToHistoryEntry", { entryId: entry.id }, tab.sessionId);
        }
        tab.last = undefined;
        await Bun.sleep(120);
        if (tab.loading || args.action === "reload") await this.waitLoad(tab, since, timeoutMs);
        await this.quiet(session, tab, 2500);
      } else {
        if (!args.url) throw new ToolError("Give the address to open (url), or an action: back, forward or reload.");
        const url = this.address(caller, args.url);
        if (session.mode === "user" && !/^(https?:|about:blank$)/i.test(url)) throw new ToolError("The user's own browser opens web addresses only. For a file of your project, start a server (serve_start) or go back to your private browser (browser_detach).");
        note = await this.navigate(session, tab, url, args.wait ?? "load", timeoutMs);
      }
      this.remember(session, tab, args.action ? { do: "open", action: args.action } : { do: "open", url: args.url });
      session.lastAction = args.action ? `Went ${args.action}` : `Opened ${args.url}`;
      tab.recording?.steps.push({ at: Date.now(), text: session.lastAction });
      const page = await this.collect(session, tab);
      const parts = [args.snapshot === false ? `Opened ${page.url}${page.title ? ` ("${short(page.title, 80)}")` : ""} in tab ${tab.id}.` : formatSnapshot(page, { maxChars: args.max_chars ?? 5000 }).text];
      if (note) parts.push(note);
      const news = this.news(session, tab);
      if (news) parts.push(news);
      return { text: parts.join("\n") };
    }, args.profile);
  }

  snapshot(caller: Caller, args: { max_chars?: number; offset?: number; text?: "none" | "brief" | "full"; links?: boolean; viewport_only?: boolean; scope?: string; changes_only?: boolean; tab?: string }): Promise<ToolResult> {
    return this.run(caller, async (session) => {
      const tab = this.tab(session, args.tab);
      const before = tab.last;
      let root: string | undefined;
      if (args.scope) root = (await this.locate(session, tab, args.scope)).item?.ref;
      if (args.changes_only && !root) {
        const page = await this.collect(session, tab);
        const diff = diffPages(before, page);
        const news = this.news(session, tab);
        if (!diff.replaced) return { text: [diff.same ? "Nothing on the page changed since your last look." : `Changed since your last look:\n${diff.text}`, news].filter(Boolean).join("\n") };
        return { text: [formatSnapshot(page, { maxChars: args.max_chars, text: args.text, links: args.links, viewportOnly: args.viewport_only }).text, news].filter(Boolean).join("\n") };
      }
      const page = await this.collect(session, tab, { root });
      const news = this.news(session, tab);
      return { text: [formatSnapshot(page, { maxChars: args.max_chars, offset: args.offset, text: args.text, links: args.links, viewportOnly: args.viewport_only }).text, news].filter(Boolean).join("\n") };
    });
  }

  find(caller: Caller, args: { text?: string; role?: string; css?: string; limit?: number; offset?: number; tab?: string }): Promise<ToolResult> {
    return this.run(caller, async (session) => {
      const tab = this.tab(session, args.tab);
      if (args.css) {
        const result = await this.sy<{ error?: string; total?: number; hidden?: number; items?: Item[]; counter?: number }>(session, tab, "query", [args.css]);
        tab.refCounter = Math.max(tab.refCounter, result.counter ?? 0);
        if (result.error) throw new ToolError(`"${args.css}" is not a selector the browser understands (${result.error}).`);
        if (!result.total) return { text: `No element matches the selector ${args.css}.` };
        return { text: [`${result.total} match${result.total === 1 ? "" : "es"} for ${args.css}${result.hidden ? ` (${result.hidden} of them hidden)` : ""}:`, ...result.items!.slice(0, args.limit ?? 20).map((item) => `${line(item)}  <${item.tag}> at ${item.box[0]},${item.box[1]} ${item.box[2]}x${item.box[3]}`)].join("\n") };
      }
      if (!args.text && !args.role) throw new ToolError("Say what to look for: text, role, or css.");
      const page = await this.collect(session, tab);
      return { text: findItems(page, args).text };
    });
  }

  click(caller: Caller, args: { target: string; nth?: number; button?: "left" | "right" | "middle"; double?: boolean; modifiers?: string[]; force?: boolean; timeout_seconds?: number; tab?: string }): Promise<ToolResult> {
    return this.run(caller, async (session) => {
      const tab = this.tab(session, args.tab);
      await this.yieldTab(session, tab);
      const timeoutMs = Math.min(Math.max(args.timeout_seconds ?? 5, 0), 60) * 1000;
      const { item, point, page, x, y } = await this.reach(session, tab, args.target, "click", { nth: args.nth, timeoutMs: Math.min(timeoutMs, 3000) }, { force: args.force, timeoutMs });
      // Scrolling it into view is not what the caller wants to hear about; what the click did is.
      const before = item ? await this.collect(session, tab).catch(() => page) : page;
      const modifiers = (args.modifiers ?? []).reduce((bits, name) => bits | (MODIFIERS[KEY_ALIASES[name.toLowerCase()] ?? name[0]!.toUpperCase() + name.slice(1)]?.bit ?? 0), 0);
      const at = await this.scripts.stable(session, tab, args.target, item, args.nth, before);
      await this.mouse(session, tab, x, y, { button: args.button, count: args.double ? 2 : 1, modifiers });
      this.remember(session, tab, { do: "click", ...at, button: args.button, double: args.double, modifiers: args.modifiers, force: args.force });
      return this.outcome(session, tab, `${args.double ? "Double-clicked" : args.button === "right" ? "Right-clicked" : "Clicked"} ${this.label(item, point)}.`, before);
    });
  }

  /** Puts a value into one field, whatever kind of field it is. Returns what it did, in a few words. */
  private async setField(session: Session, tab: Tab, target: string, value: string | boolean | string[], options: { nth?: number; append?: boolean; slowly?: boolean; /** Told which field it was, for a script. */ found?: (at: StepTarget, password: boolean) => void } = {}): Promise<string> {
    const { item, page } = await this.locate(session, tab, target, { nth: options.nth, want: "field" });
    if (!item) throw new ToolError("A field is named by its label, its placeholder, a ref or a selector, not by a point.");
    if (options.found) options.found(await this.scripts.stable(session, tab, target, item, options.nth, page, "field"), item.type === "password");
    this.mustStop(tab);
    const kind = await this.sy<{ error?: string; kind: string; ref: string; checked?: boolean; describe: string }>(session, tab, "kind", [item.ref]);
    if (kind.error) throw new ToolError(`${this.label(item)} is no longer on the page.`);
    const field: Item = kind.ref === item.ref ? item : { ...item, ref: kind.ref };
    const name = this.label(item);
    const cdp = session.proc.browser.cdp;
    if (kind.kind === "check") {
      const want = value === true || /^(true|on|yes|checked|1)$/i.test(String(value));
      if (kind.checked === want) return `${name} was already ${want ? "checked" : "unchecked"}`;
      const { x, y } = await this.prepare(session, tab, field, want ? "check" : "uncheck", { force: true });
      await this.mouse(session, tab, x, y);
      return `${want ? "Checked" : "Unchecked"} ${name}`;
    }
    if (kind.kind === "select") {
      const picked = await this.sy<{ error?: string; options?: string[]; selected?: string[] }>(session, tab, "selectOptions", [field.ref, Array.isArray(value) ? value : [String(value)]]);
      if (picked.error) throw new ToolError(`Could not choose in ${name}: ${picked.error}.${picked.options ? ` It offers: ${picked.options.join(" | ")}.` : ""}`);
      return `Chose "${picked.selected!.join('", "')}" in ${name}`;
    }
    if (kind.kind === "file") {
      const files = (Array.isArray(value) ? value : [String(value)]).map((file) => uploadPath(session.caller, String(file)));
      const handle = await cdp.send<any>("Runtime.evaluate", { expression: `__sy.el(${JSON.stringify(field.ref)})`, contextId: await this.world(session, tab) }, tab.sessionId);
      await cdp.send("DOM.setFileInputFiles", { files, objectId: handle.result.objectId }, tab.sessionId);
      return `Chose ${files.map((file) => basename(file)).join(", ")} for ${name}`;
    }
    if (kind.kind === "native") {
      const set = await this.sy<{ error?: string; value?: string }>(session, tab, "setValue", [field.ref, String(value)]);
      if (set.value !== String(value)) throw new ToolError(`${name} did not take "${value}"; it now holds "${set.value ?? ""}". A date is written 2025-03-31, a time 14:30, a colour #rrggbb.`);
      return `Set ${name} to "${value}"`;
    }
    if (kind.kind !== "text" && kind.kind !== "editable") throw new ToolError(`${name} is not something text can be typed into (${kind.describe}). Give the field itself, or click it.`);
    await this.prepare(session, tab, field, "type into", { force: true, timeoutMs: 4000 });
    const focus = await this.sy<{ focused: boolean; empty: boolean }>(session, tab, "focusAll", [field.ref, Boolean(options.append)]);
    if (!focus.focused) throw new ToolError(`${name} could not be given the caret; it may be read-only or covered.`);
    const text = String(value);
    if (!options.append && !text && !focus.empty) await this.key(session, tab, "Delete");
    else if (options.slowly) {
      if (!options.append && !focus.empty) await this.key(session, tab, "Delete");
      for (const char of text) {
        this.mustStop(tab);
        if (char === "\n") await this.key(session, tab, "Enter");
        else await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: char, text: char, unmodifiedText: char }, tab.sessionId).then(() => cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: char }, tab.sessionId));
        await Bun.sleep(25);
      }
    } else if (text) {
      this.mustStop(tab);
      await cdp.send("Input.insertText", { text }, tab.sessionId);
    }
    return `${options.append ? "Added" : "Typed"} "${short(text, 60)}" ${options.append ? "to" : "into"} ${name}`;
  }

  type(caller: Caller, args: { target: string; text: string; nth?: number; append?: boolean; slowly?: boolean; submit?: boolean; tab?: string }): Promise<ToolResult> {
    return this.run(caller, async (session) => {
      const tab = this.tab(session, args.tab);
      await this.yieldTab(session, tab);
      const before = await this.collect(session, tab);
      let step: Step | undefined;
      let done = await this.setField(session, tab, args.target, args.text, { nth: args.nth, append: args.append, slowly: args.slowly, found: (at, password) => (step = { do: "type", ...at, text: args.text, password: password || undefined, append: args.append, slowly: args.slowly, submit: args.submit }) });
      if (args.submit) {
        await this.key(session, tab, "Enter");
        done += " and pressed Enter";
      }
      if (step) this.remember(session, tab, step);
      return this.outcome(session, tab, `${done}.`, before);
    });
  }

  fill(caller: Caller, args: { fields: { target: string; value: string | boolean | string[]; nth?: number }[]; submit?: string | boolean; tab?: string }): Promise<ToolResult> {
    return this.run(caller, async (session) => {
      const tab = this.tab(session, args.tab);
      if (!args.fields?.length) throw new ToolError("Give the fields to fill: a list of { target, value }.");
      await this.yieldTab(session, tab);
      const before = await this.collect(session, tab);
      const done: string[] = [];
      const step: Extract<Step, { do: "fill" }> = { do: "fill", fields: [] };
      for (const field of args.fields) {
        try {
          done.push(await this.setField(session, tab, field.target, field.value, { nth: field.nth, found: (at, password) => void step.fields.push({ ...at, value: field.value, password: password || undefined }) }));
        } catch (err) {
          // Stopping here leaves the form half filled, which the answer says, with what was done.
          const sofar = done.length ? `Done before that: ${done.join("; ")}. ` : "";
          throw new ToolError(`Field "${field.target}": ${(err as Error).message} ${sofar}Nothing was submitted.`);
        }
      }
      if (args.submit === true) {
        await this.key(session, tab, "Enter");
        done.push("pressed Enter");
        step.submit = true;
      } else if (typeof args.submit === "string" && args.submit) {
        const { item, point, page, ...at } = await this.reach(session, tab, args.submit, "click");
        step.submit = await this.scripts.stable(session, tab, args.submit, item, undefined, page);
        await this.mouse(session, tab, at.x, at.y);
        done.push(`clicked ${this.label(item, point)}`);
      }
      this.remember(session, tab, step);
      return this.outcome(session, tab, `${done.join("; ")}.`, before);
    });
  }

  // ---- secrets (src/toolbox/secrets) ----

  /** Where a tab is, for a rule about sites: read from the page itself, not from what was asked for. */
  where(caller: Caller, id?: string): Promise<{ tab: string; url: string }> {
    return this.run(caller, async (session) => {
      const tab = this.tab(session, id);
      return { tab: tab.id, url: await this.sy<string>(session, tab, "address") };
    });
  }

  /**
   * Puts a secret (src/toolbox/secrets) into a field, only while the page is on `origin`. The check
   * and the change are one step inside one document, so a page that moves on in between gets
   * nothing. The answer says which field, never what was put into it.
   */
  fillSecret(caller: Caller, args: { target: string; nth?: number; tab: string; origin: string; value: string; dots: boolean }): Promise<{ field: string; news: string }> {
    return this.run(caller, async (session) => {
      const tab = this.tab(session, args.tab);
      // browser: not while the user drives the tab, it is with them (handoff), or all agents are stopped
      await this.yieldTab(session, tab);
      const { item, page } = await this.locate(session, tab, args.target, { nth: args.nth, want: "field" });
      if (!item) throw new ToolError("A field is named by its label, its placeholder, a ref or a selector, not by a point.");
      const at = await this.scripts.stable(session, tab, args.target, item, args.nth, page, "field");
      const name = this.label(item);
      const kind = await this.sy<{ error?: string; kind: string; ref: string; describe: string }>(session, tab, "kind", [item.ref]);
      if (kind.error) throw new ToolError(`${name} is no longer on the page.`);
      if (kind.kind !== "text") throw new ToolError(`${name} is not a text field (${kind.describe}). Give the field itself.`);
      await this.prepare(session, tab, { ...item, ref: kind.ref }, "fill in", { force: true, timeoutMs: 4000 });
      const contextId = await this.world(session, tab);
      this.mustStop(tab);
      if (args.dots) this.hideValue(caller, args.value);
      const result = await session.proc.browser.cdp
        .send<any>("Runtime.evaluate", { expression: `__sy.fillSecret(${JSON.stringify(kind.ref)}, ${JSON.stringify(args.origin)}, ${JSON.stringify(args.value)}, ${args.dots})`, contextId, returnByValue: true }, tab.sessionId)
        .catch(() => undefined);
      const done = result?.result?.value as { error?: string } | undefined;
      if (!done || result.exceptionDetails) throw new ToolError("The page changed while the field was being filled in, so nothing was put into it. Look at the page and call again.");
      if (done.error) throw new ToolError(`${name}: ${done.error}.`);
      session.lastAction = `Filled in ${name}.`;
      // A script keeps where the secret went, never what it was: run again, it stops there for secret_fill.
      this.remember(session, tab, { do: "secret", ...at });
      tab.recording?.steps.push({ at: Date.now(), text: session.lastAction });
      if (!tab.dialog) await this.quiet(session, tab, 2000);
      return { field: name, news: this.news(session, tab) };
    });
  }

  // ---- end secrets ----

  press(caller: Caller, args: { keys: string | string[]; target?: string; tab?: string }): Promise<ToolResult> {
    return this.run(caller, async (session) => {
      const tab = this.tab(session, args.tab);
      this.mustBeFree(tab);
      await this.yieldTab(session, tab);
      const before = await this.collect(session, tab);
      let at: StepTarget | undefined;
      if (args.target) {
        const { item, page } = await this.locate(session, tab, args.target);
        at = await this.scripts.stable(session, tab, args.target, item, undefined, page);
        if (item) {
          const { x, y } = await this.prepare(session, tab, item, "focus");
          await this.mouse(session, tab, x, y);
        }
      }
      const keys = Array.isArray(args.keys) ? args.keys : [args.keys];
      for (const combo of keys) await this.key(session, tab, combo);
      this.remember(session, tab, { do: "press", keys, at });
      return this.outcome(session, tab, `Pressed ${keys.join(", ")}.`, before);
    });
  }

  action(caller: Caller, args: { action: "hover" | "select" | "check" | "uncheck" | "scroll" | "drag" | "upload" | "focus"; target?: string; nth?: number; value?: string | string[]; to?: string; by?: number; tab?: string }): Promise<ToolResult> {
    return this.run(caller, async (session) => {
      const tab = this.tab(session, args.tab);
      const cdp = session.proc.browser.cdp;
      await this.yieldTab(session, tab);
      const before = await this.collect(session, tab);
      const need = () => {
        if (!args.target) throw new ToolError(`Say which element to ${args.action} (target).`);
        return args.target;
      };
      const step: Extract<Step, { do: "action" }> = { do: "action", action: args.action, value: args.value };
      const note = async (item: Item | undefined, page: PageData) => {
        step.at = await this.scripts.stable(session, tab, need(), item, args.nth, page);
        this.remember(session, tab, step);
      };
      const set = async (value: string | boolean | string[]) => {
        const done = await this.setField(session, tab, need(), value, { nth: args.nth, found: (at) => (step.at = at) });
        this.remember(session, tab, step);
        return done;
      };
      switch (args.action) {
        case "hover": {
          const { item, point, page, ...at } = await this.reach(session, tab, need(), "hover over", { nth: args.nth }, { allowDisabled: true });
          this.mustStop(tab);
          await note(item, page);
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y }, tab.sessionId);
          return this.outcome(session, tab, `Moved the pointer over ${this.label(item, point)}.`, item ? await this.collect(session, tab).catch(() => before) : before, { settleMs: 1500 });
        }
        case "focus": {
          const { item, page } = await this.locate(session, tab, need(), { nth: args.nth });
          await note(item, page);
          if (item) await this.sy(session, tab, "focusAll", [item.ref, true]);
          return this.outcome(session, tab, `Focused ${this.label(item)}.`, before, { settleMs: 1000 });
        }
        case "select":
          if (args.value === undefined) throw new ToolError("Say which option to choose (value): its text or its value.");
          return this.outcome(session, tab, `${await set(Array.isArray(args.value) ? args.value : [args.value])}.`, before);
        case "check":
        case "uncheck":
          return this.outcome(session, tab, `${await set(args.action === "check")}.`, before);
        case "upload":
          if (args.value === undefined) throw new ToolError("Give the file to upload (value): a path, or a list of paths.");
          return this.outcome(session, tab, `${await set(Array.isArray(args.value) ? args.value : [args.value])}.`, before);
        case "scroll": {
          if (args.target && !/^(top|bottom|up|down)$/i.test(args.target)) {
            const { item, page } = await this.locate(session, tab, args.target, { nth: args.nth });
            await note(item, page);
            if (item) await this.sy(session, tab, "prepare", [item.ref, { timeout: 1500, force: true, allowDisabled: true }]);
            return this.outcome(session, tab, `Scrolled ${this.label(item)} into view.`, before, { settleMs: 1500 });
          }
          const where = (args.target ?? "down").toLowerCase();
          const amount = args.by ?? Math.round(tab.viewport.height * 0.85);
          const script = where === "top" ? "window.scrollTo(0, 0)" : where === "bottom" ? "window.scrollTo(0, document.documentElement.scrollHeight)" : `window.scrollBy(0, ${where === "up" ? -amount : amount})`;
          await cdp.send("Runtime.evaluate", { expression: script }, tab.sessionId);
          this.remember(session, tab, { ...step, at: { target: where }, by: args.by });
          await this.quiet(session, tab, 1500);
          const page = await this.collect(session, tab);
          const diff = diffPages(before, page);
          return { text: [`Scrolled to ${page.scroll[1]} of ${page.size[1]}px (the window shows ${page.viewport[1]}px).`, diff.same || diff.replaced ? "" : `Changed:\n${diff.text}`, this.news(session, tab)].filter(Boolean).join("\n") };
        }
        case "drag": {
          if (!args.to) throw new ToolError("Say where to drop it (to): a target, or x,y.");
          const from = await this.locate(session, tab, need(), { nth: args.nth });
          const start = from.item ? await this.prepare(session, tab, from.item, "drag") : { x: from.point![0], y: from.point![1] };
          const dest = await this.locate(session, tab, args.to);
          const end = dest.item ? await this.sy<any>(session, tab, "prepare", [dest.item.ref, { timeout: 2000, force: true, allowDisabled: true }]) : { x: dest.point![0], y: dest.point![1] };
          if (end?.error) throw new ToolError(`Could not drop onto ${this.label(dest.item)}: ${end.error}.`);
          // Scrolling the destination into view may have moved the start.
          const origin = from.item ? await this.sy<any>(session, tab, "prepare", [from.item.ref, { timeout: 500, force: true }]).then((again) => (again?.error ? start : again)) : start;
          const finish = dest.item ? await this.sy<any>(session, tab, "prepare", [dest.item.ref, { timeout: 500, force: true, allowDisabled: true }]).then((again) => (again?.error ? end : again)) : end;
          this.mustStop(tab);
          step.to = await this.scripts.stable(session, tab, args.to, dest.item, undefined, dest.page);
          await note(from.item, from.page);
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: origin.x, y: origin.y }, tab.sessionId);
          await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: origin.x, y: origin.y, button: "left", buttons: 1, clickCount: 1 }, tab.sessionId);
          for (let step = 1; step <= 8; step++) {
            await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: origin.x + ((finish.x - origin.x) * step) / 8, y: origin.y + ((finish.y - origin.y) * step) / 8, button: "left", buttons: 1 }, tab.sessionId);
            await Bun.sleep(16);
          }
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: finish.x, y: finish.y, button: "left", clickCount: 1 }, tab.sessionId);
          return this.outcome(session, tab, `Dragged ${this.label(from.item, from.point)} to ${this.label(dest.item, dest.point)}.`, before);
        }
      }
      throw new ToolError(`"${args.action}" is not an action. Use hover, select, check, uncheck, scroll, drag, upload or focus.`);
    });
  }

  wait(caller: Caller, args: { text?: string; text_gone?: string; target?: string; target_gone?: string; url?: string; idle?: boolean; seconds?: number; timeout_seconds?: number; tab?: string }): Promise<ToolResult> {
    return this.run(caller, async (session) => {
      const tab = this.tab(session, args.tab);
      const before = tab.last;
      if (args.seconds && !args.text && !args.text_gone && !args.target && !args.target_gone && !args.url && !args.idle) {
        await pause(Math.min(args.seconds, 60) * 1000, caller.signal);
        return this.outcome(session, tab, `Waited ${args.seconds} seconds.`, before, { settleMs: 500 });
      }
      const timeoutMs = Math.min(Math.max(args.timeout_seconds ?? 10, 0.2), 120) * 1000;
      const started = Date.now();
      const has = (page: PageData, text: string) => page.items.some((item) => `${item.name} ${item.value ?? ""}`.toLowerCase().includes(text.toLowerCase()));
      let missing = "";
      // The address as a pattern, when it is a safe one; it is searched with in a worker, with a time limit.
      let urlRule: AgentPattern | undefined;
      try {
        urlRule = args.url ? agentPattern(args.url, "", { lane: caller.key }) : undefined;
      } catch {
        urlRule = undefined; // then the address only has to contain it
      }
      const urlMatches = async (url: string) => url.includes(args.url!) || (urlRule ? await urlRule.test(url).catch(() => false) : false);
      for (;;) {
        if (caller.signal?.aborted) throw new ToolError("Stopped: the call was cancelled.");
        missing = "";
        if (args.idle && !(await this.waitIdle(tab, Math.max(300, timeoutMs - (Date.now() - started))))) missing = "the network to go quiet";
        const page = await this.collect(session, tab).catch(() => undefined);
        if (!page) missing ||= "the page to be readable";
        else {
          if (args.text && !has(page, args.text)) missing ||= `the text "${args.text}" to appear`;
          if (args.text_gone && has(page, args.text_gone)) missing ||= `the text "${args.text_gone}" to go away`;
          if (args.url && !(await urlMatches(page.url))) missing ||= `the address to contain "${args.url}" (it is ${page.url})`;
          if (args.target) {
            const found = await this.resolve(session, tab, page, parseTarget(args.target), args.target, {});
            if (!found.item && !/elements match/.test(found.error ?? "")) missing ||= `${args.target} to appear`;
          }
          if (args.target_gone) {
            const found = await this.resolve(session, tab, page, parseTarget(args.target_gone), args.target_gone, {});
            if (found.item || /elements match/.test(found.error ?? "")) missing ||= `${args.target_gone} to go away`;
          }
        }
        if (!missing) break;
        if (Date.now() - started >= timeoutMs) {
          const now = await this.collect(session, tab).catch(() => undefined);
          throw new ToolError(`Waited ${Math.round(timeoutMs / 1000)} seconds for ${missing}, and it did not happen.${now ? ` The page is at ${now.url} and shows:\n${formatSnapshot(now, { maxChars: 1500 }).text}` : ""}${this.news(session, tab) ? `\n${this.news(session, tab)}` : ""}`);
        }
        await Bun.sleep(200);
      }
      this.remember(session, tab, { do: "wait", text: args.text, text_gone: args.text_gone, target: args.target, target_gone: args.target_gone, url: args.url, idle: args.idle, timeout_seconds: args.timeout_seconds });
      return this.outcome(session, tab, `It happened after ${ago(Date.now() - started)}.`, before, { settleMs: 800 });
    });
  }

  private async setViewport(session: Session, tab: Tab, given: string): Promise<void> {
    const preset = VIEWPORTS[given.toLowerCase()];
    const custom = /^(\d{2,5})\s*[x×,]\s*(\d{2,5})$/.exec(given.trim());
    if (!preset && !custom) throw new ToolError(`"${given}" is not a window size. Use ${Object.keys(VIEWPORTS).join(", ")}, or a size such as 1024x768.`);
    tab.viewport = preset ? { ...preset, scale: 1 } : { width: Number(custom![1]), height: Number(custom![2]), mobile: false, scale: 1 };
    await this.applyViewport(session, tab);
  }

  private async setMedia(session: Session, tab: Tab): Promise<void> {
    const features = [...(tab.media.scheme ? [{ name: "prefers-color-scheme", value: tab.media.scheme }] : []), ...(tab.media.motion ? [{ name: "prefers-reduced-motion", value: tab.media.motion }] : [])];
    await session.proc.browser.cdp.send("Emulation.setEmulatedMedia", { media: tab.media.media ?? "", features }, tab.sessionId);
  }

  /** Takes a picture of the tab: what the window shows, the whole page, or one box of it. */
  async grab(session: Session, tab: Tab, options: { fullPage?: boolean; clip?: { x: number; y: number; width: number; height: number }; format?: "png" | "jpeg"; quality?: number; maxSide?: number; maxHeight?: number } = {}): Promise<{ data: Buffer; width: number; height: number; cut?: boolean }> {
    const cdp = session.proc.browser.cdp;
    let clip = options.clip;
    if (tab.viewport.native) await this.measure(session, tab);
    if (options.fullPage && !clip) {
      const metrics = await cdp.send<any>("Page.getLayoutMetrics", {}, tab.sessionId);
      const size = metrics.cssContentSize ?? metrics.contentSize;
      clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.min(Math.ceil(size.height), 16_000) };
    }
    const width = clip?.width ?? tab.viewport.width;
    let height = clip?.height ?? tab.viewport.height;
    let cut = false;
    if (options.maxHeight && height > options.maxHeight) {
      height = options.maxHeight;
      cut = true;
    }
    const scale = options.maxSide ? Math.min(1, options.maxSide / Math.max(width, 1)) : 1;
    const params: Record<string, unknown> = { format: options.format ?? "png", ...(options.format === "jpeg" ? { quality: options.quality ?? 72 } : {}), optimizeForSpeed: options.format === "jpeg" };
    if (clip || scale !== 1 || cut) {
      const origin = clip ?? { x: 0, y: 0 };
      // Without a clip of its own a picture is of the window, wherever the page is scrolled to.
      const scroll = clip ? { x: 0, y: 0 } : await this.scrollOffset(session, tab);
      params.clip = { x: origin.x + scroll.x, y: origin.y + scroll.y, width, height, scale };
      params.captureBeyondViewport = true;
    }
    const shot = await cdp.send<{ data: string }>("Page.captureScreenshot", params, tab.sessionId, 45_000);
    return { data: Buffer.from(shot.data, "base64"), width: Math.round(width * scale), height: Math.round(height * scale), cut };
  }

  private async scrollOffset(session: Session, tab: Tab): Promise<{ x: number; y: number }> {
    const metrics = await session.proc.browser.cdp.send<any>("Page.getLayoutMetrics", {}, tab.sessionId);
    const viewport = metrics.cssVisualViewport ?? metrics.visualViewport ?? {};
    return { x: Math.round(viewport.pageX ?? 0), y: Math.round(viewport.pageY ?? 0) };
  }

  /** Keeps a picture in the caller's folder, with a smaller copy to look at, and adds it to the task's report. */
  private async keepShot(session: Session, tab: Tab, name: string, caption: string, options: { fullPage?: boolean; clip?: { x: number; y: number; width: number; height: number }; saveTo?: string; inline?: boolean; attach?: boolean; inlineSide?: number }): Promise<{ image: ToolImage; lines: string[] }> {
    const full = await this.grab(session, tab, { fullPage: options.fullPage, clip: options.clip });
    const path = outputPath(session.caller, "shot", name, "png");
    writeFileSync(path, full.data);
    const lines = [`${caption}: ${path} (${full.width}x${full.height}, ${kb(full.data.length)})`];
    const image: ToolImage = { path, mime: "image/png", caption };
    if (options.inline !== false) {
      // The agent reads a smaller JPEG: a full-size PNG costs many times the tokens and shows nothing more.
      const small = await this.grab(session, tab, { fullPage: options.fullPage, clip: options.clip, format: "jpeg", maxSide: options.inlineSide ?? 1100, maxHeight: 2400 });
      image.data = small.data.toString("base64");
      image.mime = "image/jpeg";
      if (small.cut) lines.push("The picture shown here is the top of the page only; the file has all of it.");
    }
    const copy = saveCopy(session.caller, path, options.saveTo);
    if (copy) lines.push(`Copy: ${copy}`);
    if (options.attach !== false && session.caller.taskId) {
      const attached = this.hooks.attach?.(session.caller.taskId, path, caption, session.dir);
      if (attached) lines.push(attached);
    }
    return { image, lines };
  }

  screenshot(caller: Caller, args: { target?: string; full_page?: boolean; viewports?: string[]; schemes?: ("light" | "dark")[]; caption?: string; save_to?: string; inline?: boolean; attach?: boolean; format?: "png" | "pdf"; tab?: string }): Promise<ToolResult> {
    return this.run(caller, async (session) => {
      const tab = this.tab(session, args.tab);
      this.mustBeFree(tab);
      const cdp = session.proc.browser.cdp;
      const what = args.caption ?? (tab.title || tab.url);
      if (args.format === "pdf") {
        const pdf = await cdp.send<{ data: string }>("Page.printToPDF", { printBackground: true, preferCSSPageSize: true }, tab.sessionId, 60_000);
        const path = outputPath(caller, "page", what, "pdf");
        const data = Buffer.from(pdf.data, "base64");
        writeFileSync(path, data);
        const copy = saveCopy(caller, path, args.save_to);
        return { text: [`PDF of ${tab.url}: ${path} (${kb(data.length)})`, copy ? `Copy: ${copy}` : ""].filter(Boolean).join("\n") };
      }
      let clip: { x: number; y: number; width: number; height: number } | undefined;
      let label = "";
      if (args.target) {
        const { item, point } = await this.locate(session, tab, args.target);
        if (!item) throw new ToolError(`A picture of an element needs the element, not the point ${point}.`);
        const ready = await this.sy<any>(session, tab, "prepare", [item.ref, { timeout: 2000, force: true, allowDisabled: true }]);
        if (ready?.error && !ready.box) throw new ToolError(`Could not take a picture of ${this.label(item)}: ${ready.error === "gone" ? "it is no longer on the page" : ready.error}.`);
        const scroll = await this.scrollOffset(session, tab);
        const [x, y, width, height] = ready.box as number[];
        clip = { x: Math.max(0, x! + scroll.x - 4), y: Math.max(0, y! + scroll.y - 4), width: Math.max(8, width! + 8), height: Math.max(8, height! + 8) };
        label = ` of ${this.label(item)}`;
      }
      const viewports = args.viewports?.length ? args.viewports : [undefined];
      const schemes = args.schemes?.length ? args.schemes : [undefined];
      const many = viewports.length * schemes.length > 1;
      if (viewports.length * schemes.length > 8) throw new ToolError("That is more than 8 pictures in one call. Ask for fewer sizes or schemes.");
      const images: ToolImage[] = [];
      const lines: string[] = [];
      const original = { viewport: { ...tab.viewport }, media: { ...tab.media } };
      try {
        for (const viewport of viewports) {
          if (viewport) await this.setViewport(session, tab, viewport);
          for (const scheme of schemes) {
            if (scheme) {
              tab.media.scheme = scheme;
              await this.setMedia(session, tab);
            }
            if (viewport || scheme) await this.quiet(session, tab, 1500, 200);
            const variant = [viewport, scheme].filter(Boolean).join(" ");
            const caption = `${what}${label}${variant ? ` (${variant})` : ""}`;
            const kept = await this.keepShot(session, tab, `${slug(what, 28)}${variant ? `-${slug(variant)}` : ""}`, short(caption, 200), { fullPage: args.full_page, clip, saveTo: many ? undefined : args.save_to, inline: args.inline, attach: args.attach, inlineSide: many ? 800 : 1100 });
            if (many && args.save_to) {
              const copy = saveCopy(caller, kept.image.path, args.save_to.replace(/(\.\w+)?$/, (ext) => `-${slug(variant)}${ext || ".png"}`));
              if (copy) kept.lines.push(`Copy: ${copy}`);
            }
            images.push(kept.image);
            lines.push(...kept.lines);
          }
        }
      } finally {
        if (many || viewports[0] || schemes[0]) {
          tab.viewport = original.viewport;
          tab.media = original.media;
          await this.applyViewport(session, tab).catch(() => {});
          await this.setMedia(session, tab).catch(() => {});
        }
      }
      session.lastAction = `Took ${images.length === 1 ? "a picture" : `${images.length} pictures`}`;
      const news = this.news(session, tab);
      return { text: [...lines, news].filter(Boolean).join("\n"), images };
    });
  }

  private async helperTab(session: Session): Promise<Tab> {
    if (session.helper) return session.helper;
    const { targetId } = await session.proc.browser.cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", ...(session.contextId ? { browserContextId: session.contextId } : {}), newWindow: true });
    return this.attach(session, targetId, undefined, true);
  }

  private async helper<T>(own: Session, call: string, args: unknown[]): Promise<T> {
    // Comparing pictures is done in the private browser, never in a tab among the user's.
    const session = own.mode === "user" ? await this.ownSession(own.caller) : own;
    const tab = await this.helperTab(session);
    const result = await session.proc.browser.cdp.send<any>("Runtime.evaluate", { expression: `(${HELPER}).${call}(${args.map((arg) => JSON.stringify(arg)).join(", ")})`, awaitPromise: true, returnByValue: true }, tab.sessionId, 60_000);
    if (result.exceptionDetails) throw new ToolError(`The pictures could not be compared: ${result.exceptionDetails.exception?.description?.split("\n")[0] ?? result.exceptionDetails.text}`);
    return result.result.value as T;
  }

  diff(caller: Caller, args: { action: "baseline" | "compare"; name?: string; full_page?: boolean; target?: string; threshold?: number; save_to?: string; tab?: string }): Promise<ToolResult> {
    return this.run(caller, async (session) => {
      const tab = this.tab(session, args.tab);
      this.mustBeFree(tab);
      const name = slug(args.name ?? "default", 30);
      await this.quiet(session, tab, 1500);
      const page = await this.collect(session, tab);
      let clip: { x: number; y: number; width: number; height: number } | undefined;
      if (args.target) {
        const { item } = await this.locate(session, tab, args.target);
        if (item) {
          const scroll = await this.scrollOffset(session, tab);
          clip = { x: item.box[0] + scroll.x, y: item.box[1] + scroll.y, width: Math.max(4, item.box[2]), height: Math.max(4, item.box[3]) };
        }
      }
      const shot = await this.grab(session, tab, { fullPage: args.full_page, clip });
      if (args.action === "baseline") {
        const path = join(session.dir, `baseline-${name}.png`);
        writeFileSync(path, shot.data);
        session.baselines.set(name, { path, page, tab: tab.id });
        return { text: `Kept how ${tab.url} looks now as "${name}" (${shot.width}x${shot.height}). Make your change, then call browser_diff with action "compare"${name === "default" ? "" : ` and name "${name}"`}.` };
      }
      const baseline = session.baselines.get(name) ?? (existsSync(join(session.dir, `baseline-${name}.png`)) ? { path: join(session.dir, `baseline-${name}.png`), page: undefined, tab: tab.id } : undefined);
      if (!baseline) throw new ToolError(`There is nothing to compare with yet. Call browser_diff with action "baseline"${name === "default" ? "" : ` and name "${name}"`} before the change.`);
      const result = await this.helper<{ width: number; height: number; changed: number; total: number; sizeChanged: boolean; sizes: [number, number][]; regions: number[][]; image: string }>(session, "diff", [`data:image/png;base64,${readFileSync(baseline.path).toString("base64")}`, `data:image/png;base64,${shot.data.toString("base64")}`, args.threshold ?? 40]);
      const share = result.total ? (result.changed / result.total) * 100 : 0;
      const lines: string[] = [];
      const images: ToolImage[] = [];
      if (!result.changed && !result.sizeChanged) lines.push(`No visible difference from "${name}": every pixel is the same.`);
      else {
        const path = outputPath(caller, "diff", name, "png");
        const data = Buffer.from(result.image, "base64");
        writeFileSync(path, data);
        const after = outputPath(caller, "shot", `${name}-after`, "png");
        writeFileSync(after, shot.data);
        lines.push(`${share < 0.01 ? "<0.01" : share.toFixed(share < 1 ? 2 : 1)}% of the picture differs from "${name}" (${result.changed.toLocaleString("en")} of ${result.total.toLocaleString("en")} pixels).`);
        if (result.sizeChanged) lines.push(`The size changed: ${result.sizes[0]!.join("x")} before, ${result.sizes[1]!.join("x")} now.`);
        if (result.regions.length) lines.push(`Where: ${result.regions.slice(0, 6).map(([x, y, w, h]) => `${w}x${h} at ${x},${y}`).join("; ")}${result.regions.length > 6 ? "; …" : ""}`);
        lines.push(`Differences in red: ${path}`, `Before: ${baseline.path}`, `After: ${after}`);
        const copy = saveCopy(caller, path, args.save_to);
        if (copy) lines.push(`Copy: ${copy}`);
        // The marked picture is what the agent looks at; scaled down like every other.
        images.push({ path, mime: "image/png", caption: `What changed since "${name}"`, data: result.width <= 1300 && data.length < 900_000 ? result.image : undefined });
        if (caller.taskId) {
          const attached = this.hooks.attach?.(caller.taskId, path, `What changed: ${name}`, session.dir);
          if (attached) lines.push(attached);
        }
      }
      if (baseline.page) {
        const structural = diffPages(baseline.page, page, { maxLines: 20 });
        if (structural.replaced) lines.push("The page's content is entirely different from the baseline.");
        else if (!structural.same) lines.push(`On the page:\n${structural.text}`);
        else if (result.changed) lines.push("The page's text and controls are the same; only how it is drawn differs.");
      }
      return { text: lines.join("\n"), images };
    });
  }

  console(caller: Caller, args: { level?: "error" | "warning" | "info" | "all"; contains?: string; last?: number; clear?: boolean; tab?: string }): Promise<ToolResult> {
    return this.run(caller, async (session) => {
      const tab = this.tab(session, args.tab);
      const level = args.level ?? "all";
      const rank = { error: 3, warning: 2, info: 1, log: 1, debug: 0 } as const;
      const least = level === "error" ? 3 : level === "warning" ? 2 : level === "info" ? 1 : 0;
      const q = args.contains?.toLowerCase();
      const matched = tab.console.filter((entry) => rank[entry.level] >= least && (!q || entry.text.toLowerCase().includes(q)));
      const shown = matched.slice(-(Math.min(Math.max(args.last ?? 30, 1), 200)));
      tab.consoleTold = tab.console.length;
      const counts = tab.console.reduce<Record<string, number>>((sum, entry) => ({ ...sum, [entry.level]: (sum[entry.level] ?? 0) + entry.count }), {});
      const head = `Console of ${this.shortUrl(tab.url, tab)}: ${counts.error ?? 0} errors, ${counts.warning ?? 0} warnings, ${(counts.log ?? 0) + (counts.info ?? 0) + (counts.debug ?? 0)} other.`;
      const body = shown.map((entry) => `${entry.level === "warning" ? "warn " : entry.level === "error" ? "ERROR" : entry.level.padEnd(5)} ${short(entry.text, 300)}${entry.count > 1 ? ` (x${entry.count})` : ""}${entry.where ? ` [${entry.where}]` : ""}`);
      if (args.clear) {
        tab.console = [];
        tab.consoleTold = 0;
      }
      return { text: [head, ...(matched.length > shown.length ? [`Showing the last ${shown.length} of ${matched.length} that match.`] : []), ...(body.length ? body : [matched.length || !tab.console.length ? "" : "None match the filter."]), args.clear ? "Cleared." : ""].filter(Boolean).join("\n") };
    });
  }

  network(caller: Caller, args: { failed?: boolean; url?: string; method?: string; type?: string; last?: number; body_of?: number; clear?: boolean; tab?: string }): Promise<ToolResult> {
    return this.run(caller, async (session) => {
      const tab = this.tab(session, args.tab);
      if (args.body_of) {
        const request = tab.requests.find((candidate) => candidate.n === args.body_of);
        if (!request) throw new ToolError(`There is no request number ${args.body_of} any more. The list keeps the last ${MAX_REQUESTS}.`);
        const got = await session.proc.browser.cdp.send<{ body: string; base64Encoded: boolean }>("Network.getResponseBody", { requestId: request.id }, tab.sessionId).catch(() => undefined);
        const head = `${request.method} ${request.url}\n${request.failed ? `failed: ${request.failed}` : `status ${request.status ?? "?"}`}${request.mime ? `, ${request.mime}` : ""}${request.ms !== undefined ? `, ${ago(request.ms)}` : ""}`;
        if (!got) return { text: `${head}\nIts body is no longer kept by the browser (the page has moved on).` };
        const data = got.base64Encoded ? Buffer.from(got.body, "base64") : Buffer.from(got.body, "utf8");
        const path = outputPath(caller, "response", new URL(request.url).pathname.split("/").at(-1) || "body", /json/.test(request.mime ?? "") ? "json" : /html/.test(request.mime ?? "") ? "html" : got.base64Encoded ? "bin" : "txt");
        writeFileSync(path, got.base64Encoded || !session.secrets.length ? data : this.scrub(session, got.body));
        if (got.base64Encoded) return { text: `${head}\nA ${kb(data.length)} binary body, saved to ${path}` };
        return { text: `${head}\n${prettyBody(got.body, request.mime, 4000)}\nAll of it: ${path}` };
      }
      const q = args.url?.toLowerCase();
      const matched = tab.requests.filter((request) => (!args.failed || request.failed || (request.status ?? 0) >= 400) && (!q || request.url.toLowerCase().includes(q)) && (!args.method || request.method === args.method.toUpperCase()) && (!args.type || request.type === args.type.toLowerCase()));
      const shown = matched.slice(-(Math.min(Math.max(args.last ?? 25, 1), 200)));
      for (const request of tab.requests) if (request.done) request.told = true;
      const failures = tab.requests.filter((request) => request.failed || (request.status ?? 0) >= 400).length;
      const bytes = tab.requests.reduce((sum, request) => sum + (request.bytes ?? 0), 0);
      const head = `${tab.requests.length} requests from ${this.shortUrl(tab.url, tab)} (${kb(bytes)}), ${failures} failed, ${tab.requests.filter((request) => !request.done).length} still open.`;
      const body = shown.map((request) => `#${request.n} ${request.failed ? `FAILED (${request.failed})` : request.status ?? "…"} ${request.method} ${this.shortUrl(request.url, tab, 110)} ${request.type}${request.ms !== undefined ? ` ${ago(request.ms)}` : ""}${request.bytes ? ` ${kb(request.bytes)}` : ""}`);
      if (args.clear) {
        tab.requests = [];
        tab.byId.clear();
      }
      return { text: [head, ...(matched.length > shown.length ? [`Showing the last ${shown.length} of ${matched.length} that match.`] : []), ...body, shown.length ? "browser_network with body_of=<number> shows one response." : "", args.clear ? "Cleared." : ""].filter(Boolean).join("\n") };
    });
  }

  evaluate(caller: Caller, args: { code: string; target?: string; max_chars?: number; tab?: string }): Promise<ToolResult> {
    return this.run(caller, async (session) => {
      const tab = this.tab(session, args.tab);
      this.mustBeFree(tab);
      const cdp = session.proc.browser.cdp;
      await this.yieldTab(session, tab);
      const before = await this.collect(session, tab).catch(() => undefined);
      const code = args.code.trim();
      let at: StepTarget | undefined;
      const isFunction = /^(async\s+)?(function\b|\([^)]*\)\s*=>|[\w$]+\s*=>)/.test(code);
      let result: any;
      if (args.target) {
        const { item, page } = await this.locate(session, tab, args.target);
        at = await this.scripts.stable(session, tab, args.target, item, undefined, page);
        if (!item) throw new ToolError("Name the element by a ref, text or selector, not by a point.");
        // The element is found in Switchyard's own world and handed to the page's, where the code runs.
        const handle = await cdp.send<any>("Runtime.evaluate", { expression: `__sy.el(${JSON.stringify(item.ref)})`, contextId: await this.world(session, tab) }, tab.sessionId);
        const node = await cdp.send<any>("DOM.describeNode", { objectId: handle.result.objectId }, tab.sessionId);
        const inPage = await cdp.send<any>("DOM.resolveNode", { backendNodeId: node.node.backendNodeId, ...(tab.mainWorld ? { executionContextId: tab.mainWorld } : {}) }, tab.sessionId);
        result = await cdp.send<any>("Runtime.callFunctionOn", { functionDeclaration: isFunction ? code : `function (element) { return (${code}); }`, objectId: inPage.object.objectId, arguments: [{ objectId: inPage.object.objectId }], returnByValue: true, awaitPromise: true, userGesture: true }, tab.sessionId, 60_000);
      } else {
        const expression = isFunction ? `(${code})()` : /(^|[\s;])return\s/.test(code) || /;\s*\S/.test(code.replace(/;\s*$/, "")) && /\b(const|let|var|await|for|if)\b/.test(code) ? `(async () => { ${code} })()` : code;
        result = await cdp.send<any>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true, replMode: !expression.startsWith("(async") }, tab.sessionId, 60_000);
      }
      if (result.exceptionDetails) {
        const text = String(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "error");
        throw new ToolError(`The code threw: ${text.split("\n").slice(0, 4).join("\n")}`);
      }
      this.remember(session, tab, { do: "eval", code: args.code, at });
      const value = result.result;
      let text = value.type === "undefined" ? "undefined" : value.type === "string" ? value.value : value.value !== undefined ? JSON.stringify(value.value, null, 2) : String(value.description ?? value.type);
      const max = Math.min(Math.max(args.max_chars ?? 4000, 200), 40_000);
      text = this.scrub(session, text);
      let more = "";
      if (text.length > max) {
        const path = outputPath(caller, "eval", "result", value.type === "string" ? "txt" : "json");
        writeFileSync(path, text);
        more = `\n… cut at ${max} of ${text.length} characters. All of it: ${path}`;
        text = text.slice(0, max);
      }
      await this.quiet(session, tab, 1200);
      const after = await this.collect(session, tab).catch(() => undefined);
      const diff = before && after ? diffPages(before, after, { maxLines: 12 }) : undefined;
      const news = this.news(session, tab);
      return { text: [`${text}${more}`, diff && !diff.same && !diff.replaced ? `Changed on the page:\n${diff.text}` : diff?.replaced ? `The page changed completely (now ${after!.url}).` : "", news].filter(Boolean).join("\n") };
    });
  }

  tabs(caller: Caller, args: { action?: "list" | "new" | "select" | "close" | "close_all"; id?: string; url?: string }): Promise<ToolResult> {
    const action = args.action ?? "list";
    if (action === "close_all") {
      const session = this.current(caller.key);
      if (session?.mode === "user") return this.attached.detach(caller, { close_tabs: true });
      if (!session) return Promise.resolve({ text: "You have no browser open." });
      return this.close(caller.key, true).then(() => ({ text: "Closed your browser: its tabs, cookies and storage are gone." }));
    }
    if (action === "list" && !this.sessions.has(caller.key) && !this.attached.session(caller)) return Promise.resolve({ text: "You have no browser open. browser_open starts one." });
    return this.run(caller, async (session) => {
      const cdp = session.proc.browser.cdp;
      if (action === "new") {
        const tab = await this.newTab(session, args.url ? this.address(caller, args.url) : "about:blank");
        session.active = tab;
      } else if (action === "select") {
        session.active = this.tab(session, args.id ?? "");
        await cdp.send("Target.activateTarget", { targetId: session.active.targetId }).catch(() => {});
      } else if (action === "close") {
        const tab = this.tab(session, args.id);
        await cdp.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
        this.targetGone(session.proc, tab.targetId, false);
        session.notes.splice(0);
      }
      const list = session.tabs.map((tab) => `${tab === session.active ? "*" : " "} ${tab.id}  ${short(tab.title || "(no title)", 50)}  ${short(tab.url, 100)}`);
      return { text: [list.length ? `Your tabs${session.mode === "user" ? " in the user's browser" : ""} (* is the one you are in):` : "You have no tabs open.", ...list, this.news(session, session.active)].filter(Boolean).join("\n") };
    });
  }

  emulate(caller: Caller, args: { viewport?: string; scheme?: "light" | "dark" | "none"; reduced_motion?: boolean; media?: "screen" | "print" | "none"; offline?: boolean; network?: string; geolocation?: { latitude: number; longitude: number } | "none"; timezone?: string; locale?: string; user_agent?: string; reset?: boolean; tab?: string }): Promise<ToolResult> {
    return this.run(caller, async (session) => {
      const tab = this.tab(session, args.tab);
      const cdp = session.proc.browser.cdp;
      const done: string[] = [];
      if (args.reset) {
        tab.viewport = { ...VIEWPORTS.desktop!, scale: 1, ...(session.mode === "user" ? { native: true } : {}) };
        tab.media = {};
        await this.applyViewport(session, tab);
        await this.setMedia(session, tab);
        await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, tab.sessionId).catch(() => {});
        await cdp.send("Emulation.clearGeolocationOverride", {}, tab.sessionId).catch(() => {});
        await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "" }, tab.sessionId).catch(() => {});
        await cdp.send("Emulation.setLocaleOverride", {}, tab.sessionId).catch(() => {});
        await cdp.send("Emulation.setUserAgentOverride", { userAgent: "" }, tab.sessionId).catch(() => {});
        done.push("everything back to normal (1280x800, online)");
      }
      if (args.viewport) {
        await this.setViewport(session, tab, args.viewport);
        done.push(`window ${tab.viewport.width}x${tab.viewport.height}${tab.viewport.mobile ? " (touch)" : ""}`);
      }
      if (args.scheme || args.reduced_motion !== undefined || args.media) {
        if (args.scheme) tab.media.scheme = args.scheme === "none" ? undefined : args.scheme;
        if (args.reduced_motion !== undefined) tab.media.motion = args.reduced_motion ? "reduce" : undefined;
        if (args.media) tab.media.media = args.media === "none" ? undefined : args.media;
        await this.setMedia(session, tab);
        done.push([tab.media.scheme ? `${tab.media.scheme} scheme` : "", tab.media.motion ? "reduced motion" : "", tab.media.media ? `${tab.media.media} media` : ""].filter(Boolean).join(", ") || "media back to normal");
      }
      if (args.offline !== undefined || args.network) {
        const preset = args.network && args.network !== "none" ? NETWORKS[args.network.toLowerCase()] : undefined;
        if (args.network && args.network !== "none" && !preset) throw new ToolError(`"${args.network}" is not a network speed. Use ${Object.keys(NETWORKS).join(", ")}, or none.`);
        await cdp.send("Network.emulateNetworkConditions", { offline: args.offline === true, latency: preset?.[0] ?? 0, downloadThroughput: preset?.[1] ?? -1, uploadThroughput: preset?.[2] ?? -1 }, tab.sessionId);
        done.push(args.offline ? "offline" : preset ? `network like ${args.network}` : "network at full speed");
      }
      if (args.geolocation) {
        if (args.geolocation === "none") await cdp.send("Emulation.clearGeolocationOverride", {}, tab.sessionId);
        else {
          await cdp.send("Browser.grantPermissions", { permissions: ["geolocation"], ...(session.contextId ? { browserContextId: session.contextId } : {}) }).catch(() => {});
          await cdp.send("Emulation.setGeolocationOverride", { latitude: args.geolocation.latitude, longitude: args.geolocation.longitude, accuracy: 20 }, tab.sessionId);
        }
        done.push(args.geolocation === "none" ? "no location" : `location ${args.geolocation.latitude}, ${args.geolocation.longitude}`);
      }
      if (args.timezone) {
        await cdp.send("Emulation.setTimezoneOverride", { timezoneId: args.timezone }, tab.sessionId).catch(() => { throw new ToolError(`"${args.timezone}" is not a time zone. They are written like Europe/Sofia or America/New_York.`); });
        done.push(`time zone ${args.timezone}`);
      }
      if (args.locale) {
        await cdp.send("Emulation.setLocaleOverride", { locale: args.locale }, tab.sessionId).catch(() => { throw new ToolError(`"${args.locale}" is not a locale. They are written like en-GB or bg-BG.`); });
        done.push(`locale ${args.locale}`);
      }
      if (args.user_agent) {
        await cdp.send("Emulation.setUserAgentOverride", { userAgent: args.user_agent }, tab.sessionId);
        done.push("user agent set");
      }
      if (!done.length) return { text: `Tab ${tab.id}: window ${tab.viewport.width}x${tab.viewport.height}${tab.viewport.mobile ? " (touch)" : ""}${tab.media.scheme ? `, ${tab.media.scheme} scheme` : ""}${tab.media.media ? `, ${tab.media.media} media` : ""}. Sizes: ${Object.entries(VIEWPORTS).map(([name, size]) => `${name} ${size.width}x${size.height}`).join(", ")}.` };
      await this.quiet(session, tab, 1500);
      session.lastAction = `Emulating ${done.join(", ")}`;
      return { text: `Now: ${done.join("; ")}. It applies to tab ${tab.id} until changed${/time zone|locale|user agent/.test(done.join()) ? "; reload the page for it to take full effect" : ""}.` };
    });
  }

  storage(caller: Caller, args: { kind: "cookies" | "local" | "session"; action?: "get" | "set" | "remove" | "clear"; name?: string; value?: string; domain?: string; url?: string; tab?: string }): Promise<ToolResult> {
    return this.run(caller, async (session) => {
      const cdp = session.proc.browser.cdp;
      const action = args.action ?? "get";
      const context = session.contextId ? { browserContextId: session.contextId } : {};
      if (args.kind === "cookies" && session.mode === "user") throw new ToolError("The cookies of the user's own browser are their sign-ins; they cannot be read or changed. You are signed in to a site there when the user is.");
      if (args.kind === "cookies") {
        const here = session.active && /^https?:/.test(session.active.url) ? new URL(session.active.url) : undefined;
        if (action === "get") {
          const { cookies } = await cdp.send<{ cookies: any[] }>("Storage.getCookies", context);
          const mine = cookies.filter((cookie) => (!args.name || cookie.name === args.name) && (!args.domain ? !here || args.name || here.hostname.endsWith(String(cookie.domain).replace(/^\./, "")) : String(cookie.domain).includes(args.domain)));
          if (!mine.length) return { text: `No cookies${args.name ? ` named "${args.name}"` : here ? ` for ${here.hostname}` : ""}. (${cookies.length} in this browser in all.)` };
          return { text: [`${mine.length} cookie${mine.length === 1 ? "" : "s"}:`, ...mine.slice(0, 60).map((cookie) => `${cookie.name} = ${args.name ? cookie.value : short(String(cookie.value), 60)}  (${cookie.domain}${cookie.path !== "/" ? cookie.path : ""}${cookie.httpOnly ? ", httpOnly" : ""}${cookie.secure ? ", secure" : ""}${cookie.session ? ", session" : `, until ${new Date(cookie.expires * 1000).toISOString().slice(0, 10)}`})`)].join("\n") };
        }
        if (action === "set") {
          if (!args.name) throw new ToolError("Give the cookie's name.");
          const url = args.url ?? here?.origin;
          if (!url && !args.domain) throw new ToolError("Open the site first, or say which site the cookie is for (url).");
          await cdp.send("Storage.setCookies", { cookies: [{ name: args.name, value: args.value ?? "", ...(args.domain ? { domain: args.domain, path: "/" } : { url }) }], ...context });
          return { text: `Set the cookie ${args.name}. Reload the page for the site to see it.` };
        }
        if (action === "remove" && args.name) {
          const { cookies } = await cdp.send<{ cookies: any[] }>("Storage.getCookies", context);
          const keep = cookies.filter((cookie) => cookie.name !== args.name);
          await cdp.send("Storage.clearCookies", context);
          if (keep.length) await cdp.send("Storage.setCookies", { cookies: keep, ...context });
          return { text: cookies.length === keep.length ? `There was no cookie named "${args.name}".` : `Removed the cookie ${args.name}.` };
        }
        await cdp.send("Storage.clearCookies", context);
        return { text: "Removed every cookie in your browser." };
      }
      const tab = this.tab(session, args.tab);
      this.mustBeFree(tab);
      const store = args.kind === "local" ? "localStorage" : "sessionStorage";
      const run = async (expression: string) => {
        const result = await cdp.send<any>("Runtime.evaluate", { expression, returnByValue: true }, tab.sessionId);
        if (result.exceptionDetails) throw new ToolError(`The page's ${store} cannot be reached here (${String(result.exceptionDetails.exception?.description ?? "").split("\n")[0]}). Open a page of the site first.`);
        return result.result.value;
      };
      if (action === "get") {
        if (args.name) {
          const value = await run(`${store}.getItem(${JSON.stringify(args.name)})`);
          return { text: value === null ? `${store} has no "${args.name}".` : short(String(value), 8000) };
        }
        const all = (await run(`Object.fromEntries(Object.keys(${store}).map((key) => [key, ${store}.getItem(key)]))`)) as Record<string, string>;
        const keys = Object.keys(all);
        return { text: keys.length ? [`${store} of ${new URL(tab.url).origin} (${keys.length}):`, ...keys.slice(0, 80).map((key) => `${key} = ${short(all[key] ?? "", 120)}`)].join("\n") : `${store} is empty.` };
      }
      if (action === "set") {
        if (!args.name) throw new ToolError("Give the key (name).");
        await run(`${store}.setItem(${JSON.stringify(args.name)}, ${JSON.stringify(args.value ?? "")})`);
        return { text: `Set ${store} "${args.name}".` };
      }
      await run(action === "remove" && args.name ? `${store}.removeItem(${JSON.stringify(args.name)})` : `${store}.clear()`);
      return { text: action === "remove" && args.name ? `Removed ${store} "${args.name}".` : `Emptied ${store}.` };
    });
  }

  dialog(caller: Caller, args: { action?: "accept" | "dismiss"; text?: string; policy?: "accept" | "dismiss" | "hold"; tab?: string }): Promise<ToolResult> {
    return this.run(caller, async (session) => {
      const out: string[] = [];
      if (args.policy) {
        session.dialogs = args.policy;
        session.promptText = args.policy === "accept" ? args.text : undefined;
        out.push(args.policy === "hold" ? "From now on a dialog stays open until you answer it with browser_dialog." : `From now on dialogs are ${args.policy === "accept" ? "accepted" : "dismissed"} by themselves, and you are told about each.`);
      }
      if (args.action) {
        const tab = args.tab ? this.tab(session, args.tab) : session.tabs.find((candidate) => candidate.dialog) ?? this.tab(session);
        if (!tab.dialog) throw new ToolError("No dialog is open. Dialogs are answered by themselves unless you set the policy to hold.");
        const before = tab.last;
        const was = tab.dialog;
        await session.proc.browser.cdp.send("Page.handleJavaScriptDialog", { accept: args.action === "accept", promptText: args.text ?? was.defaultPrompt }, tab.sessionId);
        tab.dialog = undefined;
        const result = await this.outcome(session, tab, `${args.action === "accept" ? "Accepted" : "Dismissed"} the ${was.type} "${oneLine(was.message, 120)}".`, before);
        out.push(result.text);
      }
      if (!out.length) out.push(`Dialogs are ${session.dialogs === "hold" ? "held open for you to answer" : session.dialogs === "accept" ? "accepted by themselves" : "dismissed by themselves"}.${session.tabs.some((tab) => tab.dialog) ? " One is open now." : ""}`);
      return { text: out.join("\n") };
    });
  }

  a11y(caller: Caller, args: { scope?: string; level?: "A" | "AA" | "AAA"; rules?: string[]; max?: number; tab?: string }): Promise<ToolResult> {
    return this.run(caller, async (session) => {
      const tab = this.tab(session, args.tab);
      this.mustBeFree(tab);
      const cdp = session.proc.browser.cdp;
      const contextId = await this.world(session, tab);
      const loaded = await cdp.send<any>("Runtime.evaluate", { expression: "typeof axe", contextId, returnByValue: true }, tab.sessionId);
      if (loaded.result?.value !== "object") await cdp.send("Runtime.evaluate", { expression: `${AXE}\n;void 0`, contextId }, tab.sessionId, 30_000);
      const tags = args.level === "A" ? ["wcag2a", "wcag21a"] : args.level === "AAA" ? ["wcag2a", "wcag2aa", "wcag2aaa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"] : ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"];
      const runOnly = args.rules?.length ? { type: "rule", values: args.rules } : { type: "tag", values: tags };
      const expression = `axe.run(${args.scope ? `document.querySelector(${JSON.stringify(args.scope)}) || document` : "document"}, ${JSON.stringify({ runOnly, resultTypes: ["violations"] })}).then((r) => ({ passes: r.passes.length, incomplete: r.incomplete.length, violations: r.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, url: v.helpUrl, count: v.nodes.length, nodes: v.nodes.slice(0, 3).map((n) => ({ target: n.target.join(" "), html: n.html.slice(0, 140), fix: (n.failureSummary || "").split("\\n").slice(1, 3).map((s) => s.trim()).join("; ") })) })) }))`;
      const result = await cdp.send<any>("Runtime.evaluate", { expression, contextId, awaitPromise: true, returnByValue: true }, tab.sessionId, 90_000);
      if (result.exceptionDetails) throw new ToolError(`The accessibility check could not run: ${String(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text).split("\n")[0]}`);
      const report = result.result.value as { passes: number; incomplete: number; violations: { id: string; impact: string; help: string; url: string; count: number; nodes: { target: string; html: string; fix: string }[] }[] };
      const order = ["critical", "serious", "moderate", "minor"];
      const violations = report.violations.sort((a, b) => order.indexOf(a.impact) - order.indexOf(b.impact));
      const elements = violations.reduce((sum, violation) => sum + violation.count, 0);
      const head = `Accessibility (axe-core, WCAG ${args.level ?? "AA"}) of ${this.shortUrl(tab.url, tab)}: ${violations.length ? `${violations.length} problem${violations.length === 1 ? "" : "s"} on ${elements} element${elements === 1 ? "" : "s"}` : "no problems found"}; ${report.passes} checks passed${report.incomplete ? `, ${report.incomplete} need a person to judge` : ""}.`;
      const body = violations.slice(0, Math.min(args.max ?? 12, 40)).flatMap((violation) => [
        `${violation.impact ?? "minor"}: ${violation.help} [${violation.id}] on ${violation.count} element${violation.count === 1 ? "" : "s"}`,
        ...violation.nodes.map((node) => `    ${short(node.target, 90)}${node.fix ? ` - ${short(node.fix, 160)}` : ""}`),
        ...(violation.count > violation.nodes.length ? [`    … and ${violation.count - violation.nodes.length} more`] : []),
      ]);
      const path = outputPath(caller, "a11y", new URL(tab.url).pathname.split("/").at(-1) || "page", "json");
      writeFileSync(path, this.scrub(session, JSON.stringify(report, null, 2)));
      session.lastAction = "Checked accessibility";
      return { text: [head, ...body, ...(violations.length > (args.max ?? 12) ? [`… ${violations.length - (args.max ?? 12)} more kinds of problem.`] : []), violations.length ? `Each element can be looked at with browser_find css=<selector>. All of it: ${path}` : ""].filter(Boolean).join("\n") };
    });
  }

  record(caller: Caller, args: { action: "start" | "stop"; name?: string; tab?: string }): Promise<ToolResult> {
    return this.run(caller, async (session) => {
      const tab = this.tab(session, args.tab);
      const cdp = session.proc.browser.cdp;
      if (args.action === "start") {
        if (tab.recording) return { text: "Already recording this tab. Stop it with action \"stop\"." };
        const name = slug(args.name ?? "flow", 30);
        const dir = join(session.dir, `rec-${Date.now().toString(36)}-${name}`);
        mkdirSync(dir, { recursive: true });
        tab.recording = { dir, startedAt: Date.now(), frames: [], steps: [], dropped: 0, name };
        await this.cast(session, tab, { maxSide: 900, every: 2 });
        return { text: `Recording tab ${tab.id}. Do the flow, then call browser_record with action "stop" for a picture of its steps.` };
      }
      const recording = tab.recording;
      if (!recording) throw new ToolError("Nothing is being recorded. Start with action \"start\".");
      tab.recording = undefined;
      await this.uncast(session, tab);
      if (!recording.frames.length) {
        const shot = await this.grab(session, tab, { format: "jpeg", maxSide: 900 });
        const file = join(recording.dir, "frame-0001.jpg");
        writeFileSync(file, shot.data);
        recording.frames.push({ file, at: Date.now() });
      }
      // One frame for each step (what the page looked like once the step had settled), then spread evenly up to twelve.
      const wanted = new Set<number>();
      for (const [index, step] of recording.steps.entries()) {
        const until = recording.steps[index + 1]?.at ?? Infinity;
        const last = recording.frames.findLastIndex((frame) => frame.at < until);
        if (last >= 0 && recording.frames[last]!.at >= step.at - 400) wanted.add(last);
      }
      wanted.add(0);
      wanted.add(recording.frames.length - 1);
      for (let i = 0; wanted.size < Math.min(12, recording.frames.length) && i < 12; i++) wanted.add(Math.round((i * (recording.frames.length - 1)) / 11));
      const picked = [...wanted].sort((a, b) => a - b).slice(0, 12);
      const stepAt = (at: number) => recording.steps.findLast((step) => step.at <= at + 400)?.text ?? "";
      const frames = picked.map((index) => {
        const frame = recording.frames[index]!;
        return { src: `data:image/jpeg;base64,${readFileSync(frame.file).toString("base64")}`, time: `${((frame.at - recording.startedAt) / 1000).toFixed(1)}s`, note: stepAt(frame.at) };
      });
      const strip = await this.helper<{ image: string; width: number; height: number }>(session, "strip", [frames, 4]);
      const path = outputPath(caller, "recording", recording.name, "jpg");
      writeFileSync(path, Buffer.from(strip.image, "base64"));
      // The whole recording as one page that plays it, for a person to open.
      const player = join(recording.dir, "recording.html");
      const all = recording.frames.map((frame) => ({ t: frame.at - recording.startedAt, src: `data:image/jpeg;base64,${readFileSync(frame.file).toString("base64")}`, note: stepAt(frame.at) }));
      writeFileSync(player, `<!doctype html><meta charset="utf-8"><title>Recording: ${recording.name}</title><style>body{margin:0;background:#18181b;color:#fff;font:13px/20px Segoe UI,system-ui,sans-serif;display:grid;place-items:center;min-height:100vh}main{padding:16px;max-width:960px}img{max-width:100%;border-radius:8px;display:block}input{width:100%}p{color:#b4b4be;min-height:20px;margin:8px 0}</style><main><img id="f"><p id="n"></p><input id="s" type="range" min="0" value="0"><p><button id="p">Play</button> <span id="t"></span></p></main><script>const F=${JSON.stringify(all)};const f=document.getElementById("f"),s=document.getElementById("s"),n=document.getElementById("n"),t=document.getElementById("t");s.max=F.length-1;let timer;const show=(i)=>{f.src=F[i].src;n.textContent=F[i].note;t.textContent=(F[i].t/1000).toFixed(1)+"s, frame "+(i+1)+" of "+F.length;s.value=i};s.oninput=()=>show(+s.value);document.getElementById("p").onclick=()=>{clearInterval(timer);let i=0;timer=setInterval(()=>{show(i);if(++i>=F.length)clearInterval(timer)},250)};show(0)</script>`);
      const seconds = ((recording.frames.at(-1)!.at - recording.startedAt) / 1000).toFixed(1);
      const lines = [`Recorded ${seconds}s in ${recording.frames.length} frames${recording.dropped ? ` (${recording.dropped} more were not kept)` : ""}, ${recording.steps.length} steps.`, `Steps as one picture: ${path}`, `Play it: ${player}`];
      if (recording.steps.length) lines.push(...recording.steps.slice(0, 20).map((step, index) => `${index + 1}. ${((step.at - recording.startedAt) / 1000).toFixed(1)}s ${short(step.text, 120)}`));
      if (caller.taskId) {
        const attached = this.hooks.attach?.(caller.taskId, path, `Recording: ${recording.name}`, session.dir);
        if (attached) lines.push(attached);
      }
      for (const frame of recording.frames) rmSync(frame.file, { force: true });
      return { text: lines.join("\n"), images: [{ path, mime: "image/jpeg", data: strip.image.length < 1_200_000 ? strip.image : undefined, caption: `Recording: ${recording.name}` }] };
    });
  }

  /** Opens a page and says how it is doing, in one call: a picture, the errors, the failed requests, and optionally more. */
  check(caller: Caller, args: { url?: string; viewports?: string[]; full_page?: boolean; a11y?: boolean; snapshot?: boolean; timeout_seconds?: number; save_to?: string; caption?: string }): Promise<ToolResult> {
    const steps = async (): Promise<ToolResult> => {
      const parts: string[] = [];
      const images: ToolImage[] = [];
      const started = Date.now();
      if (args.url) {
        // Only what this page says and asks for counts, not what the one before it did.
        const earlier = this.current(caller.key)?.active;
        if (earlier) {
          earlier.console = [];
          earlier.consoleTold = 0;
          earlier.requests = [];
          earlier.byId.clear();
        }
        await this.open(caller, { url: args.url, wait: "idle", timeout_seconds: args.timeout_seconds ?? 30, snapshot: false });
      }
      const session = await this.session(caller);
      const tab = this.tab(session);
      const loadMs = Date.now() - started;
      const page = await this.run(caller, (s) => this.collect(s, tab));
      const done = tab.requests.filter((request) => request.done);
      const failed = done.filter((request) => (request.failed || (request.status ?? 0) >= 400) && !/favicon\.ico$/.test(request.url));
      const errors = tab.console.filter((entry) => entry.level === "error");
      const warnings = tab.console.filter((entry) => entry.level === "warning");
      const ok = !failed.length && !errors.length;
      parts.push(`${ok ? "OK" : "PROBLEMS"}: "${short(page.title, 80)}" ${page.url}${args.url ? ` loaded in ${ago(loadMs)}` : ""}, ${tab.requests.length} requests (${kb(done.reduce((sum, request) => sum + (request.bytes ?? 0), 0))}), ${errors.reduce((sum, entry) => sum + entry.count, 0)} console errors, ${warnings.length} warnings, ${failed.length} failed requests.`);
      for (const entry of errors.slice(0, 8)) parts.push(`  ERROR ${short(entry.text, 240)}${entry.count > 1 ? ` (x${entry.count})` : ""}${entry.where ? ` [${entry.where}]` : ""}`);
      if (errors.length > 8) parts.push(`  … ${errors.length - 8} more; browser_console shows them.`);
      for (const request of failed.slice(0, 8)) parts.push(`  FAILED ${request.method} ${this.shortUrl(request.url, tab, 120)} ${request.failed ?? request.status}`);
      if (failed.length > 8) parts.push(`  … ${failed.length - 8} more; browser_network with failed=true shows them.`);
      tab.consoleTold = tab.console.length;
      for (const request of tab.requests) if (request.done) request.told = true;
      const shots = await this.screenshot(caller, { viewports: args.viewports, full_page: args.full_page, caption: args.caption, save_to: args.save_to });
      parts.push(shots.text);
      images.push(...(shots.images ?? []));
      if (args.a11y) parts.push((await this.a11y(caller, { max: 6 })).text);
      if (args.snapshot !== false) parts.push(formatSnapshot(page, { maxChars: 2500 }).text);
      return { text: parts.join("\n"), images };
    };
    return steps();
  }

  // ---- for the app: looking on, and stopping ----

  views(): BrowserView[] {
    return [...this.sessions.values()].map((session) => ({
      key: session.key, where: session.mode, label: session.caller.label, taskId: session.caller.taskId, client: session.caller.client, profile: session.profile, lastAt: session.lastAt, startedAt: session.startedAt,
      lastAction: session.lastAction, recording: session.tabs.some((tab) => Boolean(tab.recording)),
      tabs: session.tabs.map((tab) => ({ id: tab.id, url: this.scrub(session, tab.url), title: this.scrub(session, tab.title), active: tab === session.active })),
    }));
  }

  /** The rest the app shows: the user's browsers that are connected, who works in them, tabs waiting for the user, downloads. */
  extras(): { connected: ReturnType<Attachments["connected"]>; attached: ReturnType<Attachments["view"]>; handoffs: ReturnType<Handoffs["open"]>; downloads: ReturnType<Downloads["running"]> } {
    return { connected: this.attached.connected(), attached: this.attached.view(), handoffs: this.handoffs.open(), downloads: this.downloads.running() };
  }

  /**
   * What a caller's tab shows right now, small, for someone looking on. Never touches the page.
   * `page` is the part of the page the picture shows, in the page's own pixels, which is what the
   * user's clicks are measured in (Live.input); `user` says that the user has the tab.
   */
  async frame(key: string, tabId?: string): Promise<{ data: string; mime: string; url: string; title: string; width: number; height: number; page: { width: number; height: number }; user: boolean } | undefined> {
    const session = this.sessions.get(key);
    const tab = session && (tabId ? session.tabs.find((candidate) => candidate.id === tabId) : session.active);
    if (!session || !tab || tab.crashed) return undefined;
    try {
      const shot = await this.grab(session, tab, { format: "jpeg", quality: 55, maxSide: 900, maxHeight: FRAME_HEIGHT });
      const page = { width: tab.viewport.width, height: Math.min(tab.viewport.height, FRAME_HEIGHT) };
      return { data: shot.data.toString("base64"), mime: "image/jpeg", url: tab.url, title: tab.title, width: shot.width, height: shot.height, page, user: this.userActive(tab) };
    } catch {
      return undefined;
    }
  }

  /** Closes a caller's browser: its tabs, and with them its cookies and storage. */
  async close(key: string, forget = false): Promise<boolean> {
    const session = this.sessions.get(key);
    if (!session) return false;
    if (session.mode === "user") {
      await this.attached.leave(session, { closeTabs: false, unasked: true });
      return true;
    }
    this.handoffs.drop(key);
    this.downloads.end(session);
    this.sessions.delete(key);
    clearTimeout(session.saveTimer);
    clearTimeout(session.closeTimer);
    session.proc.sessions.delete(session);
    const cdp = session.proc.browser.cdp;
    for (const tab of [...session.tabs, ...(session.helper ? [session.helper] : [])]) {
      if (tab.casting) await cdp.send("Page.stopScreencast", {}, tab.sessionId).catch(() => {});
      await cdp.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
      session.proc.byCdpSession.delete(tab.sessionId);
    }
    if (session.contextId) await cdp.send("Target.disposeBrowserContext", { browserContextId: session.contextId }).catch(() => {});
    if (forget) rmSync(this.statePath(session.caller), { force: true });
    // A browser nobody uses is not kept running.
    if (!session.proc.sessions.size) {
      const proc = session.proc;
      setTimeout(() => {
        if (proc.sessions.size || this.procs.get(proc.key) !== proc) return;
        this.procs.delete(proc.key);
        proc.browser.cdp.onClose = () => {};
        proc.browser.cdp.close();
        proc.browser.kill();
        if (proc.key === "shared") removeLater(proc.browser.dir, () => !this.procs.has("shared") && !this.starting.has("shared"));
      }, 20_000);
    }
    return true;
  }

  /** A task ended: its browser is closed a little later, unless the task goes on (a follow-up) before that. */
  closeSoon(key: string, afterMs = 120_000): void {
    // The user's browser is given back at once, its tabs left as they are; nothing waits for the user any more.
    void this.attached.end(key);
    this.handoffs.drop(key);
    const session = this.sessions.get(key);
    if (!session || session.closeTimer) return;
    session.closeTimer = setTimeout(() => void this.close(key, true), afterMs);
  }

  private closeIdle(): void {
    for (const session of this.sessions.values()) if (Date.now() - session.lastAt > IDLE_MS) void this.close(session.key);
  }

  /** How many sessions, tabs and kept requests there are, for the hourly memory line. */
  counts(): Record<string, number> {
    let tabs = 0;
    let requests = 0;
    for (const session of this.sessions.values()) {
      tabs += session.tabs.length;
      for (const tab of session.tabs) requests += tab.requests.length;
    }
    return { browserSessions: this.sessions.size, browserTabs: tabs, browserRequests: requests };
  }

  has(key: string): boolean {
    return this.sessions.has(key);
  }

  /** Ends every browser. Called when the daemon stops. */
  shutdown(): void {
    clearInterval(this.sweep);
    this.handoffs.shutdown();
    this.user.shutdown();
    for (const session of this.sessions.values()) {
      clearTimeout(session.saveTimer);
      clearTimeout(session.closeTimer);
    }
    this.sessions.clear();
    for (const proc of this.procs.values()) {
      proc.browser.cdp.onClose = () => {};
      proc.browser.cdp.close();
      proc.browser.kill();
      if (proc.key === "shared") {
        try {
          rmSync(proc.browser.dir, { recursive: true, force: true });
        } catch {
          // removed by the next start
        }
      }
    }
    this.procs.clear();
  }
}

/** Waits, and stops waiting when the call is given up. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return Bun.sleep(ms);
  if (signal.aborted) return Promise.reject(new ToolError("Stopped: the call was cancelled."));
  return new Promise((done, fail) => {
    const quit = () => {
      clearTimeout(timer);
      fail(new ToolError("Stopped: the call was cancelled."));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", quit);
      done();
    }, ms);
    signal.addEventListener("abort", quit, { once: true });
  });
}

/** A response body made readable: JSON indented, anything else as it is, cut to `max`. */
export function prettyBody(body: string, mime: string | undefined, max: number): string {
  let text = body;
  if (/json/i.test(mime ?? "") || /^\s*[[{]/.test(body)) {
    try {
      text = JSON.stringify(JSON.parse(body), null, 2);
    } catch {
      // not JSON after all
    }
  }
  return text.length > max ? `${text.slice(0, max)}\n… cut at ${max} of ${text.length} characters.` : text;
}

/** How large the folders of the browser are, for the health page. */
export function browserDiskUse(): number {
  let total = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 6) return;
    try {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        const stat = statSync(path);
        if (stat.isDirectory()) walk(path, depth + 1);
        else total += stat.size;
      }
    } catch {
      // gone, or in use
    }
  };
  walk(BROWSER_DIR, 0);
  return total;
}

export { safeKey };
