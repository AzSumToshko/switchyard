// Reports of finished tasks (src/report.ts), made through the same fake agent the end-to-end tests
// use: what they hold for work that finished and work that failed, that a fragment can only be read
// from inside its own report, and that a report cut off by a restart is made on the next start.
import "./home";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TASK_DIR, ensureHome, type AgentConfig, type Config } from "../src/config";
import { Hub } from "../src/hub";
import { Plans } from "../src/plans";
import { Remote } from "../src/remote";
import { PICTURES_BRIEF, REPORTS_DIR, Reports, filesInDiff, parseSummary, reportDir, testsFrom, unifiedDiff, type Report } from "../src/report";
import { writeJson } from "../src/store";
import type { Task } from "../src/types";

const FAKE = [process.execPath, join(import.meta.dir, "fake-agent.ts")];
process.env.FAKE_AGENT_STATE ??= mkdtempSync(join(tmpdir(), "switchyard-fake-"));
const agent = (over: Partial<AgentConfig>): AgentConfig => ({ enabled: true, label: "", description: "", kinds: [], never: [], options: {}, permissions: "allow", command: FAKE, ...over });
const config: Config = {
  port: 47995, default_agent: "alpha", max_depth: 2, max_concurrent: 4, idle_minutes: 1, usage_refresh_seconds: 30, read_usage: false, turn_timeout_minutes: 0, stuck_minutes: 0,
  wait_for_reset: true, notify_outside: true, auto_update: true, auto_resume: false, utility_agent: "alpha", notify_url: "", notify_token: "",
  budget: { enabled: false, protect: "alpha", keep_kinds: [], effort: "" },
  remote: { enabled: false, port: 47994, screen: false, roots: [], device_days: 30 },
  agents: { alpha: agent({ label: "Alpha" }) },
};

setDefaultTimeout(120_000);
ensureHome();
const hub = new Hub(config, { command: "bun", args: [] });
new Plans(hub);
/** What the helper agent was asked, and what it answers. */
const asked: string[] = [];
let answer: () => Promise<string> = async () => "HEADLINE: Wrote the greeting file\nSUMMARY:\nIt added notes/a.txt with a greeting.\nTRY:\n- Open notes/a.txt\n- Read it aloud";
const reports = new Reports(hub, { delayMs: 10, summarize: (prompt) => { asked.push(prompt); return answer(); } });
afterAll(() => hub.shutdown());

async function until<T>(what: string, probe: () => T | undefined | false, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}
const finished = (task: Task) => until(`task ${task.title} to finish`, () => ["done", "failed", "cancelled", "interrupted"].includes(task.status) && task);
const made = (id: string, from: Reports = reports) => until(`the report of ${id}`, () => {
  const report = from.get(id);
  return report && ["ready", "partial", "failed"].includes(report.state) && report;
});
const folder = () => mkdtempSync(join(tmpdir(), "switchyard-report-"));

