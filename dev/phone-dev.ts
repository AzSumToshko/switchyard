// Serves the phone page against made-up data, for looking at it in a desktop browser:
//   bun dev/phone-dev.ts   then open http://127.0.0.1:47618/ (PORT=<n> for another port)
// Nothing here talks to the real service. Plans take a few seconds to "write", schedules are kept in memory.
//
// The page is built from ui/src into a folder of this server's own, and built again when it is
// asked for after a source file changed: edit, then reload.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "../ui/build";
import { readNotifications } from "../src/config";
import { demoConfig, demoPhoneSettings } from "./demo-settings";
import { AGENT_CHOICES, FOUR_CHOICES, giving, openAsks, voiceBrief } from "./phone-dev-giving";
import { parseDiff } from "../src/phonediff"; // seeing and deciding

const port = Number(process.env.PORT) || 47618;
const source = join(import.meta.dir, "..", "ui");
const out = join(tmpdir(), `switchyard-phone-dev-${port}`);
/** The newest change under ui/ that a build would pick up. */
function newest(dir: string): number {
  let latest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "dist" || entry.name === "node_modules") continue;
    const path = join(dir, entry.name);
    latest = Math.max(latest, entry.isDirectory() ? newest(path) : statSync(path).mtimeMs);
  }
  return latest;
}
let builtAt = 0;
let building: Promise<unknown> | null = null;
let buildError = "";
async function fresh(): Promise<void> {
  const changed = newest(source);
  if (changed <= builtAt) return;
  building ??= build({ dev: true, out }).then(() => { buildError = ""; }, (err) => { buildError = String(err?.message ?? err); }).finally(() => { builtAt = changed; building = null; });
  await building;
}
await fresh();
const page = () => readFileSync(join(out, "phone", "index.html"), "utf8");
const now = Date.now();
const projects = [{ name: "Switchyard", path: "C:\\work\\switchyard" }, { name: "billing-api", path: "C:\\work\\opengym" }];
const schedules: any[] = [{ id: "s1", name: "Nightly review", enabled: true, when: "Monday to Friday at 18:30", project: "billing-api", nextRunAt: now + 5 * 3_600_000, lastRunAt: now - 19 * 3_600_000 }];
const plans: any[] = [];
const drafts = new Map<string, { at: number; goal: string; cwd: string }>();
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const steps = [
  { title: "Add the export endpoint", prompt: "Add GET /export that streams the member list as CSV. Keep the existing auth middleware. Cover it with a test.", kind: "backend", agent: "claude", after: [] },
  { title: "Add the Export button to the invoices page", prompt: "Add an Export button to the members page toolbar that downloads the CSV from GET /export.", kind: "frontend", agent: "codex", after: [0] },
  { title: "Review both changes together", prompt: "Review the endpoint and the button as one change. Report bugs only.", kind: "review", agent: "auto", after: [0, 1] },
];
// What the map is drawn from: an approval, two agents in one file, work stopped by a limit, work waiting to be applied, a plan, a watched session.
const tasks: any[] = [
  { id: "t1", title: "Add CSV export endpoint", status: "needs_approval", agent: "claude", kind: "backend", active: true, project: "billing-api", manager: "you", createdAt: now - 14 * 60_000, startedAt: now - 14 * 60_000, lastAt: now - 20_000, ask: "Run: bun test api", askId: "a1", askDetail: "bun test api --timeout 60000 --coverage", askOptions: FOUR_CHOICES, files: ["api/export.ts", "api/routes.ts"], tokens: 180_000 },
  { id: "t2", title: "Export button on the invoices page", status: "running", agent: "codex", kind: "frontend", active: true, project: "billing-api", manager: "you", createdAt: now - 9 * 60_000, startedAt: now - 9 * 60_000, lastAt: now - 5 * 60_000, files: ["api/routes.ts"], isolated: true, activity: "Running the project's check", waits: [{ id: "t2:check", kind: "check", label: "Check: bun test", detail: "bun run typecheck && bun test", since: now - 41_000 }] },
  { id: "t3", title: "Refactor the totals module", status: "done", agent: "claude", active: false, project: "storefront", manager: "you", createdAt: now - 50 * 60_000, endedAt: now - 30 * 60_000, limitHit: { at: now - 30 * 60_000 }, canResume: true, files: [] },
  { id: "t4", title: "Tidy the README", status: "done", agent: "codex", active: false, project: "storefront", manager: "you", createdAt: now - 40 * 60_000, endedAt: now - 20 * 60_000, pending: true, isolated: true, files: ["README.md"] },
  { id: "t5", title: "Schema migration", status: "running", agent: "claude", active: true, project: "billing-api", manager: "you", createdAt: now - 3 * 60_000, startedAt: now - 3 * 60_000, lastAt: now - 4000, planId: "pd", files: [] },
  { id: "t6", title: "Translate the strings", status: "done", agent: "codex", active: false, project: "billing-api", manager: "you", createdAt: now - 3 * 3_600_000, endedAt: now - 2 * 3_600_000, files: [] },
];
const live: any[] = [
  { id: "live:1", provider: "claude", kind: "session", title: "Checkout flow rewrite", state: "working", activity: "Edit cart.ts", project: "storefront", source: "editor", lastAt: now - 3000, tokens: 420_000, files: ["web/cart.ts"], canStop: true,
    waits: [
      { id: "w1", kind: "build", label: "Build the storefront", detail: "cd web && npm run build 2>&1 | tail -40", since: now - 188_000 },
      { id: "w2", kind: "command", label: "Dev server for screenshots", detail: "npm run dev -- --port 5173", since: now - 9 * 60_000, background: true },
    ] },
  { id: "live:2", provider: "claude", kind: "subagent", parentId: "live:1", title: "Independent review of the cart", state: "working", activity: "Read cart.test.ts", project: "storefront", source: "editor", startedAt: now - 6 * 60_000, lastAt: now - 2000, files: [], canStop: true,
    waits: [{ id: "w3", kind: "test", label: "bun test cart", detail: "bun test tests/cart.test.ts", since: now - 52_000 }] },
  { id: "live:3", provider: "codex", kind: "session", title: "Rate limits for the public API", state: "waiting", project: "billing-api", source: "terminal", lastAt: now - 4 * 60_000, tokens: 151_000, files: [], canStop: true, canDismiss: true, canContinue: true },
];
const SESSION_REPORT = {
  state: "ready", title: "Ship the rate limits", work: "deploy", agent: "Codex", headline: "Rate limits are live on the public API",
  summary: "The public API now allows 120 requests a minute per key; the limit is deployed to fly.io.",
  links: [{ url: "https://billing-api.fly.dev", label: "billing-api.fly.dev", kind: "live" }],
  deploy: { version: "2.4.1", tags: [], where: ["Fly.io"], check: ["curl -sI https://billing-api.fly.dev (expect 200)"] },
  tryIt: ["curl -sI https://billing-api.fly.dev/v1/invoices and look for x-ratelimit-limit: 120."], finalMessage: "Deployed the rate limits: https://billing-api.fly.dev",
  totals: { files: 1, added: 48, removed: 0 }, tests: [], images: [], failed: [], shots: { state: "none", note: "No screenshot could be taken: the API answers with JSON only, not a page." },
};
const usage = [{ provider: "claude", status: "ok", windows: [{ label: "5-hour", used: 0.91, exhaustsAt: now + 18 * 60_000 }] }, { provider: "codex", status: "ok", windows: [{ label: "5-hour", used: 0.3 }] }];
const watches = new Set<string>(["live:1"]);
const demoPlan = { id: "pd", goal: "Invoice export end to end", state: "running", project: "billing-api", merged: 0, steps: [
  { title: "Schema migration", state: "running", taskId: "t5", after: [] }, { title: "Backfill job", state: "waiting", after: [0] }, { title: "Review everything", state: "waiting", after: [0, 1] }] };
