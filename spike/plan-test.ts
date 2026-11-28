// Live check of plans and schedules with a real agent (Codex only, to spare other limits).
// Usage: bun spike/plan-test.ts <demo repo>
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../src/client";

const repo = process.argv[2];
if (!repo) throw new Error("usage: plan-test.ts <repo>");
const client = await connect();

// ---- schedules: one that comes due within a minute ----
const due = new Date(Date.now() + 70_000);
const time = `${String(due.getHours()).padStart(2, "0")}:${String(due.getMinutes()).padStart(2, "0")}`;
const saved = await client.saveSchedules([{ name: "Schedule test", prompt: "Reply with exactly the word: pong. Do not use any tools.", cwd: repo, agent: "codex", every: "day", time }]);
console.log(`1. schedule saved for ${time}; next run in ${Math.round((saved[0].nextRunAt - Date.now()) / 1000)}s`);

// ---- plans: draft, then run ----
const t0 = Date.now();
const { steps } = await client.draftPlan(
  "Add two things to this small static page project: (1) a footer in index.html that says 'Made with Switchyard', and (2) a new file NOTES.md with three bullet points describing what the page contains. Keep both small.",
  repo, "codex",
);
console.log(`2. draft in ${Math.round((Date.now() - t0) / 1000)}s: ${steps.length} steps`);
for (const [i, s] of steps.entries()) console.log(`     ${i + 1}. [${s.kind || "-"}] ${s.title} (after: ${s.dependsOn.join(",") || "nothing"})`);

const plan = await client.startPlan({ goal: "Footer and notes for the demo page", cwd: repo, steps: steps.map((s: any) => ({ ...s, agent: "codex" })) });
console.log(`3. plan ${plan.id} started; integration branch ${plan.worktree.branch}`);
let last = "";
const started = Date.now();
let final: any;
for (;;) {
  await Bun.sleep(4000);
  final = (await client.plans()).find((p) => p.id === plan.id);
  const line = `plan=${final.state} steps=${final.steps.map((s: any) => s.state).join(",")}`;
  if (line !== last) console.log(`   [${Math.round((Date.now() - started) / 1000)}s] ${line}`);
  last = line;
  if (final.state !== "running" || Date.now() - started > 12 * 60_000) break;
}
console.log(`4. ended: ${final.state} - ${final.note}`);
for (const s of final.steps) if (s.note) console.log(`     ${s.title}: ${s.state} - ${s.note}`);
const before = readFileSync(join(repo, "index.html"), "utf8");
if (final.steps.some((s: any) => s.state === "done")) {
  const applied = await client.planAction(plan.id, "apply");
  const git = Bun.spawnSync(["git", "status", "--short"], { cwd: repo, stdout: "pipe" }).stdout.toString().trim().replace(/\n/g, " | ");
  console.log(`5. applied: ${applied.state}; project changes: ${git}; footer present: ${readFileSync(join(repo, "index.html"), "utf8").includes("Made with Switchyard")}; index changed: ${before !== readFileSync(join(repo, "index.html"), "utf8")}`);
  const trees = Bun.spawnSync(["git", "worktree", "list"], { cwd: repo, stdout: "pipe" }).stdout.toString().trim().split("\n").length;
  console.log(`6. copies left behind: ${trees - 1}`);
}

// ---- back to the schedule ----
const schedule = (await client.schedules())[0];
const ran = schedule.lastTaskId ? await client.wait(schedule.lastTaskId, 120_000) : undefined;
console.log(`7. schedule: lastRun=${schedule.lastRunAt ? "yes" : "no"}; task ${ran ? `${ran.status}, manager=${ran.manager}, output=${JSON.stringify(ran.output.slice(0, 20))}` : "not started"}; next run ${new Date(schedule.nextRunAt).toLocaleString()}`);
await client.saveSchedules([]);
console.log("8. test schedule removed");
process.exit(0);