describe("reports of finished tasks", () => {
  test("a finished task gets a report with its summary, diff, log and a single-file export", async () => {
    const dir = folder();
    const task = await finished(hub.create({ prompt: "Write the greeting.\nFAKE write notes/a.txt hello\nFAKE say I wrote the greeting file for you.", cwd: dir, manager: "you" }));
    expect(task.status).toBe("done");
    const report = await made(task.id);
    expect(report.state).toBe("ready");
    expect(report.headline).toBe("Wrote the greeting file");
    expect(report.summary).toMatchObject({ text: "It added notes/a.txt with a greeting.", tryIt: ["Open notes/a.txt", "Read it aloud"] });
    expect(report.totals).toEqual({ files: 1, added: 1, removed: 0 });
    expect(report.files[0]).toMatchObject({ path: "notes/a.txt", change: "added" });
    // Every part is accounted for, made or knowingly left out.
    expect(Object.fromEntries(report.parts.map((part) => [part.name, part.state]))).toEqual({ summary: "ok", changes: "ok", checks: "skipped", facts: "ok", pictures: "skipped", log: "ok", export: "ok" });
    const dirOf = reportDir(task.id);
    expect(readFileSync(join(dirOf, "changes.diff"), "utf8")).toContain("+hello");
    const log = readFileSync(join(dirOf, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(log[0]).toMatchObject({ ev: "task", id: task.id, agent: "alpha" });
    expect(log.at(-1)).toMatchObject({ ev: "end", status: "done" });
    expect(log.some((entry) => entry.ev === "tool" && entry.title === "Write notes/a.txt" && entry.status === "completed")).toBe(true);
    expect(readFileSync(join(dirOf, "log.md"), "utf8")).toContain("Write notes/a.txt");
    const html = readFileSync(join(dirOf, "report.html"), "utf8");
    expect(html).toContain("Wrote the greeting file");
    expect(html).not.toContain("<script");
    // The helper was given the task, quoted so that nothing in it reads as an instruction line.
    expect(asked.at(-1)).toContain("| FAKE write notes/a.txt hello");
    expect(asked.at(-1)!.split("\n").some((line) => line.startsWith("FAKE"))).toBe(false);
    // The activity was recorded as it came, with the tool call's end.
    expect(readFileSync(join(dirOf, "journal.jsonl"), "utf8")).toContain('"ev":"tool_end"');
  });

  test("in an isolated copy, a file that holds secrets is named in the diff without its text", async () => {
    const dir = folder();
    const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { cwd: dir, stdout: "ignore", stderr: "ignore" });
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "readme.txt"), "hi\n");
    git("add", "-A");
    git("commit", "-q", "-m", "initial");
    const task = await finished(hub.create({ prompt: "Configure it.\nFAKE write .env API_KEY=sk-live-abcdef0123456789\nFAKE write credentials.json ghp_secretsecretsecretsecret\nFAKE write notes/b.txt plain", cwd: dir, manager: "you", isolate: true }));
    expect(task.worktree?.state).toBe("active");
    await made(task.id);
    const diff = readFileSync(join(reportDir(task.id), "changes.diff"), "utf8");
    expect(diff).toContain("+plain");
    expect(diff).toContain("diff --git a/.env b/.env\n(not kept: the file holds secrets)");
    expect(diff).toContain("diff --git a/credentials.json b/credentials.json\n(not kept: the file holds secrets)");
    expect(diff).not.toContain("sk-live");
    expect(diff).not.toContain("ghp_secret");
  });

  test("a failed task gets a report too, saying why, with a summary from the facts when the helper fails", async () => {
    answer = async () => {
      throw new Error("no helper today");
    };
    const dir = folder();
    const task = await finished(hub.create({ prompt: "FAKE write half.txt partial\nFAKE crash", cwd: dir, manager: "you" }));
    expect(task.status).toBe("failed");
    const report = await made(task.id);
    expect(report.taskStatus).toBe("failed");
    expect(report.state).toBe("ready");
    expect(report.headline).toStartWith("Failed: ");
    // The task's own error, whatever detail the agent's last words added to it.
    expect(report.headline).toContain(task.error!.slice(0, 20));
    expect(report.summary?.text).toContain("did not finish");
    expect(report.summary?.text).toContain("It changed 1 file (+1 −0): half.txt.");
    expect(report.parts.find((part) => part.name === "summary")?.note).toContain("no helper today");
    expect(readFileSync(join(reportDir(task.id), "log.jsonl"), "utf8")).toContain('"status":"failed"');
  });

  test("report.json keeps no secret from an error, a note or a commit, though it keeps them as they came (0.20 audit)", async () => {
    answer = async () => {
      throw new Error("the helper said API_TOKEN=abc123def456ghi789 was refused");
    };
    const task = await finished(hub.create({ prompt: "FAKE write a.txt hello\nFAKE say Done, with GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789 set.", cwd: folder(), manager: "you" }));
    const report = await made(task.id);
    const kept = readFileSync(join(reportDir(task.id), "report.json"), "utf8");
    expect(report.parts.find((part) => part.name === "summary")?.note).toContain("[redacted]");
    for (const secret of ["abc123def456ghi789", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"]) expect(kept).not.toContain(secret);
  });

  test("a task that changed nothing is summarised without asking the helper", async () => {
    const task = await finished(hub.create({ prompt: "FAKE say Nothing needed changing here at all.", cwd: folder(), manager: "you" }));
    const report = await made(task.id);
    expect(asked.some((prompt) => prompt.includes("Nothing needed changing"))).toBe(false);
    expect(report.headline).toBe("Nothing needed changing here at all.");
    expect(report.parts.find((part) => part.name === "changes")?.state).toBe("skipped");
  });

  test("fragments are served only from inside their own report, and only the ones it lists", async () => {
    answer = async () => "HEADLINE: Done\nSUMMARY:\nok";
    const task = await finished(hub.create({ prompt: "FAKE write x.txt one", cwd: folder(), manager: "you" }));
    await made(task.id);
    expect(reports.file(task.id, "summary.md")?.type).toStartWith("text/markdown");
    expect(reports.file(task.id, "report.json")).toBeDefined();
    for (const name of ["../../config.toml", "..\\..\\config.toml", "/etc/passwd", "C:\\Windows\\win.ini", "pictures/../../x", "journal.jsonl", "nothing.txt", "", "a/b/c.txt", "%2e%2e/config.toml"]) {
      expect(reports.file(task.id, name)).toBeUndefined();
    }
    expect(reports.file("../tasks", "summary.md")).toBeUndefined();
    expect(reports.file("no-such-task", "summary.md")).toBeUndefined();

    // The phone reads the same, through its own address, with the same limits.
    const phone = new Remote(hub, { live: () => [], usage: () => [], alerts: () => [], digest: async () => ({ date: "", projects: [], totals: { sessions: 0, tasks: 0, commits: 0, tokens: 0 } }), reports });
    const call = (path: string, post = false) => phone.api(new URL(`http://phone${path}`), post, {}) as Promise<any>;
    expect((await call(`/api/tasks/${task.id}/report`)).report).toMatchObject({ state: "ready", headline: "Done" });
    expect((await call(`/api/tasks/${task.id}`)).report).toMatchObject({ headline: "Done" });
    const served = (await call(`/api/tasks/${task.id}/report/file?name=summary.md`)) as Response;
    expect(await served.text()).toContain("Done");
    // A report is a document: nothing in it runs, sends a form, or acts as the phone's page.
    const policy = served.headers.get("content-security-policy") ?? "";
    for (const part of ["default-src 'none'", "form-action 'none'", "base-uri 'none'", "frame-ancestors 'none'"]) expect(policy).toContain(part);
    expect(policy.split(";").map((one) => one.trim())).toContain("sandbox");
    expect(policy).not.toContain("script-src");
    await expect(call(`/api/tasks/${task.id}/report/file?name=../../config.toml`)).rejects.toThrow("does not exist");
    await expect(call(`/api/tasks/${task.id}/report/file?name=journal.jsonl`)).rejects.toThrow("does not exist");
  });

  test("a report cut off by a restart is made on the next start, and an old task's can be asked for", async () => {
    answer = async () => "HEADLINE: Made after the restart\nSUMMARY:\nIt was.";
    const task = await finished(hub.create({ prompt: "FAKE write y.txt two", cwd: folder(), manager: "you" }));
    await made(task.id);
    // As if the service stopped halfway through making it.
    const cutOff: Report = { ...reports.get(task.id)!, state: "building", headline: "half made", parts: [] };
    writeJson(join(reportDir(task.id), "report.json"), cutOff);
    const again = new Reports(hub, { delayMs: 10, summarize: () => answer() });
    expect(again.get(task.id)?.state).toBe("building");
    await again.drain();
    const remade = await made(task.id, again);
    expect(remade.state).toBe("ready");
    expect(remade.headline).toBe("Made after the restart");
    expect(remade.attempts).toBeGreaterThan(1);

    // A task from long ago, only on disk, never reported.
    const old: Task = { ...structuredClone(task), id: "told1", title: "An old task", endedAt: Date.now() - 30 * 86_400_000 };
    writeJson(join(TASK_DIR, "told1.json"), old);
    expect(again.read("told1")).toMatchObject({ report: null, canMake: true });
    expect(again.regenerate("told1").state).toBe("pending");
    await again.drain();
    expect((await made("told1", again)).title).toBe("An old task");
    expect(() => again.regenerate("../../x")).toThrow("No task");
  });

  test("a task in a review loop is reported once the loop has ended", async () => {
    answer = async () => "HEADLINE: Loop done\nSUMMARY:\nok";
    const dir = folder();
    writeFileSync(join(dir, "NEEDS_FIX"), "");
    const task = hub.create({ prompt: "FAKE write z.txt three", cwd: dir, manager: "you", pipeline: { reviewer: "alpha", maxRounds: 2 } });
    await until("the loop to end", () => task.pipeline && ["ready", "exhausted", "stopped"].includes(task.pipeline.state) && task.status === "done", 90_000);
    const report = await made(task.id);
    expect(report.headline).toBe("Loop done");
    expect(report.taskEndedAt).toBe(task.endedAt);
  });

  test("the worker brief asks for pictures of visible work", () => {
    expect(PICTURES_BRIEF).toContain("capture_page");
    expect(PICTURES_BRIEF).toContain("attach_image");
    expect(existsSync(REPORTS_DIR)).toBe(true);
  });
});

describe("report pieces", () => {
  test("a unified diff reads like git's and counts its lines", () => {
    const made = unifiedDiff("src/a.ts", "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\n", "one\ntwo\nthree\nfour\nFIVE\nsix\nseven\neight\nnine\nten\n");
    expect(made.added).toBe(2);
    expect(made.removed).toBe(1);
    expect(made.text).toContain("--- a/src/a.ts\n+++ b/src/a.ts\n@@ -2,8 +2,9 @@\n two\n three\n four\n-five\n+FIVE\n six\n seven\n eight\n nine\n+ten\n");
    const created = unifiedDiff("new.txt", null, "hello\n");
    expect(created.text).toContain("--- /dev/null");
    expect(created.text).toContain("@@ -0,0 +1,1 @@\n+hello");
    expect(filesInDiff(made.text + created.text)).toEqual([
      { path: "src/a.ts", added: 2, removed: 1, change: "modified" },
      { path: "new.txt", added: 1, removed: 0, change: "added" },
    ]);
  });

  test("test commands are found among the tool calls with how they went", () => {
    const tests = testsFrom([
      { t: 1, ev: "tool", id: "a", title: "`bun test`", input: "bun test" },
      { t: 2500, ev: "tool_end", id: "a", status: "completed", output: "12 pass\n1 fail" },
      { t: 3, ev: "tool", id: "b", title: "Run cargo test" },
      { t: 4, ev: "tool_end", id: "b", status: "completed", exitCode: 0 },
      { t: 5, ev: "tool", id: "c", title: "Read src/a.ts" },
      { t: 6, ev: "tool", id: "d", input: "npx tsc --noEmit" },
      { t: 7, ev: "tool_end", id: "d", status: "failed" },
    ]);
    expect(tests.map((t) => [t.command, t.outcome])).toEqual([["bun test", "failed"], ["cargo test", "passed"], ["npx tsc --noEmit", "failed"]]);
    expect(tests[0]!.durationMs).toBe(2499);
  });

  test("the helper's answer is taken apart, and a free-form one still gives a headline", () => {
    expect(parseSummary("HEADLINE: Added the export button\nSUMMARY:\nIt works.\nTRY:\n1. Open /invoices\n2. Press Export")).toEqual({ headline: "Added the export button", summary: "It works.", tryIt: ["Open /invoices", "Press Export"] });
    expect(parseSummary("I fixed the flaky cart test by waiting for the request to finish first.").headline).toBe("I fixed the flaky cart test by waiting for the request to finish first.");
    // Too little to stand as a summary: the facts are used instead.
    expect(parseSummary("Done.")).toEqual({ headline: "", summary: "", tryIt: [] });
  });

  test("a damaged report.json is not served", () => {
    const dir = join(REPORTS_DIR, "tbroken");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "report.json"), "{ not json");
    writeFileSync(join(dir, "summary.md"), "secret");
    expect(reports.get("tbroken")).toBeUndefined();
    expect(reports.file("tbroken", "summary.md")).toBeUndefined();
  });
});
