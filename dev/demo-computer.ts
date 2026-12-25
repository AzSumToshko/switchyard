// Made-up answers for the Computer page (ui/src/desktop/computer), so DEMO=1 shows every part of it
// filled in: cursors on two screens, a desktop of an agent's own, the action log, terminals,
// browsers, a tab that waits for the user, triggers and the machine profile. Nothing real is read or done.
import { crc32, deflateSync } from "node:zlib";
import type { Config } from "../src/config";

const HOME = "C:\\Users\\you";
const WEB = "C:\\work\\storefront";
const API = "C:\\work\\billing-api";
const minutes = (n: number) => n * 60_000;
const started = Date.now();

/** A drawing in place of a photographed page, as the picture's own address. */
const drawing = (width: number, height: number, inside: string) =>
  `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="Segoe UI, sans-serif">${inside}</svg>`).toString("base64")}`;

/** Sky, sea and a lighthouse, written as a PNG by hand: the page takes no other kind of picture here. */
function scenePng(): string {
  const width = 960, height = 420;
  const rows = Buffer.alloc((width * 3 + 1) * height);
  const mix = (a: number[], b: number[], t: number) => a.map((part, i) => Math.round(part + (b[i]! - part) * t));
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let tint = mix([72, 98, 138], [232, 190, 150], Math.min(1, y / 260));
    if (y > 270) tint = mix([58, 92, 110], [30, 52, 70], (y - 270) / 150);
    if (Math.hypot((x - 480) / 230, (y - 330) / 62) < 1) tint = mix([104, 94, 84], [58, 52, 48], (x - 300) / 380);
    const wide = 30 + (y - 90) * 0.085;
    if (y > 90 && y < 300 && Math.abs(x - 480) < wide) tint = mix(Math.floor((y - 90) / 42) % 2 ? [196, 60, 48] : [240, 234, 222], [60, 40, 50], Math.max(0, (x - 470) / wide) * 0.6);
    if (y > 52 && y <= 90 && Math.abs(x - 480) < 22) tint = [255, 226, 150];
    if (y > 34 && y <= 52 && Math.abs(x - 480) < (y - 30) * 1.3) tint = [70, 40, 40];
    rows.set(tint, y * (width * 3 + 1) + 1 + x * 3);
  }
  const part = (kind: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(kind), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part("IHDR", head), part("IDAT", deflateSync(rows)), part("IEND", Buffer.alloc(0))]).toString("base64");
}

const page = () => drawing(900, 560, `<rect width="900" height="560" fill="#fff"/><rect width="900" height="52" fill="#1d3b2f"/><text x="28" y="33" fill="#fff" font-size="18" font-weight="600">Storefront</text>
  <text x="28" y="104" font-size="24" font-weight="600" fill="#1b1b1b">Checkout</text><g fill="#f4f4f2" stroke="#dcdcd8"><rect x="28" y="128" width="520" height="44" rx="6"/><rect x="28" y="188" width="520" height="44" rx="6"/><rect x="28" y="248" width="252" height="44" rx="6"/><rect x="296" y="248" width="252" height="44" rx="6"/></g>
  <g font-size="14" fill="#55554f"><text x="44" y="155">Ana Example</text><text x="44" y="215">12 Harbour Street</text><text x="44" y="275">Varna</text><text x="312" y="275">9000</text></g>
  <rect x="28" y="320" width="180" height="44" rx="6" fill="#1d3b2f"/><text x="64" y="347" font-size="15" fill="#fff">Place the order</text>
  <rect x="596" y="128" width="276" height="236" rx="8" fill="#f8f8f6" stroke="#dcdcd8"/><g font-size="14" fill="#1b1b1b"><text x="616" y="160" font-weight="600">Your order</text><text x="616" y="196">Linen shirt</text><text x="820" y="196">49.00</text><text x="616" y="224">Canvas bag</text><text x="820" y="224">32.00</text><text x="616" y="330" font-weight="600">Total</text><text x="820" y="330" font-weight="600">81.00</text></g>`);
const sandbox = () => drawing(1280, 720, `<rect width="1280" height="720" fill="#2b5d8a"/><rect y="672" width="1280" height="48" fill="#e9eef3"/><rect x="180" y="90" width="820" height="500" rx="8" fill="#fbfbfb"/><rect x="180" y="90" width="820" height="36" rx="8" fill="#e4e8ec"/><text x="200" y="114" font-size="15" fill="#222">Invoice Studio Setup</text>
  <text x="220" y="190" font-size="26" fill="#111">Choose where to install</text><rect x="220" y="230" width="560" height="38" fill="#fff" stroke="#bbb"/><text x="234" y="255" font-size="16" fill="#333">C:\\Program Files\\Invoice Studio</text><rect x="840" y="530" width="130" height="38" rx="4" fill="#0f6cbd"/><text x="885" y="555" font-size="16" fill="#fff">Next</text><path d="M900 545l0 24 6-6 5 11 5-2-5-11 9 0z" fill="#7c4dda" stroke="#fff" stroke-width="2"/>`);

const cursor = (key: string, label: string, color: string, more: object) => ({ key, label, color, visible: true, mode: "shared", ...more });

/** GET /tools/view, without the questions (dev/ui-dev.ts adds those). */
export function demoToolsView(): object {
  const now = Date.now();
  const term = (id: string, kind: "terminal" | "process", name: string, owner: string, ownerLabel: string, command: string, cwd: string, ago: number, more: object = {}) =>
    ({ id, kind, name, owner, ownerLabel, command, cwd, state: "running", startedAt: started - minutes(ago), lastLine: "", byUser: false, ...more });
  return {
    browsers: [
      { key: "task-d2", label: "Export button on the invoices page", taskId: "d2", client: "codex", lastAt: now, startedAt: started - minutes(8), lastAction: "Clicked Place the order", recording: false, where: "own", tabs: [
        { id: "t1", url: "http://localhost:5173/checkout", title: "Checkout", active: true }, { id: "t2", url: "http://localhost:5173/invoices", title: "Invoices", active: false }] },
      { key: "session-s1@user", label: "claude in storefront", client: "claude", lastAt: now, startedAt: started - minutes(3), lastAction: "Waiting for you: sign in to the payment provider", recording: false, where: "user", tabs: [{ id: "t1", url: "https://dashboard.example.com/login", title: "Sign in", active: true }] },
    ],
    browserExtras: {
      connected: [{ id: "u1", browser: "edge", version: "143.0", since: started - minutes(52), blocked: false }],
      attached: [{ key: "session-s1@user", label: "claude in storefront", browser: "edge", tabs: [{ id: "t1", url: "https://dashboard.example.com/login", title: "Sign in", shared: true }] }],
      handoffs: [{ id: "h1", key: "session-s1@user", label: "claude in storefront", tab: "t1", reason: "Sign in to the payment provider", url: "https://dashboard.example.com/login", at: started - minutes(2) }],
      downloads: [{ key: "task-d2", label: "Export button on the invoices page", id: "f1", name: "invoices-2026-12.csv", url: "http://localhost:5173/api/export.csv", state: "running", received: 3_400_000, total: 8_100_000, at: started - 9000 }],
    },
    servers: [{ id: "s1", name: "web", owner: "task-d2", taskId: "d2", command: "bun run dev", cwd: WEB, port: 5173, url: "http://127.0.0.1:5173", pid: 4100, startedAt: started - minutes(9), state: "running", logPath: "" }],
    areas: {
      desktop: {
        cursors: [
          cursor("task-d2", "Codex", "#2f6fed", { position: [640, 380], window: { id: "w1a2b", title: "invoices-2026-12.xlsx - Excel" }, doing: "Reading the cells of Sheet1" }),
          cursor("session-s1", "Claude", "#c9623f", { position: [2380, 500], window: { id: "w77c1", title: "Payment settings" }, doing: "Clicking Save", waiting: "Waiting for you to move away…" }),
          cursor("task-d1", "Claude 2", "#7c4dda", { mode: "own", window: { id: "w9", title: "Invoice Studio Setup" }, doing: "Clicking Next" }),
        ],
        borrowing: "task-d2",
        own: [{ key: "task-d1", label: "Add CSV export to invoices", state: "running", since: started - minutes(6), startedAt: started - minutes(7), files: `${HOME}\\.switchyard\\tools\\desktop\\task-d1\\files` }],
      },
      terminal: [
        term("t1", "terminal", "psql", "task-d4", "Schema migration for exports", "psql billing", API, 5, { cols: 120, rows: 32, title: "psql", taskId: "d4" }),
        term("t2", "terminal", "ssh home", "session-s1", "claude in storefront", "ssh home", WEB, 21, { cols: 120, rows: 32, title: "home" }),
        term("t3", "terminal", "npm init", "task-d2", "Export button on the invoices page", "npm init", WEB, 30, { cols: 120, rows: 32, title: "", state: "exited", exitCode: 0, endedAt: started - minutes(28), taskId: "d2" }),
        term("p1", "process", "tests", "task-d2", "Export button on the invoices page", "bun test --watch", WEB, 8, { taskId: "d2" }),
        term("p2", "process", "tunnel", "session-s2", "codex in billing-api", "ssh -N -L 5433:localhost:5432 home", API, 16, { state: "exited", exitCode: 255, endedAt: started - minutes(4) }),
      ],
      blender: {
        installed: [{ path: "C:\\Program Files\\Blender Foundation\\Blender 4.2\\blender.exe", version: "4.2" }],
        sessions: [
          { key: "task-d2", owner: "Export button on the invoices page", taskId: "d2", state: "working", window: false, version: "4.2.2", file: `${WEB}\\models\\lighthouse.blend`, unsaved: true, objects: 48, doing: "modelling", since: started - 7000, usedAt: started, picture: "a" },
          { key: "session-s2", owner: "codex in billing-api", state: "ready", window: true, version: "4.2.2", file: "", unsaved: true, objects: 3, usedAt: started - minutes(6) },
        ],
        jobs: [
          { id: "r3", key: "task-d2", owner: "Export button on the invoices page", taskId: "d2", name: "lighthouse-turntable", what: "turntable", state: "rendering", total: 72, done: 31, part: 0.4, files: ["31.png"], device: "OPTIX", queuedAt: started - minutes(5), startedAt: started - minutes(4) },
          { id: "r2", key: "task-d2", owner: "Export button on the invoices page", taskId: "d2", name: "lighthouse-dusk", what: "1 picture", state: "done", total: 1, done: 1, part: 0, files: ["dusk.png"], device: "OPTIX", queuedAt: started - minutes(12), startedAt: started - minutes(12), endedAt: started - minutes(10) },
          { id: "r1", key: "session-s2", owner: "codex in billing-api", name: "logo", what: "1 picture", state: "failed", total: 1, done: 0, part: 0, files: [], queuedAt: started - minutes(40), startedAt: started - minutes(40), endedAt: started - minutes(40), error: "System is out of GPU memory" },
        ],
      },
      extras: { voice: { available: true, jarvis: "listening", speaking: false, problem: null }, office: { installed: ["Excel", "Word", "Outlook"] }, profile: { at: started - minutes(190), ageMs: minutes(190), refreshing: false, notes: true } },
    },
  };
}

// The same few actions, over and over with a little time between them, so the log is long enough to page through.
const ACTIONS: object[] = [
  { kind: "call", tool: "browser_click", risk: "act", caller: "task-d2", taskId: "d2", args: { target: "Place the order" }, ok: true, outcome: "Clicked button \"Place the order\". The page went to /checkout/done.", ms: 412 },
  { kind: "call", tool: "desktop_type", risk: "act", caller: "session-s1", args: { target: "Amount", text: "(6 characters)", window: "Payment settings" }, ok: true, outcome: "Typed into field \"Amount\".", ms: 95 },
  { kind: "refused", tool: "mcp:switchyard-tools:process_kill", risk: "system", caller: "session-s2", who: "codex in billing-api", args: { name: "postgres.exe" }, ok: false, outcome: "The user turned \"End a process\" off for you in Switchyard's tool permissions. Do the work without it, or tell them what you need it for." },
  { kind: "call", tool: "term_open", risk: "act", caller: "task-d4", taskId: "d4", args: { command: "psql billing", secret_env: { PGPASSWORD: "[redacted]" } }, ok: true, outcome: "t1 is open: psql billing", ms: 640 },
  { kind: "permission", tool: "builtin:claude:Bash", risk: "act", caller: "task-d1", who: "Add CSV export to invoices", taskId: "d1", args: { command: "bun test invoices --timeout 60000" }, ok: true, outcome: "You answered: Allow once" },
  { kind: "call", tool: "desktop_snapshot", risk: "observe", caller: "task-d2", taskId: "d2", args: { window: "Excel", find: "Total" }, ok: true, outcome: "d12 cell \"Total\" = 81.00", ms: 143 },
  { kind: "call", tool: "host_check", risk: "observe", caller: "session-s1", args: { host: "home" }, ok: false, outcome: "home does not answer on its port. This computer is on another Wi-Fi network.", ms: 5210 },
  { kind: "call", tool: "outlook", risk: "outward", caller: "session-s1", args: { action: "send", to: "ana@example.com", subject: "Invoice export" }, ok: true, outcome: "Sent.", ms: 1300 },
  { kind: "hook", tool: "mcp:github:create_issue", risk: "outward", caller: "codex:s3", args: { title: "Webhooks are not retried" }, ok: false, outcome: "The user turned the MCP server \"github\" off for you in Switchyard." },
  { kind: "stop", tool: "stop-all", caller: "you", ok: true, outcome: "All agents were stopped: the stop hotkey" },
];

function demoActions(query: URLSearchParams): object {
  const since = Number(query.get("since")) || started - 86_400_000, until = Number(query.get("until")) || Date.now() + 1;
  const caller = query.get("caller"), limit = Number(query.get("limit")) || 1000;
  const first = Math.min(until - 1000, started);
  const all = Array.from({ length: 430 }, (_, i) => ({ at: first - i * 47_000, ...ACTIONS[(i * 7) % ACTIONS.length] }) as { at: number; caller: string });
  return { actions: all.filter((action) => action.at >= since && action.at < until && (!caller || action.caller === caller)).slice(0, limit) };
}

const PROFILE = {
  profile: { at: started - minutes(190), screens: [{ primary: true, x: 0, y: 0, width: 1536, height: 864, pixels: "1920x1080", scale: 125 }, { primary: false, x: 1536, y: 0, width: 1920, height: 1080 }] },
  projects: [{ name: "storefront", path: WEB }, { name: "billing-api", path: API }],
  text: "# This computer\n\nWindows 11 Pro, 16 cores, 32 GB of memory.\n\n## Screens (desktop coordinates)\n- Primary: 1536x864 at 0,0 (1920x1080 pixels at 125%)\n- Other: 1920x1080 at 1536,0\n\n## Tools\n- git 2.51, node 24.1, bun 1.3.11, python 3.13",
};
let notes = "The server `home` answers only on the Wi-Fi network Harbour_5G.\nPhotos are on D:, never on C:.";

const schedule = (id: string, name: string, enabled: boolean, agent: string, cwd: string, trigger: object | undefined, more: object = {}) =>
  ({ id, name, enabled, prompt: name, cwd, agent, kind: "", isolate: false, every: "weekdays", time: "18:00", weekday: 1, hours: 6, nextRunAt: trigger ? 0 : started + minutes(400), trigger, ...more });
let schedules: { id: string }[] = [
  schedule("w1", "Evening review", true, "auto", WEB, undefined),
  schedule("w2", "File new invoices", true, "claude", API, { type: "file", path: "~/Downloads/*.pdf", on: "add", settleSeconds: 3 }, { lastRunAt: started - minutes(95), lastTaskId: "d6" }),
  schedule("w3", "Fix the build when it breaks", true, "codex", WEB, { type: "check", command: "bun test", minutes: 15, once: true }, { lastNote: "Skipped a run because the previous one was still working.", lastRunAt: started - minutes(300) }),
  schedule("w4", "Deploy hook", false, "claude", API, { type: "webhook", secret: "made-up" }),
];

const steps = (name: string) => [`In ${name}, open ${name.toLowerCase()}://extensions (paste it into the address bar).`, `Turn on Developer mode, press "Load unpacked" and choose the folder ${HOME}\\.switchyard\\browser-user\\extension`, "Press the Switchyard button in the browser's toolbar (it may be behind the puzzle piece), paste the pairing code and press Pair."];
// SANDBOX=off shows what the user has to switch on first.
const health = () => process.env.SANDBOX === "off"
  ? { ready: false, route: "none", feature: "off", message: "The Windows feature Windows Sandbox is off.", command: 'Enable-WindowsOptionalFeature -Online -FeatureName "Containers-DisposableClientVM" -All', steps: ['Open Start, type "Turn Windows features on or off" and open it.', 'Tick "Windows Sandbox" and press OK.', "Restart the computer when Windows asks for it.", "Open Windows Sandbox once from the Start menu, let it update itself, and close it."] }
  : { ready: true, route: "cli", feature: "on", message: "Windows Sandbox is ready.", steps: [] };

