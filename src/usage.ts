// Subscription-limit tracking for Claude, Codex and Cursor.
// Each provider is read with the login its own tool already stores on this machine.
// Credentials are only read, never refreshed or written, and never logged.
import { Database } from "bun:sqlite";
import { readFileSync, statSync } from "node:fs";
import { writeJson } from "./store";
import { homedir } from "node:os";
import { join } from "node:path";
import { HOME } from "./config";
import { ClaudeActivity } from "./activity";
import { existsSync } from "./files";

export interface LimitWindow {
  id: string;
  label: string;
  /** Fraction used, 0 to 1. */
  used: number;
  /** Reset time in ms since epoch. */
  resetsAt?: number;
  /** Length of the window in ms, when known. Lets the UI compare usage with elapsed time. */
  windowMs?: number;
  /** When the limit would be reached at the recent pace, if that is before it resets. */
  exhaustsAt?: number;
  /** The value is the last reading plus what this computer used since, not a reading of its own. */
  estimated?: boolean;
}

/** The pace is measured over this long. */
const PACE_SPAN_MS = 30 * 60_000;
/** Less history than this, or less movement, says nothing about a pace. */
const PACE_MIN_SPAN_MS = 8 * 60_000;
const PACE_MIN_RISE = 0.02;

/**
 * When a limit would be reached if use went on as it did over the last half hour.
 * `samples` are earlier readings of the same window, oldest first. Returns nothing when the
 * pace is too slow to matter, when there is too little history, or when the limit resets first.
 */
export function forecast(samples: { at: number; used: number }[], now: number, resetsAt?: number): number | undefined {
  const latest = samples.at(-1);
  if (!latest || latest.used >= 1) return undefined;
  const from = samples.find((sample) => now - sample.at <= PACE_SPAN_MS);
  if (!from || latest.at - from.at < PACE_MIN_SPAN_MS || latest.used - from.used < PACE_MIN_RISE) return undefined;
  const perMs = (latest.used - from.used) / (latest.at - from.at);
  const at = latest.at + (1 - latest.used) / perMs;
  return resetsAt && at >= resetsAt ? undefined : at;
}

export interface UsageSnapshot {
  provider: string;
  /**
   * absent = the tool is not installed or has never signed in. estimated = the provider cannot be
   * asked right now (it asked for a pause), and the last reading is carried forward with what this
   * computer used since.
   */
  status: "ok" | "estimated" | "stale" | "needsAuth" | "error" | "absent" | "off";
  windows: LimitWindow[];
  plan?: string;
  fetchedAt: number;
  note: string;
  /** When the estimate was last brought up to date. */
  estimatedAt?: number;
}

const STORE_PATH = join(HOME, "usage.json");
/** What a unit of local use costs of each limit, learned from the readings. Kept across restarts. */
const RATES_PATH = join(HOME, "usage-rates.json");
/** A rate is learned only from a rise at least this big, so whole-percent readings are not too coarse to say anything. */
const LEARN_MIN_RISE = 0.02;
/** How often the service looks whether a reading is due. */
const TICK_MS = 5000;
/** A gap this long between two looks means the computer was asleep. */
const WAKE_GAP_MS = 60_000;
const BACKOFF_BASE_MS = 60_000;
/** The longest pause taken on our own; a provider that names a longer one still gets it. */
const BACKOFF_CAP_MS = 300_000;

class NeedsAuth extends Error {}
class RateLimited extends Error {
  constructor(public retryAfterMs: number) {
    super("rate limited");
  }
}

export type Reading = { windows: LimitWindow[]; plan?: string; note?: string };

