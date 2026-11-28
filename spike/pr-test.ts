// Checks the commit, push and pull-request path against a real GitHub repository, then cleans up.
// It works in a fresh clone, opens a pull request from a throwaway branch, and closes it again.
// Usage: bun spike/pr-test.ts <owner/repo>
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commit, inspect } from "../src/gitops";

const slug = process.argv[2];
if (!slug) throw new Error("usage: pr-test.ts <owner/repo>");
const run = (cwd: string, ...argv: string[]) => {
  const result = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe" });
  return { ok: result.exitCode === 0, out: result.stdout.toString().trim(), err: result.stderr.toString().trim() };
};

const dir = mkdtempSync(join(tmpdir(), "switchyard-pr-"));
const cloned = run(dir, "gh", "repo", "clone", slug, "clone", "--", "--depth", "1");
if (!cloned.ok) throw new Error(cloned.err);
const repo = join(dir, "clone");
const branch = `switchyard/pr-test-${Date.now().toString(36)}`;
writeFileSync(join(repo, "pr-test.txt"), "A file made to test pull request creation. Safe to delete.\n");

const info = await inspect(repo, ["pr-test.txt"]);
console.log(`remote=${info.remote} gh=${info.gh} files=${info.files.join(",")}`);
const result = await commit(repo, ["pr-test.txt"], { message: "Test pull request creation\n\nOpened and closed by spike/pr-test.ts.", newBranch: branch, push: true, pullRequest: true });
console.log(`committed ${result.sha} on ${result.branch}; pushed=${result.pushed}; pull request ${result.pullRequest ? "opened" : "MISSING"}`);

if (result.pullRequest) {
  const view = run(repo, "gh", "pr", "view", result.pullRequest, "--json", "state,title,headRefName", "-q", '.state + " | " + .title + " | " + .headRefName');
  console.log(`on GitHub: ${view.out}`);
  const closed = run(repo, "gh", "pr", "close", result.pullRequest, "--delete-branch");
  console.log(`closed and branch deleted: ${closed.ok}${closed.ok ? "" : ` (${closed.err})`}`);
} else {
  run(repo, "git", "push", "origin", "--delete", branch);
}
process.exit(0);
