// End-to-end check of the review loop with real agents: Codex builds in an isolated copy,
// the project's check runs, Claude reviews, findings go back. Prints how the loop moved.
// Usage: bun spike/loop-test.ts <demo repo with a profile, index.html and check.js>
import { connect } from "../src/client";

const repo = process.argv[2];
if (!repo) throw new Error("usage: loop-test.ts <repo>");
const client = await connect();

const task = await client.create({
  prompt: "Restyle index.html so it looks like a small, clean landing card: a centred card with the heading, the paragraph and one button labelled 'Get started'. Keep it a single file with inline CSS.",
  cwd: repo, manager: "you", kind: "ui", agent: "codex", isolate: true,
  pipeline: { reviewer: "claude", maxRounds: 2 },
});
console.log(`created ${task.id}: agent ${task.agent}, loop ${task.pipeline?.state}, isolated ${Boolean(task.worktree)}`);

let last = "";
const started = Date.now();
for (;;) {
  await Bun.sleep(4000);
  const now = await client.task(task.id);
  const review = now.pipeline?.reviewId ? await client.task(now.pipeline.reviewId) : undefined;
  const line = `builder=${now.status}${now.phase ? `/${now.phase}` : ""} turns=${now.turns} check=${now.check?.status ?? "-"} loop=${now.pipeline?.state} round=${now.pipeline?.round} review=${review ? `${review.status} turns=${review.turns}` : "-"}`;
  if (line !== last) console.log(`[${Math.round((Date.now() - started) / 1000)}s] ${line}`);
  last = line;
  if (["ready", "exhausted", "stopped"].includes(now.pipeline?.state ?? "") || Date.now() - started > 14 * 60_000) {
    console.log(`\nloop ended: ${now.pipeline?.state} - ${now.pipeline?.note}`);
    console.log(`check: ${now.check?.status} (${now.check?.command}) ${now.check?.output?.split("\n").slice(-2).join(" / ")}`);
    console.log(`screenshots: before=${Boolean(now.shots?.before)} after=${Boolean(now.shots?.after)}`);
    console.log(`isolated copy: ${now.worktree?.state}, ${now.worktree?.summary}`);
    console.log(`review verdict line: ${review?.output.split("\n").find((l) => l.includes("VERDICT")) ?? "(none)"}`);
    console.log(`task id: ${task.id}`);
    break;
  }
}
process.exit(0);