const offered = () => {
  const note = `${process.env.APK ?? ""}.version`;
  const version = process.env.APK_VERSION ?? (existsSync(note) ? readFileSync(note, "utf8").trim() : "");
  const [x = 0, y = 0, z = 0] = version.split(".").map(Number);
  return process.env.APK && version ? { version, code: x * 10000 + y * 100 + z } : null;
};
// ---- coordination: claims, a clash and messages in billing-api ----
const coord = [{
  root: "C:\\work\\opengym", name: "billing-api",
  claims: [
    { id: "c1", agent: "task:t1", title: "Add CSV export endpoint", shown: "api/export.ts", reason: "the new /export route", until: now + 22 * 60_000 },
    { id: "c2", agent: "task:t5", title: "Schema migration", shown: "api/limits.ts", reason: "exports need a larger limit", until: now + 27 * 60_000 },
    { id: "c3", agent: "live:3", title: "Rate limits for the public API", shown: "api/limits.ts", reason: "rate limits", until: now + 12 * 60_000 },
  ],
  conflicts: [{ file: "limits.ts", agents: ["task:t5", "live:3"], titles: ["Schema migration", "Rate limits for the public API"], kind: "claimed" }],
  peers: [{ id: "task:t1", title: "Add CSV export endpoint" }, { id: "task:t2", title: "Export button on the invoices page" }, { id: "task:t5", title: "Schema migration" }, { id: "live:3", title: "Rate limits for the public API" }],
  messages: [
    { at: now - 6 * 60_000, from: "Switchyard", to: "Rate limits for the public API", text: "Schema migration (task:t5) wants to change api/limits.ts, which you claimed (\"rate limits\"). Answer it with send.", system: true },
    { at: now - 5 * 60_000, from: "Rate limits for the public API", to: "Schema migration", text: "I am done with limits.ts in two minutes; I will release it then." },
  ],
}];
// ---- seeing and deciding ----
// A finished task with a report and five changed files, one that is working with output arriving, a
// failed one, two agents that did the same work, a review, and the computer's own facts.
const long = Array.from({ length: 2600 }, (_, i) => `+  { id: ${i}, name: "Member ${i}", plan: "${["monthly", "yearly", "day pass"][i % 3]}" },`).join("\n");
const DEMO_DIFF = `diff --git a/web/src/components/checkout/OrderSummary.tsx b/web/src/components/checkout/OrderSummary.tsx
--- a/web/src/components/checkout/OrderSummary.tsx
+++ b/web/src/components/checkout/OrderSummary.tsx
@@ -14,9 +14,13 @@ export function OrderSummary({ cart }: { cart: Cart }) {
   const { currency } = useStore();
-  const total = cart.items.reduce((sum, item) => sum + item.price * item.quantity, 0);
+  // Whole cents all the way: 0.1 + 0.2 is not 0.3, and the invoice showed it.
+  const total = cart.items.reduce((sum, item) => sum + toCents(item.price) * item.quantity, 0);
+  const discount = cart.voucher ? Math.round(total * cart.voucher.share) : 0;
   return (
     <section className="summary" aria-labelledby="summary-title">
-      <h2 id="summary-title">Total: {total}</h2>
+      <h2 id="summary-title">{t("checkout.total", { amount: formatCents(total - discount, currency) })}</h2>
+      {discount > 0 ? <p className="saved">{t("checkout.saved", { amount: formatCents(discount, currency) })}</p> : null}
     </section>
   );
 }
diff --git a/web/src/lib/money.ts b/web/src/lib/money.ts
new file mode 100644
--- /dev/null
+++ b/web/src/lib/money.ts
@@ -0,0 +1,9 @@
+/** An amount in whole cents, so that adding never loses a cent. */
+export const toCents = (amount: number): number => Math.round(amount * 100);
+
+export function formatCents(cents: number, currency: string): string {
+  return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(cents / 100);
+}
diff --git a/web/src/lib/legacy/round.ts b/web/src/lib/legacy/round.ts
deleted file mode 100644
--- a/web/src/lib/legacy/round.ts
+++ /dev/null
@@ -1,3 +0,0 @@
-export function round(value: number) {
-  return Math.floor(value * 100) / 100;
-}
diff --git a/web/public/icons/voucher.png b/web/public/icons/voucher.png
new file mode 100644
Binary files /dev/null and b/web/public/icons/voucher.png differ
diff --git a/web/test/fixtures/a-very-long-folder-name/members-with-every-kind-of-plan.ts b/web/test/fixtures/a-very-long-folder-name/members-with-every-kind-of-plan.ts
new file mode 100644
--- /dev/null
+++ b/web/test/fixtures/a-very-long-folder-name/members-with-every-kind-of-plan.ts
@@ -0,0 +1,2602 @@
+export const members = [
${long}
+];
`;
const demoFiles = parseDiff(DEMO_DIFF);
/** Work discarded in the preview has no files any more. */
const gone = new Set<string>();
tasks.push(
  { id: "s1", title: "Fix the checkout total when a voucher is used", status: "done", agent: "claude", kind: "frontend", active: false, project: "storefront", manager: "you", createdAt: now - 26 * 60_000, startedAt: now - 26 * 60_000, endedAt: now - 8 * 60_000, pending: true, isolated: true, files: ["OrderSummary.tsx", "money.ts"], tokens: 212_000 },
  { id: "s2", title: "Add search to the member list", status: "running", agent: "claude", kind: "frontend", active: true, project: "storefront", manager: "you", createdAt: now - 6 * 60_000, startedAt: now - 6 * 60_000, lastAt: now - 1000, files: ["web/src/members/List.tsx"], isolated: true, activity: "Edit List.tsx", tokens: 88_000 },
  { id: "s3", title: "Upgrade the payment library", status: "failed", agent: "codex", kind: "backend", active: false, project: "billing-api", manager: "you", createdAt: now - 95 * 60_000, startedAt: now - 95 * 60_000, endedAt: now - 81 * 60_000, files: ["package.json"], tokens: 61_000 },
  { id: "s4", title: "Fix the checkout total when a voucher is used", status: "done", agent: "codex", kind: "frontend", active: false, project: "storefront", manager: "you", createdAt: now - 26 * 60_000, startedAt: now - 26 * 60_000, endedAt: now - 15 * 60_000, pending: true, isolated: true, files: ["OrderSummary.tsx"], tokens: 97_000 },
  { id: "s5", title: "Review: Fix the checkout total when a voucher is used", status: "done", agent: "codex", kind: "review", active: false, project: "storefront", manager: "you", createdAt: now - 7 * 60_000, startedAt: now - 7 * 60_000, endedAt: now - 4 * 60_000, files: [], tokens: 18_000 },
);
const older = Array.from({ length: 34 }, (_, i) => ({ id: `o${i}`, title: ["Shorten the labels on the settings page", "Find out why the nightly export is slow", "Write tests for the refund rules", "Rename the invoice module"][i % 4]!, status: i % 7 === 3 ? "failed" : i % 9 === 5 ? "cancelled" : "done", agent: i % 3 ? "claude" : "codex", kind: "backend", active: false, project: i % 2 ? "storefront" : "billing-api", manager: "you", createdAt: now - (6 + i * 5) * 3_600_000, endedAt: now - (5 + i * 5) * 3_600_000, files: ["a"], tokens: 20_000 + i * 3000 }));
live[0].asked = "The checkout still loses the cart when the user goes back from the payment page. Find out why, fix it, and add a test that fails without the fix."; live[0].model = "opus"; live[0].branch = "fix/checkout-back"; live[0].startedAt = now - 47 * 60_000;
let demoStop: { since: number; reason: string; byPhone: boolean } | undefined;
// Extra facts for the shared usage readings: how long each window is, so its pace can be said.
Object.assign(usage[0]!, { plan: "max" }); Object.assign(usage[0]!.windows[0]!, { windowMs: 5 * 3_600_000, resetsAt: now + 2 * 3_600_000 });
(usage[0]!.windows as any[]).push({ label: "Weekly", used: 0.44, windowMs: 7 * 86_400_000, resetsAt: now + 3 * 86_400_000 });
Object.assign(usage[1]!, { plan: "plus", status: "estimated", fetchedAt: now - 12 * 60_000 }); Object.assign(usage[1]!.windows[0]!, { windowMs: 5 * 3_600_000, resetsAt: now + 3 * 3_600_000 });
const SEARCH_STEPS: [string, string, object][] = [
  ["read", "Read web/src/members/List.tsx", { args: '{"file_path":"web/src/members/List.tsx"}', result: "export function List({ members }) {\n  return <ul>…</ul>;\n}" }],
  ["execute", "Run: rg -n \"members\" web/src --glob '*.tsx'", { command: "rg -n \"members\" web/src --glob '*.tsx' | head -40", result: "web/src/members/List.tsx:4:export function List({ members }: Props) {\nweb/src/members/Page.tsx:11:  const members = useMembers();" }],
  ["edit", "Edit web/src/members/List.tsx", { args: '{"file_path":"web/src/members/List.tsx","old_string":"<ul>","new_string":"<input type=\\"search\\" …"}' }],
  ["execute", "Run: bun test members", { command: "API_TOKEN=[redacted] bun test members", result: "✕ filters by name\n  expected 1, got 3\n\n 4 pass\n 1 fail" }],
  ["edit", "Edit web/src/members/List.tsx", { args: '{"file_path":"web/src/members/List.tsx"}' }],
];
/** The conversation of a demo task. The working one gets a new step every few seconds. */
function demoLog(id: string): any[] {
  const task = tasks.find((t) => t.id === id);
  const start = task?.startedAt ?? now - 3_600_000;
  if (id !== "s2") return [
    { t: start, type: "user", text: task?.title ?? "" }, { t: start + 4000, type: "thought", text: "The total is added up in floating point. I should look at how the voucher is taken off." },
    ...SEARCH_STEPS.slice(0, 3).map(([kind, text], i) => ({ t: start + 10_000 + i * 9000, type: "tool", kind, text, status: "completed", step: `${id}-${i}`, opens: true, endedAt: start + 10_000 + i * 9000 + 2600 })),
    { t: start + 60_000, type: "user", from: "check", text: "The project's check failed:\n\nbun test\n1 fail" },
    { t: start + 70_000, type: id === "s3" ? "error" : "text", text: id === "s3" ? "The registry refused the new version: 403 Forbidden." : "The total is now kept in whole cents and the voucher is taken off once, after adding up. The old rounding helper is gone, since nothing used it any more." }];
  const steps = 6 + Math.floor((Date.now() - now) / 5000);
  const at = (i: number) => Date.now() - (steps - i) * 5000;
  return [{ t: start, type: "user", text: "Add a search box above the member list. It filters by name and by plan while the user types." }, { t: start + 2000, type: "thought", text: "Let me look at the list first." },
    { t: start + 5000, type: "text", text: "I will look at how the list gets its members, then add the box and a test." },
    ...Array.from({ length: steps }, (_, i) => { const [kind, text] = SEARCH_STEPS[i % 5]!; const last = i === steps - 1; return { t: at(i), type: "tool", kind, text, status: last ? "in_progress" : i % 5 === 3 ? "failed" : "completed", step: `s2-${i}`, opens: true, endedAt: last ? undefined : at(i) + 3100 }; })];
}
const rivals = () => ["s1", "s4"].map((id) => tasks.find((t) => t.id === id)!).map((t) => ({ id: t.id, agent: t.agent, model: t.agent === "claude" ? "opus" : "gpt-5-codex", status: t.status, active: false, startedAt: t.startedAt, endedAt: t.endedAt, check: t.id === "s1" ? "passed" : "failed", tokens: t.tokens, cost: t.id === "s1" ? 1.84 : 0.61, toolCalls: 21, files: t.id === "s1" ? 5 : 1, summary: t.id === "s1" ? "5 files changed, 2617 insertions(+), 5 deletions(-)" : "1 file changed, 2 insertions(+), 1 deletion(-)", copy: t.pending ? "active" : gone.has(t.id) ? "discarded" : "applied",
  output: t.id === "s1" ? "The total is now kept in whole cents and the voucher is taken off once. I removed the old rounding helper and added a fixture with every kind of plan." : "Rounded the total to two decimals before it is shown. One test still fails: a voucher of 33% is off by a cent.", decide: Boolean(t.pending) }));
