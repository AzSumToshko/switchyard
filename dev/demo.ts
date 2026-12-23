// Made-up work for looking at the desktop UI without anyone's real projects in it: screenshots
// for the README, and states that are hard to get on demand (a permission request, a clash, a limit
// about to run out). Used by dev/ui-dev.ts when DEMO=1.
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
        permission: { toolCall: { title: "Run: bun test invoices" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } }),
      task("d2", "Export button on the invoices page", "codex", "running", web, "storefront", 9, { kind: "ui", filesChanged: ["src/pages/Invoices.tsx"], usage: { totalTokens: 96_000 },
        waits: [{ id: "call_t1", kind: "test", label: "bun test src/pages", detail: "bun test src/pages --coverage", since: now - seconds(134) }] }),
      task("d3", "Review the export button", "claude", "running", web, "storefront", 3, { reviewOf: "d2", parentId: "d2", usage: { totalTokens: 31_000 } }),
      task("d4", "Schema migration for exports", "codex", "running", api, "billing-api", 6, { planId: "p1", kind: "backend", filesChanged: ["migrations/0042_exports.sql"], usage: { totalTokens: 58_000 }, phase: "checking",
        waits: [{ id: "d4:check", kind: "check", label: "Check: bun run typecheck && bun test", detail: "bun run typecheck && bun test", since: now - seconds(41) }] }),
      task("d5", "Tidy the checkout copy", "codex", "done", web, "storefront", 42, { endedAt: now - minutes(21), kind: "docs", filesChanged: ["src/checkout/copy.ts", "src/pages/Invoices.tsx"], worktree: { state: "active", repo: web }, usage: { totalTokens: 44_000 } }),
      task("d7", "Audit the checkout on phones", "codex", "running", web, "storefront", 5, { kind: "review", manager: "claude", managerSession: "claude:s1", usage: { totalTokens: 44_000 } }),
      task("d6", "Fix the flaky cart test", "claude", "done", web, "storefront", 95, { endedAt: now - minutes(70), kind: "tests", filesChanged: ["tests/cart.test.ts"], usage: { totalTokens: 73_000 } }),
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
      { id: "a", title: "Schema migration for exports", prompt: "", kind: "backend", agent: "codex", dependsOn: [], state: "running", taskId: "d4" },
      { id: "b", title: "Backfill job", prompt: "", kind: "backend", agent: "codex", dependsOn: ["a"], state: "waiting" },
      { id: "c", title: "Review everything", prompt: "", kind: "review", agent: "claude", dependsOn: ["a", "b"], state: "waiting" },
    ] }],
    usage: [
      { provider: "claude", status: "ok", fetchedAt: now, windows: [window("session", "Session (5h)", 0.91, 1.2, { exhaustsAt: now + minutes(18) }), window("week", "Weekly (all models)", 0.47, 80)] },
      { provider: "codex", status: "ok", fetchedAt: now, windows: [window("session", "Session (5h)", 0.3, 3.5), window("week", "Weekly", 0.22, 120)] },
    ],
  };
}

/** Jarvis as the sidebar and Settings show it: "listening" (the default), "ask" (waiting for a yes) or "off". */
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

/** Every state of Jarvis's picture (ui/src/components/jarvis-avatar/state.ts), as the daemon would report it. */
export const DEMO_JARVIS = ["sleeping", "woken", "listening", "thinking", "speaking", "confirm", "acting", "done", "error", "muted", "starting", "offline"];