const agent = (label: string, kinds: string[]): Config["agents"][string] => ({ enabled: true, label, description: "", kinds, never: [], options: {}, permissions: "ask" });
/** The settings: all of them, as the Settings page reads the same answer. */
let config: Config = {
  port: 47615, default_agent: "claude", max_depth: 2, max_concurrent: 4, idle_minutes: 3, usage_refresh_seconds: 30, read_usage: false, turn_timeout_minutes: 0, stuck_minutes: 15,
  wait_for_reset: true, notify_outside: true, coordination_mode: "warn", auto_update: true, auto_resume: true, utility_agent: "codex", notify_url: "", notify_token: "",
  budget: { enabled: false, protect: "claude", keep_kinds: ["review", "planning"], effort: "medium" },
  remote: { enabled: false, port: 47617, screen: false, roots: [], device_days: 30 },
  agents: { claude: agent("Claude", ["backend", "review", "planning"]), codex: agent("Codex", ["ui", "design"]), cursor: agent("Cursor", ["general"]) },
  voice: { enabled: true, name: "Catalina", call_me: "", style: "warm", greet: false, wake_word: "catalina", model: "large-v3-turbo", device: "auto", mic: "default", languages: ["bg", "en"], tts: "piper", tts_bg: "edge", tts_en: "", voice_bg: "bg-BG-KalinaNeural", voice_en: "en-US-AvaNeural", piper_bg: "bg_BG-dimitar-medium", piper_en: "en_US-amy-medium", rate: 0, pitch: 0, volume: 100, brain_model: "haiku", followup_seconds: 6, confirm_tasks: true,
    interrupt: true, chimes: true, memory: true, reminders: true, announce: true, owner_check: false, approve: false, quiet_from: "22:00", quiet_to: "08:00" },
  memory: { enabled: true, brief_chars: 6000, wrap_up: true, outside: true, journal: true },
  updates: { auto: true, check_hours: 6, tools: {} }, custom_models: {},
  desktop: { mode: "shared", agents: { codex: "own" }, memory_mb: 4096, vgpu: false },
};