/** What the task page is given on top for the demo tasks above. */
function demoDetail(id: string): object {
  const task = tasks.find((t) => t.id === id);
  if (!task) return {};
  const both = { log: [...(/^s\d$/.test(id) || !task.log ? demoLog(id).map(({ type, t, status, from, text }) => ({ type, t, status, from, text })) : []), ...(task.log ?? [])], usage: { totalTokens: task.tokens ?? 44_000, cost: 1.84, used: 88_000, size: 200_000 }, toolCalls: 21, routeReason: "Claude does frontend work here, and has room left in its limit.", canDecide: Boolean(task.pending) };
  if (id === "s1") return { ...both, prompt: "When a voucher is used, the total on the checkout page is sometimes a cent off. Find out why and fix it.", model: "opus", effort: "high", changes: 5, worktree: task.pending ? { state: "active", summary: "5 files changed, 2617 insertions(+), 5 deletions(-)" } : { state: gone.has(id) ? "discarded" : "applied" }, check: { status: "passed", command: "bun run typecheck && bun test", output: " 214 pass\n 0 fail\nRan 214 tests across 31 files. [8.12s]" },
    canCommit: !task.pending && !gone.has(id), pipeline: { state: "ready", reviewer: "codex", round: 1, maxRounds: 2 }, reviewId: "s5", children: [{ id: "s5", title: "Review: Fix the checkout total", status: "done", agent: "codex", review: true }], compare: [{ id: "s4", agent: "codex", status: "done" }], rivals: rivals(),
    report: { state: "ready", work: "bugfix", headline: "The checkout total no longer loses a cent when a voucher is used", agent: "Claude", summary: "Amounts are kept in whole cents and turned into text only when shown. The voucher is taken off once, after adding up.", cause: "Prices were added up as fractions, and the voucher was rounded for each item instead of once.",
      tryIt: ["Add three items at 0.10 and a voucher of 33%.", "The total and the saved amount add up to the price without the voucher."], totals: { files: 5, added: 2617, removed: 5 }, check: { status: "passed" }, tests: [{ command: "bun test checkout", outcome: "passed" }, { command: "bun test members", outcome: "failed" }], failed: [], images: [], links: [], durationMs: 18 * 60_000, tokens: 212_000, cost: 1.84,
      locations: [{ path: "web/src/components/checkout/OrderSummary.tsx", start: 16, end: 23 }, { path: "web/src/lib/money.ts", start: 1, end: 6 }], open: ["The invoice PDF still rounds in its own way."], helpers: [{ id: "s5", title: "Review", status: "done", headline: "Ready, one remark about the PDF", files: 0 }] } };
  if (id === "s2") return { ...both, model: "opus", planSteps: [{ text: "Read how the list gets its members", status: "completed" }, { text: "Add the search box", status: "in_progress" }, { text: "Test it", status: "pending" }], changes: 1, pipeline: task.pipeline ?? { state: "building", reviewer: "codex", round: 0, maxRounds: 2 }, worktree: undefined };
  if (id === "s3") return { ...both, error: "Codex stopped: the registry refused the new version (403 Forbidden).", check: { status: "failed", command: "bun test", output: "✕ charges a card\n  TypeError: client.charge is not a function\n    at test/pay.test.ts:18:22\n\n 41 pass\n 1 fail" }, report: { state: "none" } };
  if (id === "s4") return { ...both, changes: 1, worktree: { state: task.pending ? "active" : "discarded", summary: "1 file changed" }, compare: [{ id: "s1", agent: "claude", status: "done" }], rivals: rivals() };
  if (id === "s5") return { ...both, output: "Ready. One remark:\n\n1. web/src/lib/money.ts:5: the invoice PDF has a rounding of its own and still shows 0.01 less.\n\nI could not check the emails.", reviewOf: "s1", reviewed: { id: "s1", title: "Fix the checkout total when a voucher is used", agent: "claude", canMessage: true } };
  return both;
}
let usageRead = 0, versionsRead = 0;
/** The answers of this part; undefined when the address is not one of them. */
function seeing(path: string, post: boolean, body: any, query: URLSearchParams): Response | undefined {
  if (path === "/api/tasks" && !post) {
    const all = [...tasks, ...older].sort((a, b) => b.createdAt - a.createdAt);
    const state = query.get("state") ?? "", q = (query.get("q") ?? "").toLowerCase().split(/\s+/).filter(Boolean), from = Number(query.get("from")) || 0;
    const found = all.filter((t: any) => (!state || (state === "active" ? t.active : state === "waiting" ? t.pending : state === "stopped" ? t.status === "cancelled" : t.status === state)) && (!query.get("project") || t.project === query.get("project")) && (!query.get("agent") || t.agent === query.get("agent")) && q.every((word) => `${t.title} ${t.project}`.toLowerCase().includes(word)));
    return json({ total: found.length, from, cap: 30, more: found.length > from + 30, projects: ["billing-api", "storefront"], agents: ["claude", "codex"], tasks: found.slice(from, from + 30).map((t: any) => ({ ...t, files: t.files.length, cost: t.tokens / 110_000, check: t.status === "failed" ? "failed" : undefined })) });
  }
  const one = path.match(/^\/api\/tasks\/(\w+)\/(changes|log|step|apply|discard|commit|commit-message)$/);
  if (one) {
    const [, id, what] = one as unknown as [string, string, string];
    const task = tasks.find((t) => t.id === id);
    if (!task) return json({ error: "That task is no longer in the list." }, 400);
    const files = id === "s1" ? demoFiles : ["s2", "s4", "t4"].includes(id) && !gone.has(id) ? demoFiles.slice(0, 1) : [];
    if (what === "changes" && !post) {
      const at = query.get("file"), from = Number(query.get("from")) || 0;
      if (at === null) return json({ source: task.pending || task.active ? "copy" : "report", stamp: "demo", total: files.length, files: files.map(({ lines, ...facts }) => ({ ...facts, lines: lines.length })) });
      const { lines, ...facts } = files[Number(at)]!;
      return json({ ...facts, stamp: "demo", start: from, total: lines.length, cap: 2000, lines: lines.slice(from, from + 2000) });
    }
    if (what === "log") { const log = demoLog(id); const last = Number(query.get("last")) || 60; return json({ total: log.length, status: task.status, startedAt: task.startedAt, endedAt: task.endedAt, toolCalls: log.filter((e) => e.type === "tool").length, usage: { totalTokens: task.tokens, cost: 0.74 }, entries: log.slice(-last) }); }
    if (what === "step") { const [kind, text, more] = SEARCH_STEPS[Number(query.get("id")!.split("-")[1]) % 5]!; return json({ kind, text, t: now, ...more }); }
    if (what === "commit" && !post) return json({ files: demoFiles.map((f) => f.path), branch: "main", remote: "origin", gh: true, suggestedBranch: "switchyard/fix-the-checkout-total" });
    if (what === "commit") return body.pullRequest && !body.newBranch ? json({ error: "A pull request needs a new branch. Name one first." }, 400) : json({ committed: { sha: "4f1c2ab9", branch: body.newBranch || "main", pushed: body.push } });
    if (what === "commit-message") return json({ message: "Keep the checkout total in whole cents\n\nA voucher is taken off once, after adding up." });
    if (what === "apply" || what === "discard") { task.pending = false; if (what === "discard") gone.add(id); changed(); return json({ ok: true }); }
    return json({ ok: true });
  }
  if (path === "/api/computer") return json({
    frozen: demoStop ?? null, canFreeze: true, defaultAgent: "claude", helper: "codex", atOnce: 4, waitForReset: true, continueAfterLimit: true, tellOutside: true, push: false, screen: false, days: 30,
    agents: [{ id: "claude", label: "Claude", enabled: true, available: true, permissions: "ask", kinds: ["frontend"], defaults: { model: "opus", effort: "high" }, desktop: "own" }, { id: "codex", label: "Codex", enabled: true, available: true, permissions: "allow", kinds: ["backend", "review"], defaults: {}, desktop: "shared" }, { id: "cursor", label: "Cursor", enabled: false, available: false, permissions: "allow", kinds: [], defaults: {} }],
    projects: [{ name: "storefront", check: "bun run typecheck && bun test", isolate: true }, { name: "billing-api", check: "bun test", agent: "codex" }], folders: [],
    open: { browsers: [{ label: "Add search to the member list", lastAction: "clicked \"Search\"" }], servers: [{ name: "storefront web", url: "http://localhost:5173" }] } });
  if (path === "/api/freeze" && post) { demoStop = body.on ? { since: Date.now(), reason: "From the phone", byPhone: true } : undefined; return json({ frozen: Boolean(demoStop) }); }
  if (path === "/api/usage/refresh" && post) { if (Date.now() - usageRead < 60_000) return json({ error: "The limits were read less than a minute ago." }, 409); usageRead = Date.now(); return json({ ok: true }); }
  if (path === "/api/toolchain/check" && post) { if (Date.now() - versionsRead < 60_000) return json({ error: "Newer versions were looked for less than a minute ago." }, 409); versionsRead = Date.now(); return json({ ok: true }); }
  if (path === "/api/insights") {
    const n = (fresh: number) => ({ fresh, cached: fresh * 6, turns: 9 });
    const day = (back: number) => { const d = new Date(now - back * 86_400_000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
    return json({ scannedAt: now - 9 * 60_000, days: [6, 5, 4, 3, 2, 1, 0].map((back, i) => ({ date: day(back), claude: n([410, 1200, 0, 830, 2100, 1650, 920][i]! * 1000), codex: n([90, 300, 40, 0, 610, 240, 120][i]! * 1000) })),
      projects: [{ name: "storefront", claude: n(9_400_000), codex: n(1_100_000), lastActive: day(0) }, { name: "billing-api", claude: n(2_200_000), codex: n(3_900_000), lastActive: day(0) }, { name: "a-project-with-a-rather-long-name-indeed", claude: n(300_000), codex: n(0), lastActive: day(4) }],
      delegated: [{ agent: "claude", tasks: 31, tokens: 5_400_000, cost: 42.1 }, { agent: "codex", tasks: 12, tokens: 1_900_000 }],
      stats: { sample: 60, cells: [{ agent: "claude", kind: "frontend", tasks: 24, clean: 19, failed: 1, medianMs: 11 * 60_000, medianTokens: 1 }, { agent: "codex", kind: "backend", tasks: 14, clean: 9, failed: 2, medianMs: 7 * 60_000, medianTokens: 1 }] } });
  }
  if (path === "/api/coord" && !post) return json({ mode: "warn", projects: [...coord.map((p) => ({ ...p, peers: p.peers.map((peer, i) => ({ ...peer, tool: i % 2 ? "codex" : "claude", state: "working", activity: ["Run: bun test api", "Edit Toolbar.tsx", "Write 0042_exports.sql", ""][i], files: i ? [] : ["api/export.ts", "api/some/very/deep/folder/with/a/long/path/routes.ts"], isolated: i === 1, lastAt: now - i * 40_000 })) })),
    { root: "C:\\work\\storefront", name: "storefront", claims: [], conflicts: [], peers: [{ id: "task:s2", title: "Add search to the member list", tool: "claude", state: "working", activity: "Edit List.tsx", files: ["web/src/members/List.tsx"], isolated: true, lastAt: now }], messages: [] }] });
  if (path === "/api/sessions") return json({ sessions: [{ id: "claude:p1", provider: "claude", title: "Port the nutrition screens", project: "billing-api", turns: 7, lastAt: now - 50 * 60_000 }, { id: "codex:p2", provider: "codex", title: "Why does the nightly export take forty minutes, and can it be made to run in five without changing the format?", project: "storefront", turns: 3, lastAt: now - 26 * 3_600_000 }] });
  if (path === "/api/session") return json({ id: query.get("id"), provider: "claude", project: "billing-api", startedAt: now - 4 * 3_600_000, lastAt: now - 50 * 60_000, tokens: 610_000, delegated: false, turns: 3, prompts: [{ t: now - 4 * 3_600_000, text: "Port the nutrition screens to the new design. Start with the day view." }, { t: now - 3 * 3_600_000, text: "The meal cards jump when a photo loads. Reserve their space." }, { t: now - 50 * 60_000, text: "Good. Commit it." }] });
  return undefined;
}
// ---- end of seeing and deciding ----
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
// ---- giving and steering work (dev/phone-dev-giving.ts): more of each kind to look at ----
tasks.push(
  { id: "t7", title: "Move the sign-in page to the new form", status: "failed", agent: "codex", kind: "frontend", active: false, project: "Switchyard", manager: "you", createdAt: now - 5 * 3_600_000, endedAt: now - 4 * 3_600_000, files: [], error: "The check failed: 3 tests do not pass." },
  { id: "t8", title: "Weekly dependency check", status: "scheduled", agent: "claude", active: true, project: "billing-api", manager: "you", createdAt: now - 60_000, runAt: now + 95 * 60_000, files: [], activity: "Starts at the time you chose" },
  { id: "t10", title: "Review: Translate the strings", reviewOf: "t6", status: "done", agent: "claude", kind: "review", active: false, project: "billing-api", manager: "you", createdAt: now - 2 * 3_600_000, endedAt: now - 100 * 60_000, files: [] },
  { id: "t9", title: "Paginate the member list", status: "running", agent: "claude", kind: "backend", active: true, project: "storefront", manager: "you", createdAt: now - 22 * 60_000, startedAt: now - 22 * 60_000, lastAt: now - 9000, files: ["web/members.ts"], isolated: true, activity: "Codex is reviewing it", pipeline: { state: "reviewing", reviewer: "Codex", round: 1, maxRounds: 3 } },
);
schedules.push({ id: "s2", name: "Look into a failing build", enabled: true, when: "When the check in billing-api fails", project: "billing-api", trigger: "When the check in billing-api fails", event: true });
plans.push({ id: "pb", goal: "Move the shop to the new address format, in the forms, the API and the invoices", state: "blocked", project: "storefront", merged: 1, note: "A step failed. Retry it, or apply what is merged.", steps: [
  { title: "Add the new address fields", state: "done", after: [], taskId: "t6" }, { title: "Use them in the forms", state: "failed", note: "The check failed: 3 tests do not pass.", after: [0], taskId: "t7" }, { title: "Print them on invoices", state: "waiting", after: [0, 1] }] });

// ---- what the Android app's widgets and notifications are fed ----
// The app keeps GET /api/events open; events can be sent to it from a shell:
//   curl -X POST "http://127.0.0.1:47618/dev/emit?kind=approval"   (or finished, failed, plan, alert, app, test)
const label = (id: string) => (id === "claude" ? "Claude" : id === "codex" ? "Codex" : id);
const streams = new Set<(text: string) => void>();
let seq = Date.now();
function glance() {
  const asks = tasks.filter((t) => t.ask);
  const needs = [
    ...asks.map((t) => ({ type: "ask", id: t.id, askId: t.askId, title: t.ask, detail: t.title, agent: label(t.agent), project: t.project })),
    ...tasks.filter((t) => t.canResume).map((t) => ({ type: "limit", id: t.id, title: t.title, detail: "Ran out of its limit.", agent: label(t.agent), project: t.project })),
    ...tasks.filter((t) => t.pending).map((t) => ({ type: "review", id: t.id, title: t.title, detail: "Finished in its own copy. Review and apply it.", agent: label(t.agent), project: t.project })),
    { type: "collision", id: "api/routes.ts", title: "Two agents in api/routes.ts", detail: "Add CSV export endpoint and Export button" },
  ];
  const working = [
    ...tasks.filter((t) => t.active).map((t) => ({ id: t.id, source: "task", title: t.title, agent: label(t.agent), project: t.project, status: t.status, activity: t.ask ? `Asks: ${t.ask}` : "Edit api/export.ts", startedAt: t.startedAt })),
    ...live.filter((a) => a.state === "working").map((a) => ({ id: a.id, source: "live", title: a.title, agent: label(a.provider) + (a.kind === "subagent" ? " · sub-agent" : ""), project: a.project, status: "working", activity: a.activity, startedAt: a.startedAt ?? now - 25 * 60_000 })),
  ];
  const ended = tasks.filter((t) => !t.active);
  return {
    at: Date.now(),
    counts: { working: working.length, needsYou: needs.length, asks: asks.length, queued: 0, doneToday: ended.filter((t) => t.status === "done").length, failedToday: ended.filter((t) => t.status === "failed").length, review: tasks.filter((t) => t.pending).length, live: 1 },
    needs, working,
    recent: ended.map((t) => ({ id: t.id, title: t.title, agent: label(t.agent), project: t.project, status: t.status, endedAt: t.endedAt, review: Boolean(t.pending) })),
    usage: usage.map((u) => ({ provider: u.provider, label: label(u.provider), status: u.status, windows: u.windows.map((w: any) => ({ ...w, resetsAt: w.resetsAt ?? now + 83 * 60_000 })) })).concat([{ provider: "claude", label: "Claude", status: "ok", windows: [{ label: "Weekly", used: 0.44, resetsAt: now + 3 * 86_400_000 }] } as any]),
    plans: [...plans, demoPlan].map((p) => ({ id: p.id, goal: p.goal, state: p.state, project: p.project, done: p.steps.filter((x: any) => x.state === "done").length, total: p.steps.length, running: p.steps.filter((x: any) => x.state === "running").length })),
    schedules: schedules.map((x) => ({ id: x.id, name: x.name, when: x.when, project: x.project, enabled: x.enabled, nextRunAt: x.enabled ? x.nextRunAt : undefined })),
    today: { sessions: 4, tasks: 3, commits: 5, tokens: 1_900_000, projects: [{ name: "billing-api", tasks: 3, commits: 5, tokens: 1_200_000, sessions: 1 }, { name: "storefront", tasks: 2, commits: 0, tokens: 700_000, sessions: 2 }] },
    alerts: [],
  };
}
const broadcast = (name: string, data: unknown) => { for (const send of streams) send(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`); };
const changed = () => broadcast("glance", glance());
const samples: Record<string, () => any> = {
  approval: () => { const t = tasks[0]; t.status = "needs_approval"; t.active = true; t.ask = "Run: bun test api"; t.askId = `a${Date.now()}`; return { kind: "approval", title: "Claude needs your approval", body: t.ask, task: t.title, taskId: t.id, askId: t.askId }; },
  finished: () => ({ kind: "finished", title: "Codex finished: Tidy the README", body: "Finished.", taskId: "t4" }),
  failed: () => ({ kind: "failed", title: "Claude failed: Schema migration", body: "The check failed: 2 tests do not pass.", taskId: "t5" }),
  plan: () => ({ kind: "plan", title: "Plan: Invoice export end to end", body: "All steps are merged. Review and apply the plan.", planId: "pd" }),
  alert: () => ({ kind: "alert", alert: "collision", title: "Two agents in api/routes.ts", body: "Add CSV export endpoint and Export button both edited it." }),
  app: () => ({ kind: "app", title: "Switchyard app update", body: "Version 0.15.1 of the Android app is ready. Open Switchyard on the phone to get it." }),
  test: () => ({ kind: "test", title: "Switchyard test", body: "Notifications from Switchyard reach this phone." }),
};
const emit = (kind: string) => { const event = { ...(samples[kind] ?? samples.test!)(), seq: ++seq, at: Date.now() }; broadcast("notify", event); changed(); return event; };

Bun.serve({
  hostname: process.env.HOST ?? "127.0.0.1",
  port,
  fetch: async (req, server) => {
    const url = new URL(req.url);
    const path = url.pathname;
    const post = req.method === "POST";
    const body: any = post ? await req.json().catch(() => ({})) : {};
    // The Android app needs a pairing cookie before its widgets and notifications ask for anything.
    if (path === "/") {
      await fresh();
      if (buildError) return new Response(`The interface did not build:\n\n${buildError}`, { status: 500 });
    }
    const given = giving({ tasks, schedules, plans, drafts, draftSteps: steps, projects, changed }, path, post, body);
    if (given) return given;
    if (path === "/") return new Response(page(), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "set-cookie": "switchyard_session=preview; Path=/; HttpOnly" } });
    if (path === "/api/glance") return json(glance());
    if (path === "/api/notify-test" && post) { emit("test"); return json({ ok: true, native: streams.size > 0 }); }
    if (path === "/api/events/ack" && post) { console.log(`ack ${body.seq}`); return json({ ok: true }); }
    if (path === "/dev/emit" && post) return json(emit(url.searchParams.get("kind") ?? "test"));
    if (path === "/api/events") {
      server.timeout(req, 0);
      let send: (text: string) => void = () => {};
      let beat: ReturnType<typeof setInterval>;
      const encoder = new TextEncoder();
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          send = (text) => { try { controller.enqueue(encoder.encode(text)); } catch { streams.delete(send); } };
          streams.add(send);
          send(`event: hello\ndata: ${JSON.stringify({ seq, glance: glance() })}\n\n`);
          beat = setInterval(() => send(`: beat\n\n`), 45_000);
        },
        cancel() { streams.delete(send); clearInterval(beat); },
      }), { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
    }
    // Sleep and wake: refused while demo tasks run, as the real one is, and never actually sleeps.
    if (path === "/api/power") return json({ mac: "00:00:5E:00:53:01", broadcast: "192.168.0.255", ready: true, relay: null });
    if (path === "/api/power/sleep" && post) {
      const running = tasks.filter((t) => t.active).length;
      if (running && body.force !== true) return json({ error: `${running} tasks are running in Switchyard. Sleep would cut them off.` }, 409);
      console.log("sleep asked for (nothing happens here)");
      return json({ at: Date.now() + 5000 });
    }
    if (path === "/api/stop-all" && post) { const n = tasks.filter((t) => t.active).length; tasks.forEach((t) => { if (t.active) { t.active = false; t.status = "cancelled"; t.endedAt = Date.now(); t.ask = undefined; } }); changed(); return json({ stopped: n }); }
    // Offering a newer Android app can be tried against this server: APK=<file> APK_VERSION=0.14.0 bun dev/phone-dev.ts (or the version in <file>.version)
    if (path === "/app.apk" && process.env.APK) return new Response(Bun.file(process.env.APK), { headers: { "content-type": "application/vnd.android.package-archive" } });
    if (path === "/api/client" && post) return json({ ok: true });
    // seeing and deciding
    const seen = seeing(path, post, body, url.searchParams);
    if (seen) return seen;
    if (path === "/api/settings") {
      try { return json(demoPhoneSettings(post ? body.changes ?? [] : undefined)); } catch (err) { return json({ error: err instanceof Error ? err.message : String(err) }, 400); }
    }
    if (path === "/api/state") {
      const { tasks: defaults, notifications } = demoConfig();
      const { warn_percent, alarm_percent } = readNotifications(notifications);
      return json({
        defaults, marks: { warn: warn_percent / 100, alarm: alarm_percent / 100 },
        app: offered(),
        asks: openAsks(),
        voice: voiceBrief(),
        frozen: demoStop, // seeing and deciding
        agents: [{ id: "claude", label: "Claude", available: true, ...AGENT_CHOICES.claude }, { id: "codex", label: "Codex", available: true, ...AGENT_CHOICES.codex }], kinds: ["backend", "frontend", "review"], projects,
        tasks, live, alerts: [{ kind: "forecast", title: "Claude's limit runs out soon", body: "At this pace in 18 minutes.", at: now - 3 * 60_000 }], usage, plans: [...plans, demoPlan], schedules, watches: [...watches],
        collisions: [{ file: "api/routes.ts", agents: ["task:t1", "task:t2"] }],
        coord,
        // toolchain: the compact Versions card on the Usage tab
        versions: { auto: true, checkedAt: Date.now() - 4 * 60_000, tools: [
          { id: "claude-agent-acp", label: "Claude adapter", current: "0.119.0", latest: "0.119.1", state: "update-available" },
          { id: "codex-acp", label: "Codex adapter", current: "2.16.1", latest: "2.16.1", state: "up-to-date" },
          { id: "claude-code", label: "Claude Code", current: "2.1.352", latest: "2.1.355", state: "waiting", detail: "Waiting: Claude Code is running (4 processes). Tried again every few minutes." },
          { id: "codex-cli", label: "Codex CLI", current: "0.179.0", latest: "0.179.0", state: "up-to-date" },
        ] },
      });
    }
    if (path === "/api/digest") return json({ date: url.searchParams.get("date") ?? "", totals: { sessions: 1, tasks: 3, commits: 5, tokens: 1_900_000 }, projects: [
      { name: "billing-api", path: "C:\\work\\opengym", sessions: [{ provider: "claude", title: "Port the nutrition screens", prompts: 7, tokens: 610_000, lastAt: Date.now() - 50 * 60_000 }], tasks: [{ id: "t6", title: "Translate the strings", agent: "codex", status: "done" }, { id: "s3", title: "Upgrade the payment library", agent: "codex", status: "failed" }], commits: [{ subject: "Add the export endpoint" }, { subject: "Export button on the invoices page" }, { subject: "Translate the strings" }, { subject: "Raise the export limit" }, { subject: "Tidy the README" }], open: ["Tidy the README: its work waits to be applied"], tokens: 1_900_000 }] });
    // Stopping and dismissing agents started elsewhere: the preview just forgets them.
    if (path === "/api/live/stop" && post) { const gone = live.find((a) => a.id === body.id); const session = gone?.parentId ?? gone?.id; for (let i = live.length - 1; i >= 0; i--) if (live[i].id === session || live[i].parentId === session) live.splice(i, 1); changed(); return json({ stopped: true, id: body.id, session }); }
    if (path === "/api/live/stop-wait" && post) { for (const a of live) a.waits = (a.waits ?? []).filter((w: any) => w.id !== body.waitId); changed(); return json({ stopped: 1 }); }
    if (path === "/api/live/dismiss" && post) { const at = live.findIndex((a) => a.id === body.id); if (at >= 0) live.splice(at, 1); changed(); return json({ dismissed: true, id: body.id }); }
    // ---- one task's page, with the report of a finished one (src/report.ts) ----
    // A session started outside Switchyard has reports of its own turns (src/turnlog.ts).
    if (path === "/api/reports/sessions") return json({ reports: url.searchParams.get("live") === "live:3" ? [{ id: "out-x2", liveId: "live:3", title: "Ship the rate limits", headline: SESSION_REPORT.headline, kind: "deploy", at: now - 3 * 60_000, links: SESSION_REPORT.links, pictures: 0, files: 1 }] : [] });
    if (path === "/api/tasks/out-x2/report") return json({ report: SESSION_REPORT });
    const report = path.match(/^\/api\/tasks\/([\w-]+)\/report\/(file|regenerate)$/);
    if (report?.[2] === "file") {
      const name = url.searchParams.get("name") ?? "";
      if (name.endsWith(".png")) return new Response(Bun.file(join(import.meta.dir, "demo-shots", name.includes("phone") ? "hangout-phone.png" : "hangout-desktop.png")), { headers: { "content-type": "image/png" } });
      return new Response("<!doctype html><title>Report</title><h1>Shortened the checkout labels</h1><p>The full report opens here.</p>", { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (report?.[2] === "regenerate" && post) return json({ report: { state: "building" } });
    const one = path.match(/^\/api\/tasks\/(\w+)$/);
    if (one) {
      const task = tasks.find((t) => t.id === one[1]);
      if (!task) return json({ error: "That task is no longer in the list." }, 400);
      const finished = !task.active;
      return json({
        ...task, prompt: task.prompt ?? task.title, output: finished ? "Shortened four labels on the checkout page." : "", log: task.log ?? [], turns: task.status === "scheduled" ? 0 : 1, toolCalls: 9, usage: { totalTokens: task.tokens ?? 44_000 },
        model: "gpt-5-codex", effort: "medium", permissions: task.permissions ?? "allow", images: [], children: [], compare: [],
        pendingPermission: task.ask ? { id: task.askId, title: task.ask, detail: task.askDetail, options: task.askOptions, complete: true } : undefined,
        canPause: !finished && task.status !== "paused", canStop: !finished, canRerun: finished, canMessage: finished, canReview: finished && task.status === "done", canCapture: true,
        report: !finished ? null : task.id === "t6" ? {
          state: "ready", work: "feature", headline: "A hangout planner that installs as an app: pick a day, invite friends, vote on a place", agent: "Claude",
          summary: "A new installable web app for planning hangouts. The start page lists upcoming plans; New plan picks a day, invites friends by link and lets everyone vote on a place.",
          tryIt: ["Run npm run dev and open http://localhost:5173.", "Make a plan for Saturday and vote on a place.", "On the phone, choose Add to Home screen."],
          links: [{ url: "https://hangout-pwa.vercel.app", label: "hangout-pwa.vercel.app", kind: "live" }, { url: "https://github.com/you/hangout-pwa/pull/3", label: "Pull request #3", kind: "pr" }],
          open: ["Plans live in the browser only; friends on other phones do not see each other's votes yet."],
          finalMessage: "Built the hangout planner as a PWA and deployed it to https://hangout-pwa.vercel.app.\n\nPlans are kept in the browser for now; there is no server yet.",
          totals: { files: 6, added: 493, removed: 0 }, check: { command: "npm run build", status: "passed" },
          tests: [{ command: "npx vitest run", outcome: "passed" }], failed: [],
          images: [{ name: "pictures/auto-desktop.png", caption: "The deployed site: Desktop, 1280 px wide", source: "auto" }, { name: "pictures/auto-phone.png", caption: "The deployed site: Phone, 390 px wide", source: "auto" }],
        } : { state: "none" },
        ...demoDetail(task.id), // seeing and deciding
      });
    }
    if (path === "/api/coord/post" && post) { coord[0]!.messages.push({ at: Date.now(), from: "you", to: body.to === "all" ? "everyone" : coord[0]!.peers.find((p) => p.id === body.to)?.title ?? body.to, text: body.message }); return json({ ok: true }); }
    if (path === "/api/coord/clear" && post) { coord[0]!.claims = coord[0]!.claims.filter((c) => c.id !== body.id); return json({ ok: true }); }
    if (path === "/api/watch" && post) { body.on ? watches.add(body.id) : watches.delete(body.id); return json({ ok: true }); }
    const did = path.match(/^\/api\/tasks\/(\w+)\/(permission|cancel|resume)$/);
    if (did && post) {
      const task = tasks.find((t) => t.id === did[1]);
      if (task && did[2] === "permission") { if (body.ask !== task.askId) return json({ error: "That request was already answered." }, 409); task.ask = undefined; task.status = "running"; }
      if (task && did[2] === "cancel") { task.active = false; task.status = "cancelled"; task.endedAt = Date.now(); }
      if (task && did[2] === "resume") { task.canResume = false; task.limitHit = undefined; task.active = true; task.status = "running"; }
      changed();
      return json({ ok: true });
    }
    if (path === "/api/plans/draft" && post) {
      if (!String(body.goal ?? "").trim()) return json({ error: "Describe what you want built." }, 400);
      const id = `d${Date.now().toString(36)}`;
      drafts.set(id, { at: Date.now(), goal: body.goal, cwd: body.cwd });
      return json({ id });
    }
    const drafted = path.match(/^\/api\/plans\/draft\/(\w+)$/);
    if (drafted) {
      const draft = drafts.get(drafted[1]!);
      if (!draft) return json({ error: "That draft is gone. Ask for the plan again." }, 400);
      if (/fail/i.test(draft.goal)) return json({ state: "failed", error: "The planner did not return a plan. Try again, or describe the goal in more detail." });
      return json(Date.now() - draft.at < 7000 ? { state: "working" } : { state: "ready", project: projects.find((p) => p.path === draft.cwd)?.name, steps });
    }
    if (path === "/api/plans" && post) {
      const draft = drafts.get(body.draft);
      if (!draft) return json({ error: "That draft is gone. Ask for the plan again." }, 400);
      drafts.delete(body.draft);
      const plan = { id: `p${plans.length + 1}`, goal: draft.goal, state: "running", project: projects.find((p) => p.path === draft.cwd)?.name, merged: 0, steps: steps.map((s, i) => ({ title: s.title, state: i ? "waiting" : "running" })) };
      plans.unshift(plan);
      return json({ id: plan.id });
    }
    if (path === "/api/schedules" && post) {
      if (!String(body.prompt ?? "").trim()) return json({ error: "A schedule needs a task to run." }, 400);
      const when = body.every === "hours" ? `Every ${body.hours} hours` : `${body.every === "day" ? "Every day" : body.every === "weekdays" ? "Monday to Friday" : `Every ${DAYS[body.weekday]}`} at ${body.time}`;
      const made = { id: `s${schedules.length + 2}`, name: body.name || String(body.prompt).split("\n")[0]!.slice(0, 60), enabled: true, when, project: projects.find((p) => p.path === body.cwd)?.name, nextRunAt: Date.now() + 3_600_000 };
      schedules.push(made);
      return json({ id: made.id });
    }
    const scheduleDo = path.match(/^\/api\/schedules\/(\w+)\/(run|pause|resume|delete)$/);
    if (scheduleDo && post) {
      const at = schedules.findIndex((s) => s.id === scheduleDo[1]);
      if (at < 0) return json({ error: "That schedule no longer exists." }, 400);
      if (scheduleDo[2] === "delete") schedules.splice(at, 1);
      else if (scheduleDo[2] !== "run") schedules[at].enabled = scheduleDo[2] === "resume";
      return json({ ok: true });
    }
    return json({ error: "Not part of the preview." }, 400);
  },
});
console.log(`phone preview on http://127.0.0.1:${port}/`);