/** Jarvis held in one state, or going through all of them, a few seconds each ("cycle"). */
export function demoJarvis(wanted: string): any {
  const now = Date.now();
  const state = wanted === "cycle" ? DEMO_JARVIS[Math.floor(now / 4000) % DEMO_JARVIS.length]! : wanted;
  const base = { ...demoVoice(), heard: null as unknown, reply: null as unknown };
  const heard = { text: "stop the invoice export", lang: "en", at: now - 4000 };
  const quiet = { now, changedAt: now, wokeAt: null, speech: null, deed: null, failedAt: null };
  const said = "Three tasks are running. The invoice export is waiting for your approval.";
  // The same sentence over and over, with a loudness made up from its letters.
  const speech = { text: said, at: now - (now % 6000), playAt: now - (now % 6000), stepMs: 80, levels: [...said].map((c) => (/[aeiou]/i.test(c) ? 9 : /[a-z]/i.test(c) ? 4 : 0)).join("") };
  switch (state) {
    case "woken": return { ...base, state: "heard", mode: "command", signals: { ...quiet, wokeAt: now } };
    case "listening": return { ...base, state: "heard", mode: "command", partial: "stop the invoice", signals: quiet };
    case "thinking": return { ...base, state: "thinking", heard, signals: quiet };
    case "speaking": return { ...base, state: "speaking", heard: { ...heard, text: "what is running?" }, reply: { text: said, lang: "en", at: now }, signals: { ...quiet, speech } };
    case "confirm": return { ...base, state: "listening", mode: "followup", heard, reply: { text: "Shall I stop Add CSV export to invoices?", lang: "en", at: now },
      pending: { question: "Shall I stop “Add CSV export to invoices”?", action: "stop_task", expiresAt: now + (wanted === "cycle" ? 24_000 - (now % 4000) * 2 : 20_000) }, signals: quiet };
    case "acting": return { ...base, state: "listening", heard, signals: { ...quiet, deed: { kind: "stop_task", at: now, endedAt: null, ok: false } } };
    case "done": return { ...base, state: "listening", heard, reply: { text: "Stopped.", lang: "en", at: now }, signals: { ...quiet, deed: { kind: "stop_task", at: now - 1500, endedAt: now - 1400, ok: true } } };
    case "error": return { ...base, state: "listening", heard, reply: { text: "That did not work: the task has finished.", lang: "en", at: now }, signals: { ...quiet, deed: { kind: "stop_task", at: now - 1500, endedAt: now - 1400, ok: false } } };
    case "muted": return { ...base, state: "muted", muted: true, signals: quiet };
    case "starting": return { ...base, state: "starting", signals: quiet };
    case "offline": return { ...base, state: "failed", error: "The microphone could not be opened.", signals: quiet };
    default: return { ...base, signals: quiet };
  }
}

export function demoVoice(mode = "listening"): any {
  const now = Date.now();
  const base = {
    enabled: mode !== "off", muted: false, mode: "wake", installed: true, problem: null, error: null, device: "cuda", compute: "int8_float16",
    model: "large-v3-turbo", mic: "Microphone (USB Audio)", gpuNote: null, tts: "piper", partial: null, restarts: 0,
    install: { state: "idle", step: "", progress: null, message: "" }, dir: "C:\\Users\\you\\.switchyard\\voice",
  };
  if (mode === "off") return { ...base, state: "off" };
  if (mode === "ask") {
    return { ...base, state: "listening", mode: "followup", heard: { text: "спри експорта на фактурите", lang: "bg", at: now - 4000 },
      reply: { text: "Да спра ли задачата „Add CSV export to invoices“?", lang: "bg", at: now - 2500, action: "stop_task" },
      pending: { question: "Да спра ли задачата „Add CSV export to invoices“?", action: "stop_task", expiresAt: now + 25_000 } };
  }
  return { ...base, state: "listening", heard: { text: "какво работи в момента?", lang: "bg", at: now - 9000 },
    reply: { text: "Работят три задачи: експортът на фактури чака одобрение, бутонът за експорт и прегледът му вървят.", lang: "bg", at: now - 6000, action: "none" }, pending: null };
}

// ---- a finished task's report (src/report.ts makes the real ones) ----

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

