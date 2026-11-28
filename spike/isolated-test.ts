// End-to-end check of an isolated task with a real agent: run, review, apply.
// Usage: bun spike/isolated-test.ts <git repo with src/greet.js>
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../src/client";

const repo = process.argv[2];
if (!repo) throw new Error("usage: isolated-test.ts <repo>");
const client = await connect();
const read = () => readFileSync(join(repo, "src", "greet.js"), "utf8");
const before = read();

const task = await client.create({
  prompt: "In src/greet.js, make greet() trim the name and fall back to 'there' when it is empty, and add a short usage example to README.md. Keep it small.",
  cwd: repo, manager: "you", kind: "backend", agent: "codex", isolate: true,
});
console.log(`1. created ${task.id} on ${task.agent}, branch ${task.worktree?.branch}`);
const done = await client.wait(task.id, 300_000);
console.log(`2. ${done.status}: ${done.worktree?.summary} (${done.worktree?.filesChanged} files); agent reported ${done.changes.length} file edits; model ${done.settings?.model}`);
console.log(`3. working tree untouched while isolated: ${read() === before}`);
console.log(`4. git diff available: ${(await client.diff(task.id)).diff.includes("greet")}`);

const applied = await client.apply(task.id);
console.log(`5. applied: state=${applied.worktree?.state}; working tree changed: ${read() !== before}; contains trim: ${read().includes("trim")}`);
try {
  await client.message(task.id, "one more thing");
  console.log("6. follow-up after apply: FAIL (was accepted)");
} catch (err) {
  console.log(`6. follow-up after apply is refused: ${(err as Error).message}`);
}
console.log(`7. task id for the UI check: ${task.id}`);
process.exit(0);
