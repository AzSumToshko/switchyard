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
