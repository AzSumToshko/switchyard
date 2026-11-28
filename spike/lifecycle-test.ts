// Checks the paths the happy-path runs do not: routing refusal, follow-up after a
// daemon restart (session resume), and cancel.
// Usage: bun spike/lifecycle-test.ts <finished-task-id> <cwd>
import { connect } from "../src/client";

const [taskId, cwd] = process.argv.slice(2);
if (!taskId || !cwd) throw new Error("usage: lifecycle-test.ts <finished-task-id> <cwd>");
const client = await connect();

// 1. Claude must not receive image work.
try {
  await client.create({ prompt: "draw a logo", agent: "claude", kind: "image", cwd, manager: "you" });
  console.log("1. routing refusal: FAIL (task was accepted)");
} catch (err) {
  console.log(`1. routing refusal: ok -> ${(err as Error).message}`);
}

// 2. Follow-up into a session whose worker process is gone.
await client.message(taskId, "In one sentence: what file did you create earlier in this session?");
const followUp = await client.wait(taskId, 180_000);
console.log(`2. follow-up after restart: ${followUp.status} (turn ${followUp.turns}) -> ${followUp.output || followUp.error}`);

// 3. Cancel a running task.
const long = await client.create({
  prompt: "Count slowly from 1 to 400, writing each number on its own line, pausing to think between each.",
  agent: "codex", cwd, manager: "you", title: "cancel test",
});
await Bun.sleep(6000);
await client.cancel(long.id);
const cancelled = await client.wait(long.id, 20_000);
console.log(`3. cancel: ${cancelled.status}`);
process.exit(0);
