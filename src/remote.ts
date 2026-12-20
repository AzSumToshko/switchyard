// The phone link: a small page served only on the Tailscale address, plus optional push notifications.
// A paired phone runs the agents from wherever the user is: it starts tasks (in projects the
// computer knows, or below folders the user opened to it in Settings), steers them (pause, resume,
// interrupt with a message, stop, stop at once, approve or deny what they ask), reviews what they
// did (answers, diffs, pictures, the screen when allowed), and applies, discards or commits it.
// It cannot change Switchyard's settings or reach folders outside those it was given.
//
// A phone is paired once with a short code shown in the desktop app (valid for ten minutes, usable
// once). After that it is recognised by a cookie the page's scripts cannot read. Each phone is a
// device of its own: the computer lists them, can forget any one of them, and forgets one by itself
// once it has not been used for `remote.device_days` days. The pairing code travels after the # of
// a link, which browsers never send anywhere; nothing secret is ever part of a path or a query.
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import { HOME, type Config } from "./config";
import type { Hub } from "./hub";
import type { Alert, Collision } from "./alerts";
import type { Digest } from "./digest";
import type { LiveAgent } from "./live";
import MOBILE from "../app/mobile/mobile.html.txt";
import SHELL from "../mobile/version.json";
import { projectName, projectRoot } from "./roots";
import { SHOTS_DIR, captureScreen, inside, shotPath } from "./shots";
import { compiled } from "./self";
import { readJson, writeJson } from "./store";
import type { Plan, StepDraft } from "./plans";
import type { Schedule } from "./schedules";
import type { Task } from "./types";
import type { UsageSnapshot } from "./usage";

const SESSIONS_PATH = join(HOME, "remote.json");
const CODE_TTL_MS = 10 * 60_000;
const CODE_ATTEMPTS = 5;
const MAX_PHONES = 8;
const COOKIE = "switchyard_session";
/** No look-alike characters: the code is read off one screen and typed on another. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const inCgnat = (address: string) => {
  const [a, b] = address.split(".").map(Number);
  return a === 100 && b! >= 64 && b! <= 127;
};

/** Tailscale's command line, where an installation puts it. */
function tailscaleCli(): string | undefined {
  const installed = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean).map((root) => join(root!, "Tailscale", "tailscale.exe"));
  return installed.find((path) => existsSync(path)) ?? Bun.which("tailscale") ?? undefined;
}

/**
 * This machine's address on the tailnet, and only if it really is Tailscale's. Carrier-grade NAT,
 * phone hotspots and other VPNs hand out addresses in the same range (100.64.0.0/10), and serving
 * the page on one of those would put it on someone else's network. An address counts when it sits
 * on the network adapter Tailscale installs, or when Tailscale's own command line names it.
 * `reason` says why there is none.
 */
export function findTailscale(interfaces = networkInterfaces(), cli: () => string[] = cliAddresses): { address?: string; reason?: string } {
  const candidates = Object.entries(interfaces).flatMap(([name, list]) => (list ?? []).filter((net) => net.family === "IPv4" && inCgnat(net.address)).map((net) => ({ name, address: net.address })));
  if (!candidates.length) return { reason: "Tailscale is not connected on this computer, so there is no private address to serve the page on." };
  const named = candidates.find((candidate) => /tailscale/i.test(candidate.name));
  if (named) return { address: named.address };
  const own = cli();
  const confirmed = candidates.find((candidate) => own.includes(candidate.address));
  if (confirmed) return { address: confirmed.address };
  return { reason: `This computer has an address in Tailscale's range (${candidates[0]!.address}, on "${candidates[0]!.name}"), but it does not belong to Tailscale, so the phone page is not served on it. Connect Tailscale.` };
}

function cliAddresses(): string[] {
  const cli = tailscaleCli();
  if (!cli) return [];
  try {
    const out = Bun.spawnSync([cli, "ip", "-4"], { stdout: "pipe", stderr: "ignore", windowsHide: true, timeout: 5000 });
    return out.stdout.toString().split(/\s+/).filter((part) => /^\d+\.\d+\.\d+\.\d+$/.test(part));
  } catch {
    return [];
  }
}

