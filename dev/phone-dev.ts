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
import { AGENT_CHOICES, FOUR_CHOICES, giving, openAsks, voiceBrief } from "./phone-dev-giving";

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
    if (path === "/api/state") {
      return json({
        app: offered(),
        asks: openAsks(),
        voice: voiceBrief(),
        agents: [{ id: "claude", label: "Claude", available: true, ...AGENT_CHOICES.claude }, { id: "codex", label: "Codex", available: true, ...AGENT_CHOICES.codex }], kinds: ["backend", "frontend", "review"], projects,
        tasks, live, alerts: [], usage, plans: [...plans, demoPlan], schedules, watches: [...watches],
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
      { name: "billing-api", path: "C:\\work\\opengym", sessions: [{ provider: "claude", title: "Port the nutrition screens", prompts: 7, tokens: 610_000, lastAt: Date.now() - 50 * 60_000 }], tasks: [{}, {}, {}], commits: [{}, {}, {}, {}, {}], open: [], tokens: 1_900_000 }] });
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
        pendingPermission: task.ask ? { id: task.askId, title: task.ask, detail: task.askDetail, options: task.askOptions } : undefined,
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
