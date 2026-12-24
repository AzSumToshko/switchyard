// Made-up work for looking at the desktop UI without anyone's real projects in it: screenshots
// for the README, and states that are hard to get on demand (a permission request, a clash, a limit
// about to run out). Used by dev/ui-dev.ts when DEMO=1.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { demoLog } from "./demo-pages";

const minutes = (n: number) => n * 60_000;
const seconds = (n: number) => n * 1000;

/** Replaces everything in the daemon's state that names real work. Who the agents are is kept. */
export function demoState(real: any): any {
  // Whole minutes, so the made-up times stay put between refreshes and views keyed on them are not redrawn.
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  const web = "C:\\work\\storefront";
  const api = "C:\\work\\billing-api";
  const task = (id: string, title: string, agent: string, status: string, root: string, name: string, ago: number, more: object = {}) => ({
    id, title, agent, status, manager: "you", depth: 0, cwd: root, projectRoot: root, projectName: name, prompt: title,
    createdAt: now - minutes(ago), startedAt: now - minutes(ago), lastAt: now - 4000, turns: 1, toolCalls: 12, filesChanged: [], ...more,
  });
  const window = (id: string, label: string, used: number, hours: number, more: object = {}) => ({ id, label, used, resetsAt: now + hours * 3_600_000, windowMs: hours * 3_600_000, ...more });
  return {
    ...real,
    notice: null,
    draft: null,
    alerts: [],
    tasks: [
      task("d1", "Add CSV export to invoices", "claude", "needs_approval", api, "billing-api", 14, { kind: "backend", filesChanged: ["src/routes/invoices.ts", "src/export/csv.ts"], usage: { totalTokens: 184_000 },
        pendingPermission: { id: "d1.1", title: "Run the invoice tests", detail: "bun test invoices --timeout 60000", options: [{ optionId: "always", name: "Always allow", kind: "allow_always" }, { optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } }),
      task("d2", "Export button on the invoices page", "codex", "running", web, "storefront", 9, { kind: "ui", filesChanged: ["src/pages/Invoices.tsx"], usage: { totalTokens: 96_000 },
        waits: [{ id: "call_t1", kind: "test", label: "bun test src/pages", detail: "bun test src/pages --coverage", since: now - seconds(134) }] }),
      task("d3", "Review the export button", "claude", "running", web, "storefront", 3, { reviewOf: "d2", parentId: "d2", usage: { totalTokens: 31_000 } }),
      task("d4", "Schema migration for exports", "codex", "running", api, "billing-api", 6, { planId: "p1", kind: "backend", filesChanged: ["migrations/0042_exports.sql"], usage: { totalTokens: 58_000 }, phase: "checking",
        waits: [{ id: "d4:check", kind: "check", label: "Check: bun run typecheck && bun test", detail: "bun run typecheck && bun test", since: now - seconds(41) }] }),
      task("d5", "Tidy the checkout copy", "codex", "done", web, "storefront", 42, { endedAt: now - minutes(21), kind: "docs", filesChanged: ["src/checkout/copy.ts", "src/pages/Invoices.tsx"], worktree: { state: "active", repo: web }, usage: { totalTokens: 44_000 } }),
      task("d7", "Audit the checkout on phones", "codex", "running", web, "storefront", 5, { kind: "review", manager: "claude", managerSession: "claude:s1", usage: { totalTokens: 44_000 } }),
      task("d6", "Fix the flaky cart test", "claude", "done", web, "storefront", 95, { endedAt: now - minutes(70), kind: "tests", filesChanged: ["tests/cart.test.ts", "src/cart/total.ts"], usage: { totalTokens: 73_000 }, report: { state: "ready", headline: "The cart test waits for the price request; the total no longer rounds twice" } }),
      task("d8", "Build the hangout planner PWA", "claude", "done", HANGOUT, "hangout-pwa", 64, { endedAt: now - minutes(12), kind: "ui", filesChanged: ["index.html", "src/app.tsx", "src/plan.tsx", "public/manifest.json", "public/sw.js"], usage: { totalTokens: 312_000 }, report: { state: "ready", headline: "A hangout planner that installs as an app: pick a day, invite friends, vote on a place" } }),
      task("d9", "Promote billing-api 2.4.0 to production", "codex", "done", api, "billing-api", 30, { endedAt: now - minutes(26), kind: "deploy", filesChanged: ["package.json", "CHANGELOG.md"], usage: { totalTokens: 58_000 }, report: { state: "ready", headline: "billing-api 2.4.0 is live on the home server and released on GitHub" } }),
    ],
    live: [
      { id: "claude:s1", provider: "claude", kind: "session", sessionId: "s1", cwd: web, project: web, projectName: "storefront", title: "Checkout flow rewrite", prompt: "Rewrite the checkout flow around the new cart", state: "working", activity: "Edit src/checkout/cart.ts", lastAt: now - 3000, model: "claude", branch: "checkout-rewrite", source: "editor", tokens: 420_000, files: ["src/checkout/cart.ts", "src/checkout/copy.ts"], pid: 4242,
        waits: [
          { id: "toolu_b1", kind: "build", label: "Build the storefront", detail: "cd C:\\work\\storefront && npm run build 2>&1 | tail -40", since: now - seconds(188) },
          { id: "toolu_w1", kind: "web", label: "Fetch docs.stripe.com", detail: "https://docs.stripe.com/payments/checkout", since: now - seconds(12) },
          { id: "toolu_d1", kind: "command", label: "Dev server for screenshots", detail: "npm run dev -- --port 5173", since: now - minutes(9), background: true },
        ] },
      { id: "claude:s1/a1", provider: "claude", kind: "subagent", parentId: "claude:s1", sessionId: "s1", cwd: web, project: web, projectName: "storefront", title: "Independent review of the cart", state: "working", activity: "Read tests/cart.test.ts", startedAt: now - minutes(4), lastAt: now - 6000, source: "editor", role: "reviewer", tokens: 52_000, files: [], pid: 4242,
        waits: [{ id: "toolu_c1", kind: "typecheck", label: "tsc --noEmit", detail: "npx tsc --noEmit -p .", since: now - seconds(52) }] },
      { id: "claude:s1/a2", provider: "claude", kind: "subagent", parentId: "claude:s1", sessionId: "s1", cwd: web, project: web, projectName: "storefront", title: "Find every caller of the old cart", state: "done", activity: "Finished", startedAt: now - minutes(11), lastAt: now - minutes(7), source: "editor", role: "Explore", tokens: 38_000, files: [] },
      { id: "codex:s2", provider: "codex", kind: "session", sessionId: "s2", cwd: api, project: api, projectName: "billing-api", title: "Rate limits for the public API", prompt: "Add rate limits to the public API", state: "waiting", activity: "Waits for you", lastAt: now - minutes(2), source: "terminal", tokens: 151_000, files: ["src/middleware/limits.ts"] },
      { id: "codex:s3", provider: "codex", kind: "session", sessionId: "s3", cwd: api, project: api, projectName: "billing-api", title: "Retry webhooks on failure", prompt: "Retry failed webhooks with backoff", state: "working", activity: "shell cargo test webhooks", startedAt: now - minutes(6), lastAt: now - 20_000, source: "terminal", tokens: 64_000, files: [],
        waits: [{ id: "call_x1", kind: "test", label: "cargo test webhooks", detail: "cargo test webhooks -- --nocapture", since: now - seconds(75) }, { id: "call_x2", kind: "install", label: "cargo fetch", detail: "cargo fetch", since: now - seconds(9) }] },
    ],
    collisions: [{ file: "src/pages/Invoices.tsx", agents: ["task:d2", "task:d5"], titles: ["Export button on the invoices page", "Tidy the checkout copy"] }],
    coord: { claims: demoClaims(now), conflicts: DEMO_CONFLICTS },
    watches: ["claude:s1"],
    plans: [{ id: "p1", goal: "Invoice export end to end", projectRoot: api, cwd: api, createdAt: now - minutes(8), state: "running", note: "", steps: [
      { id: "s1", title: "Schema migration for exports", prompt: "", kind: "backend", agent: "codex", dependsOn: [], state: "running", taskId: "d4" },
      { id: "s2", title: "Backfill job", prompt: "", kind: "backend", agent: "codex", dependsOn: ["s1"], state: "waiting" },
      { id: "s3", title: "Review everything", prompt: "", kind: "review", agent: "claude", dependsOn: ["s1", "s2"], state: "waiting" },
    ] }],
    usage: [
      { provider: "claude", status: "ok", fetchedAt: now, windows: [window("session", "Session (5h)", 0.91, 1.2, { exhaustsAt: now + minutes(18) }), window("week", "Weekly (all models)", 0.47, 80)] },
      { provider: "codex", status: "ok", fetchedAt: now, windows: [window("session", "Session (5h)", 0.3, 3.5), window("week", "Weekly", 0.22, 120)] },
    ],
  };
}

// ---- coordination (src/coord.ts) ----
const STORE = "C:\\work\\storefront";
const BILLING = "C:\\work\\billing-api";
const TITLES: Record<string, string> = {
  "claude:s1": "Checkout flow rewrite", "task:d2": "Export button on the invoices page", "task:d1": "Add CSV export to invoices", "codex:s2": "Rate limits for the public API",
};
const DEMO_CONFLICTS = [
  { file: "src/pages/Invoices.tsx", agents: ["claude:s1", "task:d2"], titles: [TITLES["claude:s1"], TITLES["task:d2"]], kind: "claimed" },
  { file: "src/middleware/limits.ts", agents: ["task:d1", "codex:s2"], titles: [TITLES["task:d1"], TITLES["codex:s2"]], kind: "edited" },
];
function demoClaims(now: number) {
  const claim = (id: string, agent: string, root: string, name: string, shown: string, reason: string, ago: number) => ({
    id, agent, project: root, top: root, pattern: shown.endsWith("/") ? `${shown}**` : shown, shown, reason, at: now - minutes(ago), until: now + minutes(30 - ago), title: TITLES[agent] ?? agent, projectName: name,
  });
  return [
    claim("c1", "claude:s1", STORE, "storefront", "src/checkout/", "rewriting the checkout around the new cart", 12),
    claim("c2", "claude:s1", STORE, "storefront", "src/pages/Invoices.tsx", "the checkout link moves to the header", 3),
    claim("c3", "task:d2", STORE, "storefront", "src/pages/Invoices.tsx", "adding the export button", 8),
    claim("c4", "task:d1", BILLING, "billing-api", "src/middleware/limits.ts", "exports need a larger limit", 5),
    claim("c5", "task:d1", BILLING, "billing-api", "src/routes/invoices.ts", "CSV export route", 13),
  ];
}

/** The Coordination page: who works on each project, their claims and what they told each other. */
export function demoCoord(): any {
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  const claims = demoClaims(now);
  const peer = (id: string, tool: string, kind: string, title: string, state: string, activity: string, root: string, files: string[] = [], more: object = {}) => ({
    id, tool, kind, title, state, activity, project: root, projectName: root === STORE ? "storefront" : "billing-api", cwd: root, top: root, files, claims: claims.filter((c) => c.agent === id), lastAt: now - 4000, ...more,
  });
  const message = (id: string, ago: number, from: string, fromName: string, to: string, toName: string, text: string, system = false) => ({ id, at: now - minutes(ago), from, fromName, to, toName, project: STORE, text, delivered: [to], system: system || undefined });
  return {
    mode: "warn",
    projects: [
      {
        root: STORE, name: "storefront",
        peers: [
          peer("claude:s1", "claude", "session", TITLES["claude:s1"]!, "working", "Edit src/checkout/cart.ts", STORE, ["src/checkout/cart.ts", "src/checkout/copy.ts"]),
          peer("claude:s1/a1", "claude", "subagent", "Independent review of the cart", "working", "Read tests/cart.test.ts", STORE, [], { parentId: "claude:s1" }),
          peer("task:d2", "codex", "task", TITLES["task:d2"]!, "working", "Running bun test src/pages", STORE, ["src/pages/Invoices.tsx"]),
          peer("task:d3", "claude", "task", "Review the export button", "working", "Reading the diff", STORE, [], { parentId: "task:d2" }),
          peer("task:d7", "codex", "task", "Audit the checkout on phones", "working", "Open localhost:5173/checkout", STORE, [], { parentId: "claude:s1" }),
        ],
        conflicts: [DEMO_CONFLICTS[0]],
        messages: [
          message("m1", 7, "switchyard", "Switchyard", "claude:s1", TITLES["claude:s1"]!, `${TITLES["task:d2"]} (task:d2) wants to change src/pages/Invoices.tsx, which you claimed ("the checkout link moves to the header"). Answer it with send.`, true),
          message("m2", 6, "task:d2", TITLES["task:d2"]!, "claude:s1", TITLES["claude:s1"]!, "I only add an Export button to the toolbar of Invoices.tsx (lines 30-40). Fine if I go ahead?"),
          message("m3", 5, "claude:s1", TITLES["claude:s1"]!, "task:d2", TITLES["task:d2"]!, "Go ahead, I stay out of the toolbar. Tell me when you are done and I will rebase my header change on yours."),
          message("m4", 2, "you", "you", "all", "everyone", "Please run the whole test suite before you finish."),
        ],
      },
      {
        root: BILLING, name: "billing-api",
        peers: [
          peer("task:d1", "claude", "task", TITLES["task:d1"]!, "asking", "Run: bun test invoices", BILLING, ["src/routes/invoices.ts", "src/export/csv.ts"]),
          peer("codex:s2", "codex", "session", TITLES["codex:s2"]!, "waiting", "Waits for you", BILLING, ["src/middleware/limits.ts"]),
        ],
        conflicts: [DEMO_CONFLICTS[1]],
        messages: [],
      },
    ],
  };
}

/** Settings > Agent coordination: hooks in Claude Code, none yet in Codex and Cursor. */
export function demoCoordSetup(): any {
  return {
    mode: "warn",
    tools: [
      { tool: "claude", file: "C:\\Users\\you\\.claude\\settings.json", exists: true, state: "installed", found: 6, expected: 6 },
      { tool: "codex", file: "C:\\Users\\you\\.codex\\hooks.json", exists: true, state: "missing", found: 0, expected: 5, note: "Codex runs new hooks only after you trust them: start Codex, type /hooks and trust Switchyard's." },
      { tool: "cursor", file: "C:\\Users\\you\\.cursor\\hooks.json", exists: false, state: "missing", found: 0, expected: 5, note: "Cursor shows a warning only after the edit; with \"Stop the edit\" it refuses the edit instead." },
    ],
  };
}

/** Every state of the assistant's picture (ui/src/components/jarvis-avatar/state.ts), as the daemon would report it. */
export const DEMO_JARVIS = ["sleeping", "woken", "listening", "thinking", "speaking", "confirm", "acting", "done", "error", "muted", "starting", "offline"];
/** The same states in a harder case, for looking at: a long question whose spoken yes was not taken, a long answer. `?jarvis=confirm:long`. */
export const DEMO_JARVIS_MORE = ["confirm:long", "speaking:long"];

const SAID = "Three tasks are running. The invoice export is waiting for your approval.";
/** What was said before today's demo began: old enough to be folded away as "earlier". */
function demoRecent(now: number): { at: number; heard: string; reply: string; action: string | null }[] {
  const ago = (minutes: number) => now - minutes * 60_000;
  return [
    { at: ago(31), heard: "what needs me?", reply: "One thing: the invoice export asks to run its tests.", action: "none" },
    { at: ago(14), heard: "start a task in storefront to tidy the checkout copy", reply: "Shall I start a task in storefront: tidy the checkout copy?", action: "delegate" },
    { at: ago(14) + 6000, heard: "yes", reply: "Started.", action: "delegate" },
    { at: ago(9), heard: "напомни ми в 7 да пусна прегледа", reply: "Ще ти напомня в 19:00: да пуснеш прегледа.", action: "remind" },
    // She spoke first: a task needed approval, and nothing was heard before it.
    { at: ago(5), heard: "", reply: "Claude asks to run the invoice tests. Shall I allow it?", action: "approve" },
    { at: ago(5) + 7000, heard: "yes", reply: "Allowed.", action: "approve" },
  ];
}

// ---- what the demo's assistant was told through its buttons and its field ----
/** A typed command is thought about, then answered on the screen: like the daemon, not aloud. */
const THINKS_MS = 1800;
let typed: { text: string; at: number }[] = [];
/** A held state lets go for a moment when its Stop or one of its answers is pressed, so the buttons can be seen to work. */
let stoppedAt = 0;
let answered: { yes: boolean; at: number } | null = null;
const typedReply = (text: string) => `This is the demo, so nothing was started. You wrote: “${text}”.`;

/** POST /voice/command, /voice/stop and /voice/confirm in the demo; undefined for any other route. "fail" as a command is refused, to show how the field says so. */
export function demoVoicePost(path: string, body: any): { status: number; body: unknown } | undefined {
  const now = Date.now();
  if (path === "/voice/command") {
    const text = String(body?.text ?? "").trim().slice(0, 2000);
    if (!text) return { status: 400, body: { error: "Write a command." } };
    if (text.toLowerCase() === "fail") return { status: 400, body: { error: "The demo was asked to fail, and did." } };
    typed = [...typed, { text, at: now }].slice(-6);
    return { status: 200, body: { ok: true } };
  }
  if (path === "/voice/stop") {
    stoppedAt = now;
    return { status: 200, body: { stopped: true } };
  }
  if (path === "/voice/confirm") {
    answered = { yes: body?.yes === true, at: now };
    return { status: 200, body: { ok: true } };
  }
  return undefined;
}

/** A status with what was typed laid over it: thinking for a moment, then the exchange in `recent` and its answer as the reply. */
function withTyped(status: any, now: number): any {
  const done = typed.filter((item) => now >= item.at + THINKS_MS);
  const recent = [...(status.recent ?? []), ...done.map((item) => ({ at: item.at + THINKS_MS, heard: item.text, reply: typedReply(item.text), action: "none" }))].sort((a, b) => a.at - b.at);
  const last = typed.at(-1);
  if (!last) return { ...status, recent };
  if (now < last.at + THINKS_MS) return { ...status, state: status.state === "off" ? "off" : "thinking", partial: null, pending: null, speaking: false, recent, signals: { now, changedAt: last.at, wokeAt: null, speech: null, deed: null, failedAt: null } };
  // The answer stays the last thing said until something newer is.
  return recent.at(-1)?.heard === last.text ? { ...status, reply: { text: typedReply(last.text), lang: "en", at: last.at + THINKS_MS, action: "none" }, recent } : { ...status, recent };
}

/** The assistant held in one state, or going through all of them, a few seconds each ("cycle"). */
export function demoJarvis(wanted: string): any {
  const now = Date.now();
  const [named, variant] = wanted.split(":") as [string, string | undefined];
  let state = named === "cycle" ? DEMO_JARVIS[Math.floor(now / 4000) % DEMO_JARVIS.length]! : named;
  const base = { ...demoVoice(), heard: null as unknown, reply: null as unknown, recent: demoRecent(now), speaking: false };
  const heard = { text: "stop the invoice export", lang: "en", at: now - 4000 };
  const quiet = { now, changedAt: now, wokeAt: null, speech: null, deed: null, failedAt: null };
  const long = variant === "long";
  const said = long ? `${SAID} The export button on the invoices page is being reviewed, the schema migration has run for six minutes, and the audit of the checkout on phones has found two things so far: the pay button is under the keyboard on small screens, and the address form loses what was typed when the phone is turned.` : SAID;
  const question = long ? "Shall I stop “Add CSV export to invoices” in billing-api? It has run for 14 minutes, changed two files (src/routes/invoices.ts and src/export/csv.ts) and waits for your approval to run the invoice tests, so nothing of it is committed yet." : "Shall I stop “Add CSV export to invoices”?";
  // The same sentence over and over, with a loudness made up from its letters.
  const speech = { text: said, at: now - (now % 6000), playAt: now - (now % 6000), stepMs: 80, levels: [...said].map((c) => (/[aeiou]/i.test(c) ? 9 : /[a-z]/i.test(c) ? 4 : 0)).join("") };
  const asked = { at: now - 2000, heard: heard.text, reply: question, action: "stop_task" };
  // Its buttons were pressed: for a few seconds a held state shows what follows.
  if (state === "speaking" && now - stoppedAt < 6000) state = "sleeping";
  if (state === "confirm" && answered && now - answered.at < 6000) {
    const deed = { kind: "stop_task", at: answered.at, endedAt: answered.at + 100, ok: true };
    const before = { ...asked, at: answered.at - 3000 };
    return withTyped(answered.yes
      ? { ...base, state: "listening", heard, reply: { text: "Stopped.", lang: "en", at: answered.at }, recent: [...base.recent, before, { at: answered.at, heard: "yes", reply: "Stopped.", action: "stop_task" }], signals: { ...quiet, deed } }
      : { ...base, state: "listening", heard, reply: { text: "All right, it goes on.", lang: "en", at: answered.at }, recent: [...base.recent, before, { at: answered.at, heard: "no", reply: "All right, it goes on.", action: null }], signals: quiet }, now);
  }
  const made = (): any => {
    switch (state) {
      case "woken": return { ...base, state: "heard", mode: "command", signals: { ...quiet, wokeAt: now } };
      case "listening": return { ...base, state: "heard", mode: "command", partial: "stop the invoice", signals: quiet };
      case "thinking": return { ...base, state: "thinking", heard, signals: quiet };
      case "speaking": return { ...base, state: "speaking", speaking: true, heard: { ...heard, text: "what is running?" }, reply: { text: said, lang: "en", at: now },
        recent: [...base.recent, { at: now - 1000, heard: "what is running?", reply: said, action: "none" }], signals: { ...quiet, speech } };
      case "confirm": return { ...base, state: "listening", mode: "followup", heard, reply: { text: question, lang: "en", at: now }, speaking: long, recent: [...base.recent, asked],
        pending: { question, action: "stop_task", refused: long ? "short" : null, expiresAt: now + (named === "cycle" ? 24_000 - (now % 4000) * 2 : 20_000 - (now % 20_000) / 2) }, signals: quiet };
      case "acting": return { ...base, state: "listening", heard, recent: [...base.recent, asked], signals: { ...quiet, deed: { kind: "stop_task", at: now, endedAt: null, ok: false } } };
      case "done": return { ...base, state: "listening", heard, reply: { text: "Stopped.", lang: "en", at: now }, recent: [...base.recent, asked, { at: now - 1400, heard: "yes", reply: "Stopped.", action: "stop_task" }],
        signals: { ...quiet, deed: { kind: "stop_task", at: now - 1500, endedAt: now - 1400, ok: true } } };
      case "error": return { ...base, state: "listening", heard, reply: { text: "That did not work: the task has finished.", lang: "en", at: now },
        recent: [...base.recent, asked, { at: now - 1400, heard: "yes", reply: "That did not work: the task has finished.", action: "stop_task" }], signals: { ...quiet, deed: { kind: "stop_task", at: now - 1500, endedAt: now - 1400, ok: false } } };
      case "muted": return { ...base, state: "muted", muted: true, signals: quiet };
      case "starting": return { ...base, state: "starting", signals: quiet };
      case "offline": return { ...base, state: "failed", error: "The microphone could not be opened.", signals: quiet };
      default: return { ...base, signals: quiet };
    }
  };
  return withTyped(made(), now);
}

/** The assistant as the page without ?jarvis= sees it, following what was typed to her. */
export const demoVoiceNow = (mode?: string): any => withTyped(demoVoice(mode), Date.now());

/** The assistant as the sidebar and Settings show her: "listening" (the default), "ask" (waiting for a yes), "off", "missing" (not installed), "installing" or "failed". */
export function demoVoice(mode = "listening"): any {
  const now = Date.now();
  const base = {
    name: "Catalina", enabled: mode !== "off", muted: false, mode: "wake", installed: true, problem: null, error: null, device: "cuda", compute: "int8_float16",
    model: "large-v3-turbo", mic: "Microphone (USB Audio)", gpuNote: null, tts: "piper", partial: null, restarts: 0, speaking: false,
    install: { state: "idle", step: "", progress: null, message: "" }, dir: "C:\\Users\\you\\.switchyard\\voice",
  };
  if (mode === "off") return { ...base, state: "off" };
  if (mode === "missing") return { ...base, state: "not_installed", installed: false, problem: "Voice is not installed yet.", error: "Voice is not installed yet.", device: null, compute: null };
  if (mode === "installing") return { ...base, state: "installing", installed: false, problem: "Voice is not installed yet.", device: null, compute: null, install: { state: "running", step: "model", progress: 0.42, message: "Downloading the speech model large-v3-turbo (680 of 1620 MB)" } };
  if (mode === "failed") return { ...base, state: "failed", error: "The microphone could not be opened. Another program may be using it.", recent: demoRecent(now) };
  if (mode === "ask") {
    const question = "Да спра ли задачата „Add CSV export to invoices“?";
    return { ...base, state: "listening", mode: "followup", heard: { text: "спри експорта на фактурите", lang: "bg", at: now - 4000 },
      reply: { text: question, lang: "bg", at: now - 2500, action: "stop_task" },
      recent: [...demoRecent(now), { at: now - 2500, heard: "спри експорта на фактурите", reply: question, action: "stop_task" }],
      pending: { question, action: "stop_task", expiresAt: now + 25_000 } };
  }
  const reply = "Работят три задачи: експортът на фактури чака одобрение, бутонът за експорт и прегледът му вървят.";
  return { ...base, state: "listening", heard: { text: "какво работи в момента?", lang: "bg", at: now - 9000 },
    reply: { text: reply, lang: "bg", at: now - 6000, action: "none" }, recent: [...demoRecent(now), { at: now - 6000, heard: "какво работи в момента?", reply, action: "none" }], pending: null };
}

// ---- a finished task's report (src/report.ts makes the real ones) ----

const HANGOUT = "C:\\work\\hangout-pwa";

const DEMO_DIFF = `diff --git a/src/checkout/copy.ts b/src/checkout/copy.ts
--- a/src/checkout/copy.ts
+++ b/src/checkout/copy.ts
@@ -4,9 +4,9 @@ export const copy = {
   title: "Checkout",
-  shipping: "Shipping & handling costs",
-  submit: "Complete your purchase now",
-  empty: "There are currently no items in your shopping cart.",
+  shipping: "Shipping",
+  submit: "Pay now",
+  empty: "Your cart is empty.",
   total: "Total",
   back: "Back to the shop",
 };
diff --git a/src/pages/Invoices.tsx b/src/pages/Invoices.tsx
--- a/src/pages/Invoices.tsx
+++ b/src/pages/Invoices.tsx
@@ -31,7 +31,7 @@ export function Invoices() {
       <Toolbar>
-        <Button onClick={exportAll}>Export all invoices as CSV</Button>
+        <Button onClick={exportAll}>Export CSV</Button>
       </Toolbar>
`;
const DEMO_LOG = `# Activity log: Tidy the checkout copy

- Task: d5
- Agent: Codex (gpt-5-codex, medium effort)
- Status: done

## Timeline

- \`14:02:11\` **You / manager:** Tidy the checkout copy: shorter labels, same meaning.
- \`14:02:19\` **Read src/checkout/copy.ts** (completed in 0.2 s)
- \`14:03:02\` **Edit src/checkout/copy.ts** (completed in 0.1 s)
- \`14:03:40\` **bun test checkout** (completed in 6.4 s, exit 0)
- \`14:04:05\` Agent:

  > Shortened four labels on the checkout page and the export button.
`;

const DEMO_BUGFIX_DIFF = `diff --git a/src/cart/total.ts b/src/cart/total.ts
--- a/src/cart/total.ts
+++ b/src/cart/total.ts
@@ -12,9 +12,8 @@ export function cartTotal(items: Item[], coupon?: Coupon) {
   let sum = 0;
   for (const item of items) {
-    sum += round(item.price * item.quantity);
+    sum += item.price * item.quantity;
   }
-  const off = coupon ? round(sum * coupon.rate) : 0;
-  return round(sum - off);
+  const off = coupon ? sum * coupon.rate : 0;
+  return round(sum - off);
 }
diff --git a/tests/cart.test.ts b/tests/cart.test.ts
--- a/tests/cart.test.ts
+++ b/tests/cart.test.ts
@@ -40,6 +40,7 @@ test("the total includes the coupon", async () => {
   const cart = await openCart();
   await cart.add("mug", 3);
+  await cart.pricesLoaded();
   await cart.apply("SPRING10");
   expect(await cart.total()).toBe("€26.73");
 });
`;

const DEMO_FEATURE_DIFF = `diff --git a/index.html b/index.html
new file mode 100644
--- /dev/null
+++ b/index.html
@@ -0,0 +1,12 @@
+<!doctype html>
+<html lang="en">
+<head>
+  <meta charset="utf-8">
+  <meta name="viewport" content="width=device-width, initial-scale=1">
+  <link rel="manifest" href="/manifest.json">
+  <title>Hangout</title>
+</head>
+<body>
+  <div id="app"></div>
+  <script type="module" src="/src/app.tsx"></script>
+</body>
`;

const DEMO_DEPLOY_DIFF = `diff --git a/package.json b/package.json
--- a/package.json
+++ b/package.json
@@ -1,6 +1,6 @@
 {
   "name": "billing-api",
-  "version": "2.3.2",
+  "version": "2.4.0",
   "type": "module",
`;

/** The made-up reports: a feature with screenshots, a bug fix, a deploy, plain copy edits, and two of sessions started outside Switchyard. */
function demoReports(now: number): Record<string, any> {
  const part = (name: string, title: string, list: string[], state = "ok", note?: string) => ({ name, title, state, note, files: list.map((file) => ({ name: file, type: "", size: 4200 })) });
  const parts = (pictures: string[], extra: string[] = []) => [
    part("summary", "Summary", ["summary.md"]), part("changes", "Changes", ["changes.diff"]), part("checks", "Checks and tests", ["check.txt", "tests.json"]), part("facts", "Links and facts", ["facts.json"]),
    pictures.length ? part("pictures", "Pictures", pictures) : part("pictures", "Pictures", [], "skipped", "Nothing people can see changed, so no pictures were taken."),
    part("log", "Activity log", ["log.jsonl", "log.md", ...extra]), part("export", "Single-file report", ["report.html"]),
  ];
  const base = (id: string, title: string, agent: string, ended: number, more: object) => ({
    format: 1, taskId: id, title, state: "ready", taskStatus: "done", taskEndedAt: ended, createdAt: ended + 60_000, updatedAt: ended + 60_000, attempts: 1, agent, turns: 1, commits: [], tests: [], images: [],
    dir: `C:\\Users\\you\\.switchyard\\reports\\${id}`, ...more,
  });
  return {
    d5: base("d5", "Tidy the checkout copy", "Codex", now - minutes(21), {
      headline: "Shortened the checkout labels and the export button", work: { kind: "other", why: "", visible: true },
      summary: {
        text: "Four labels on the checkout page are shorter now, with the same meaning, and the invoices page's export button reads \"Export CSV\". No behaviour changed. The checkout tests pass.",
        tryIt: ["Open the checkout page with an item in the cart and read the labels.", "Empty the cart and check the empty-cart message.", "Run bun test checkout."], by: "Claude (helper agent)",
      },
      finalMessage: "Shortened four labels on the checkout page and the export button. `bun test checkout` passes.",
      model: "gpt-5-codex", effort: "medium", durationMs: minutes(21), tokens: 44_000, toolCalls: 12,
      files: [{ path: "src/checkout/copy.ts", added: 3, removed: 3, change: "modified" }, { path: "src/pages/Invoices.tsx", added: 1, removed: 1, change: "modified" }], totals: { files: 2, added: 4, removed: 4 },
      check: { command: "bun test checkout", status: "passed", exitCode: 0, durationMs: 6100 },
      tests: [{ command: "bun test checkout", outcome: "passed", at: now - minutes(22), durationMs: 6400 }, { command: "bunx tsc --noEmit", outcome: "passed", at: now - minutes(22), durationMs: 9100 }],
      images: [
        { name: "pictures/auto-desktop.png", caption: "The preview page: Desktop, 1280 px wide", source: "auto", size: 210_000 },
        { name: "pictures/agent-phone.png", caption: "Checkout on a phone, after the change", source: "agent", size: 180_000 },
      ],
      shots: { state: "taken", note: "Switchyard took these itself after the work ended, from http://localhost:5173." },
      parts: parts(["pictures/auto-desktop.png", "pictures/agent-phone.png"]), diff: DEMO_DIFF,
    }),
    d8: base("d8", "Build the hangout planner PWA", "Claude", now - minutes(12), {
      headline: "A hangout planner that installs as an app: pick a day, invite friends, vote on a place", work: { kind: "feature", why: "it changed what people see", visible: true },
      summary: {
        text: "A new installable web app (PWA) for planning hangouts. The start page lists upcoming plans; **New plan** picks a day and time, invites friends by link and lets everyone vote on a place. It works offline once opened, through a service worker, and installs from the browser's menu on a phone.",
        tryIt: ["Run npm run dev and open http://localhost:5173.", "Make a plan for Saturday, add two places and vote on one.", "On a phone, open the page and choose Add to Home screen; it opens without the browser bar.", "Turn off the network and reload: the plans are still there."],
        by: "Claude (helper agent)",
      },
      finalMessage: "Built the hangout planner as a PWA in `C:\\work\\hangout-pwa`.\n\n## What's there\n- **Start page** with upcoming plans and a big *New plan* button\n- **Plan page**: day and time picker, invite link, place suggestions with votes\n- `public/manifest.json` and `public/sw.js`, so it installs and works offline\n\n## How to run it\n```\nnpm install\nnpm run dev\n```\nThen open http://localhost:5173. Plans are kept in the browser (IndexedDB) for now; there is no server yet.\n\nI did not add sign-in: anyone with the invite link can vote.",
      open: ["Plans live in the browser only: there is no server, so friends on other phones do not see each other's votes yet.", "Anyone with an invite link can vote; there is no sign-in."],
      links: [{ url: "http://localhost:5173", label: "This computer (port 5173)", kind: "preview", from: "message" }],
      model: "claude-opus-5-5", durationMs: minutes(52), tokens: 312_000, cost: 4.12, toolCalls: 88,
      files: [
        { path: "index.html", added: 12, removed: 0, change: "added" }, { path: "src/app.tsx", added: 146, removed: 0, change: "added" }, { path: "src/plan.tsx", added: 212, removed: 0, change: "added" },
        { path: "src/store.ts", added: 64, removed: 0, change: "added" }, { path: "public/manifest.json", added: 21, removed: 0, change: "added" }, { path: "public/sw.js", added: 38, removed: 0, change: "added" },
      ],
      totals: { files: 6, added: 493, removed: 0 }, commits: [{ sha: "4e1c2a9", subject: "Hangout planner: plans, votes, offline" }],
      tests: [{ command: "npm run build", outcome: "passed", at: now - minutes(14), durationMs: 8200 }, { command: "npx vitest run", outcome: "passed", at: now - minutes(13), durationMs: 5400 }],
      images: [
        { name: "pictures/auto-desktop.png", caption: "Its dev server: Desktop, 1280 px wide", source: "auto", size: 98_000 },
        { name: "pictures/auto-phone.png", caption: "Its dev server: Phone, 390 px wide", source: "auto", size: 64_000 },
      ],
      shots: { state: "taken", note: "Switchyard took these itself after the work ended, from http://127.0.0.1:52114 (the project's dev server, started for this and stopped again).", url: "http://127.0.0.1:52114" },
      helpers: [
        { title: "Write the service worker", status: "done", agent: "Codex", headline: "Caches the app shell and the plans list; updates on the next visit.", files: 1 },
        { title: "Review the PWA for phones", status: "review, done", agent: "Claude", headline: "Found the install icon missing at 512 px; fixed.", files: 1 },
      ],
      commands: [{ command: "npm run dev -- --port 5173", outcome: "unknown", kind: "server", output: "  VITE v6.0.3  ready in 412 ms\n\n  ➜  Local:   http://localhost:5173/" }],
      parts: parts(["pictures/auto-desktop.png", "pictures/auto-phone.png"]), diff: DEMO_FEATURE_DIFF,
    }),
    d6: base("d6", "Fix the flaky cart test", "Claude", now - minutes(70), {
      headline: "The cart test waits for the price request; the total no longer rounds twice", work: { kind: "bugfix", why: "it was asked to fix something", visible: false },
      summary: {
        text: "The test was flaky because it applied the coupon before the prices had loaded, so it sometimes summed zeros. It now waits for the prices. While there, the total was rounded per line and again at the end, which made some coupon totals a cent off; it is rounded once now.",
        tryIt: ["Run bun test tests/cart.test.ts ten times: bun test tests/cart.test.ts --rerun-each 10.", "In the shop, add 3 mugs (€9.90) and apply SPRING10: the total should be €26.73, not €26.74.", "Look at src/cart/total.ts lines 14-18: rounding happens once."],
        by: "Claude (helper agent)",
      },
      cause: "The test applied the coupon before the prices had loaded, and the total was rounded on every line and again at the end.",
      locations: [{ path: "src/cart/total.ts", start: 14, end: 14, added: 1, removed: 1 }, { path: "src/cart/total.ts", start: 16, end: 18, added: 2, removed: 2 }, { path: "tests/cart.test.ts", start: 42, end: 42, added: 1, removed: 0 }],
      finalMessage: "Fixed. Two things were wrong:\n\n1. `tests/cart.test.ts` applied the coupon before `pricesLoaded()`, so on a slow run every price was 0.\n2. `cartTotal` rounded each line and then the sum, so 3 × €9.90 with 10% off came to €26.74 instead of €26.73.\n\nThe test passed 50 runs in a row after the change.",
      model: "claude-opus-5-5", durationMs: minutes(25), tokens: 73_000, toolCalls: 31,
      files: [{ path: "src/cart/total.ts", added: 3, removed: 3, change: "modified" }, { path: "tests/cart.test.ts", added: 1, removed: 0, change: "modified" }], totals: { files: 2, added: 4, removed: 3 },
      tests: [{ command: "bun test tests/cart.test.ts --rerun-each 50", outcome: "passed", at: now - minutes(72), durationMs: 41_000 }, { command: "bun test", outcome: "passed", at: now - minutes(71), durationMs: 18_000 }],
      shots: undefined, parts: parts([]), diff: DEMO_BUGFIX_DIFF,
    }),
    d9: base("d9", "Promote billing-api 2.4.0 to production", "Codex", now - minutes(26), {
      headline: "billing-api 2.4.0 is live on the home server and released on GitHub", work: { kind: "deploy", why: "it ran deploy or release commands", visible: false },
      summary: {
        text: "Version 2.4.0 (invoice CSV export and the new rate limits) was tagged, released on GitHub and deployed to the home server, where the billing-api service was restarted. Its health page answers with the new version.",
        tryIt: ["Open https://billing.home.example.net/health: it should say 2.4.0.", "Run ssh home systemctl status billing-api: active (running), started a few minutes ago.", "Export an invoice as CSV from the storefront."],
        by: "Claude (helper agent)",
      },
      links: [
        { url: "https://billing.home.example.net", label: "billing.home.example.net", kind: "live", from: "deploy" },
        { url: "https://github.com/you/billing-api/releases/tag/v2.4.0", label: "Release v2.4.0", kind: "release", from: "deploy" },
        { url: "https://github.com/you/billing-api/actions/runs/1234567", label: "Build run", kind: "other", from: "deploy" },
      ],
      deploy: { version: "2.4.0", tags: ["v2.4.0"], where: ["the server \"home\" (ssh)", "the service billing-api"], check: ["Open https://billing.home.example.net and check that it shows the new work.", "curl -sI https://billing.home.example.net (expect 200)", "ssh home systemctl status billing-api", "The release page: https://github.com/you/billing-api/releases/tag/v2.4.0"] },
      commands: [
        { command: "git tag v2.4.0 && git push origin v2.4.0", outcome: "passed", kind: "push", output: " * [new tag]         v2.4.0 -> v2.4.0" },
        { command: "gh release create v2.4.0 --notes-file notes.md", outcome: "passed", kind: "release", output: "https://github.com/you/billing-api/releases/tag/v2.4.0" },
        { command: "ssh home 'cd /srv/billing-api && git pull && bun install && sudo systemctl restart billing-api'", outcome: "passed", kind: "deploy" },
      ],
      finalMessage: "Released and deployed 2.4.0.\n\n- Tag `v2.4.0` pushed, release at https://github.com/you/billing-api/releases/tag/v2.4.0\n- Deployed on `home`, service restarted, health check returns `{\"version\":\"2.4.0\"}`\n\nLive at https://billing.home.example.net",
      open: ["The database migration 0042 ran by hand on the server; it is not part of the deploy script yet."],
      model: "gpt-5-codex", durationMs: minutes(4), tokens: 58_000, toolCalls: 17,
      files: [{ path: "package.json", added: 1, removed: 1, change: "modified" }, { path: "CHANGELOG.md", added: 9, removed: 0, change: "modified" }], totals: { files: 2, added: 10, removed: 1 },
      commits: [{ sha: "a91f03c", subject: "2.4.0" }],
      tests: [{ command: "bun test", outcome: "passed", at: now - minutes(29), durationMs: 22_000 }],
      shots: { state: "none", note: "No screenshot could be taken: https://billing.home.example.net answers with JSON only, not a page." },
      parts: parts([]), diff: DEMO_DEPLOY_DIFF,
    }),
    "out-c1": base("out-c1", "Rewrite the checkout flow around the new cart", "Claude", now - minutes(8), {
      headline: "The checkout reads the new cart and takes three steps instead of five", work: { kind: "feature", why: "it changed what people see", visible: true },
      origin: { kind: "session", provider: "claude", sessionId: "s1", liveId: "claude:s1", project: STORE, cwd: STORE, source: "editor" },
      summary: { text: "The checkout now reads the new cart store, and the address, shipping and payment steps are one page with three sections.", tryIt: ["Run npm run dev and open http://localhost:5173/checkout.", "Go through a purchase with the test card 4242 4242 4242 4242."], by: "Claude (helper agent)" },
      finalMessage: "Rewrote the checkout around the new cart. Three steps instead of five; the old `useLegacyCart` hook is gone.",
      links: [{ url: "http://localhost:5173/checkout", label: "This computer (port 5173)", kind: "preview", from: "message" }],
      files: [{ path: "src/checkout/Checkout.tsx", added: 120, removed: 210, change: "modified" }, { path: "src/checkout/cart.ts", added: 40, removed: 12, change: "modified" }], totals: { files: 2, added: 160, removed: 222 },
      images: [{ name: "pictures/auto-desktop.png", caption: "Its server: Desktop, 1280 px wide", source: "auto", size: 98_000 }, { name: "pictures/auto-phone.png", caption: "Its server: Phone, 390 px wide", source: "auto", size: 64_000 }],
      shots: { state: "taken", note: "Switchyard took these itself after the work ended, from http://localhost:5173/checkout." },
      parts: parts(["pictures/auto-desktop.png", "pictures/auto-phone.png"]), diff: DEMO_DIFF, tokens: 420_000, durationMs: minutes(34),
    }),
    "out-x2": base("out-x2", "Ship the rate limits", "Codex", now - minutes(3), {
      headline: "Rate limits are live on the public API", work: { kind: "deploy", why: "it ran deploy or release commands", visible: false },
      origin: { kind: "session", provider: "codex", sessionId: "s2", liveId: "codex:s2", project: BILLING, cwd: BILLING, source: "terminal" },
      summary: { text: "The public API now allows 120 requests a minute per key; the limit is deployed to fly.io.", tryIt: ["curl -sI https://billing-api.fly.dev/v1/invoices (expect x-ratelimit-limit: 120)."], by: "Claude (helper agent)" },
      links: [{ url: "https://billing-api.fly.dev", label: "billing-api.fly.dev", kind: "live", from: "deploy" }],
      deploy: { version: "2.4.1", tags: [], where: ["Fly.io"], check: ["Open https://billing-api.fly.dev and check that it shows the new work.", "curl -sI https://billing-api.fly.dev (expect 200)"] },
      commands: [{ command: "fly deploy", outcome: "passed", kind: "deploy", output: "Visit your newly deployed app at https://billing-api.fly.dev/" }],
      finalMessage: "Deployed the rate limits: https://billing-api.fly.dev",
      files: [{ path: "src/middleware/limits.ts", added: 48, removed: 0, change: "added" }], totals: { files: 1, added: 48, removed: 0 },
      parts: parts([]), diff: DEMO_DEPLOY_DIFF, tokens: 151_000, durationMs: minutes(11),
    }),
  };
}

/** The task as the detail view reads it, and its report, for DEMO=1. Undefined when the path is not one of these. */
export function demoTaskApi(path: string, search: URLSearchParams): unknown {
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  const tasks = demoState({}).tasks as any[];
  const reports = demoReports(now);
  if (path === "/api/reports/sessions") {
    return { reports: Object.values(reports).filter((r: any) => r.origin).map((r: any) => ({
      id: r.taskId, liveId: r.origin.liveId, sessionId: r.origin.sessionId, provider: r.origin.provider, title: r.title, headline: r.headline, state: r.state, kind: r.work?.kind, at: r.taskEndedAt, project: r.origin.project, links: (r.links ?? []).slice(0, 3), pictures: r.images.length, files: r.totals.files,
    })) };
  }
  const detail = path.match(/^\/api\/tasks\/([\w-]+)$/);
  if (detail) {
    const task = tasks.find((t) => t.id === detail[1]);
    return task && { ...task, log: demoLog(task), changes: [], output: "" };
  }
  const report = path.match(/^\/api\/tasks\/([\w-]+)\/report(?:\/(\w+))?$/);
  if (!report) return undefined;
  const made = reports[report[1]!];
  if (!made) return { report: null, summary: "", canMake: false };
  if (report[2] === "file") {
    const name = search.get("name") ?? "";
    if (name.endsWith(".png")) {
      const hangout = report[1] === "d8" || report[1] === "out-c1";
      const file = hangout ? join(import.meta.dir, "demo-shots", name.includes("phone") ? "hangout-phone.png" : "hangout-desktop.png") : join(import.meta.dir, "..", "docs", "images", name.includes("phone") ? "phone.png" : "desktop-map.png");
      return { dataUrl: `data:image/png;base64,${readFileSync(file).toString("base64")}` };
    }
    return { text: name === "changes.diff" ? made.diff : name === "log.md" ? DEMO_LOG : "$ bun test checkout\npassed (exit code 0) after 6 s\n\n 14 pass\n 0 fail\nRan 14 tests across 2 files. [6.12s]", type: "text/plain" };
  }
  if (report[2]) return { ok: true, path: "C:\\Users\\you\\Downloads\\Switchyard report.html", folder: "C:\\Users\\you\\Downloads" };
  const { diff: _diff, ...shown } = made;
  return { canMake: true, summary: "", report: { prompt: shown.title, ...shown } };
}

/** The Versions page with made-up but typical findings: one adapter just updated, a CLI waiting for its windows to close. */
export function demoToolchain(): any {
  const now = Date.now();
  const zed = "C:\\Users\\you\\AppData\\Local\\Zed\\external_agents\\registry";
  const mine = "C:\\Users\\you\\.switchyard\\adapters";
  const tool = (over: object) => ({ installed: [], state: "up-to-date", notes: "", checkedAt: now, auto: true, canUpdate: true, ...over });
  return {
    auto: true, checkHours: 6, checkedAt: now - minutes(3), checking: false, probing: false,
    tools: [
      tool({ id: "claude-agent-acp", label: "Claude adapter", kind: "adapter", agent: "claude", current: "0.119.1", latest: "0.119.1", notes: "https://github.com/agentclientprotocol/claude-agent-acp/releases", rollbackTo: "0.119.0",
        detail: "New tasks start 0.119.1 (Switchyard's copy).",
        installed: [{ path: `${mine}\\claude-agent-acp\\0.119.1`, version: "0.119.1", method: "switchyard", active: true }, { path: `${mine}\\claude-agent-acp\\0.119.0`, version: "0.119.0", method: "switchyard", active: false }, { path: `${zed}\\npx\\claude-acp`, version: "0.118.1", method: "zed-npx", active: false }, { path: `${zed}\\claude-acp\\v_0.108.1`, version: "0.108.1", method: "zed", active: false }] }),
      tool({ id: "codex-acp", label: "Codex adapter", kind: "adapter", agent: "codex", current: "2.12.1", latest: "2.16.1", state: "update-available", notes: "https://github.com/agentclientprotocol/codex-acp/releases",
        detail: "New tasks start 2.12.1 (Zed's copy).", command: "npm install @agentclientprotocol/codex-acp@2.16.1 --prefix ...",
        installed: [{ path: `${zed}\\npx\\codex-acp`, version: "2.12.1", method: "zed-npx", active: true }] }),
      tool({ id: "cursor-acp", label: "Cursor adapter", kind: "adapter", agent: "cursor", state: "not-installed", canUpdate: false, notes: "https://cursor.com/changelog", detail: "Comes with the Cursor agent." }),
      tool({ id: "claude-code", label: "Claude Code", kind: "cli", agent: "claude", current: "2.1.352", latest: "2.1.355", state: "waiting", notes: "https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md",
        installed: [{ path: "C:\\Users\\you\\.local\\bin\\claude.exe", version: "2.1.352", method: "native", active: true }], command: "claude update",
        detail: "Waiting: Claude Code is running (4 processes); Windows cannot replace a program while it runs. Tried again every few minutes." }),
      tool({ id: "codex-cli", label: "Codex CLI", kind: "cli", agent: "codex", current: "0.169.0", latest: "0.179.0", state: "update-available", notes: "https://github.com/openai/codex/releases", command: "npm install -g @openai/codex@0.179.0 --prefix C:\\nvm4w\\nodejs",
        installed: [{ path: "C:\\nvm4w\\nodejs\\codex.cmd", version: "0.169.0", method: "npm", prefix: "C:\\nvm4w\\nodejs", active: true }, { path: "C:\\Users\\you\\AppData\\Roaming\\npm\\codex.cmd", version: "0.42.0", method: "npm", active: false, note: "Not first on PATH, so it is not the one that runs. Left as it is." }] }),
      tool({ id: "cursor-cli", label: "Cursor agent", kind: "cli", agent: "cursor", state: "not-installed", notes: "https://cursor.com/changelog", command: "powershell -Command irm 'https://cursor.com/install?win32=true' | iex", detail: "Install runs Cursor's official installer for Windows." }),
    ],
    models: [
      { agent: "claude", label: "Claude", adapter: "claude-agent-acp 0.119.1 (Switchyard's copy)", probedAt: now - minutes(2), current: "opus",
        models: [["default", "Default (recommended)"], ["opus", "Opus 5.6", true], ["claude-opus-5-5", "Opus 5.5"], ["fable", "Fable 5.2"], ["sonnet", "Sonnet 5.6", true], ["claude-sonnet-5-5", "Sonnet 5.5"], ["haiku", "Haiku 5.5"], ["claude-opus-4-8", "Opus 4.8"]].map(([value, name, isNew]) => ({ value, name, isNew: Boolean(isNew) })) },
      { agent: "codex", label: "Codex", adapter: "codex-acp 2.12.1 (Zed's copy)", probedAt: now - minutes(2), current: "gpt-6.3-astra",
        models: [["gpt-6.3-astra", "6.3 Astra"], ["gpt-6.2-astra", "6.2 Astra"], ["gpt-6.2-sol", "6.2 Sol"], ["gpt-6.1-terra", "6.1 Terra"], ["gpt-5.6-sol", "5.6 Sol"]].map(([value, name]) => ({ value, name, isNew: false })) },
      { agent: "cursor", label: "Cursor", models: [] },
    ],
    log: [
      { at: now - minutes(9), tool: "claude-agent-acp", level: "info", text: "Updating Claude adapter from 0.119.0 to 0.119.1: npm install @agentclientprotocol/claude-agent-acp@0.119.1 --prefix ..." },
      { at: now - minutes(6), tool: "claude-agent-acp", level: "out", text: "added 108 packages in 5m" },
      { at: now - minutes(6), tool: "claude-agent-acp", level: "ok", text: "Claude adapter: Updated to 0.119.1." },
      { at: now - minutes(2), tool: "claude", level: "info", text: "Claude offers 15 models: Default (recommended), Opus 5.6, Opus 5.5, Fable 5.2, Sonnet 5.6, Sonnet 5.5, Haiku 5.5, ..." },
      { at: now - minutes(1), tool: "claude-code", level: "info", text: "Claude Code 2.1.355: waiting, Claude Code is running (4 processes)." },
    ],
  };
}