let tailnet = { at: 0, found: {} as { address?: string; reason?: string } };
/** This machine's Tailscale address, looked up at most every fifteen seconds. */
export function tailscaleAddress(): string | undefined {
  return tailscaleState().address;
}
export function tailscaleState(): { address?: string; reason?: string } {
  if (Date.now() - tailnet.at > 15_000) tailnet = { at: Date.now(), found: process.env.SWITCHYARD_TAILNET_ADDRESS ? { address: process.env.SWITCHYARD_TAILNET_ADDRESS } : findTailscale() };
  return tailnet.found;
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const sameText = (a: string, b: string) => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

const STYLE = `<style>
:root{--bg:#fff;--card:#f6f6f7;--line:#dedee3;--text:#18181b;--muted:#5d5d67;--ok:#177a41;--bad:#c9323e;--warn:#9a6400;--ink:#18181b;--on:#fff}
@media(prefers-color-scheme:dark){:root{--bg:#111113;--card:#1c1c20;--line:#303037;--text:#ececef;--muted:#a3a3ad;--ok:#4cb873;--bad:#ea6b74;--warn:#dcab4c;--ink:#ececef;--on:#141416}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;padding:16px 14px 40px;max-width:560px;margin-inline:auto}
h1{font-size:18px;margin:4px 0 2px}p.sub{color:var(--muted);margin:0 0 16px;font-size:13px}h2{font-size:13px;color:var(--muted);font-weight:500;margin:20px 2px 8px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin-bottom:10px}.t{font-weight:600;word-break:break-word}.m{color:var(--muted);font-size:13px;margin-top:2px}
.ask{margin-top:10px;padding-top:10px;border-top:1px solid var(--line)}.ask b{color:var(--warn)}.row{display:flex;gap:8px;margin-top:10px}
button{flex:1;font:inherit;font-weight:600;height:44px;border-radius:10px;border:1px solid var(--line);background:var(--bg);color:var(--text)}button.go{background:var(--ink);color:var(--on);border-color:var(--ink)}button.no{color:var(--bad)}
.s{font-size:12px;font-weight:600}.done{color:var(--ok)}.failed{color:var(--bad)}.needs_approval{color:var(--warn)}.empty{color:var(--muted);text-align:center;padding:30px 0}
input{flex:1;min-width:0;font:inherit;font-weight:600;height:44px;border-radius:10px;border:1px solid var(--line);background:var(--bg);color:var(--text);padding:0 12px;letter-spacing:.08em;text-transform:uppercase}
</style>`;
const HEAD = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Switchyard</title>${STYLE}</head>`;

const PAIR_PAGE = `${HEAD}<body><h1>Switchyard</h1><p class="sub">Pair this phone with your computer.</p>
<div class="card"><div class="t">Pairing code</div><div class="m">On your computer, open Switchyard, go to Settings, Phone, and choose Pair a phone. Type the code shown there.</div>
<div class="row"><input id="code" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX" aria-label="Pairing code"></div>
<div class="row"><button class="go" id="go">Pair</button></div><div class="m failed" id="err"></div></div>
<p class="sub" style="text-align:center;margin-top:20px"><a href="/app.apk" style="color:inherit">Get the Android app</a> &nbsp;·&nbsp; <a id="inapp" href="#" style="color:inherit">Open in the app</a></p>
<script>
const input=document.getElementById("code"),err=document.getElementById("err");
async function pair(){err.textContent="";const r=await fetch("/api/pair",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({code:input.value})}).catch(()=>null);
if(r&&r.ok){location.replace("/");return}err.textContent=r?(await r.json().catch(()=>({}))).error||"That did not work.":"Not reachable."}
document.getElementById("go").onclick=pair;input.addEventListener("keydown",e=>{if(e.key==="Enter")pair()});
// Hands this computer's address, and the code if the link carried one, to the installed app, so neither has to be typed there.
const inapp=document.getElementById("inapp");if(window.SwitchyardApp)inapp.previousSibling.remove(),inapp.remove();else inapp.href="switchyard://connect?server="+encodeURIComponent(location.origin)+location.hash;
// A pairing link carries the code after the #. It may arrive while this page is already open (the app is handed the link), so both cases are handled.
function fromLink(){if(location.hash.length>1){input.value=decodeURIComponent(location.hash.slice(1));history.replaceState(null,"","/pair");pair();return true}return false}
addEventListener("hashchange",fromLink);if(!fromLink())input.focus();
</script></body></html>`;

/** Where an Android app built from source is kept for the phone to download. */
export const APK_PATH = join(HOME, "mobile", "Switchyard.apk");
/**
 * The Android app this computer can give a phone. An installed Switchyard carries it beside the
 * daemon; run from source, it is the one tools/build-mobile.ps1 left in the home folder. Either
 * way it was built from this source, so its version is the one noted in mobile/version.json.
 */
export function androidApp(beside = compiled ? dirname(process.execPath) : "", built = APK_PATH): { path: string; version: string; code: number } | undefined {
  // An installer built where there is no Android SDK carries an empty file in the app's place.
  const present = (path: string) => { try { return statSync(path).size > 0; } catch { return false; } };
  const path = [beside && join(beside, "Switchyard.apk"), built].find((candidate) => candidate && present(candidate));
  return path ? { path, version: SHELL.version, code: SHELL.code } : undefined;
}
/** The first version of the Android app that opens switchyard:// links. */
const APP_LINKS_SINCE = 1400;
const FINISHED = new Set(["done", "failed", "cancelled", "interrupted"]);
const short = (text: unknown, max: number) => String(text ?? "").slice(0, max);
const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;
// Windows can spell one folder two ways (RUNNER~1 and runneradmin); the folder's real name settles it.
const realName = (path: string) => {
  try {
    return path ? realpathSync.native(path) : path;
  } catch {
    return path;
  }
};
const pathKey = (path: string) => realName(path).replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
class Conflict extends Error {}

/** What the phone is shown besides the tasks. Supplied by the daemon. */
export interface RemoteSources {
  live: () => LiveAgent[];
  usage: () => UsageSnapshot[];
  alerts: () => Alert[];
  digest: (date?: string) => Promise<Digest>;
  /** Continues a session started elsewhere that a usage limit stopped, as a Switchyard task. */
  resumeOutside?: (liveId: string) => Task;
  /** Continues a session started elsewhere (in Zed or a terminal) with a message, as a Switchyard task. */
  continueOutside?: (liveId: string, message: string) => Task;
  /** The project's name as the user knows it. */
  label?: (root: string, folder?: string) => string;
  plans?: () => Plan[];
  planAction?: (id: string, action: "apply" | "discard" | "stop") => Promise<unknown>;
  schedules?: () => Schedule[];
  runSchedule?: (id: string) => Task;
  setSchedule?: (id: string, enabled: boolean) => void;
  /** Asks an agent to break a goal into steps. Takes as long as the agent needs to read the project. */
  draftPlan?: (goal: string, cwd: string) => Promise<StepDraft[]>;
  startPlan?: (input: { goal: string; cwd: string; steps: StepDraft[] }) => Promise<Plan>;
  addSchedule?: (schedule: Record<string, unknown>) => Schedule;
  removeSchedule?: (id: string) => void;
  collisions?: () => Collision[];
  /** Agents the user asked to be told about. */
  watches?: () => string[];
  setWatch?: (id: string, on: boolean) => void;
  /** Past conversations with agents that match the words given. */
  sessions?: (query: string) => { id: string; provider: string; title: string; project: string; turns: number; lastAt: number; match?: string }[];
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** When a schedule runs, in words. */
const rhythm = (s: Schedule) => (s.every === "hours" ? `Every ${s.hours === 1 ? "hour" : `${s.hours} hours`}`
  : `${s.every === "day" ? "Every day" : s.every === "weekdays" ? "Monday to Friday" : `Every ${DAYS[s.weekday]}`} at ${s.time}`);
const DAY_MS = 86_400_000;
/** A file as the last two parts of its path: enough to recognise it, without the folders above. */
const fileName = (path: string) => path.split(/[\\/]/).filter(Boolean).slice(-2).join("/");

/** The repository a task belongs to. */
const taskRoot = (task: { projectRoot?: string; worktree?: { repo: string }; cwd: string }) => projectRoot(task.projectRoot ?? task.worktree?.repo ?? task.cwd);

const ACTIVE = new Set(["queued", "scheduled", "running", "needs_approval", "paused"]);
const HTML = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; form-action 'none'; base-uri 'none'" };
const DAY = 86_400_000;
/** A phone's last use is written down at most this often, not on every request. */
const SEEN_EVERY_MS = 10 * 60_000;

/** A short name for a phone, from what its browser says about itself. */
export function deviceName(userAgent: string, app?: boolean): string {
  const ua = userAgent || "";
  const model = ua.match(/Android [\d.]+; ([^;)]+?)(?: Build|\))/)?.[1]?.trim();
  const system = /iPhone|iPad/.test(ua) ? "iPhone" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "Mac" : "Phone";
  const browser = app ? "Switchyard app" : /EdgA?\//.test(ua) ? "Edge" : /SamsungBrowser/.test(ua) ? "Samsung Internet" : /Firefox|FxiOS/.test(ua) ? "Firefox" : /CriOS|Chrome/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "browser";
  return `${model && model !== "K" ? model : system} · ${browser}`.slice(0, 60);
}

interface Session {
  /** Names the device in the list on the computer; not secret. */
  id?: string;
  hash: string;
  createdAt: number;
  /** When it last used the page. A phone unused for `device_days` has to be paired again. */
  lastSeen?: number;
  name?: string;
  /** The version code of the Android app this phone uses, when it uses the app and not a browser. */
  app?: number;
  /** The newest app version this phone was sent a notification about. */
  told?: number;
}

export class Remote {
  private server?: ReturnType<typeof Bun.serve>;
  private sessions: Session[] = [];
  private pairing?: { code: string; expiresAt: number; attempts: number };
  /** Plans being drafted for a phone. Drafting outlasts what a phone keeps a request open for, so the phone asks again until it is ready. */
  private drafts = new Map<string, { goal: string; cwd: string; at: number; steps?: StepDraft[]; error?: string }>();
  /** Address of the page, or the reason it is not being served. */
  status: { url?: string; reason?: string } = { reason: "Turned off." };
  /** The settings the page was last started with. */
  private config?: Config;
  /** The address it is served on, to notice when Tailscale gives the computer another. */
  private served?: string;
  /** A picture of the screen being taken; one at a time. */
  private screening?: Promise<boolean>;

  constructor(
    private hub: Hub,
    private sources: RemoteSources = { live: () => [], usage: () => [], alerts: () => [], digest: async () => ({ date: "", projects: [], totals: { sessions: 0, tasks: 0, commits: 0, tokens: 0 } }) },
  ) {
    const stored = readJson<{ sessions?: Session[] }>(SESSIONS_PATH, {});
    this.sessions = Array.isArray(stored.sessions) ? stored.sessions.filter((s) => typeof s?.hash === "string") : [];
    // Pairings from before phones were listed get a name and an id of their own.
    for (const session of this.sessions) {
      session.id ??= randomBytes(6).toString("hex");
      session.lastSeen ??= session.createdAt;
      session.name ??= session.app ? "Android · Switchyard app" : "Phone";
    }
  }

  private save(): void {
    writeJson(SESSIONS_PATH, { sessions: this.sessions }, { mode: 0o600 });
  }

  /** How long an unused phone stays paired. */
  private get lifetimeMs(): number {
    return (this.config?.remote.device_days ?? 30) * DAY;
  }

  /** Forgets phones that have not been used for too long. */
  private expire(): void {
    const before = this.sessions.length;
    this.sessions = this.sessions.filter((session) => Date.now() - (session.lastSeen ?? session.createdAt) < this.lifetimeMs);
    if (this.sessions.length !== before) this.save();
  }

  /** The paired phones, for the list on the computer. */
  devices(): { id: string; name: string; createdAt: number; lastSeen: number; app: boolean; expiresAt: number }[] {
    this.expire();
    return this.sessions.map((session) => ({
      id: session.id!, name: session.name ?? "Phone", createdAt: session.createdAt, lastSeen: session.lastSeen ?? session.createdAt,
      app: Boolean(session.app), expiresAt: (session.lastSeen ?? session.createdAt) + this.lifetimeMs,
    }));
  }

  /** Forgets one phone, chosen on the computer. */
  forgetDevice(id: string): void {
    const before = this.sessions.length;
    this.sessions = this.sessions.filter((session) => session.id !== id);
    if (this.sessions.length === before) throw new Error("That phone is not paired any more.");
    this.save();
  }

  /**
   * True when every paired phone uses an Android app that opens switchyard:// links. A notification
   * then opens the app; otherwise it opens the page's address, which any browser can show.
   */
  get opensApp(): boolean {
    return this.sessions.length > 0 && this.sessions.every((session) => (session.app ?? 0) >= APP_LINKS_SINCE);
  }

  /** A paired phone says it uses the Android app, and which version. Remembered with its pairing. */
  usesApp(token: string, code: unknown): void {
    const session = this.sessions.find((candidate) => candidate.hash === hash(token));
    if (!session || typeof code !== "number" || !Number.isInteger(code) || code <= 0 || code >= 10_000_000 || session.app === code) return;
    session.app = code;
    if (session.name && !session.name.includes("Switchyard app")) session.name = `${session.name.split(" · ")[0]} · Switchyard app`;
    this.save();
  }

  /**
   * The Android app this computer carries, when a paired phone runs an older one and has not been
   * told yet. Asking counts as telling: the caller sends the notification.
   */
  appNews(offered: { version: string; code: number } | undefined = androidApp()): { version: string; code: number } | undefined {
    if (!offered) return undefined;
    const behind = this.sessions.filter((session) => session.app && session.app < offered.code && (session.told ?? 0) < offered.code);
    if (!behind.length) return undefined;
    for (const session of behind) session.told = offered.code;
    this.save();
    return { version: offered.version, code: offered.code };
  }

  /** How many phones are paired. */
  get paired(): number {
    this.expire();
    return this.sessions.length;
  }

  /** Makes a new pairing code, replacing any earlier one. */
  pair(): { code: string; url: string; expiresAt: number } {
    if (!this.status.url) throw new Error(this.status.reason ?? "The phone page is not running.");
    const raw = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
    const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
    this.pairing = { code, expiresAt: Date.now() + CODE_TTL_MS, attempts: 0 };
    return { code, url: `${this.status.url}/pair#${code}`, expiresAt: this.pairing.expiresAt };
  }

  /** Forgets every paired phone. */
  unpair(): void {
    this.sessions = [];
    this.pairing = undefined;
    this.save();
  }

  /** Exchanges a pairing code for a session token, or says why not. */
  redeem(given: string, name = "Phone"): { token: string } | { error: string } {
    const pairing = this.pairing;
    if (!pairing || Date.now() > pairing.expiresAt) return { error: "There is no valid pairing code. Make a new one in Switchyard on your computer." };
    const normal = (text: string) => text.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!sameText(normal(String(given ?? "")), normal(pairing.code))) {
      // A handful of guesses, then the code is gone: eight characters must not be searchable.
      if (++pairing.attempts >= CODE_ATTEMPTS) this.pairing = undefined;
      return { error: "That code is not right." };
    }
    this.pairing = undefined;
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    this.sessions = [...this.sessions, { id: randomBytes(6).toString("hex"), hash: hash(token), createdAt: now, lastSeen: now, name: name.slice(0, 60) }].slice(-MAX_PHONES);
    this.save();
    return { token };
  }

  /** Projects a task may be started in from the phone: the ones the computer already works in, never a path the phone names. */
  projects(): { name: string; path: string }[] {
    const seen = new Map<string, { name: string; path: string }>();
    const add = (path: string | undefined, name?: string) => {
      if (path && !seen.has(pathKey(path))) seen.set(pathKey(path), { name: name || this.nameOf(path), path });
    };
    for (const profile of this.hub.getProjects()) add(profile.path, profile.name);
    for (const task of [...this.hub.list()].sort((a, b) => b.createdAt - a.createdAt)) add(taskRoot(task));
    for (const agent of this.sources.live()) if (agent.kind === "session") add(agent.project);
    return [...seen.values()].slice(0, 30);
  }

  /** Folders the user opened to the phone in Settings, that exist. */
  roots(): { name: string; path: string }[] {
    return (this.config?.remote.roots ?? []).filter((root) => {
      try {
        return statSync(root).isDirectory();
      } catch {
        return false;
      }
    }).map((root) => ({ name: folderName(root), path: resolve(root) }));
  }

  /**
   * A phone starts work only in projects the computer already knows, or in a folder below one the
   * user opened to it, whatever folder it names.
   */
  private knownProject(cwd: unknown): { path: string; name: string } {
    const asked = String(cwd ?? "");
    const project = this.projects().find((candidate) => pathKey(candidate.path) === pathKey(asked));
    if (project) return project;
    if (asked && this.roots().some((root) => inside(asked, root.path))) {
      try {
        if (statSync(asked).isDirectory()) return { path: realName(asked), name: this.nameOf(projectRoot(asked), asked) };
      } catch {
        // gone
      }
    }
    throw new Error("Choose one of the projects in the list.");
  }

  /** The folders inside `path` (a root, or a folder below one), for choosing where a task works. */
  private browse(path: string): { path: string; name: string; parent?: string; repo: boolean; folders: { name: string; path: string; repo: boolean }[] } {
    const roots = this.roots();
    if (!roots.length) throw new Error("No folders are open to the phone. On the computer, add them in Settings, Phone.");
    const target = path ? resolve(path) : "";
    if (!target) return { path: "", name: "Folders", repo: false, folders: roots.map((root) => ({ ...root, repo: existsSync(join(root.path, ".git")) })) };
    const root = roots.find((candidate) => inside(target, candidate.path));
    if (!root) throw new Error("That folder is not open to the phone.");
    let entries: import("node:fs").Dirent[] = [];
    try {
      entries = readdirSync(target, { withFileTypes: true });
    } catch (err) {
      throw new Error(`That folder cannot be read: ${(err as Error).message}`);
    }
    const folders = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules")
      .map((entry) => ({ name: entry.name, path: join(target, entry.name), repo: existsSync(join(target, entry.name, ".git")) }))
      .sort((a, b) => a.name.localeCompare(b.name)).slice(0, 300);
    const parent = pathKey(target) === pathKey(root.path) ? "" : dirname(target);
    return { path: target, name: folderName(target), parent, repo: existsSync(join(target, ".git")), folders };
  }

  async api(url: URL, post: boolean, body: any): Promise<unknown> {
    const path = url.pathname;
    if (path === "/api/state" && !post) {
      const everyone = this.sources.live();
      const live = everyone.filter((agent) => !agent.taskId);
      // The card a task hangs under: the session that delegated it, or that session's own task when Switchyard started it.
      const startedBy = (id?: string) => {
        const agent = id ? everyone.find((one) => one.id === id) ?? everyone.find((one) => one.id === id.split("/")[0]) : undefined;
        return agent ? (agent.taskId ? `task:${agent.taskId}` : agent.id) : undefined;
      };
      const tasks = this.hub.list().sort((a, b) => b.createdAt - a.createdAt).slice(0, 40).map((t) => ({
        id: t.id, title: t.title, status: t.status, agent: t.agent, kind: t.kind, active: ACTIVE.has(t.status),
        project: this.nameOf(taskRoot(t), t.cwd), parentId: t.parentId, manager: t.manager, from: startedBy(t.managerSession), limitHit: t.limitHit,
        canResume: Boolean(t.limitHit) && FINISHED.has(t.status) && Boolean(t.sessionId), createdAt: t.createdAt, endedAt: t.endedAt, runAt: t.runAt,
        activity: t.phase === "checking" ? "Running the project's check" : t.status === "queued" ? "Waiting for a free slot" : t.status === "scheduled" ? t.scheduledReason ?? "Scheduled" : undefined,
        pending: t.worktree?.state === "active" && !t.worktree.pending && FINISHED.has(t.status),
        ask: t.pendingPermission?.title, askId: t.pendingPermission?.id, askDetail: t.pendingPermission?.detail,
        askOptions: t.pendingPermission?.options.map((o) => ({ id: o.optionId, name: o.name, kind: o.kind })),
        paused: t.status === "paused", images: t.images?.length ?? 0, review: t.pipeline ? t.pipeline.state : undefined,
        startedAt: t.startedAt, lastAt: this.hub.get(t.id)?.log.at(-1)?.t, tokens: t.usage?.totalTokens, isolated: Boolean(t.worktree), planId: t.planId,
        files: t.filesChanged.slice(-6).map(fileName),
      }));
      const agents = this.hub.agents().filter((agent) => agent.enabled);
      const app = androidApp();
      return {
        // The Android app this computer carries. A phone whose own app is older is offered it.
        app: app ? { version: app.version, code: app.code } : null,
        tasks,
        live: live.map((agent) => ({
          id: agent.id, provider: agent.provider, kind: agent.kind, parentId: agent.parentId, title: agent.title, state: agent.state,
          activity: agent.activity, note: agent.note, startedAt: agent.startedAt, files: (agent.files ?? []).slice(-6).map(fileName), project: agent.projectName ?? this.nameOf(agent.project || agent.cwd, agent.cwd), source: agent.source, tokens: agent.tokens, lastAt: agent.lastAt,
          waitingFor: agent.state === "waiting" && live.some((other) => other.parentId === agent.id && other.state === "working"),
          // A conversation that is not working right now can be carried on from here, in the same session.
          canContinue: agent.kind === "session" && agent.state !== "working" && (agent.provider === "claude" || agent.provider === "codex"),
        })),
        usage: this.sources.usage().map((u) => ({ provider: u.provider, status: u.status, windows: u.windows.map((w) => ({ label: w.label, used: w.used, resetsAt: w.resetsAt, exhaustsAt: w.exhaustsAt })) })),
        alerts: this.sources.alerts(),
        // Two agents in one file: which file, and who (a task as "task:<id>", anyone else by its own id).
        collisions: (this.sources.collisions?.() ?? []).map((c) => ({ file: fileName(c.file), agents: c.agents })),
        watches: this.sources.watches?.() ?? [],
        agents: agents.map((agent) => ({
          id: agent.id, label: agent.label, available: agent.available, unavailable: agent.unavailableReason, permissions: agent.permissions, kinds: agent.kinds,
          limit: agent.limit, defaults: agent.defaults,
          // Model, effort and mode, as the agent offered them the last time it ran.
          choices: agent.choices.filter((choice) => ["model", "effort", "reasoning_effort", "mode"].includes(choice.id)),
        })),
        folders: this.roots().length > 0,
        screen: this.config?.remote.screen === true,
        kinds: [...new Set(agents.flatMap((agent) => agent.kinds))].sort(),
        projects: this.projects(),
        // Plans that still matter: not discarded, and applied ones only for a day.
        plans: (this.sources.plans?.() ?? []).filter((p) => p.state !== "discarded" && (p.state !== "applied" || Date.now() - p.createdAt < DAY_MS))
          .sort((a, b) => b.createdAt - a.createdAt).slice(0, 10).map((p) => ({
            id: p.id, goal: short(p.goal, 300), state: p.state, note: p.note, project: this.nameOf(projectRoot(p.projectRoot)),
            merged: p.steps.filter((s) => s.state === "done").length,
            steps: p.steps.map((s) => ({ title: short(s.title, 120), state: s.state, note: s.note ? short(s.note, 200) : undefined, taskId: s.taskId, after: (s.dependsOn ?? []).map((id) => p.steps.findIndex((other) => other.id === id)).filter((index) => index >= 0) })),
          })),
        schedules: (this.sources.schedules?.() ?? []).map((s) => ({
          id: s.id, name: s.name, enabled: s.enabled, when: rhythm(s), project: this.nameOf(projectRoot(s.cwd), s.cwd),
          nextRunAt: s.nextRunAt, lastRunAt: s.lastRunAt, lastNote: s.lastNote,
        })),
      };
    }
    if (path === "/api/digest" && !post) return this.sources.digest(url.searchParams.get("date") ?? undefined);
    if (path === "/api/tasks" && post) {
      const project = this.knownProject(body.cwd);
      const prompt = short(body.prompt, 20_000).trim();
      if (!prompt) throw new Error("Write what should be done.");
      const agent = typeof body.agent === "string" ? body.agent : "auto";
      // Only model, effort and mode can be set from the phone, and only to values the agent offers.
      const offered = this.hub.agents().find((candidate) => candidate.id === agent)?.choices ?? [];
      const options: Record<string, string> = {};
      for (const [key, value] of Object.entries(body.options && typeof body.options === "object" ? body.options : {})) {
        if (typeof value === "string" && offered.some((choice) => choice.id === key && choice.values.some((v) => v.value === value))) options[key] = value;
      }
      const runAt = Number(body.runAt);
      const base = {
        prompt, title: short(body.title, 120).trim() || undefined, cwd: project.path, manager: "you", kind: typeof body.kind === "string" && body.kind ? body.kind : undefined,
        permissions: body.permissions === "ask" || body.permissions === "allow" ? body.permissions : undefined,
        capture: body.capture === true || undefined, screenOnFinish: body.screen === true && this.config?.remote.screen === true ? true : undefined,
        runAt: Number.isFinite(runAt) && runAt > Date.now() ? runAt : undefined,
      } as const;
      // The same task for two agents, side by side in copies of their own.
      if (typeof body.rival === "string" && body.rival && body.rival !== agent) {
        if (agent === "auto") throw new Error("To compare, choose the first agent yourself.");
        const group = `g${Date.now().toString(36)}`;
        const first = this.hub.create({ ...base, agent, options: Object.keys(options).length ? options : undefined, isolate: true, compareId: group });
        const second = this.hub.create({ ...base, agent: body.rival, isolate: true, compareId: group });
        return { id: first.id, ids: [first.id, second.id] };
      }
      const reviewer = typeof body.reviewer === "string" && body.reviewer ? body.reviewer : undefined;
      const task = this.hub.create({
        ...base, agent, options: Object.keys(options).length ? options : undefined, isolate: body.isolate === true || undefined,
        pipeline: reviewer ? { reviewer, maxRounds: Math.min(Math.max(Number(body.rounds) || 2, 1), 3) } : undefined,
      });
      return { id: task.id, status: task.status };
    }
    if (path === "/api/folders" && !post) return this.browse(short(url.searchParams.get("path"), 1000));
    const picture = path.match(/^\/api\/tasks\/([\w-]+)\/(?:images\/([\w.-]+)|shot\/(before|after))$/);
    if (picture && !post) {
      // Answered with the picture itself, so the page can show it with an <img>.
      const [, id, file, which] = picture as unknown as [string, string, string | undefined, string | undefined];
      if (!this.hub.get(id)) throw new Error("That task is no longer in the list.");
      const found = file ? this.hub.imageFile(id, file) : { path: shotPath(id, which as "before" | "after"), type: "image/png" };
      if (!found || !existsSync(found.path)) throw new Error("No such picture.");
      return new Response(Bun.file(found.path), { headers: { "content-type": found.type, "cache-control": "private, max-age=86400" } });
    }
    if (path === "/api/screen" && !post) {
      if (this.config?.remote.screen !== true) throw new Error("Seeing the screen from the phone is turned off. Turn it on on the computer: Settings, Phone.");
      const out = join(SHOTS_DIR, `screen-${Date.now().toString(36)}.jpg`);
      this.screening ??= captureScreen(out).finally(() => (this.screening = undefined));
      if (!(await this.screening) || !existsSync(out)) throw new Error("The screen could not be captured. It can only be seen while someone is signed in and the computer is not locked.");
      return new Response(Bun.file(out), { headers: { "content-type": "image/jpeg", "cache-control": "no-store" } });
    }
    const diff = path.match(/^\/api\/tasks\/([\w-]+)\/diff$/);
    if (diff && !post) {
      const t = this.hub.get(diff[1]!);
      if (!t) throw new Error("That task is no longer in the list.");
      // An isolated copy has git's own diff; otherwise the edits the agent reported are shown per file.
      if (t.worktree?.state === "active" && !t.worktree.pending) return { diff: short(await this.hub.diff(t.id), 400_000) };
      return { changes: t.changes.slice(0, 40).map((c) => ({ path: fileName(c.path), full: c.path, oldText: c.truncated ? null : short(c.oldText, 60_000), newText: c.truncated ? null : short(c.newText, 60_000), truncated: c.truncated, created: c.oldText === null })) };
    }
    const one = path.match(/^\/api\/tasks\/([\w-]+)$/);
    if (one && !post) {
      const t = this.hub.get(one[1]!);
      if (!t) throw new Error("That task is no longer in the list.");
      const working = t.status === "running" || t.status === "needs_approval";
      const open = !t.worktree || t.worktree.state === "active";
      const label = (id: string) => this.hub.agents().find((agent) => agent.id === id)?.label ?? id;
      return {
        id: t.id, title: t.title, status: t.status, agent: t.agent, kind: t.kind, project: this.nameOf(taskRoot(t), t.cwd), manager: t.manager,
        limitHit: t.limitHit, canResume: Boolean(t.limitHit) && FINISHED.has(t.status) && Boolean(t.sessionId), scheduledReason: t.scheduledReason, runAt: t.runAt,
        createdAt: t.createdAt, startedAt: t.startedAt, endedAt: t.endedAt, turns: t.turns, toolCalls: t.toolCalls, phase: t.phase,
        prompt: short(t.prompt, 8000), output: short(t.output, 20_000), error: t.error,
        // The whole conversation, newest last: what was said to it, what it answered, what it did.
        log: t.log.slice(-80).map((entry) => ({ type: entry.type, t: entry.t, status: entry.status, text: short(entry.text, entry.type === "text" || entry.type === "user" ? 4000 : 300) })),
        model: t.settings?.model, effort: t.settings?.effort ?? t.settings?.reasoning_effort, mode: t.settings?.mode,
        usage: t.usage, files: t.filesChanged.slice(0, 60).map(fileName), changes: t.changes.length,
        permissions: t.permissions ?? this.hub.getConfig().agents[t.agent]?.permissions ?? "allow",
        pendingPermission: t.pendingPermission ? { id: t.pendingPermission.id, title: t.pendingPermission.title, detail: t.pendingPermission.detail, options: t.pendingPermission.options.map((o) => ({ id: o.optionId, name: o.name, kind: o.kind })) } : undefined,
        images: (t.images ?? []).map((image) => ({ file: image.file, caption: image.caption, source: image.source, at: image.at })),
        shots: t.shots,
        worktree: t.worktree && !t.worktree.pending ? { state: t.worktree.state, summary: t.worktree.summary, files: t.worktree.files?.length } : undefined,
        check: t.check && t.check.status !== "running" ? { status: t.check.status, command: t.check.command, output: short(t.check.output, 4000) } : undefined,
        pipeline: t.pipeline ? { state: t.pipeline.state, reviewer: label(t.pipeline.reviewer), round: t.pipeline.round, maxRounds: t.pipeline.maxRounds, note: t.pipeline.note } : undefined,
        committed: t.committed,
        reviewOf: t.reviewOf, parentId: t.parentId,
        children: this.hub.list().filter((other) => other.parentId === t.id || other.reviewOf === t.id).map((other) => ({ id: other.id, title: other.title, status: other.status, agent: other.agent, review: other.reviewOf === t.id })),
        compare: t.compareId ? this.hub.list().filter((other) => other.compareId === t.compareId && other.id !== t.id).map((other) => ({ id: other.id, agent: other.agent, status: other.status })) : [],
        canMessage: FINISHED.has(t.status) && Boolean(t.sessionId) && open,
        canInterrupt: working,
        canPause: ["scheduled", "queued", "running", "needs_approval"].includes(t.status),
        canUnpause: t.status === "paused",
        canStop: ACTIVE.has(t.status),
        canRerun: FINISHED.has(t.status),
        canReview: t.status === "done" && (!t.worktree || t.worktree.state !== "discarded"),
        canCommit: FINISHED.has(t.status) && t.worktree?.state !== "active" && t.worktree?.state !== "discarded" && !t.committed && (t.filesChanged.length > 0 || Boolean(t.worktree?.files?.length)),
        canCapture: open,
      };
    }
    if (path === "/api/live/resume" && post) {
      if (!this.sources.resumeOutside) throw new Error("Not available.");
      return { id: this.sources.resumeOutside(String(body.id ?? "")).id };
    }
    if (path === "/api/live/continue" && post) {
      if (!this.sources.continueOutside) throw new Error("Not available.");
      const message = short(body.message, 20_000).trim();
      if (!message) throw new Error("Write what it should do next.");
      return { id: this.sources.continueOutside(String(body.id ?? ""), message).id };
    }
    if (path === "/api/watch" && post) {
      if (!this.sources.setWatch) throw new Error("Not available.");
      this.sources.setWatch(String(body.id ?? ""), body.on !== false);
      return { ok: true };
    }
    if (path === "/api/stop-all" && post) return { stopped: await this.hub.cancelAll() };
    if (path === "/api/sessions" && !post) return { sessions: (this.sources.sessions?.(short(url.searchParams.get("q"), 200)) ?? []).slice(0, 30) };
    const planDo = path.match(/^\/api\/plans\/([\w-]+)\/(apply|discard|stop)$/);
    if (planDo && post) {
      if (!this.sources.planAction) throw new Error("Not available.");
      await this.sources.planAction(planDo[1]!, planDo[2] as "apply" | "discard" | "stop");
      return { ok: true };
    }
    // A plan is drafted by an agent that first reads the project, then shown for approval, then started.
    if (path === "/api/plans/draft" && post) {
      if (!this.sources.draftPlan) throw new Error("Not available.");
      const project = this.knownProject(body.cwd);
      const goal = short(body.goal, 8000).trim();
      if (!goal) throw new Error("Describe what you want built.");
      for (const [key, draft] of this.drafts) if (Date.now() - draft.at > 60 * 60_000 || this.drafts.size > 8) this.drafts.delete(key);
      const id = `d${randomBytes(6).toString("hex")}`;
      const draft: { goal: string; cwd: string; at: number; steps?: StepDraft[]; error?: string } = { goal, cwd: project.path, at: Date.now() };
      this.drafts.set(id, draft);
      void this.sources.draftPlan(goal, project.path).then((steps) => { draft.steps = steps; }, (err) => { draft.error = err instanceof Error ? err.message : String(err); });
      return { id };
    }
    const drafted = path.match(/^\/api\/plans\/draft\/([\w-]+)$/);
    if (drafted && !post) {
      const draft = this.drafts.get(drafted[1]!);
      if (!draft) throw new Error("That draft is gone. Ask for the plan again.");
      return {
        state: draft.error ? "failed" : draft.steps ? "ready" : "working", error: draft.error, project: this.nameOf(projectRoot(draft.cwd), draft.cwd),
        steps: draft.steps?.map((step) => ({ title: short(step.title, 120), prompt: short(step.prompt, 600), kind: step.kind, agent: step.agent, after: step.dependsOn })),
      };
    }
    if (path === "/api/plans" && post) {
      const draft = this.drafts.get(String(body.draft ?? ""));
      if (!draft?.steps || !this.sources.startPlan) throw new Error("That draft is gone. Ask for the plan again.");
      const plan = await this.sources.startPlan({ goal: draft.goal, cwd: draft.cwd, steps: draft.steps });
      this.drafts.delete(String(body.draft));
      return { id: plan.id };
    }
    if (path === "/api/schedules" && post) {
      if (!this.sources.addSchedule) throw new Error("Not available.");
      const project = this.knownProject(body.cwd);
      // Only what a schedule is made of is taken from the phone: never an id, and never what the scheduler keeps track of itself.
      const made = this.sources.addSchedule({
        name: short(body.name, 80), prompt: short(body.prompt, 20_000), cwd: project.path, agent: typeof body.agent === "string" ? body.agent : "auto",
        kind: typeof body.kind === "string" ? body.kind : "", every: body.every, time: body.time, weekday: body.weekday, hours: body.hours, enabled: true,
      });
      return { id: made.id };
    }
    const scheduleDo = path.match(/^\/api\/schedules\/([\w-]+)\/(run|pause|resume|delete)$/);
    if (scheduleDo && post) {
      const [, id, verb] = scheduleDo as unknown as [string, string, string];
      if (!this.sources.schedules?.().some((s) => s.id === id)) throw new Error("That schedule no longer exists.");
      if (verb === "delete") {
        if (!this.sources.removeSchedule) throw new Error("Not available.");
        this.sources.removeSchedule(id);
        return { ok: true };
      }
      if (verb === "run") return { id: this.sources.runSchedule!(id).id };
      this.sources.setSchedule!(id, verb === "resume");
      return { ok: true };
    }
    const commitInfo = path.match(/^\/api\/tasks\/([\w-]+)\/commit$/);
    if (commitInfo && !post) return this.hub.commitInfo(commitInfo[1]!);
    const action = path.match(/^\/api\/tasks\/([\w-]+)\/(permission|cancel|message|apply|discard|resume|start|pause|unpause|kill|interrupt|permissions|rerun|review|capture|commit|commit-message)$/);
    if (action && post) {
      const [, id, verb] = action as unknown as [string, string, string];
      if (verb === "rerun") return { id: this.hub.rerun(id, { agent: typeof body.agent === "string" ? body.agent : undefined, prompt: typeof body.prompt === "string" ? short(body.prompt, 20_000) : undefined }).id };
      if (verb === "review") {
        const t = this.hub.get(id);
        if (!t) throw new Error("That task is no longer in the list.");
        const review = this.hub.create({ reviewOf: id, agent: typeof body.agent === "string" ? body.agent : "auto", kind: "review", manager: "you", cwd: t.cwd, note: short(body.note, 2000) || undefined, permissions: body.permissions === "ask" ? "ask" : undefined });
        return { id: review.id };
      }
      if (verb === "capture") {
        const image = await this.hub.captureFor(id, body.kind === "screen" ? "screen" : "page", typeof body.target === "string" ? short(body.target, 2000) : undefined);
        return { file: image.file };
      }
      if (verb === "commit-message") return { message: await this.hub.commitMessage(id) };
      if (verb === "commit") {
        const t = await this.hub.commitTask(id, { message: short(body.message, 5000), newBranch: typeof body.newBranch === "string" && body.newBranch.trim() ? body.newBranch.trim() : undefined, push: body.push === true, pullRequest: body.pullRequest === true });
        return { committed: t.committed };
      }
      if (verb === "cancel") await this.hub.cancel(id);
      else if (verb === "kill") this.hub.kill(id);
      else if (verb === "pause") this.hub.pause(id);
      else if (verb === "unpause") this.hub.unpause(id, typeof body.text === "string" ? short(body.text, 20_000) : undefined);
      else if (verb === "interrupt") this.hub.interrupt(id, short(body.text, 20_000));
      else if (verb === "permissions") this.hub.setPermissions(id, body.mode);
      else if (verb === "message") this.hub.send(id, short(body.text, 20_000));
      else if (verb === "apply") await this.hub.apply(id);
      else if (verb === "discard") await this.hub.discard(id);
      else if (verb === "resume") this.hub.resume(id);
      else if (verb === "start") this.hub.startNow(id);
      else {
        const pending = this.hub.get(id)?.pendingPermission;
        // The answer must name the question it was given for: another one may be showing by now.
        if (!pending || typeof body?.ask !== "string" || body.ask !== pending.id) throw new Conflict("That request was already answered.");
        // A particular answer ("allow always", say), or simply allow or deny.
        const chosen = typeof body.option === "string" ? pending.options.find((o) => o.optionId === body.option) : undefined;
        if (typeof body.option === "string" && !chosen) throw new Conflict("That answer is not offered any more.");
        const wanted = body.allow === true ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
        this.hub.resolvePermission(id, chosen?.optionId ?? pending.options.find((o) => wanted.includes(o.kind))?.optionId ?? null, pending.id);
      }
      return { ok: true };
    }
    return undefined;
  }

  private nameOf(root: string, folder?: string): string {
    return this.sources.label?.(root, folder) ?? projectName(root);
  }

  /** Forgets one phone: the one holding this token. The others stay paired. */
  forget(token: string): void {
    const digest = hash(token);
    this.sessions = this.sessions.filter((session) => !sameText(session.hash, digest));
    writeJson(SESSIONS_PATH, { sessions: this.sessions }, { mode: 0o600 });
  }

  private tokenOf(req: Request): string | undefined {
    return req.headers.get("cookie")?.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  }

  /** The paired phone making this request, if it is one. Its use is noted, now and then. */
  private known(req: Request): Session | undefined {
    const token = this.tokenOf(req);
    if (!token) return undefined;
    const digest = hash(token);
    const session = this.sessions.find((candidate) => sameText(candidate.hash, digest));
    if (!session) return undefined;
    if (Date.now() - (session.lastSeen ?? session.createdAt) >= this.lifetimeMs) {
      this.expire();
      return undefined;
    }
    if (Date.now() - (session.lastSeen ?? 0) > SEEN_EVERY_MS) {
      session.lastSeen = Date.now();
      this.save();
    }
    return session;
  }

  /** True when the page should be started again: it is not running, or Tailscale moved it to another address. */
  needsRestart(): boolean {
    const address = tailscaleAddress();
    return Boolean(address) ? !this.server || this.served !== address : Boolean(this.server);
  }

  /** Starts, restarts or stops the page to match the config. */
  apply(config: Config): void {
    this.config = config;
    this.server?.stop(true);
    this.server = undefined;
    this.served = undefined;
    if (!config.remote.enabled) return void (this.status = { reason: "Turned off." });
    tailnet.at = 0; // look again: the address is about to be served
    const { address, reason } = tailscaleState();
    if (!address) return void (this.status = { reason: reason ?? "Tailscale is not connected on this computer." });
    const host = `${address}:${config.remote.port}`;
    const maxAge = Math.round((config.remote.device_days * DAY) / 1000);
    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
    try {
      this.server = Bun.serve({
        hostname: address, // never 0.0.0.0: the page is reachable from the tailnet only
        port: config.remote.port,
        // Some calls wait for an agent (a commit message) or for a capture; they get longer than the default.
        idleTimeout: 120,
        fetch: async (req, server) => {
          const url = new URL(req.url);
          const post = req.method === "POST";
          // Only requests addressed to this address: a page on another site that rebinds its own name to
          // this address (DNS rebinding) sends its own name here, and is turned away.
          if (req.headers.get("host") !== host) return json({ error: "misdirected" }, 421);
          // A request another site makes the browser send carries that site as its origin.
          const origin = req.headers.get("origin");
          if (post && origin && origin !== url.origin) return json({ error: "forbidden" }, 403);

          if (url.pathname === "/pair" && !post) return new Response(PAIR_PAGE, { headers: HTML });
          if (url.pathname === "/api/pair" && post) {
            const result = this.redeem(((await req.json().catch(() => ({}))) as any)?.code, deviceName(req.headers.get("user-agent") ?? "", /SwitchyardApp|; wv\)/.test(req.headers.get("user-agent") ?? "")));
            if ("error" in result) return json(result, 400);
            return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=${result.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}` });
          }
          // The Android app, for installing it on the phone. It holds nothing secret, and only the tailnet can reach this.
          if (url.pathname === "/app.apk" && !post) {
            const app = androidApp();
            return app
              ? new Response(Bun.file(app.path), { headers: { "content-type": "application/vnd.android.package-archive", "content-disposition": 'attachment; filename="Switchyard.apk"', "cache-control": "no-store" } })
              : json({ error: "This computer has no Android app to offer. Install Switchyard from a release, which carries it, or build it with tools/build-mobile.ps1." }, 404);
          }
          const phone = this.known(req);
          if (!phone) {
            if (url.pathname === "/" && !post) return new Response(null, { status: 302, headers: { location: "/pair", "cache-control": "no-store" } });
            return json({ error: "unauthorized" }, 401);
          }
          // The page asks for a commit message or a capture and waits for it.
          if (/\/(commit-message|capture)$|^\/api\/screen$/.test(url.pathname)) server.timeout(req, 0);
          if (url.pathname === "/" && !post) return new Response(MOBILE, { headers: HTML });
          if (url.pathname === "/api/unpair" && post) {
            this.forget(this.tokenOf(req)!);
            return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` });
          }
          try {
            const body = post ? ((await req.json().catch(() => ({}))) as any) ?? {} : {};
            if (url.pathname === "/api/client" && post) {
              this.usesApp(this.tokenOf(req) ?? "", body.app);
              return json({ ok: true });
            }
            const answer = await this.api(url, post, body);
            if (answer instanceof Response) return answer;
            if (answer !== undefined) return json(answer);
          } catch (err) {
            return json({ error: (err as Error).message }, err instanceof Conflict ? 409 : 400);
          }
          return json({ error: "not found" }, 404);
        },
      });
      this.status = { url: `http://${host}` };
      this.served = address;
    } catch (err) {
      this.status = { reason: `Could not start on ${address}:${config.remote.port}: ${(err as Error).message}` };
    }
  }

  stop(): void {
    this.server?.stop(true);
  }
}

/**
 * Sends a push through an ntfy-compatible address. `token` is an ntfy access token, for a server
 * that does not accept anonymous posts. Failures are ignored: a notification must never break a task.
 */
export async function push(notifyUrl: string, title: string, body: string, options: { click?: string; token?: string } = {}): Promise<boolean> {
  if (!notifyUrl) return false;
  try {
    const response = await fetch(notifyUrl, {
      method: "POST",
      // Header values must be Latin-1; ntfy accepts an RFC 2047 encoded title for anything else.
      headers: {
        Title: `=?UTF-8?B?${Buffer.from(title).toString("base64")}?=`,
        ...(options.click ? { Click: options.click } : {}),
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok;
  } catch {
    return false; // offline or the address is wrong; the app still shows the event
  }
}
