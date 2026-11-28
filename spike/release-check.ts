// Checks a running (installed) daemon end to end: health, the phone page's pairing and
// authorisation, and one real isolated task with the cheapest agent.
// Usage: bun spike/release-check.ts <git repo> [agent]
import { connect } from "../src/client";

const repo = process.argv[2];
const agent = process.argv[3] ?? "codex";
if (!repo) throw new Error("usage: release-check.ts <repo> [agent]");
const client = await connect({ autostart: false });
const call = (method: "GET" | "POST", path: string, body?: unknown) => (client as any).call(method, path, body) as Promise<any>;
const ok = (name: string, pass: boolean, detail = "") => console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);

const doctor = await client.doctor();
ok("daemon version and health", Boolean(doctor.version), `${doctor.version}, corrupt files: ${(doctor.corruptFiles ?? []).length}`);
ok("Zed entry points at this build", doctor.zed.current === true, `installed=${doctor.zed.installed} configured=${doctor.zed.configured}`);
const state = await client.state();
ok("setup not shown on an existing installation", (state as any).setup === false);

// ---- phone page ----
const remote = await call("GET", "/remote");
if (!remote.url) ok("phone page running", false, remote.reason);
else {
  ok("phone address holds no key", !remote.url.includes("?") && !remote.url.includes("k="));
  const page = (path: string, init: RequestInit = {}) => fetch(`${remote.url}${path}`, { redirect: "manual", ...init });
  ok("unpaired visit is sent to the pairing page", (await page("/")).status === 302);
  ok("unpaired API call is refused", (await page("/api/state")).status === 401);
  ok("a wrong code is refused", (await page("/api/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "AAAA-AAAA" }) })).status === 400);
  const { code } = await call("POST", "/remote/pair");
  const paired = await page("/api/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
  const cookie = (paired.headers.get("set-cookie") ?? "").split(";")[0]!;
  ok("the right code pairs and sets an HttpOnly cookie", paired.status === 200 && /HttpOnly/i.test(paired.headers.get("set-cookie") ?? ""));
  ok("the code cannot be used twice", (await page("/api/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) })).status === 400);
  const list = await page("/api/state", { headers: { cookie } });
  ok("a paired phone sees the tasks", list.status === 200 && Array.isArray(((await list.json()) as any).tasks));
  ok("a request from another site is refused", (await page("/api/tasks/x/cancel", { method: "POST", headers: { cookie, origin: "http://evil.example" } })).status === 403);
  ok("an answer without the question's id is refused", [409, 400].includes((await page("/api/tasks/nope/permission", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ allow: true }) })).status));
  await call("POST", "/remote/unpair");
  ok("unpairing locks the phone out", (await page("/api/state", { headers: { cookie } })).status === 401);
}

// ---- one real isolated task ----
const task = await client.create({ prompt: "Create a file named release-check.txt containing exactly the word ok. Do nothing else.", cwd: repo, agent, isolate: true, manager: "you" });
const done = await client.wait(task.id, 240_000);
ok("an isolated task with a real agent finishes", done.status === "done", `${done.status}; ${done.worktree?.summary ?? done.error ?? ""}`);
if (done.status === "done") {
  ok("its change is recorded", (done.worktree?.files ?? []).includes("release-check.txt"), (done.worktree?.files ?? []).join(","));
  const { diff } = await call("GET", `/tasks/${task.id}/diff`);
  ok("the diff is readable", diff.includes("+++ b/release-check.txt"));
  const discarded = await call("POST", `/tasks/${task.id}/discard`);
  ok("discarding removes the copy", discarded.worktree.state === "discarded");
  const left = Bun.spawnSync(["git", "worktree", "list"], { cwd: repo, stdout: "pipe" }).stdout.toString().trim().split("\n").length - 1;
  ok("no copies left in the repository", left === 0, `${left} left`);
}
process.exit(0);
