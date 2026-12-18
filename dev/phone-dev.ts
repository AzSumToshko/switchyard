// Serves the phone page against made-up data, for looking at it in a desktop browser:
//   bun dev/phone-dev.ts   then open http://127.0.0.1:47618/
// Nothing here talks to the real service. Plans take a few seconds to "write", schedules are kept in memory.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const page = () => readFileSync(join(import.meta.dir, "..", "app", "mobile", "mobile.html.txt"), "utf8");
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
  { id: "t1", title: "Add CSV export endpoint", status: "needs_approval", agent: "claude", kind: "backend", active: true, project: "billing-api", manager: "you", createdAt: now - 14 * 60_000, startedAt: now - 14 * 60_000, lastAt: now - 20_000, ask: "Run: bun test api", askId: "a1", files: ["api/export.ts", "api/routes.ts"], tokens: 180_000 },
  { id: "t2", title: "Export button on the invoices page", status: "running", agent: "codex", kind: "frontend", active: true, project: "billing-api", manager: "you", createdAt: now - 9 * 60_000, startedAt: now - 9 * 60_000, lastAt: now - 5 * 60_000, files: ["api/routes.ts"], isolated: true },
  { id: "t3", title: "Refactor the totals module", status: "done", agent: "claude", active: false, project: "storefront", manager: "you", createdAt: now - 50 * 60_000, endedAt: now - 30 * 60_000, limitHit: { at: now - 30 * 60_000 }, canResume: true, files: [] },
  { id: "t4", title: "Tidy the README", status: "done", agent: "codex", active: false, project: "storefront", manager: "you", createdAt: now - 40 * 60_000, endedAt: now - 20 * 60_000, pending: true, isolated: true, files: ["README.md"] },
  { id: "t5", title: "Schema migration", status: "running", agent: "claude", active: true, project: "billing-api", manager: "you", createdAt: now - 3 * 60_000, startedAt: now - 3 * 60_000, lastAt: now - 4000, planId: "pd", files: [] },
  { id: "t6", title: "Translate the strings", status: "done", agent: "codex", active: false, project: "billing-api", manager: "you", createdAt: now - 3 * 3_600_000, endedAt: now - 2 * 3_600_000, files: [] },
];
const live: any[] = [
  { id: "live:1", provider: "claude", kind: "session", title: "Checkout flow rewrite", state: "working", activity: "Edit cart.ts", project: "storefront", source: "editor", lastAt: now - 3000, tokens: 420_000, files: ["web/cart.ts"] },
  { id: "live:2", provider: "claude", kind: "subagent", parentId: "live:1", title: "Independent review of the cart", state: "working", activity: "Read cart.test.ts", project: "storefront", source: "editor", startedAt: now - 6 * 60_000, lastAt: now - 2000, files: [] },
];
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
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

Bun.serve({
  hostname: "127.0.0.1",
  port: 47618,
  fetch: async (req) => {
    const url = new URL(req.url);
    const path = url.pathname;
    const post = req.method === "POST";
    const body: any = post ? await req.json().catch(() => ({})) : {};
    if (path === "/") return new Response(page(), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    // Offering a newer Android app can be tried against this server: APK=<file> APK_VERSION=0.14.0 bun dev/phone-dev.ts (or the version in <file>.version)
    if (path === "/app.apk" && process.env.APK) return new Response(Bun.file(process.env.APK), { headers: { "content-type": "application/vnd.android.package-archive" } });
    if (path === "/api/client" && post) return json({ ok: true });
    if (path === "/api/state") {
      return json({
        app: offered(),
        agents: [{ id: "claude", label: "Claude", available: true }, { id: "codex", label: "Codex", available: true }], kinds: ["backend", "frontend", "review"], projects,
        tasks, live, alerts: [], usage, plans: [...plans, demoPlan], schedules, watches: [...watches],
        collisions: [{ file: "api/routes.ts", agents: ["task:t1", "task:t2"] }],
      });
    }
    if (path === "/api/digest") return json({ date: url.searchParams.get("date") ?? "", totals: { sessions: 1, tasks: 3, commits: 5, tokens: 1_900_000 }, projects: [
      { name: "billing-api", path: "C:\\work\\opengym", sessions: [{ provider: "claude", title: "Port the nutrition screens", prompts: 7, tokens: 610_000, lastAt: Date.now() - 50 * 60_000 }], tasks: [{}, {}, {}], commits: [{}, {}, {}, {}, {}], open: [], tokens: 1_900_000 }] });
    if (path === "/api/watch" && post) { body.on ? watches.add(body.id) : watches.delete(body.id); return json({ ok: true }); }
    const did = path.match(/^\/api\/tasks\/(\w+)\/(permission|cancel|resume)$/);
    if (did && post) {
      const task = tasks.find((t) => t.id === did[1]);
      if (task && did[2] === "permission") { task.ask = undefined; task.status = "running"; }
      if (task && did[2] === "cancel") { task.active = false; task.status = "cancelled"; task.endedAt = Date.now(); }
      if (task && did[2] === "resume") { task.canResume = false; task.limitHit = undefined; task.active = true; task.status = "running"; }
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
console.log("phone preview on http://127.0.0.1:47618/");