/** The task as the detail view reads it, and its report, for DEMO=1. Undefined when the path is not one of these. */
export function demoTaskApi(path: string, search: URLSearchParams): unknown {
  const tasks = demoState({}).tasks as any[];
  const detail = path.match(/^\/api\/tasks\/(\w+)$/);
  if (detail) {
    const task = tasks.find((t) => t.id === detail[1]);
    return task && { ...task, log: [], changes: [], output: "" };
  }
  const report = path.match(/^\/api\/tasks\/(\w+)\/report(?:\/(\w+))?$/);
  if (!report) return undefined;
  const task = tasks.find((t) => t.id === report[1]);
  if (!task || !["done", "failed"].includes(task.status)) return { report: null, summary: "", canMake: false };
  if (report[2] === "file") {
    const name = search.get("name") ?? "";
    if (name.endsWith(".png")) {
      const file = name.includes("phone") ? "phone.png" : "desktop-map.png";
      return { dataUrl: `data:image/png;base64,${readFileSync(join(import.meta.dir, "..", "docs", "images", file)).toString("base64")}` };
    }
    return { text: name === "changes.diff" ? DEMO_DIFF : name === "log.md" ? DEMO_LOG : "$ bun test checkout\npassed (exit code 0) after 6 s\n\n 14 pass\n 0 fail\nRan 14 tests across 2 files. [6.12s]", type: "text/plain" };
  }
  if (report[2]) return { ok: true, path: "C:\\Users\\you\\Downloads\\Switchyard report.html", folder: "C:\\Users\\you\\Downloads" };
  const now = Date.now();
  const files = [
    { path: "src/checkout/copy.ts", added: 3, removed: 3, change: "modified" },
    { path: "src/pages/Invoices.tsx", added: 1, removed: 1, change: "modified" },
  ];
  const part = (name: string, title: string, list: string[], state = "ok", note?: string) => ({ name, title, state, note, files: list.map((file) => ({ name: file, type: "", size: 4200 })) });
  return {
    canMake: true,
    summary: "",
    report: {
      format: 1, taskId: task.id, title: task.title, state: "ready", taskStatus: task.status, taskEndedAt: task.endedAt, createdAt: now - minutes(20), updatedAt: now - minutes(20), attempts: 1,
      headline: "Shortened the checkout labels and the export button",
      summary: {
        text: "Four labels on the checkout page are shorter now, with the same meaning, and the invoices page's export button reads \"Export CSV\". No behaviour changed. The checkout tests pass.",
        tryIt: ["Open the checkout page with an item in the cart and read the labels.", "Empty the cart and check the empty-cart message.", "Run bun test checkout."],
        by: "Claude (helper agent)",
      },
      agent: "Codex", model: "gpt-5-codex", effort: "medium", prompt: task.prompt, startedAt: task.startedAt, durationMs: minutes(21), tokens: 44_000, turns: 1, toolCalls: 12,
      files, totals: { files: 2, added: 4, removed: 4 }, commits: [],
      check: { command: "bun test checkout", status: "passed", exitCode: 0, durationMs: 6100 },
      tests: [{ command: "bun test checkout", outcome: "passed", at: now - minutes(22), durationMs: 6400 }, { command: "bunx tsc --noEmit", outcome: "passed", at: now - minutes(22), durationMs: 9100 }],
      images: [
        { name: "pictures/after-auto.png", caption: "The preview page when it finished", source: "auto", size: 210_000 },
        { name: "pictures/agent-phone.png", caption: "Checkout on a phone, after the change", source: "agent", size: 180_000 },
      ],
      parts: [
        part("summary", "Summary", ["summary.md"]), part("changes", "Changes", ["changes.diff"]), part("checks", "Checks and tests", ["check.txt", "tests.json"]),
        part("pictures", "Pictures", ["pictures/after-auto.png", "pictures/agent-phone.png"]), part("log", "Activity log", ["log.jsonl", "log.md"]), part("export", "Single-file report", ["report.html"]),
      ],
      dir: "C:\\Users\\you\\.switchyard\\reports\\d5",
    },
  };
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