/** The voice assistant's settings as they are now, for the made-up answers that depend on its switches (dev/demo-voice.ts). */
export const demoVoiceSettings = () => config.voice;
/** Takes on settings changed on the Settings page (dev/demo-settings.ts), so the voice's own demo follows them. */
export const setDemoConfig = (next: Config): void => { config = next; };

/** A made-up scene: a striped lighthouse on its rock. */
const SCENE = scenePng();

/** Whether the user has "taken over" the demo's browser. */
let taken = false;

/** The page's requests other than GET /tools/view. Undefined for a path it does not know. */
export function demoComputer(path: string, query: URLSearchParams, method: string, body: any): unknown {
  const post = method === "POST";
  switch (path) {
    case "/api/policy/actions": return demoActions(query);
    case "/api/tools/frame": return query.get("key")?.endsWith("@user")
      ? { dataUrl: drawing(900, 560, '<rect width="900" height="560" fill="#f3f4f8"/><rect x="290" y="120" width="320" height="300" rx="10" fill="#fff" stroke="#d6d8e2"/><text x="320" y="170" font-size="22" font-weight="600" fill="#222">Sign in</text><rect x="320" y="200" width="260" height="40" rx="6" fill="#fff" stroke="#b9bccb"/><rect x="320" y="256" width="260" height="40" rx="6" fill="#fff" stroke="#b9bccb"/><rect x="320" y="330" width="260" height="42" rx="6" fill="#3355cc"/><text x="424" y="357" font-size="15" fill="#fff">Go on</text>'), url: "https://dashboard.example.com/login", title: "Sign in", width: 900, height: 560, page: { width: 1280, height: 796 }, user: taken }
      : { dataUrl: page(), url: "http://localhost:5173/checkout", title: "Checkout", width: 900, height: 560, page: { width: 1280, height: 796 }, user: taken };
    case "/api/tools/browser/input": taken = body?.type === "take" || (taken && body?.type !== "release"); return { ok: true, user: taken };
    case "/api/tools/browser/extension":
    case "/api/tools/browser/extension/open": return { folder: `${HOME}\\.switchyard\\browser-user\\extension`, code: "47600-0123456789abcdef0123456789abcdef", connected: [], browsers: [{ name: "edge", address: "edge://extensions", steps: steps("Edge") }, { name: "chrome", address: "chrome://extensions", steps: steps("Chrome") }] };
    case "/api/tools/area/blender/picture": return query.get("key") === "session-s2" ? { data: null, mime: "" } : { data: SCENE, mime: "image/png" };
    case "/api/tools/area/desktop/own": return { desktops: [], health: health() };
    case "/api/tools/area/desktop/own/screenshot": return { dataUrl: sandbox(), width: 1280, height: 720, at: Date.now() };
    case "/api/tools/area/extras/profile":
    case "/api/tools/area/extras/profile/refresh": return { ...PROFILE, notes, text: notes ? `${notes}\n\n${PROFILE.text}` : PROFILE.text };
    case "/api/tools/area/extras/notes": if (post) notes = String(body?.notes ?? ""); return { notes };
    case "/api/schedules": if (post && Array.isArray(body?.schedules)) schedules = body.schedules; return schedules;
    // What Settings reads beside the config; without it that page cannot be drawn.
    case "/api/doctor": return { version: "0.0.0", port: 47615, home: `${HOME}\\.switchyard`, configError: null, zed: { installed: false, configured: false, snippet: "" }, git: true, agents: Object.entries(config.agents).map(([id, one]) => ({ id, label: one.label, enabled: one.enabled, ok: true, detail: "Ready" })), usage: [] };
    case "/api/config": if (post && body?.agents) config = body; return config;
  }
  return undefined;
}
