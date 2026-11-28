// Live checks of the features the loop test does not reach. Uses Codex only.
// Usage: bun spike/features-test.ts <demo repo> <id of a finished isolated task to apply and commit>
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../src/client";

const [repo, loopTaskId] = process.argv.slice(2);
if (!repo || !loopTaskId) throw new Error("usage: features-test.ts <repo> <task id>");
const client = await connect();
const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe" }).stdout.toString().trim();

// 1. Apply the loop task's isolated copy, then commit it with a generated message.
const applied = await client.apply(loopTaskId);
console.log(`1. applied: ${applied.worktree?.state}; working tree: ${git("status", "--short")}`);
const info = await client.commitInfo(loopTaskId);
console.log(`2. commit would include: ${info.files.join(", ")} on ${info.branch}; remote=${info.remote}; suggested branch ${info.suggestedBranch}`);
const started = Date.now();
const { message } = await client.commitMessage(loopTaskId);
console.log(`3. generated message in ${Math.round((Date.now() - started) / 1000)}s:\n   | ${message.split("\n").join("\n   | ")}`);
const committed = await client.commit(loopTaskId, { message });
console.log(`4. committed ${committed.committed?.sha} on ${committed.committed?.branch}; log: ${git("log", "--oneline", "-1")}; tree clean: ${git("status", "--short") === ""}`);

// 2. A task with a start time: scheduled, then starts by itself.
const later = await client.create({ prompt: "Reply with exactly the word: pong. Do not use any tools.", cwd: repo, manager: "you", agent: "codex", runAt: Date.now() + 12_000, title: "Scheduled start test" });
console.log(`5. scheduled: status=${later.status}, starts in ${Math.round(((later.runAt ?? 0) - Date.now()) / 1000)}s`);
await Bun.sleep(16_000);
const ran = await client.wait(later.id, 120_000);
console.log(`6. after its start time: status=${ran.status}, output=${JSON.stringify(ran.output.slice(0, 40))}, check=${ran.check?.status}`);

// 3. A check that fails the first time: the loop must send the failure back and get a fix.
writeFileSync(join(repo, "check.js"), `const fs = require('fs');
if (!fs.existsSync('CHANGELOG.md')) { console.error('CHANGELOG.md is missing: every change must add a line to CHANGELOG.md'); process.exit(1); }
console.log('changelog present');
`);
git("add", "-A");
Bun.spawnSync(["git", "-c", "user.name=Demo", "-c", "user.email=demo@localhost", "commit", "-q", "-m", "Require a changelog"], { cwd: repo });
const profiles = await client.projects();
// The check command is deliberately not named in a way that hints at the changelog.
await client.saveProjects(profiles);
const loop = await client.create({
  prompt: "In index.html, change the button label from 'Get started' to 'Start now'. Change nothing else and do not run any commands.",
  cwd: repo, manager: "you", kind: "frontend", agent: "codex", pipeline: { reviewer: "codex", maxRounds: 2 }, title: "Failing check test",
});
let last = "";
const t0 = Date.now();
for (;;) {
  await Bun.sleep(4000);
  const now = await client.task(loop.id);
  const line = `builder=${now.status}${now.phase ? `/${now.phase}` : ""} turns=${now.turns} check=${now.check?.status ?? "-"} loop=${now.pipeline?.state} round=${now.pipeline?.round}`;
  if (line !== last) console.log(`   [${Math.round((Date.now() - t0) / 1000)}s] ${line}`);
  last = line;
  if (["ready", "exhausted", "stopped"].includes(now.pipeline?.state ?? "") || Date.now() - t0 > 10 * 60_000) {
    console.log(`7. loop ended: ${now.pipeline?.state} after ${now.pipeline?.round} fix round(s) - ${now.pipeline?.note}; changelog exists: ${existsSync(join(repo, "CHANGELOG.md"))}; final check: ${now.check?.status}`);
    break;
  }
}
process.exit(0);
