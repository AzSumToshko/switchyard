// Serves the phone page against made-up data, for looking at it in a desktop browser:
//   bun spike/phone-dev.ts   then open http://127.0.0.1:47618/
// Nothing here talks to the real service. Plans take a few seconds to "write", schedules are kept in memory.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const page = () => readFileSync(join(import.meta.dir, "..", "app", "mobile", "mobile.html.txt"), "utf8");
const now = Date.now();
const projects = [{ name: "Switchyard", path: "C:\\work\\switchyard" }, { name: "opengym", path: "C:\\work\\opengym" }];
const schedules: any[] = [{ id: "s1", name: "Nightly review", enabled: true, when: "Monday to Friday at 18:30", project: "opengym", nextRunAt: now + 5 * 3_600_000, lastRunAt: now - 19 * 3_600_000 }];
const plans: any[] = [];
const drafts = new Map<string, { at: number; goal: string; cwd: string }>();
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const steps = [
  { title: "Add the export endpoint", prompt: "Add GET /export that streams the member list as CSV. Keep the existing auth middleware. Cover it with a test.", kind: "backend", agent: "claude", after: [] },
  { title: "Add the Export button to the members page", prompt: "Add an Export button to the members page toolbar that downloads the CSV from GET /export.", kind: "frontend", agent: "codex", after: [0] },
  { title: "Review both changes together", prompt: "Review the endpoint and the button as one change. Report bugs only.", kind: "review", agent: "auto", after: [0, 1] },
];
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
    if (path === "/api/state") {
      return json({
        agents: [{ id: "claude", label: "Claude", available: true }, { id: "codex", label: "Codex", available: true }], kinds: ["backend", "frontend", "review"], projects,
        tasks: [], live: [], alerts: [], usage: [], plans, schedules,
      });
    }
    if (path === "/api/digest") return json({ date: url.searchParams.get("date") ?? "", projects: [], totals: { sessions: 0, tasks: 0, commits: 0, tokens: 0 } });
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