async function getJson(url: string, headers: Record<string, string>): Promise<any> {
  // A redirect would carry the credential headers to another host, so it is treated as a failure.
  const res = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (res.status === 401 || res.status === 403) throw new NeedsAuth(`HTTP ${res.status}`);
  if (res.status === 429) throw new RateLimited(retryAfterMs(res.headers.get("retry-after")));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * How long a Retry-After header asks to wait, in ms: it is either a number of seconds or an HTTP
 * date. Anything unreadable counts as no request at all, and no wait is longer than six hours, so a
 * strange header can never stop the readings for good.
 */
export function retryAfterMs(header: string | null, now = Date.now()): number {
  const value = header?.trim();
  if (!value) return 0;
  const seconds = /^\d+(\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(seconds) ? Math.min(Math.max(0, seconds), 6 * 3_600_000) : 0;
}

const clamp = (percent: number) => Math.min(1, Math.max(0, percent / 100));
const parseTime = (value: unknown) => (typeof value === "string" && !Number.isNaN(Date.parse(value)) ? Date.parse(value) : undefined);
/** Reads a JSON file. A corrupt file reads as missing: parser messages can quote the file, which may hold a credential. */
function readJson(path: string): any {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function jwtClaims(token: string | undefined): any {
  try {
    return JSON.parse(Buffer.from(token!.split(".")[1]!, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}

// ---- Claude: GET api.anthropic.com/api/oauth/usage with Claude Code's OAuth token ----

const CLAUDE_LABELS: Record<string, string> = {
  session: "Session (5h)",
  five_hour: "Session (5h)",
  seven_day: "Weekly (all models)",
  weekly_all: "Weekly (all models)",
  seven_day_opus: "Weekly (Opus)",
  weekly_opus: "Weekly (Opus)",
  weekly_scoped: "Weekly (model-scoped)",
};

const HOUR_MS = 3_600_000;
/** Claude names its windows by kind; the session window is 5 hours, every weekly one 7 days. */
const claudeWindowMs = (kind: string) => (kind === "session" || kind === "five_hour" ? 5 * HOUR_MS : /week|seven_day/.test(kind) ? 168 * HOUR_MS : undefined);

function claudeToken(): string | undefined {
  for (const name of [".credentials.json", "credentials.json"]) {
    const data = readJson(join(homedir(), ".claude", name));
    const token = (data?.claudeAiOauth ?? data)?.accessToken;
    if (typeof token === "string") return token;
  }
  return undefined;
}

export function parseClaude(data: any): LimitWindow[] {
  const windows: LimitWindow[] = [];
  for (const limit of data?.limits ?? []) {
    const resetsAt = parseTime(limit.resets_at);
    if (typeof limit.kind !== "string" || typeof limit.percent !== "number" || !resetsAt) continue;
    windows.push({ id: limit.kind, label: CLAUDE_LABELS[limit.kind] ?? limit.kind.replace(/_/g, " "), used: clamp(limit.percent), resetsAt, windowMs: claudeWindowMs(limit.kind) });
  }
  // A window that just rolled over drops out of `limits` but stays in the named fields.
  for (const [field, id] of [["five_hour", "session"], ["seven_day", "seven_day"]] as const) {
    const window = data?.[field];
    if (typeof window?.utilization !== "number") continue;
    const label = CLAUDE_LABELS[id]!;
    const used = clamp(window.utilization);
    const resetsAt = parseTime(window.resets_at);
    const duplicate = windows.some(
      (w) => w.label === label || (resetsAt && w.resetsAt && Math.abs(w.resetsAt - resetsAt) < 2000 && Math.abs(w.used - used) < 0.005),
    );
    if (!duplicate) windows.push({ id, label, used, resetsAt, windowMs: claudeWindowMs(id) });
  }
  return windows.sort((a, b) => Number(b.id === "session") - Number(a.id === "session"));
}

async function readClaude(): Promise<Reading | undefined> {
  const token = claudeToken();
  if (!token) return undefined;
  const headers = (t: string) => ({ Authorization: `Bearer ${t}`, "anthropic-beta": "oauth-2025-04-20" });
  try {
    return { windows: parseClaude(await getJson("https://api.anthropic.com/api/oauth/usage", headers(token))) };
  } catch (err) {
    // Claude Code may have rotated the token between our read and the request.
    const fresh = claudeToken();
    if (err instanceof NeedsAuth && fresh && fresh !== token) {
      return { windows: parseClaude(await getJson("https://api.anthropic.com/api/oauth/usage", headers(fresh))) };
    }
    throw err;
  }
}

// ---- Codex: GET chatgpt.com/backend-api/wham/usage with Codex's ChatGPT session ----

function windowLabel(seconds: number | undefined, fallback: string): string {
  if (!seconds) return fallback;
  const minutes = seconds / 60;
  if (minutes < 60) return `${Math.round(minutes)}m limit`;
  if (minutes < 1440) return `Session (${Math.round(minutes / 60)}h)`;
  const days = Math.round(minutes / 1440);
  return days === 7 ? "Weekly" : days === 30 ? "Monthly" : `${days}d limit`;
}

export function parseCodex(data: any, now = Date.now()): LimitWindow[] {
  const windows: LimitWindow[] = [];
  for (const [id, key] of [["primary", "primary_window"], ["secondary", "secondary_window"]] as const) {
    const window = data?.rate_limit?.[key];
    if (typeof window?.used_percent !== "number") continue;
    const resetsAt =
      typeof window.reset_at === "number" ? window.reset_at * 1000
      : typeof window.reset_after_seconds === "number" ? now + window.reset_after_seconds * 1000
      : undefined;
    windows.push({
      id,
      label: windowLabel(window.limit_window_seconds, id === "primary" ? "Session" : "Longer window"),
      used: clamp(window.used_percent),
      resetsAt,
      windowMs: typeof window.limit_window_seconds === "number" ? window.limit_window_seconds * 1000 : undefined,
    });
  }
  return windows;
}

async function readCodex(): Promise<Reading | undefined> {
  const tokens = readJson(join(homedir(), ".codex", "auth.json"))?.tokens;
  if (!tokens?.access_token || !tokens?.account_id) return undefined;
  const data = await getJson("https://chatgpt.com/backend-api/wham/usage", {
    Authorization: `Bearer ${tokens.access_token}`,
    "ChatGPT-Account-Id": tokens.account_id,
    Accept: "application/json",
    "User-Agent": "switchyard/0.1 (Windows)",
  });
  const plan = data?.plan_type ?? jwtClaims(tokens.id_token)?.["https://api.openai.com/auth"]?.chatgpt_plan_type;
  return { windows: parseCodex(data), plan };
}

// ---- Cursor: GET cursor.com/api/usage-summary with the editor's session cookie ----

export function parseCursor(data: any): { windows: LimitWindow[]; note: string } {
  const resetsAt = parseTime(data?.billingCycleEnd);
  const plan = data?.individualUsage?.plan;
  const onDemand = data?.individualUsage?.onDemand;
  const windows: LimitWindow[] = [];
  if (typeof plan?.totalPercentUsed === "number") windows.push({ id: "included", label: "Included usage", used: clamp(plan.totalPercentUsed), resetsAt });
  if (typeof plan?.apiPercentUsed === "number" && plan.apiPercentUsed > 0) windows.push({ id: "api", label: "API usage", used: clamp(plan.apiPercentUsed), resetsAt });
  if (onDemand?.enabled && onDemand.limit > 0 && typeof onDemand.used === "number") {
    windows.push({ id: "on_demand", label: "On demand", used: Math.min(1, Math.max(0, onDemand.used / onDemand.limit)), resetsAt });
  }
  const membership = data?.membershipType ?? "this";
  const note = windows.length ? "" : data?.isUnlimited ? `Unlimited on the ${membership} plan` : `Nothing to meter on the ${membership} plan yet`;
  return { windows, note };
}

/**
 * The sign-in of Cursor's agent CLI (installed by Zed or by Cursor's installer), which works
 * without the editor. It keeps `auth.json` next to the editor's settings and, on Windows, the
 * tokens in `auth.dpapi`, encrypted for this Windows user. Decrypting means starting PowerShell,
 * so the token is kept until the file changes.
 */
let agentToken: { mtimeMs: number; token?: string } | undefined;
export async function cursorAgentToken(dir = join(process.env.APPDATA ?? "", "Cursor"), decrypt = dpapiDecrypt): Promise<string | undefined> {
  try {
    const plain = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"));
    if (typeof plain?.accessToken === "string") return plain.accessToken; // kept in the file itself
    if (plain?.storedIn !== "os-secret-store") return undefined;
    const sealed = join(dir, "auth.dpapi");
    const mtimeMs = statSync(sealed).mtimeMs;
    if (agentToken?.mtimeMs !== mtimeMs) {
      const box = JSON.parse(readFileSync(sealed, "utf8"));
      const opened = typeof box?.dpapi === "string" ? JSON.parse(await decrypt(box.dpapi)) : undefined;
      agentToken = { mtimeMs, token: typeof opened?.accessToken === "string" ? opened.accessToken : undefined };
    }
    return agentToken.token;
  } catch {
    return undefined; // not signed in, or the store cannot be read: the editor's sign-in is tried instead
  }
}

/** Data protected for the current Windows user (DPAPI), given as base64; the text it holds. */
async function dpapiDecrypt(base64: string): Promise<string> {
  if (process.platform !== "win32" || !/^[A-Za-z0-9+/=]+$/.test(base64)) throw new Error("not DPAPI data");
  // The sealed bytes go in on stdin, so they never appear on a command line.
  const script = "Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); [Console]::Out.Write([Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser')))";
  const child = Bun.spawn(["powershell", "-NoProfile", "-NonInteractive", "-Command", script], { stdin: new Blob([base64]), stdout: "pipe", stderr: "ignore", windowsHide: true });
  const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) throw new Error("DPAPI could not open it");
  return text;
}

async function readCursor(): Promise<Reading | undefined> {
  // The agent's sign-in first: the editor's can be months old, or the editor never installed.
  const agent = await cursorAgentToken();
  const agentId = jwtClaims(agent)?.sub;
  if (agent && typeof agentId === "string") {
    const data = await getJson("https://cursor.com/api/usage-summary", { Cookie: `WorkosCursorSessionToken=${agentId}::${agent}`, Accept: "application/json" });
    return { ...parseCursor(data), plan: data?.membershipType };
  }
  const dbPath = join(process.env.APPDATA ?? "", "Cursor", "User", "globalStorage", "state.vscdb");
  if (!existsSync(dbPath)) return undefined;
  let db: Database;
  try {
    db = new Database(dbPath, { readonly: true });
  } catch {
    db = new Database(`file:///${dbPath.replace(/\\/g, "/")}?immutable=1`, { readonly: true });
  }
  let token: string | undefined, authId: string | undefined, plan: string | undefined;
  try {
    const item = (key: string) => (db.query("SELECT value FROM ItemTable WHERE key = ?1").get(key) as { value?: string } | null)?.value || undefined;
    token = item("cursorAuth/accessToken");
    authId = item("cursorAuth/stripeMembershipAuthId");
    plan = item("cursorAuth/stripeMembershipType");
  } finally {
    db.close();
  }
  if (!token || !authId) return undefined; // installed but never signed in
  const data = await getJson("https://cursor.com/api/usage-summary", {
    Cookie: `WorkosCursorSessionToken=${authId}::${token}`,
    Accept: "application/json",
  });
  return { ...parseCursor(data), plan: data?.membershipType ?? plan };
}

// ---- service ----

const READERS: Record<string, () => Promise<Reading | undefined>> = { claude: readClaude, codex: readCodex, cursor: readCursor };
const claudeActivity = new ClaudeActivity();
/** Codex's and Cursor's readings can be taken often, so only Claude's are carried forward between them. */
const ACTIVITY: Record<string, () => Promise<number | undefined>> = { claude: () => claudeActivity.counter() };

function readRates(): Record<string, number> {
  const stored = readJson(RATES_PATH);
  const rates: Record<string, number> = {};
  for (const [key, value] of Object.entries(stored ?? {})) if (typeof value === "number" && Number.isFinite(value) && value > 0) rates[key] = value;
  return rates;
}
const AUTH_HINTS: Record<string, string> = {
  claude: "Login expired; run any claude command to refresh it.",
  codex: "Login expired; run codex once to refresh it.",
  cursor: "Sign in to Cursor again (in Zed's agent panel, or with \"cursor-agent login\") to see usage.",
};

export class UsageService {
  private snapshots: Record<string, UsageSnapshot> = {};
  private nextDue: Record<string, number> = {};
  private rateLimitHits: Record<string, number> = {};
  private timer?: ReturnType<typeof setInterval>;
  private lastTick = Date.now();
  /** Earlier readings per provider and window, for the forecast. */
  private samples = new Map<string, { at: number; used: number }[]>();
  /** Called when a limit is on course to run out soon. Once per window and reset. */
  onForecast: (provider: string, window: LimitWindow) => void = () => {};
  private warned = new Set<string>();
  /** The last reading per provider, with the local use counted at that moment. Estimates start from it. */
  private anchors: Record<string, { counter: number; windows: LimitWindow[] }> = {};
  /** Where learning a rate starts from: a reading and the use counted then, per provider and window. */
  private learnFrom: Record<string, { counter: number; used: number; resetsAt?: number }> = {};
  private rates: Record<string, number> = {};
  private activity: Record<string, () => Promise<number | undefined>>;

  /** `intervalMs` says how long a reading stays fresh; it is asked each time, so a changed setting applies at once. */
  constructor(
    private intervalMs: () => number = () => 30_000,
    /** How each provider is read. Replaced in tests. */
    private readers: Record<string, () => Promise<Reading | undefined>> = READERS,
    /** Whether the user allowed the limits to be read. Asked each time, so the setting applies at once. */
    private enabled: () => boolean = () => true,
    /** Local use per provider, a counter that only grows. Without one, a provider is never estimated. */
    activity?: Record<string, () => Promise<number | undefined>>,
  ) {
    this.activity = activity ?? (readers === READERS ? ACTIVITY : {});
    if (readers === READERS) this.rates = readRates();
    const stored = (() => {
      try {
        return readJson(STORE_PATH) as Record<string, UsageSnapshot> | undefined;
      } catch {
        return undefined;
      }
    })();
    for (const provider of Object.keys(this.readers)) {
      const previous = stored?.[provider];
      // A reading from before a restart is shown, but marked as old.
      this.snapshots[provider] = previous?.windows?.length
        ? { ...previous, status: "stale" }
        : { provider, status: "absent", windows: [], fetchedAt: 0, note: "" };
      // A reading from just before a restart is a fair start for estimates: local use is counted from
      // this start on. An older one may have missed too much and waits for a new reading.
      if (readers === READERS && previous?.windows?.length && this.activity[provider] && Date.now() - previous.fetchedAt < 15 * 60_000) {
        this.anchors[provider] = { counter: 0, windows: previous.windows.map((window) => ({ ...window, estimated: undefined })) };
      }
    }
  }

  start(): void {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  all(): UsageSnapshot[] {
    return Object.values(this.snapshots);
  }

  /** Reads every provider now. A provider that asked us to back off is still skipped. */
  async refresh(): Promise<UsageSnapshot[]> {
    for (const provider of Object.keys(this.readers)) if (!this.rateLimitHits[provider]) this.nextDue[provider] = 0;
    await this.tick();
    return this.all();
  }

  private async tick(): Promise<void> {
    // After sleep the readings are hours old, whatever was scheduled before: read everything now.
    // A provider that asked for a pause still gets it.
    const now = Date.now();
    if (now - this.lastTick > WAKE_GAP_MS) {
      for (const provider of Object.keys(this.readers)) if (!this.rateLimitHits[provider]) this.nextDue[provider] = 0;
    }
    this.lastTick = now;
    if (!this.enabled()) {
      // Turned off: nothing is read, and nothing old is shown as if it were current.
      for (const provider of Object.keys(this.readers)) {
        if (this.snapshots[provider]!.status !== "off") this.snapshots[provider] = { provider, status: "off", windows: [], fetchedAt: 0, note: "Reading the limits is turned off in Settings." };
      }
      return;
    }
    const due = Object.keys(this.readers).filter((provider) => Date.now() >= (this.nextDue[provider] ?? 0) || this.snapshots[provider]!.status === "off");
    await Promise.all(due.map((provider) => this.read(provider)));
    // Between readings, the limits move with what this computer uses.
    const moved = (await Promise.all(Object.keys(this.readers).filter((provider) => !due.includes(provider)).map((provider) => this.estimate(provider).catch(() => false)))).some(Boolean);
    if (!due.length && !moved) return;
    try {
      writeJson(STORE_PATH, this.snapshots, { pretty: true });
    } catch {
      // persistence is best-effort
    }
  }

  /** Adds the forecast to freshly read windows and warns when one is about to run out. */
  private project(provider: string, windows: LimitWindow[]): void {
    const now = Date.now();
    for (const window of windows) {
      const key = `${provider}|${window.id}`;
      let samples = this.samples.get(key) ?? [];
      // Use went down: the window reset, and what came before says nothing about now.
      if (samples.length && window.used < samples.at(-1)!.used - 0.01) samples = [];
      samples = [...samples, { at: now, used: window.used }].filter((sample) => now - sample.at < 3 * 3_600_000);
      this.samples.set(key, samples);
      window.exhaustsAt = forecast(samples, now, window.resetsAt);
      const cycle = `${key}|${window.resetsAt ?? 0}`;
      if (window.exhaustsAt && window.exhaustsAt - now < 30 * 60_000 && !this.warned.has(cycle)) {
        this.warned.add(cycle);
        try {
          this.onForecast(provider, window);
        } catch {
          // a failed notification must not stop the readings
        }
      }
    }
  }

  /** Ties a fresh reading to the local use counted now, and learns from how far each limit moved since the last such point. */
  private async anchor(provider: string, windows: LimitWindow[]): Promise<void> {
    const counter = await this.activity[provider]?.();
    if (counter === undefined) {
      delete this.anchors[provider];
      return;
    }
    this.anchors[provider] = { counter, windows: windows.map((window) => ({ ...window })) };
    let learned = false;
    for (const window of windows) {
      const key = `${provider}|${window.id}`;
      const from = this.learnFrom[key];
      const sameCycle = from && Math.abs((from.resetsAt ?? 0) - (window.resetsAt ?? 0)) < 120_000;
      if (!from || !sameCycle || window.used < from.used) {
        // First reading, or the window reset: start over from here.
        this.learnFrom[key] = { counter, used: window.used, resetsAt: window.resetsAt };
        continue;
      }
      const spent = counter - from.counter;
      const rise = window.used - from.used;
      if (rise < LEARN_MIN_RISE || spent <= 0) continue;
      const sample = rise / spent;
      const known = this.rates[key];
      this.rates[key] = known ? known * 0.5 + sample * 0.5 : sample;
      this.learnFrom[key] = { counter, used: window.used, resetsAt: window.resetsAt };
      learned = true;
    }
    if (learned) {
      try {
        writeJson(RATES_PATH, this.rates, { pretty: true });
      } catch {
        // learning again after a restart is only slower
      }
    }
  }

  /**
   * Carries the last reading forward with what was used since. Returns whether anything shown changed.
   * A provider that cannot be asked right now (it asked for a pause, or the network failed) is shown
   * as estimated rather than old, because with no local use since, the last reading is still right.
   */
  private async estimate(provider: string): Promise<boolean> {
    const anchor = this.anchors[provider];
    const snapshot = this.snapshots[provider]!;
    if (!anchor || !["ok", "stale", "estimated"].includes(snapshot.status)) return false;
    const counter = await this.activity[provider]?.();
    if (counter === undefined) return false;
    const now = Date.now();
    const spent = Math.max(0, counter - anchor.counter);
    let changed = false;
    const windows = anchor.windows.map((window) => {
      const rate = this.rates[`${provider}|${window.id}`];
      // After its reset the window starts again from zero, which only a new reading can say.
      if (!spent || !rate || (window.resetsAt && now >= window.resetsAt)) return window;
      const used = Math.min(1, window.used + rate * spent);
      if (used === window.used) return window;
      changed = true;
      return { ...window, used, estimated: true };
    });
    const before = snapshot.windows.map((window) => window.used).join();
    const after = windows.map((window) => window.used).join();
    const status = snapshot.status === "stale" ? "estimated" : snapshot.status;
    if (before === after && status === snapshot.status) return false;
    this.snapshots[provider] = { ...snapshot, status, windows, estimatedAt: changed || status === "estimated" ? now : snapshot.estimatedAt };
    return true;
  }

  private async read(provider: string): Promise<void> {
    const previous = this.snapshots[provider]!;
    // The same interval after a success and after a failure: a read that failed (no network yet
    // after waking, say) is tried again soon instead of leaving an old reading on screen.
    this.nextDue[provider] = Date.now() + this.intervalMs();
    const keepOld = (status: UsageSnapshot["status"], note: string): UsageSnapshot => ({
      ...previous,
      status: previous.windows.length && status === "error" ? "stale" : status,
      note,
    });
    try {
      const reading = await this.readers[provider]!();
      this.rateLimitHits[provider] = 0;
      // These are the vendors' private endpoints. An answer with no limits in it means its shape
      // changed, unless the reader explained why there is nothing to meter (an unlimited plan).
      if (reading && !reading.windows.length && !reading.note) throw new Error("The answer was not in a form this version of Switchyard understands. An update is probably needed.");
      if (reading) this.project(provider, reading.windows);
      if (reading) await this.anchor(provider, reading.windows).catch(() => {});
      this.snapshots[provider] = reading
        ? { provider, status: "ok", windows: reading.windows, plan: reading.plan, fetchedAt: Date.now(), note: reading.note ?? "" }
        : { provider, status: "absent", windows: [], fetchedAt: 0, note: "Not installed or not signed in." };
    } catch (err) {
      if (err instanceof NeedsAuth) {
        this.snapshots[provider] = keepOld("needsAuth", AUTH_HINTS[provider] ?? "Login expired.");
      } else if (err instanceof RateLimited) {
        const hits = (this.rateLimitHits[provider] = (this.rateLimitHits[provider] ?? 0) + 1);
        const wait = Math.max(Math.min(BACKOFF_BASE_MS * 2 ** (hits - 1), BACKOFF_CAP_MS), err.retryAfterMs);
        this.nextDue[provider] = Date.now() + wait;
        this.snapshots[provider] = keepOld("error", `The provider asked for a pause; reading again in ${Math.max(1, Math.round(wait / 60_000))} min.`);
      } else {
        this.snapshots[provider] = keepOld("error", (err as Error).message);
      }
    }
  }
}
