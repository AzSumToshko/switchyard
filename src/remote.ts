// The phone link: a small page served only on the Tailscale address, plus optional push notifications.
// A paired phone can see what the agents are doing, start a task in a project the computer already
// knows, follow up on a task, answer a permission request, stop a task, and apply or discard a
// task's isolated work. It cannot change settings, name arbitrary folders, or remove anything else.
//
// A phone is paired once with a short code shown in the desktop app (valid for ten minutes, usable
// once). After that it is recognised by a cookie the page's scripts cannot read. Nothing secret is
// ever part of an address, so nothing secret ends up in browser history or in a notification.
import { realpathSync, statSync } from "node:fs";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { HOME, type Config } from "./config";
import type { Hub } from "./hub";
import type { Alert, Collision } from "./alerts";
import type { Digest } from "./digest";
import type { LiveAgent } from "./live";
import MOBILE from "../app/mobile/mobile.html.txt";
import SHELL from "../mobile/version.json";
import { projectName, projectRoot } from "./roots";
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

/** This machine's address on the tailnet (100.64.0.0/10), if Tailscale is up. */
export function tailscaleAddress(): string | undefined {
  for (const list of Object.values(networkInterfaces())) {
    for (const net of list ?? []) {
      const [a, b] = net.address.split(".").map(Number);
      if (net.family === "IPv4" && a === 100 && b! >= 64 && b! <= 127) return net.address;
    }
  }
  return undefined;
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
  /** Sends a test notification the way real ones go. */
  /** Sends a test notification; true when it reached the phone's app or ntfy took it. */
  notifyTest?: () => Promise<boolean>;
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

const ACTIVE = new Set(["queued", "scheduled", "running", "needs_approval"]);
const HTML = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'" };

/** The first version of the Android app that shows notifications itself, through /api/events. */
export const NATIVE_NOTIFICATIONS_SINCE = 1500;
/** How long a missed event is still worth a notification when a phone reconnects. */
const CATCH_UP_MS = 2 * 3_600_000;
/** A stream that says nothing for this long is sent a comment, so the phone can tell a quiet computer from a lost one. */
const BEAT_MS = 45_000;
/** Small changes (an agent's latest step) reach the phone's widgets at most this often; anything that needs the user goes at once. */
const QUIET_CHANGE_MS = 30_000;

/** Something worth a notification on the phone. Kept briefly, so a phone that was away can catch up. */
export interface PhoneEvent {
  /** Increases with every event, across restarts (it starts from the clock). */
  seq: number;
  at: number;
  kind: "approval" | "finished" | "failed" | "loop" | "plan" | "alert" | "app" | "test";
  title: string;
  body: string;
  taskId?: string;
  /** The permission request an approval is for, so the phone can answer exactly that one. */
  askId?: string;
  /** The task's own title, for an approval, whose title names the agent. */
  task?: string;
  planId?: string;
  alert?: Alert["kind"];
  /** Delivered through ntfy as well, so a phone catching up does not show it twice. */
  pushed?: boolean;
}

/** What the phone's widgets and its status notification show: everything at a glance, small and ready to draw. */
export interface Glance {
  at: number;
  counts: { working: number; needsYou: number; asks: number; queued: number; doneToday: number; failedToday: number; review: number; live: number };
  /** Everything waiting for the user, most urgent first. */
  needs: { type: "ask" | "review" | "limit" | "plan" | "collision" | "session"; id: string; title: string; detail: string; agent?: string; project?: string; askId?: string; at?: number }[];
  working: { id: string; source: "task" | "live"; title: string; agent: string; project: string; activity?: string; status: string; startedAt?: number; tokens?: number; isolated?: boolean }[];
  recent: { id: string; title: string; agent: string; project: string; status: string; endedAt?: number; review: boolean; check?: string }[];
  usage: { provider: string; label: string; status: string; windows: { label: string; used: number; resetsAt?: number; exhaustsAt?: number }[] }[];
  plans: { id: string; goal: string; state: string; project: string; done: number; total: number; running: number }[];
  schedules: { id: string; name: string; when: string; project: string; enabled: boolean; nextRunAt?: number; lastRunAt?: number }[];
  today: { sessions: number; tasks: number; commits: number; tokens: number; projects: { name: string; tasks: number; commits: number; tokens: number; sessions: number }[] };
  alerts: { title: string; body: string; at: number; kind: string }[];
}

interface Stream {
  hash: string;
  send: (text: string) => void;
  close: () => void;
}

interface Session {
  hash: string;
  createdAt: number;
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
  /** Recent events, for a phone that reconnects after missing some. */
  private feed: PhoneEvent[] = [];
  private seq = Date.now();
  /** Phones listening right now through /api/events. */
  private streams = new Set<Stream>();
  /** Events an app said it showed, and the senders waiting to hear that. */
  private seen = new Set<number>();
  private waiting = new Map<number, () => void>();
  /** What the listening phones were last sent, to send again only when it changed. */
  private sent = { full: "", urgent: "", at: 0 };
  /** The day's totals, which take a while to read (git logs), so they are kept for a minute. */
  private day?: { at: number; totals: Glance["today"] };
  private reading = false;

  constructor(
    private hub: Hub,
    private sources: RemoteSources = { live: () => [], usage: () => [], alerts: () => [], digest: async () => ({ date: "", projects: [], totals: { sessions: 0, tasks: 0, commits: 0, tokens: 0 } }) },
  ) {
    const stored = readJson<{ sessions?: Session[] }>(SESSIONS_PATH, {});
    this.sessions = Array.isArray(stored.sessions) ? stored.sessions.filter((s) => typeof s?.hash === "string") : [];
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
    writeJson(SESSIONS_PATH, { sessions: this.sessions }, { mode: 0o600 });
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
    writeJson(SESSIONS_PATH, { sessions: this.sessions }, { mode: 0o600 });
    return { version: offered.version, code: offered.code };
  }

  /** How many phones are paired. */
  get paired(): number {
    return this.sessions.length;
  }

  /** True while a phone's app is connected and shows notifications itself; ntfy would only repeat them. */
  get listening(): boolean {
    return this.streams.size > 0;
  }

  /**
   * Resolves true once a listening app says it showed the event, or false after `ms` without a
   * word: a connection can die without either side noticing for minutes, and then ntfy has to step in.
   */
  delivered(seq: number, ms: number): Promise<boolean> {
    if (this.seen.has(seq)) return Promise.resolve(true);
    if (!this.streams.size) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(seq);
        resolve(false);
      }, ms);
      this.waiting.set(seq, () => {
        clearTimeout(timer);
        this.waiting.delete(seq);
        resolve(true);
      });
    });
  }

  private ack(seq: number): void {
    if (!Number.isFinite(seq) || !this.feed.some((event) => event.seq === seq)) return;
    this.seen.add(seq);
    if (this.seen.size > 200) this.seen = new Set([...this.seen].slice(-100));
    this.waiting.get(seq)?.();
  }

  /** Hands an event to every listening phone and keeps it for one that is away. */
  announce(event: Omit<PhoneEvent, "seq" | "at">): PhoneEvent {
    const made: PhoneEvent = { ...event, title: short(event.title, 200), body: short(event.body, 1000), seq: ++this.seq, at: Date.now() };
    this.feed = [...this.feed, made].slice(-100);
    this.broadcast("notify", made);
    // Whatever caused the event usually changed what the widgets show too.
    this.changed(true);
    return made;
  }

  private broadcast(name: string, data: unknown): void {
    const text = `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const stream of this.streams) stream.send(text);
  }

  /**
   * Sends the listening phones a new glance when it changed. What needs the user, and what starts
   * or stops, goes at once; an agent's latest step at most every half minute, to spare the battery.
   */
  changed(soon = false): void {
    if (!this.streams.size) return;
    const glance = this.glance();
    const { at, ...content } = glance;
    const full = JSON.stringify(content);
    const urgent = JSON.stringify([content.counts, content.needs.map((n) => n.type + n.id + (n.askId ?? "")), content.working.map((w) => w.id + w.status), content.recent.map((r) => r.id + r.status + r.review), content.plans, content.schedules.map((s) => s.id + s.enabled + s.nextRunAt)]);
    if (full === this.sent.full) return;
    if (urgent === this.sent.urgent && !soon && Date.now() - this.sent.at < QUIET_CHANGE_MS) return;
    this.sent = { full, urgent, at: Date.now() };
    this.broadcast("glance", glance);
  }

  /** The day's totals, as last read; reads them again in the background when they are old. */
  private today(): Glance["today"] {
    if ((!this.day || Date.now() - this.day.at > 60_000) && !this.reading) {
      this.reading = true;
      this.sources.digest().then((digest) => {
        const projects = [...digest.projects].sort((a, b) => b.tokens - a.tokens || b.tasks.length - a.tasks.length).slice(0, 6)
          .map((p) => ({ name: p.name, tasks: p.tasks.length, commits: p.commits.length, tokens: p.tokens, sessions: p.sessions.length }));
        this.day = { at: Date.now(), totals: { ...digest.totals, projects } };
      }, () => {}).finally(() => { this.reading = false; });
    }
    return this.day?.totals ?? { sessions: 0, tasks: 0, commits: 0, tokens: 0, projects: [] };
  }

  /** Everything the phone's widgets show, in one small answer. */
  glance(): Glance {
    const now = Date.now();
    const midnight = new Date(now).setHours(0, 0, 0, 0);
    const config = this.hub.getConfig?.();
    const label = (id: string) => config?.agents?.[id]?.label ?? (id ? id[0]!.toUpperCase() + id.slice(1) : "Agent");
    const tasks = [...this.hub.list()].sort((a, b) => b.createdAt - a.createdAt);
    const everyone = this.sources.live();
    const live = everyone.filter((agent) => !agent.taskId);
    const plans = (this.sources.plans?.() ?? []).filter((p) => p.state !== "discarded" && (p.state !== "applied" || now - p.createdAt < DAY_MS)).sort((a, b) => b.createdAt - a.createdAt);
    const collisions = this.sources.collisions?.() ?? [];

    const needs: Glance["needs"] = [];
    for (const t of tasks) {
      if (t.pendingPermission) needs.push({ type: "ask", id: t.id, askId: t.pendingPermission.id, title: short(t.pendingPermission.title, 240), detail: short(t.title, 160), agent: label(t.agent), project: this.nameOf(taskRoot(t), t.cwd) });
    }
    for (const t of tasks) {
      if (t.limitHit && FINISHED.has(t.status) && t.sessionId) needs.push({ type: "limit", id: t.id, title: short(t.title, 160), detail: `${label(t.agent)} ran out of its limit. Continue it when you are ready.`, agent: label(t.agent), project: this.nameOf(taskRoot(t), t.cwd), at: t.endedAt });
      else if (t.worktree?.state === "active" && !t.worktree.pending && FINISHED.has(t.status)) needs.push({ type: "review", id: t.id, title: short(t.title, 160), detail: t.status === "done" ? "Finished in its own copy. Review and apply it." : `Stopped (${t.status}) in its own copy. Review or discard it.`, agent: label(t.agent), project: this.nameOf(taskRoot(t), t.cwd), at: t.endedAt });
    }
    for (const p of plans) {
      if (p.state === "ready" || p.state === "blocked") needs.push({ type: "plan", id: p.id, title: short(p.goal, 160), detail: p.state === "ready" ? "All steps are merged. Review and apply the plan." : p.note ? short(p.note, 200) : "A step needs you.", project: this.nameOf(projectRoot(p.projectRoot)) });
    }
    for (const a of live) {
      if (a.state === "limited" && a.kind === "session") needs.push({ type: "session", id: a.id, title: short(a.title, 160), detail: a.note ? short(a.note, 200) : "Stopped by a usage limit.", agent: label(a.provider), project: a.projectName ?? this.nameOf(a.project || a.cwd, a.cwd), at: a.lastAt });
    }
    for (const c of collisions) needs.push({ type: "collision", id: c.file, title: `Two agents in ${fileName(c.file)}`, detail: c.titles.slice(0, 3).join(" and ") });

    const working: Glance["working"] = [
      ...tasks.filter((t) => ACTIVE.has(t.status)).map((t) => ({
        id: t.id, source: "task" as const, title: short(t.title, 160), agent: label(t.agent), project: this.nameOf(taskRoot(t), t.cwd), status: t.status,
        activity: t.pendingPermission ? `Asks: ${short(t.pendingPermission.title, 120)}` : t.phase === "checking" ? "Running the project's check" : t.status === "queued" ? "Waiting for a free slot" : t.status === "scheduled" ? short(t.scheduledReason ?? "Scheduled", 120) : short(this.lastStep(t), 120),
        startedAt: t.startedAt ?? t.createdAt, tokens: t.usage?.totalTokens, isolated: Boolean(t.worktree),
      })),
      ...live.filter((a) => a.state === "working" || a.state === "stalled").map((a) => ({
        id: a.id, source: "live" as const, title: short(a.title, 160), agent: label(a.provider) + (a.kind === "subagent" ? " · sub-agent" : ""), project: a.projectName ?? this.nameOf(a.project || a.cwd, a.cwd),
        status: a.state, activity: a.activity ? short(a.activity, 120) : undefined, startedAt: a.startedAt, tokens: a.tokens,
      })),
    ].slice(0, 12);

    const ended = tasks.filter((t) => FINISHED.has(t.status) && !t.reviewOf).sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt));
    const recent: Glance["recent"] = ended.slice(0, 10).map((t) => ({
      id: t.id, title: short(t.title, 160), agent: label(t.agent), project: this.nameOf(taskRoot(t), t.cwd), status: t.status, endedAt: t.endedAt,
      review: t.worktree?.state === "active" && !t.worktree.pending, check: t.check?.status,
    }));
    const endedToday = ended.filter((t) => (t.endedAt ?? 0) >= midnight);

    return {
      at: now,
      counts: {
        working: working.length,
        needsYou: needs.length,
        asks: needs.filter((n) => n.type === "ask").length,
        queued: tasks.filter((t) => t.status === "queued" || t.status === "scheduled").length,
        doneToday: endedToday.filter((t) => t.status === "done").length,
        failedToday: endedToday.filter((t) => t.status === "failed").length,
        review: needs.filter((n) => n.type === "review").length,
        live: live.filter((a) => a.kind === "session" && a.state !== "done").length,
      },
      needs: needs.slice(0, 12),
      working,
      recent,
      usage: this.sources.usage().filter((u) => u.status !== "absent").map((u) => ({
        provider: u.provider, label: label(u.provider), status: u.status,
        windows: u.windows.map((w) => ({ label: w.label, used: w.used, resetsAt: w.resetsAt, exhaustsAt: w.exhaustsAt })),
      })),
      plans: plans.slice(0, 8).map((p) => ({
        id: p.id, goal: short(p.goal, 200), state: p.state, project: this.nameOf(projectRoot(p.projectRoot)),
        done: p.steps.filter((s) => s.state === "done").length, total: p.steps.length, running: p.steps.filter((s) => s.state === "running").length,
      })),
      schedules: [...(this.sources.schedules?.() ?? [])].sort((a, b) => Number(b.enabled) - Number(a.enabled) || (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity)).slice(0, 8).map((s) => ({
        id: s.id, name: short(s.name, 120), when: rhythm(s), project: this.nameOf(projectRoot(s.cwd), s.cwd), enabled: s.enabled, nextRunAt: s.enabled ? s.nextRunAt : undefined, lastRunAt: s.lastRunAt,
      })),
      today: this.today(),
      alerts: this.sources.alerts().slice(-6).reverse().map((a) => ({ title: short(a.title, 160), body: short(a.body, 300), at: a.at, kind: a.kind })),
    };
  }

  /** The last thing a task did, in a few words. */
  private lastStep(task: { id: string; status: string }): string {
    const log = this.hub.get(task.id)?.log ?? [];
    for (let i = log.length - 1; i >= 0; i--) {
      const entry = log[i]!;
      if (entry.type === "tool" || entry.type === "info") return entry.text.split("\n")[0]!;
    }
    return task.status === "running" ? "Working" : "";
  }

  /** Opens an event stream for a paired phone: the glance now, missed events since `after`, then everything as it happens. */
  private listen(token: string, after: number): Response {
    const encoder = new TextEncoder();
    let stream: Stream | undefined;
    let beat: ReturnType<typeof setInterval> | undefined;
    const end = () => {
      if (beat) clearInterval(beat);
      if (stream) this.streams.delete(stream);
    };
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const send = (text: string) => {
          try {
            controller.enqueue(encoder.encode(text));
          } catch {
            end();
          }
        };
        stream = { hash: hash(token), send, close: () => { end(); try { controller.close(); } catch { /* already closed */ } } };
        this.streams.add(stream);
        send(`retry: 5000\nevent: hello\ndata: ${JSON.stringify({ seq: this.seq, glance: this.glance() })}\n\n`);
        // Events missed while away, except those ntfy already delivered, and none that are stale by now.
        if (after > 0) for (const event of this.feed) if (event.seq > after && !event.pushed && Date.now() - event.at < CATCH_UP_MS) send(`event: notify\ndata: ${JSON.stringify(event)}\n\n`);
        beat = setInterval(() => send(`: ${Date.now()}\n\n`), BEAT_MS);
      },
      cancel: end,
    });
    return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" } });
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
    for (const stream of [...this.streams]) stream.close();
    this.sessions = [];
    this.pairing = undefined;
    writeJson(SESSIONS_PATH, { sessions: [] }, { mode: 0o600 });
  }

  /** Exchanges a pairing code for a session token, or says why not. */
  redeem(given: string): { token: string } | { error: string } {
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
    this.sessions = [...this.sessions, { hash: hash(token), createdAt: Date.now() }].slice(-MAX_PHONES);
    writeJson(SESSIONS_PATH, { sessions: this.sessions }, { mode: 0o600 });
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

  /** Answers one call from a paired phone, or returns nothing when the path is not one of its calls. */
  /** A phone starts work only in projects the computer already knows, whatever folder it names. */
  private knownProject(cwd: unknown): { path: string; name: string } {
    const project = this.projects().find((candidate) => pathKey(candidate.path) === pathKey(String(cwd ?? "")));
    if (!project) throw new Error("Choose one of the projects in the list.");
    return project;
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
        ask: t.pendingPermission?.title, askId: t.pendingPermission?.id,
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
        })),
        usage: this.sources.usage().map((u) => ({ provider: u.provider, status: u.status, windows: u.windows.map((w) => ({ label: w.label, used: w.used, resetsAt: w.resetsAt, exhaustsAt: w.exhaustsAt })) })),
        alerts: this.sources.alerts(),
        // Two agents in one file: which file, and who (a task as "task:<id>", anyone else by its own id).
        collisions: (this.sources.collisions?.() ?? []).map((c) => ({ file: fileName(c.file), agents: c.agents })),
        watches: this.sources.watches?.() ?? [],
        agents: agents.map((agent) => ({ id: agent.id, label: agent.label, available: agent.available })),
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
    if (path === "/api/glance" && !post) return this.glance();
    if (path === "/api/events/ack" && post) {
      this.ack(Number(body.seq));
      return { ok: true };
    }
    if (path === "/api/notify-test" && post) {
      if (!this.sources.notifyTest) throw new Error("Not available.");
      if (!(await this.sources.notifyTest())) throw new Error("The test notification reached neither this phone's app nor ntfy. Check the connection above.");
      return { ok: true, native: this.listening };
    }
    if (path === "/api/tasks" && post) {
      const project = this.knownProject(body.cwd);
      const prompt = short(body.prompt, 20_000).trim();
      if (!prompt) throw new Error("Write what should be done.");
      const task = this.hub.create({ prompt, cwd: project.path, agent: typeof body.agent === "string" ? body.agent : "auto", kind: typeof body.kind === "string" && body.kind ? body.kind : undefined, isolate: body.isolate === true || undefined, manager: "you" });
      return { id: task.id };
    }
    const one = path.match(/^\/api\/tasks\/([\w-]+)$/);
    if (one && !post) {
      const t = this.hub.get(one[1]!);
      if (!t) throw new Error("That task is no longer in the list.");
      return {
        id: t.id, title: t.title, status: t.status, agent: t.agent, kind: t.kind, project: this.nameOf(taskRoot(t), t.cwd),
        limitHit: t.limitHit, canResume: Boolean(t.limitHit) && FINISHED.has(t.status) && Boolean(t.sessionId), scheduledReason: t.scheduledReason, runAt: t.runAt,
        prompt: short(t.prompt, 4000), output: short(t.output, 12_000), error: t.error,
        log: t.log.filter((entry) => entry.type === "tool" || entry.type === "info" || entry.type === "error").slice(-25).map((entry) => ({ type: entry.type, text: short(entry.text, 200) })),
        worktree: t.worktree && !t.worktree.pending ? { state: t.worktree.state, summary: t.worktree.summary } : undefined,
        check: t.check && t.check.status !== "running" ? { status: t.check.status, command: t.check.command } : undefined,
        canMessage: FINISHED.has(t.status) && Boolean(t.sessionId) && (!t.worktree || t.worktree.state === "active"),
      };
    }
    if (path === "/api/live/resume" && post) {
      if (!this.sources.resumeOutside) throw new Error("Not available.");
      return { id: this.sources.resumeOutside(String(body.id ?? "")).id };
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
    const action = path.match(/^\/api\/tasks\/([\w-]+)\/(permission|cancel|message|apply|discard|resume|start)$/);
    if (action && post) {
      const [, id, verb] = action as unknown as [string, string, string];
      if (verb === "cancel") await this.hub.cancel(id);
      else if (verb === "message") this.hub.send(id, short(body.text, 20_000));
      else if (verb === "apply") await this.hub.apply(id);
      else if (verb === "discard") await this.hub.discard(id);
      else if (verb === "resume") this.hub.resume(id);
      else if (verb === "start") this.hub.startNow(id);
      else {
        const pending = this.hub.get(id)?.pendingPermission;
        // The answer must name the question it was given for: another one may be showing by now.
        if (!pending || typeof body?.ask !== "string" || body.ask !== pending.id) throw new Conflict("That request was already answered.");
        const wanted = body.allow === true ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
        this.hub.resolvePermission(id, pending.options.find((o) => wanted.includes(o.kind))?.optionId ?? null, pending.id);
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
    for (const stream of [...this.streams]) if (sameText(stream.hash, digest)) stream.close();
    this.sessions = this.sessions.filter((session) => !sameText(session.hash, digest));
    writeJson(SESSIONS_PATH, { sessions: this.sessions }, { mode: 0o600 });
  }

  private tokenOf(req: Request): string | undefined {
    return req.headers.get("cookie")?.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  }

  private known(req: Request): boolean {
    const token = this.tokenOf(req);
    if (!token) return false;
    const digest = hash(token);
    return this.sessions.some((session) => sameText(session.hash, digest));
  }

  /** Starts, restarts or stops the page to match the config. */
  apply(config: Config): void {
    for (const stream of [...this.streams]) stream.close();
    this.server?.stop(true);
    this.server = undefined;
    if (!config.remote.enabled) return void (this.status = { reason: "Turned off." });
    const address = tailscaleAddress();
    if (!address) return void (this.status = { reason: "Tailscale is not connected on this computer, so there is no private address to serve the page on." });
    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
    try {
      this.server = Bun.serve({
        hostname: address, // never 0.0.0.0: the page is reachable from the tailnet only
        port: config.remote.port,
        fetch: async (req, server) => {
          const url = new URL(req.url);
          const post = req.method === "POST";
          // A request another site makes the browser send carries that site as its origin.
          const origin = req.headers.get("origin");
          if (post && origin && origin !== url.origin) return json({ error: "forbidden" }, 403);

          if (url.pathname === "/pair" && !post) return new Response(PAIR_PAGE, { headers: HTML });
          if (url.pathname === "/api/pair" && post) {
            const result = this.redeem(((await req.json().catch(() => ({}))) as any)?.code);
            if ("error" in result) return json(result, 400);
            return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=${result.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` });
          }
          // The Android app, for installing it on the phone. It holds nothing secret, and only the tailnet can reach this.
          if (url.pathname === "/app.apk" && !post) {
            const app = androidApp();
            return app
              ? new Response(Bun.file(app.path), { headers: { "content-type": "application/vnd.android.package-archive", "content-disposition": 'attachment; filename="Switchyard.apk"', "cache-control": "no-store" } })
              : json({ error: "This computer has no Android app to offer. Install Switchyard from a release, which carries it, or build it with tools/build-mobile.ps1." }, 404);
          }
          if (!this.known(req)) {
            if (url.pathname === "/" && !post) return new Response(null, { status: 302, headers: { location: "/pair", "cache-control": "no-store" } });
            return json({ error: "unauthorized" }, 401);
          }
          if (url.pathname === "/" && !post) return new Response(MOBILE, { headers: HTML });
          if (url.pathname === "/api/events" && !post) {
            // A stream stays open for as long as the phone listens; the beat keeps it from looking idle.
            server.timeout(req, 0);
            return this.listen(this.tokenOf(req)!, Number(url.searchParams.get("after")) || 0);
          }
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
            if (answer !== undefined) return json(answer);
          } catch (err) {
            return json({ error: (err as Error).message }, err instanceof Conflict ? 409 : 400);
          }
          return json({ error: "not found" }, 404);
        },
      });
      this.status = { url: `http://${address}:${config.remote.port}` };
    } catch (err) {
      this.status = { reason: `Could not start on ${address}:${config.remote.port}: ${(err as Error).message}` };
    }
  }

  stop(): void {
    for (const stream of [...this.streams]) stream.close();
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
