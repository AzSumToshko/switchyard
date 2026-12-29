// What a caller other than the app may do to a task (src/freedom.ts, Hub.restrain), and the ends of
// tasks that used to go wrong: a pause while the work is being recorded, a turn stopped for its time
// limit, a task that goes on by itself after its usage limit. Driven on a Hub with the fake agent.
import "./home";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TASK_DIR, ensureHome, type AgentConfig, type Config } from "../src/config";
import { HARMLESS_OPTIONS, mayChoose, narrowOptions } from "../src/freedom";
import { Hub, type HubEvent } from "../src/hub";
import { FOR_PHONE_HEADER, continuesInApp } from "../src/phone-voice";
import { RateLimit, askShares } from "../src/ratelimit";
import { Remote } from "../src/remote";
import { localFolder } from "../src/roots";
import { WORKTREE_DIR } from "../src/worktree";
import type { Task } from "../src/types";

setDefaultTimeout(120_000);
const FAKE = [process.execPath, join(import.meta.dir, "fake-agent.ts")];
const STATE = mkdtempSync(join(tmpdir(), "switchyard-restraint-"));
process.env.FAKE_AGENT_STATE = STATE;

const agent = (over: Partial<AgentConfig>): AgentConfig => ({ enabled: true, label: "", description: "", kinds: [], never: [], options: {}, permissions: "ask", command: FAKE, ...over });
const config: Config = {
  port: 47993, default_agent: "alpha", max_depth: 2, max_concurrent: 4, idle_minutes: 1, usage_refresh_seconds: 30, read_usage: false, turn_timeout_minutes: 0, stuck_minutes: 0,
  wait_for_reset: true, notify_outside: true, auto_update: true, auto_resume: true, utility_agent: "alpha", notify_url: "", notify_token: "",
  budget: { enabled: false, protect: "alpha", keep_kinds: [], effort: "" },
  remote: { enabled: false, port: 47992, screen: false, roots: [], device_days: 30 },
  agents: {
    alpha: agent({ label: "Alpha" }), beta: agent({ label: "Beta", permissions: "allow" }), claude: agent({ label: "Claude" }),
    // The user's standing settings, in Settings: a mode that never asks and a sandbox with full access.
    bold: agent({ label: "Bold", permissions: "allow", options: { model: "m0", mode: "bypassPermissions", sandbox: "danger-full-access" } }),
  },
};

ensureHome();
const hub = new Hub(config, { command: "bun", args: [] });
const events: HubEvent[] = [];
hub.onEvent = (event) => void events.push(event);
afterAll(() => hub.shutdown());

async function until<T>(what: string, probe: () => T | undefined | false, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(2);
  }
}
const ended = (task: Task) => until(`task ${task.title} to end (now ${task.status})`, () => ["done", "failed", "cancelled", "interrupted"].includes(task.status) && task, 60_000);
const folder = () => mkdtempSync(join(tmpdir(), "switchyard-restraint-work-"));
const runtime = (id: string) => (hub as any).runtime.get(id) as { finishing?: boolean; pauseRequested?: boolean; redirect?: string; timedOut?: boolean; narrow?: boolean; endedNarrow?: boolean };
/** The turn that ended was one something other than the app asked for: the mark moves off the running turn when it ends. */
const endedRestrained = (id: string) => runtime(id).narrow === false && runtime(id).endedNarrow === true;
/** Answers the request a task is waiting on with "allow once". */
const approve = (task: Task) => {
  const asked = task.pendingPermission!;
  hub.resolvePermission(task.id, asked.options.find((one) => one.kind === "allow_once")?.optionId ?? asked.options[0]!.optionId, asked.id);
};
const infos = (task: Task, text: string) => task.log.filter((entry) => entry.type === "info" && entry.text.includes(text)).length;

describe("the options a caller other than the app may choose", () => {
  test("the model and how hard it thinks, and a mode that still asks; nothing else", () => {
    for (const key of HARMLESS_OPTIONS) expect(mayChoose(key, "anything")).toBe(true);
    expect(mayChoose("mode", "plan")).toBe(true);
    expect(mayChoose("mode", "default")).toBe(true);
    expect(mayChoose("mode", "bypassPermissions")).toBe(false);
    expect(mayChoose("mode", "acceptEdits")).toBe(false);
    // Another agent's options that decide what it may do unasked, under names of their own.
    expect(mayChoose("sandbox", "danger-full-access")).toBe(false);
    expect(mayChoose("approval_policy", "never")).toBe(false);
    expect(mayChoose("model", { nested: true })).toBe(false);
    expect(narrowOptions({ model: "m", effort: "high", mode: "bypassPermissions", sandbox: "off" })).toEqual({ kept: { model: "m", effort: "high" }, dropped: ["mode", "sandbox"] });
    expect(narrowOptions(undefined)).toEqual({ kept: {}, dropped: [] });
    expect(narrowOptions(["mode"])).toEqual({ kept: {}, dropped: [] });
  });

  test("a rerun not asked for in the app keeps only those", async () => {
    const task = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "you", permissions: "allow", options: { model: "m1", mode: "bypassPermissions", sandbox: "off" } });
    await ended(task);
    const again = hub.rerun(task.id, { ask: true });
    expect({ permissions: again.permissions, options: again.options }).toEqual({ permissions: "ask", options: { model: "m1" } });
    await ended(again);
  });
});

describe("a message that did not come from the app", () => {
  test("is told to the agent as not written in the app, and that turn asks before it acts; the next from the app has it all again", async () => {
    const task = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "you", permissions: "allow", options: { model: "m1", mode: "bypassPermissions" } });
    await ended(task);
    expect(infos(task, 'option "mode"')).toBe(1);
    hub.send(task.id, "FAKE echo-prompt", "program");
    await ended(task);
    expect(task.status).toBe("done");
    expect(task.output).toContain("not written in the app");
    // The command line may be the user's own: the agent is not told it is not.
    expect(task.output).not.toContain("not written by the user");
    expect(task.output).toContain("FAKE echo-prompt");
    // What the user gave the task stays its own; only that turn went without it.
    expect({ permissions: task.permissions, options: task.options, restrainNext: task.restrainNext }).toEqual({ permissions: "allow", options: { model: "m1", mode: "bypassPermissions" }, restrainNext: undefined });
    expect(task.log.some((entry) => entry.type === "user" && entry.from === "program" && entry.text === "FAKE echo-prompt")).toBe(true);
    expect(infos(task, "Continued from outside the app")).toBe(1);
    // The agent was started again without the mode: the model is set a second time, the mode not.
    expect(infos(task, 'option "model"')).toBe(2);
    expect(infos(task, 'option "mode"')).toBe(1);

    // Another turn from outside the app asks before it acts.
    hub.send(task.id, "FAKE ask risky one\nFAKE say asked", "program");
    await until("it to ask", () => task.status === "needs_approval" && task.pendingPermission);
    expect(infos(task, "auto-approved: risky one")).toBe(0);
    approve(task);
    await ended(task);
    expect(task.output).toBe("allowed asked");

    // The user's next message, from the app, has the freedom the user gave: the mode again, and no asking.
    hub.send(task.id, "FAKE ask risky two\nFAKE say free");
    await ended(task);
    expect({ status: task.status, output: task.output }).toEqual({ status: "done", output: "allowed free" });
    expect(infos(task, "auto-approved: risky two")).toBe(1);
    expect(infos(task, 'option "mode"')).toBe(2);
  });

  test("from the app it is the user's, and the task keeps what it was given", async () => {
    const task = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "you", permissions: "allow" });
    await ended(task);
    hub.send(task.id, "FAKE echo-prompt");
    await ended(task);
    expect(task.output).not.toContain("not written by the user");
    expect(task.permissions).toBe("allow");
    expect(task.log.findLast((entry) => entry.type === "user")?.from).toBeUndefined();
  });

  test("a task with nothing to take back is continued as it is: what an agent delegated keeps working", async () => {
    const task = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "claude", options: { effort: "high" } });
    await ended(task);
    hub.send(task.id, "FAKE say second", "program");
    await ended(task);
    expect({ status: task.status, output: task.output, permissions: task.permissions, options: task.options }).toEqual({ status: "done", output: "second", permissions: undefined, options: { effort: "high" } });
    expect(infos(task, "Continued by a program")).toBe(0);
  });

  test("a task that falls back to the agent's \"allow\" asks too: an outside turn never approves by itself", async () => {
    const task = hub.create({ prompt: "FAKE ask risky one\nFAKE say free", cwd: folder(), manager: "you", agent: "beta" });
    await ended(task);
    expect({ output: task.output, permissions: task.permissions }).toEqual({ output: "allowed free", permissions: undefined });
    expect(hub.allowsUnasked(task)).toBe(true);
    hub.send(task.id, "FAKE ask risky two\nFAKE say asked", "program");
    await until("it to ask", () => task.status === "needs_approval" && task.pendingPermission);
    expect(infos(task, "auto-approved: risky two")).toBe(0);
    expect(infos(task, "Continued from outside the app")).toBe(1);
    approve(task);
    await ended(task);
    expect(task.output).toBe("allowed asked");
    // The app's next message has the agent's "allow" again.
    hub.send(task.id, "FAKE ask risky three\nFAKE say free again");
    await ended(task);
    expect(infos(task, "auto-approved: risky three")).toBe(1);
  });

  test("an interruption says who interrupted", async () => {
    const task = hub.create({ prompt: "FAKE sleep 30000", cwd: folder(), manager: "you", permissions: "allow" });
    await until("it to work", () => task.status === "running" && task.sessionId);
    hub.interrupt(task.id, "FAKE echo-prompt", "program");
    await until("the new turn to end", () => task.status === "done" && task.output.includes("FAKE echo-prompt") && task);
    expect(task.output).toContain("You were interrupted with the message below");
    expect(task.permissions).toBe("allow");
    expect(endedRestrained(task.id)).toBe(true);
    expect(infos(task, "Interrupted from outside the app")).toBe(1);
  });

  test("so does a paused task resumed with a message, and a task continued after its limit", async () => {
    const task = hub.create({ prompt: "FAKE sleep 30000", cwd: folder(), manager: "you", permissions: "allow" });
    await until("it to work", () => task.status === "running" && task.sessionId);
    hub.pause(task.id);
    await until("it to be parked", () => task.status === "paused" && !runtime(task.id).pauseRequested);
    hub.unpause(task.id, "FAKE echo-prompt", "program");
    await ended(task);
    expect(task.output).toContain("not written in the app");
    expect(task.permissions).toBe("allow");
    expect(infos(task, "Resumed from outside the app")).toBe(1);

    const other = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "you", permissions: "allow" });
    await ended(other);
    hub.resume(other.id, false, "program");
    expect(other.restrainNext === true || runtime(other.id).narrow === true).toBe(true);
    await ended(other);
    expect(endedRestrained(other.id)).toBe(true);
    expect(other.permissions).toBe("allow");
  });

  test("a program's turn that hit its usage limit goes on after it restrained, also when started early", async () => {
    const task = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "you", permissions: "allow" });
    await ended(task);
    hub.send(task.id, "FAKE limit-once restraint-m1", "program");
    await until("it to wait for its limit", () => task.status === "scheduled" && task.limitHit && task.resumePrompt && task);
    expect(task.restrainNext).toBe(true);
    expect(infos(task, "Going on after its limit")).toBe(1);
    // What it goes on with, here one that asks; started now rather than when the limit resets.
    task.resumePrompt = "FAKE ask risky\nFAKE say went on";
    hub.startNow(task.id);
    await until("it to ask", () => task.status === "needs_approval" && task.pendingPermission);
    expect(infos(task, "auto-approved: risky")).toBe(0);
    approve(task);
    await ended(task);
    expect({ output: task.output, permissions: task.permissions }).toEqual({ output: "allowed went on", permissions: "allow" });

    // A turn from the app that hits its limit goes on with the freedom the user gave.
    const own = hub.create({ prompt: "FAKE limit-once restraint-m1b", cwd: folder(), manager: "you", permissions: "allow" });
    await until("it to wait for its limit", () => own.status === "scheduled" && own.limitHit && own.resumePrompt && own);
    expect(own.restrainNext).toBeUndefined();
    own.resumePrompt = "FAKE ask risky\nFAKE say free";
    hub.startNow(own.id);
    await ended(own);
    expect({ output: own.output, approved: infos(own, "auto-approved: risky") }).toEqual({ output: "allowed free", approved: 1 });
  });

  test("a program's message that waited through a pause stays restrained when the app resumes it", async () => {
    const task = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "you", permissions: "allow" });
    await ended(task);
    // The program's message waits for a slot, and the task is paused while it waits.
    hub.hold(true);
    hub.send(task.id, "FAKE ask risky\nFAKE say from program", "program");
    await until("it to wait for a slot", () => task.status === "queued" && task);
    hub.pause(task.id);
    hub.hold(false);
    await until("it to be parked", () => task.status === "paused" && !runtime(task.id).pauseRequested && task.resumePrompt);
    expect(task.resumeRestrained).toBe(true);
    // The user presses Resume in the app: the program's text still asks before it acts.
    hub.unpause(task.id, undefined, undefined, undefined, true);
    await until("it to ask", () => task.status === "needs_approval" && task.pendingPermission);
    expect(infos(task, "auto-approved: risky")).toBe(0);
    approve(task);
    await ended(task);
    expect(task.resumeRestrained).toBeUndefined();
    // The app's own next message has the freedom the user gave.
    hub.send(task.id, "FAKE ask risky\nFAKE say own", undefined, undefined, true);
    await ended(task);
    expect(infos(task, "auto-approved: risky")).toBe(1);
  });

  test("a paused task that is cancelled forgets the program's text it kept, and whose it was", async () => {
    const task = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "you", permissions: "allow" });
    await ended(task);
    hub.hold(true);
    hub.send(task.id, "FAKE ask risky\nFAKE say from program", "program");
    await until("it to wait for a slot", () => task.status === "queued" && task);
    hub.pause(task.id);
    hub.hold(false);
    await until("it to be parked", () => task.status === "paused" && !runtime(task.id).pauseRequested && task.resumePrompt);
    expect(task.resumeRestrained).toBe(true);
    await hub.cancel(task.id);
    await until("it to end", () => task.status === "cancelled" && task);
    expect({ prompt: task.resumePrompt, restrained: task.resumeRestrained }).toEqual({ prompt: undefined, restrained: undefined });
    // The user's own message later has the freedom the user gave.
    hub.send(task.id, "FAKE ask risky\nFAKE say own", undefined, undefined, true);
    await ended(task);
    expect(infos(task, "auto-approved: risky")).toBe(1);
  });

  test("an empty resume from outside the app is restrained and says who resumed it", async () => {
    // Waiting for a slot when it is paused, it keeps its brief to go on with.
    hub.hold(true);
    const task = hub.create({ prompt: "FAKE ask risky\nFAKE say went on", cwd: folder(), manager: "you", permissions: "allow" });
    await until("it to wait for a slot", () => task.status === "queued" && task);
    hub.pause(task.id);
    hub.hold(false);
    await until("it to be parked", () => task.status === "paused" && !runtime(task.id).pauseRequested && task.resumePrompt);
    hub.unpause(task.id, undefined, "program");
    expect(infos(task, "Resumed from outside the app")).toBe(1);
    expect(infos(task, "Resumed by you")).toBe(0);
    // It asks, although the task approves by itself when the user lets it go on.
    await until("it to ask", () => task.status === "needs_approval" && task.pendingPermission);
    expect(infos(task, "auto-approved: risky")).toBe(0);
    approve(task);
    await ended(task);
    expect({ status: task.status, output: task.output, permissions: task.permissions }).toEqual({ status: "done", output: "allowed went on", permissions: "allow" });

    // Paused while working and resumed without a word: the agent is told who resumed it.
    const busy = hub.create({ prompt: "FAKE sleep 30000", cwd: folder(), manager: "you", permissions: "allow" });
    await until("it to work", () => busy.status === "running" && busy.sessionId);
    hub.pause(busy.id);
    await until("it to be parked", () => busy.status === "paused" && !runtime(busy.id).pauseRequested);
    hub.unpause(busy.id, undefined, "program");
    expect(busy.log.findLast((entry) => entry.type === "user")).toMatchObject({ from: "program", text: "Continue where you left off." });
    await ended(busy);
    expect(endedRestrained(busy.id)).toBe(true);
    expect(infos(busy, "Resumed from outside the app")).toBe(1);
  });
});

describe("the agent's usual options that act unasked (0.23.1 review)", () => {
  const options = (task: Task, name: string) => infos(task, `option "${name}"`);

  test("a task the app starts has them; one started outside the app does not, on any turn", async () => {
    const mine = hub.create({ prompt: "FAKE say mine", cwd: folder(), manager: "you", agent: "bold" });
    await ended(mine);
    expect([options(mine, "mode"), options(mine, "sandbox"), options(mine, "model")]).toEqual([1, 1, 1]);

    // As the daemon starts it for a program holding the token.
    const theirs = hub.create({ prompt: "FAKE say theirs", cwd: folder(), manager: "you", agent: "bold", outside: true, options: { mode: "acceptEdits", effort: "high" } });
    expect({ permissions: theirs.permissions, outside: theirs.outside, options: theirs.options }).toEqual({ permissions: "ask", outside: true, options: { effort: "high" } });
    expect(hub.allowsUnasked(theirs)).toBe(false);
    await ended(theirs);
    expect([options(theirs, "mode"), options(theirs, "sandbox"), options(theirs, "model")]).toEqual([0, 0, 1]);
    expect(infos(theirs, "Started outside the app")).toBe(1);
    // A message from the app to it is still the task a program started: the agent's usual options stay out.
    hub.send(theirs.id, "FAKE say again");
    await ended(theirs);
    expect([options(theirs, "mode"), options(theirs, "sandbox")]).toEqual([0, 0]);
    // A rerun of it, even from the app, is started outside the app too.
    const again = hub.rerun(theirs.id);
    expect(again.outside).toBe(true);
    await ended(again);
    expect(options(again, "mode")).toBe(0);
  });

  test("a restrained turn of the app's task goes without them, and the app's next turn has them again", async () => {
    const task = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "you", agent: "bold" });
    await ended(task);
    hub.send(task.id, "FAKE ask risky one\nFAKE say asked", "program");
    await until("it to ask", () => task.status === "needs_approval" && task.pendingPermission);
    approve(task);
    await ended(task);
    // Started again without the mode and the sandbox: only the model is set a second time.
    expect([options(task, "model"), options(task, "mode"), options(task, "sandbox")]).toEqual([2, 1, 1]);
    expect(infos(task, "goes without its mode, sandbox setting")).toBe(1);
    hub.send(task.id, "FAKE say free");
    await ended(task);
    expect([options(task, "model"), options(task, "mode"), options(task, "sandbox")]).toEqual([3, 2, 2]);
  });

  test("a plan step, a schedule's web request and a worker's delegation that ask go without them too", async () => {
    // What each of those passes to create (src/plans.ts, src/schedules.ts, scopedAllows in src/daemon.ts).
    const step = hub.create({ prompt: "FAKE say step", cwd: folder(), manager: "you", agent: "bold", permissions: "ask", outside: true });
    const hooked = hub.create({ prompt: "FAKE say hook", cwd: folder(), manager: "schedule", agent: "bold", permissions: "ask", outside: true });
    for (const one of [step, hooked]) {
      await ended(one);
      expect([options(one, "mode"), options(one, "sandbox")]).toEqual([0, 0]);
    }
    // A screen picture at the end is the app's to ask for.
    const screen = hub.create({ prompt: "FAKE say s", cwd: folder(), manager: "you", outside: true, screenOnFinish: true });
    expect(screen.screenOnFinish).toBeUndefined();
    await ended(screen);
  });

  test("the user setting such a task to allow in the app gives it the agent's usual options again", async () => {
    const task = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "you", agent: "bold", outside: true });
    await ended(task);
    hub.setPermissions(task.id, "allow");
    expect(task.outside).toBeUndefined();
    hub.send(task.id, "FAKE say second");
    await ended(task);
    expect(options(task, "mode")).toBe(1);
  });

  test("a turn set aside for a program stays so when the assistant goes on with it for a phone (round 10)", async () => {
    const task = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "you", agent: "bold" });
    await ended(task);
    hub.restrain(task);
    // Her call for a phone's command shows the app's proof, so it has no "from"; its header holds it back (src/daemon.ts).
    const forPhone = new Headers({ [FOR_PHONE_HEADER]: "1" });
    expect(continuesInApp(undefined, forPhone)).toBe(false);
    hub.send(task.id, "FAKE ask risky\nFAKE say continue", undefined, undefined, continuesInApp(undefined, forPhone));
    await until("it to ask", () => task.status === "needs_approval" && task.pendingPermission);
    expect(infos(task, "auto-approved: risky")).toBe(0);
    approve(task);
    await ended(task);
    expect(options(task, "mode")).toBe(1);
    // The app itself, and a program, as before.
    expect(continuesInApp(undefined, new Headers())).toBe(true);
    expect(continuesInApp("program", new Headers())).toBe(false);
    expect(continuesInApp("manager", forPhone)).toBe(false);
  });

  test("a turn set aside for a program, then asked for in the app, is the user's (inAppTurn)", async () => {
    const task = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "you", agent: "bold" });
    await ended(task);
    // A program's turn that did not run (it was paused while it waited, say) leaves the mark behind.
    hub.restrain(task);
    expect(task.restrainNext).toBe(true);
    hub.send(task.id, "FAKE ask risky\nFAKE say free", undefined, undefined, true);
    expect(task.restrainNext).toBeUndefined();
    await ended(task);
    expect(infos(task, "auto-approved: risky")).toBe(1);
    expect(options(task, "mode")).toBe(1);
  });
});

describe("the app's message and a program's turn that has not run (round 12)", () => {
  const options = (task: Task, name: string) => infos(task, `option "${name}"`);
  /** As the daemon's routes call the hub for the user in the app: no `from`, and inApp. */
  const app = { send: (id: string, text: string) => hub.send(id, text, undefined, undefined, true), unpause: (id: string, text?: string) => hub.unpause(id, text, undefined, undefined, true), interrupt: (id: string, text: string) => hub.interrupt(id, text, undefined, undefined, true) };

  test("the reviewer's probe: a program's text added to a scheduled task stays restrained after the app pauses and resumes it", async () => {
    const task = hub.create({ prompt: "FAKE say scheduled", cwd: folder(), manager: "you", agent: "bold", runAt: Date.now() + 3_600_000 });
    expect(task.status).toBe("scheduled");
    // Its text on lines of their own, so the fake agent acts on it.
    hub.interrupt(task.id, "then this:\nFAKE ask risky\nFAKE say done", "program");
    expect(task.restrainNext).toBe(true);
    hub.pause(task.id);
    app.unpause(task.id);
    // Back to waiting for its time: nothing the user asked for has started.
    expect({ status: task.status, restrainNext: task.restrainNext }).toEqual({ status: "scheduled", restrainNext: true });
    hub.startNow(task.id);
    await until("it to ask", () => task.status === "needs_approval" && task.pendingPermission);
    expect(infos(task, "auto-approved: risky")).toBe(0);
    approve(task);
    await ended(task);
    expect(options(task, "mode")).toBe(0);
    expect(endedRestrained(task.id)).toBe(true);
  });

  test("resumed in the app with a message of the user's, it starts with the program's text in it, still restrained", async () => {
    const task = hub.create({ prompt: "FAKE ask risky\nFAKE say scheduled", cwd: folder(), manager: "you", agent: "bold", runAt: Date.now() + 3_600_000 });
    hub.interrupt(task.id, "and more", "program");
    // The app's own words added while it waits change nothing: it is still waiting for its time.
    app.interrupt(task.id, "mine too");
    expect({ status: task.status, restrainNext: task.restrainNext }).toEqual({ status: "scheduled", restrainNext: true });
    hub.pause(task.id);
    app.unpause(task.id, "go now");
    await until("it to ask", () => task.status === "needs_approval" && task.pendingPermission);
    expect(infos(task, "auto-approved: risky")).toBe(0);
    approve(task);
    await ended(task);
    expect(options(task, "mode")).toBe(0);
  });

  test("the app's message that is refused while a program's turn waits for a slot lifts nothing", async () => {
    const task = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "you", agent: "bold" });
    await ended(task);
    hub.hold(true);
    try {
      hub.send(task.id, "FAKE ask risky\nFAKE say from program", "program");
      await until("it to wait for a slot", () => task.status === "queued" && task);
      // A stale message from the app, and an interruption, are refused: the program's turn stays its own.
      expect(() => app.send(task.id, "FAKE say mine")).toThrow("still queued");
      expect(() => app.interrupt(task.id, "FAKE say mine")).toThrow("not working yet");
      expect(task.restrainNext).toBe(true);
    } finally {
      hub.hold(false);
    }
    await until("it to ask", () => task.status === "needs_approval" && task.pendingPermission);
    expect(infos(task, "auto-approved: risky")).toBe(0);
    approve(task);
    await ended(task);
    expect(endedRestrained(task.id)).toBe(true);
  });

  test("Continue pressed while a program's turn is being paused in its wait is refused and lifts nothing; the Resume after carries it restrained", async () => {
    const task = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "you", agent: "bold" });
    await ended(task);
    hub.hold(true);
    hub.send(task.id, "FAKE ask risky\nFAKE say from program", "program");
    await until("it to wait for a slot", () => task.status === "queued" && task);
    hub.pause(task.id);
    expect(() => app.unpause(task.id)).toThrow("still being paused");
    expect(task.restrainNext).toBe(true);
    hub.hold(false);
    await until("it to be parked", () => task.status === "paused" && !runtime(task.id).pauseRequested && task.resumePrompt);
    expect(task.resumeRestrained).toBe(true);
    // The user's Resume, and a message of the user's with it: the program's text is still in that turn.
    app.unpause(task.id, "FAKE say and mine");
    await until("it to ask", () => task.status === "needs_approval" && task.pendingPermission);
    expect(infos(task, "auto-approved: risky")).toBe(0);
    approve(task);
    await ended(task);
    expect(endedRestrained(task.id)).toBe(true);
  });

  test("a program's turn paused while it works goes on restrained after a plain Resume in the app; a message of the user's is theirs", async () => {
    const task = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "you", agent: "bold" });
    await ended(task);
    hub.send(task.id, "FAKE sleep 30000", "program");
    await until("it to work", () => task.status === "running" && runtime(task.id).narrow);
    hub.pause(task.id);
    await until("it to be parked", () => task.status === "paused" && !runtime(task.id).pauseRequested);
    expect(task.restrainNext).toBe(true);
    app.unpause(task.id);
    await ended(task);
    expect(endedRestrained(task.id)).toBe(true);
    // The same, then the user's own words: their turn, with the freedom they gave.
    hub.send(task.id, "FAKE sleep 30000", "program");
    await until("it to work", () => task.status === "running" && runtime(task.id).narrow);
    hub.pause(task.id);
    await until("it to be parked", () => task.status === "paused" && !runtime(task.id).pauseRequested);
    app.unpause(task.id, "FAKE ask risky\nFAKE say mine");
    await ended(task);
    expect(infos(task, "auto-approved: risky")).toBe(1);
    expect(endedRestrained(task.id)).toBe(false);
  });

  test("the app's message that replaces a program's waiting interruption is the user's", async () => {
    const task = hub.create({ prompt: "FAKE sleep 30000", cwd: folder(), manager: "you", agent: "bold" });
    await until("it to work", () => task.status === "running" && task.sessionId);
    hub.interrupt(task.id, "FAKE say from program", "program");
    expect(task.restrainNext).toBe(true);
    app.interrupt(task.id, "FAKE ask risky\nFAKE say mine");
    await until("the user's turn to end", () => task.status === "done" && task.output.includes("mine") && task);
    expect(infos(task, "auto-approved: risky")).toBe(1);
  });
});

describe("a task's title (round 12)", () => {
  test("is kept on one line and at most 90 characters, whoever starts the task: it names the task in the requests the user is asked to allow", async () => {
    const long = hub.create({ prompt: "FAKE say titled", title: `Refactor the payment module:\n${"split the long handlers into smaller ones; ".repeat(10)}`, cwd: folder(), manager: "you" });
    expect(long.title.length).toBeLessThanOrEqual(90);
    expect(long.title).not.toContain("\n");
    expect(long.title.endsWith("…")).toBe(true);
    const short = hub.create({ prompt: "FAKE say titled", title: "  Fix   the cart ", cwd: folder(), manager: "you" });
    expect(short.title).toBe("Fix the cart");
    await Promise.all([ended(long), ended(short)]);
  });
});

describe("a task's folder", () => {
  test("one on another computer is refused by its spelling, before anything looks at it", () => {
    for (const cwd of ["\\\\h\\s", "//h/s", "\\/h/s", "\\??\\UNC\\h\\s", "\\\\?\\UNC\\h\\s", "\\\\.\\UNC\\h\\s", "relative\\path", ""]) {
      const started = performance.now();
      expect(() => hub.create({ prompt: "FAKE say x", cwd, manager: "you" }), cwd).toThrow(/this computer's drives/);
      expect(performance.now() - started, cwd).toBeLessThan(50);
    }
    // Windows' long spelling of a folder on a drive is one on this computer.
    expect(localFolder("\\\\?\\C:\\code")).toBe(true);
    expect(localFolder("C:/code")).toBe(true);
  });
});

describe("starting a scheduled task early (0.23.2 review)", () => {
  test("is judged on the task and its agent's settings, not on how its last turn ran", async () => {
    const at = Date.now() + 86_400_000;
    // Asks, but its agent's usual mode bypasses prompts: a turn the app asks for would act unasked.
    const bold = hub.create({ prompt: "FAKE say bold", cwd: folder(), manager: "you", agent: "bold", permissions: "ask", runAt: at });
    const free = hub.create({ prompt: "FAKE say free", cwd: folder(), manager: "you", agent: "beta", runAt: at });
    const careful = hub.create({ prompt: "FAKE say careful", cwd: folder(), manager: "you", agent: "alpha", runAt: at });
    const outside = hub.create({ prompt: "FAKE say outside", cwd: folder(), manager: "you", agent: "bold", permissions: "ask", outside: true, runAt: at });
    expect([bold, free, careful, outside].map((task) => task.status)).toEqual(["scheduled", "scheduled", "scheduled", "scheduled"]);
    expect([bold, free, careful, outside].map((task) => hub.actsUnaskedAsSet(task))).toEqual([true, true, false, false]);
    for (const task of [bold, free, careful, outside]) await hub.cancel(task.id);
  });

  test("a restrained turn's mark is cleared when it ends, and set aside again when the app's next turn starts", async () => {
    const task = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "you", permissions: "allow" });
    await ended(task);
    hub.send(task.id, "FAKE say from a program", "program");
    await ended(task);
    expect(endedRestrained(task.id)).toBe(true);
    // Until another turn starts, what the ended one left running is held to it.
    expect(hub.allowsUnasked(task)).toBe(false);
    expect(hub.actsUnaskedAsSet(task)).toBe(true);
    hub.send(task.id, "FAKE ask risky\nFAKE say free");
    await ended(task);
    expect({ narrow: runtime(task.id).narrow, ended: runtime(task.id).endedNarrow, approved: infos(task, "auto-approved: risky") }).toEqual({ narrow: false, ended: false, approved: 1 });
    expect(hub.allowsUnasked(task)).toBe(true);
  });
});

describe("what a task writes for every project (round 11)", () => {
  test("is held back while its turn, or its task, was not asked for in the app", async () => {
    const task = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "you", permissions: "allow" });
    await ended(task);
    expect(hub.heldBack(task.id)).toBe(false);
    hub.send(task.id, "FAKE say from a program", "program");
    await ended(task);
    // The program's turn ended; until the app's next one starts it still counts.
    expect(hub.heldBack(task.id)).toBe(true);
    hub.send(task.id, "FAKE say free");
    await ended(task);
    expect(hub.heldBack(task.id)).toBe(false);
    // A task started outside the app, on every turn; and one that is not known.
    const outside = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "you", outside: true });
    await ended(outside);
    expect(hub.heldBack(outside.id)).toBe(true);
    expect(hub.heldBack("tnothere")).toBe(true);
  });
});

describe("a message from the agent that delegated the task", () => {
  test("is labelled as that agent's, and the task goes on with the freedom it has", async () => {
    const parent = hub.create({ prompt: "FAKE say managing", cwd: folder(), manager: "you", title: "Lead the work" });
    await ended(parent);
    const child = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "alpha", parentId: parent.id, permissions: "allow" });
    await ended(child);
    hub.send(child.id, "FAKE echo-prompt", "manager", parent.id);
    await ended(child);
    expect(child.output).toContain('Alpha (working on "Lead the work"), the agent that delegated this task to you');
    expect(child.output).not.toContain("not written in the app");
    expect(child.log.findLast((entry) => entry.type === "user")).toMatchObject({ from: "manager", text: "FAKE echo-prompt" });
    expect(infos(child, "Continued")).toBe(0);
    hub.send(child.id, "FAKE ask build\nFAKE say built", "manager", parent.id);
    await ended(child);
    expect({ output: child.output, permissions: child.permissions }).toEqual({ output: "allowed built", permissions: "allow" });
    expect(infos(child, "auto-approved: build")).toBe(1);
  });

  test("that asks, continued by a program, passes that on to a child that may act unasked", async () => {
    // The manager asks (the agent's setting): it has nothing of its own to take back, but its turn is still an outside one.
    const parent = hub.create({ prompt: "FAKE say managing", cwd: folder(), manager: "you", title: "Asking lead" });
    await ended(parent);
    const child = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "alpha", parentId: parent.id, permissions: "allow" });
    await ended(child);
    hub.send(parent.id, "FAKE sleep 30000", "program");
    await until("the manager to work", () => parent.status === "running" && runtime(parent.id).narrow);
    expect(infos(parent, "Continued from outside the app")).toBe(0);
    hub.send(child.id, "FAKE ask build\nFAKE say built", "manager", parent.id);
    await until("it to ask", () => child.status === "needs_approval" && child.pendingPermission);
    expect(infos(child, "auto-approved: build")).toBe(0);
    approve(child);
    await ended(child);
    expect(child.permissions).toBe("allow");
    await hub.cancel(parent.id);
    await ended(parent);
  });

  test("whose own turn is restrained passes that on", async () => {
    const parent = hub.create({ prompt: "FAKE say managing", cwd: folder(), manager: "you", permissions: "allow" });
    await ended(parent);
    const child = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "alpha", parentId: parent.id, permissions: "allow" });
    await ended(child);
    // The manager is working on a turn that something other than the app asked for.
    runtime(parent.id).narrow = true;
    expect(hub.allowsUnasked(parent)).toBe(false);
    hub.send(child.id, "FAKE ask build\nFAKE say built", "manager", parent.id);
    await until("it to ask", () => child.status === "needs_approval" && child.pendingPermission);
    expect(infos(child, "Continued by Alpha")).toBe(1);
    approve(child);
    await ended(child);
    expect(child.permissions).toBe("allow");
  });
});

describe("a build, review and fix loop that did not come from the app", () => {
  const loopEnded = (task: Task) => until("the loop to end", () => task.pipeline && !["building", "reviewing", "fixing"].includes(task.pipeline.state) && task, 60_000);
  /** A folder in which the fake agent asks before it reviews and before it fixes. */
  const asking = () => {
    const dir = folder();
    writeFileSync(join(dir, "ASK_IN_LOOP"), "");
    return dir;
  };

  test("started by a program, it gets a reviewer that asks, although the reviewer's agent approves by itself", async () => {
    // As the daemon starts it for a caller other than the app: the task asks, and a loop was asked for.
    const task = hub.create({ prompt: "FAKE write a.txt x\nFAKE say built", cwd: asking(), manager: "you", permissions: "ask", pipeline: { reviewer: "beta", maxRounds: 1 } });
    const review = await until("the reviewer to ask", () => {
      const one = task.pipeline?.reviewId ? hub.get(task.pipeline.reviewId) : undefined;
      return one?.status === "needs_approval" && one.pendingPermission && one;
    });
    expect(review.permissions).toBe("ask");
    expect(hub.allowsUnasked(review)).toBe(false);
    expect(infos(review, "auto-approved: review")).toBe(0);
    approve(review);
    await loopEnded(task);
    expect(task.pipeline).toMatchObject({ state: "ready" });
  });

  test("after a program's message to a conversation reviewed turn by turn, the fix turn asks", async () => {
    const dir = asking();
    // The user's own conversation, from the app, on an agent that approves by itself.
    const task = hub.create({ prompt: "FAKE say an answer", cwd: dir, manager: "you", agent: "beta", pipeline: { reviewer: "beta", maxRounds: 2, everyTurn: true } });
    await loopEnded(task);
    expect(task.pipeline!.reviewId).toBeUndefined();
    hub.send(task.id, "FAKE write NEEDS_FIX x\nFAKE say built", "program");
    expect(task.pipeline).toMatchObject({ state: "building", narrow: true });
    const review = await until("the reviewer to ask", () => {
      const one = task.pipeline?.reviewId ? hub.get(task.pipeline.reviewId) : undefined;
      return one?.status === "needs_approval" && one.pendingPermission && one;
    });
    expect(review.permissions).toBe("ask");
    approve(review);
    // The reviewer asks for changes; the findings go back to the builder in a turn of the loop's own.
    await until("the fix turn to ask", () => task.pipeline?.state === "fixing" && task.status === "needs_approval" && task.pendingPermission);
    expect(infos(task, "auto-approved: fix")).toBe(0);
    expect(infos(task, "This turn of the review loop asks before it acts")).toBe(1);
    expect(task.log.findLast((entry) => entry.type === "user")?.from).toBe("review");
    approve(task);
    // The review asked for again is that round's too.
    await until("the second review to ask", () => review.status === "needs_approval" && review.pendingPermission && review.turns === 2);
    approve(review);
    await loopEnded(task);
    expect(task.pipeline).toMatchObject({ state: "ready", round: 1 });
    expect(task.permissions).toBeUndefined();

    // The next message from the app has the freedom the user gave: the round is no longer restrained.
    hub.send(task.id, "FAKE write NEEDS_FIX y\nFAKE say again");
    expect(task.pipeline!.narrow).toBeUndefined();
    // The reviewer made for a restrained round keeps asking; the builder's own fix does not.
    await until("the app's round to end", () => {
      if (review.status === "needs_approval" && review.pendingPermission) approve(review);
      return task.turns >= 5 && task.pipeline?.state === "ready" && task.status === "done";
    });
    expect(infos(task, "auto-approved: fix")).toBe(1);
  });
});

describe("the Claude Code a worker runs", () => {
  test("does not update itself while Switchyard keeps it current", async () => {
    const claude = hub.create({ prompt: "FAKE env DISABLE_AUTOUPDATER", cwd: folder(), manager: "you", agent: "claude" });
    const other = hub.create({ prompt: "FAKE env DISABLE_AUTOUPDATER", cwd: folder(), manager: "you", agent: "alpha" });
    await ended(claude);
    await ended(other);
    expect(claude.output).toContain("DISABLE_AUTOUPDATER=1");
    expect(other.output).not.toContain("DISABLE_AUTOUPDATER=1");
  });

  test("nor does the one a helper job runs (a commit message, a plan's draft)", async () => {
    expect(await hub.oneShot("claude", folder(), "FAKE env DISABLE_AUTOUPDATER")).toContain("DISABLE_AUTOUPDATER=1");
    expect(await hub.oneShot("alpha", folder(), "FAKE env DISABLE_AUTOUPDATER")).not.toContain("DISABLE_AUTOUPDATER=1");
  });
});

describe("task records read at a start (0.22 audit)", () => {
  test("one whose isolated copy is not WORKTREE_DIR\\<its id> is not taken", () => {
    // The ids sort after every other test's records: only the most recent 60 are loaded, by name.
    const base = { title: "x", prompt: "x", agent: "alpha", manager: "you", cwd: folder(), status: "done", log: [], changes: [], filesChanged: [], toolCalls: 0, turns: 1 };
    const good = { ...base, id: "zzaudit1", worktree: { repo: folder(), path: join(WORKTREE_DIR, "zzaudit1"), branch: "switchyard/zzaudit1", base: "abc", state: "discarded" } };
    const bad = { ...base, id: "zzaudit2", worktree: { repo: folder(), path: folder(), branch: "switchyard/zzaudit2", base: "abc", state: "active" } };
    const other = { ...base, id: "zzaudit3", worktree: { repo: folder(), path: join(WORKTREE_DIR, "zzaudit1"), branch: "switchyard/zzaudit3", base: "abc", state: "active" } };
    for (const task of [good, bad, other]) writeFileSync(join(TASK_DIR, `${task.id}.json`), JSON.stringify(task));
    const fresh = new Hub(config, { command: "bun", args: [] });
    try {
      expect(fresh.get("zzaudit1")?.id).toBe("zzaudit1");
      expect(fresh.get("zzaudit2")).toBeUndefined();
      expect(fresh.get("zzaudit3")).toBeUndefined();
    } finally {
      fresh.shutdown();
      // Records that sort last would push later tests' records out of the loaded ones.
      for (const task of [good, bad, other]) rmSync(join(TASK_DIR, `${task.id}.json`), { force: true });
    }
  });
});

describe("how tasks end", () => {
  test("a pause while the work is being recorded is refused, and nothing of it stays behind", async () => {
    const repo = folder();
    const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@localhost", ...args], { cwd: repo });
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "one\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    const task = hub.create({ prompt: "FAKE write a.txt two\nFAKE say done", cwd: repo, manager: "you", isolate: true, permissions: "allow" });
    await until("the copy to be recorded", () => runtime(task.id)?.finishing);
    expect(() => hub.pause(task.id)).toThrow("being recorded");
    expect(() => hub.interrupt(task.id, "and this")).toThrow("being recorded");
    // A pause that got in anyway (as one did before) is cleared when the task ends.
    runtime(task.id).pauseRequested = true;
    runtime(task.id).redirect = "stale";
    await ended(task);
    expect({ status: task.status, paused: task.paused, pauseRequested: runtime(task.id).pauseRequested, redirect: runtime(task.id).redirect }).toEqual({ status: "done", paused: undefined, pauseRequested: false, redirect: undefined });
    // So the next turn is not parked the moment it begins.
    hub.send(task.id, "FAKE say again");
    await ended(task);
    expect({ status: task.status, output: task.output }).toEqual({ status: "done", output: "again" });
  });

  test("a turn stopped for its time limit is told, like a failure", async () => {
    const task = hub.create({ prompt: "FAKE sleep 30000", cwd: folder(), manager: "you", title: "Too long" });
    await until("it to work", () => task.status === "running" && task.sessionId);
    // What the watchdog does when the limit is up (Hub.runTurn).
    task.error = "Stopped: the turn ran longer than 1 minutes (the limit set in Settings).";
    runtime(task.id).timedOut = true;
    await hub.cancel(task.id);
    await ended(task);
    expect(task.status).toBe("cancelled");
    expect(events.filter((event) => event.task.id === task.id).map((event) => [event.type, event.text])).toEqual([["finished", task.error]]);
    // A stop someone asked for is not news.
    const asked = hub.create({ prompt: "FAKE sleep 30000", cwd: folder(), manager: "you" });
    await until("it to work", () => asked.status === "running" && asked.sessionId);
    await hub.cancel(asked.id);
    await ended(asked);
    expect(events.filter((event) => event.task.id === asked.id)).toEqual([]);
  });

  test("a task that goes on by itself after its usage limit says nothing until it really ends", async () => {
    const task = hub.create({ prompt: "FAKE limit-once restraint-1\nFAKE say done", cwd: folder(), manager: "you" });
    await until("it to wait for its limit", () => task.status === "scheduled" && task);
    expect(task.limitHit).toBe(true);
    expect(events.filter((event) => event.task.id === task.id)).toEqual([]);
    await hub.cancel(task.id);
  });

  test("the history is read in the background, from the files that changed, without their logs", async () => {
    const task = hub.create({ prompt: "FAKE say kept", cwd: folder(), manager: "you" });
    await ended(task);
    const old = { ...task, id: "tzzzzz0001", log: [{ t: 1, type: "text", text: "a long log" }], output: "long output" };
    writeFileSync(join(TASK_DIR, `${old.id}.json`), JSON.stringify(old));
    const all = await hub.historyFresh(0);
    expect(all.find((one) => one.id === task.id)).toBe(task);
    expect(all.find((one) => one.id === old.id)).toMatchObject({ id: old.id, log: [], output: "" });
    // Answered at once from what was read, also for a task made since.
    const later = hub.create({ prompt: "FAKE say later", cwd: folder(), manager: "you" });
    expect(hub.history().some((one) => one.id === later.id)).toBe(true);
    await ended(later);
  });
});

describe("a share for each caller", () => {
  test("at most so many in a while, and so many at once, each caller on its own", () => {
    const clock = { now: 0 };
    const limit = new RateLimit(3, 1000, 2, () => clock.now);
    const a1 = limit.take("a")!;
    const a2 = limit.take("a")!;
    expect(limit.take("a")).toBeUndefined(); // two at once already
    a1();
    a1(); // a second call of the same "done" changes nothing
    expect(limit.take("a")).toBeDefined();
    a2();
    expect(limit.take("a")).toBeUndefined(); // three in this second
    expect(limit.take("b")).toBeDefined();
    clock.now = 1500;
    expect(limit.take("a")).toBeDefined();
  });

  test("a question to the user's own models refused by the workers' share is not counted in the worker's own (round 12)", () => {
    const clock = { now: 0 };
    const take = askShares(() => clock.now);
    // All the workers together: 4 at once. Four workers fill that.
    const busy = ["w1", "w2", "w3", "w4"].map((scope) => take({ scope })!);
    expect(busy.every(Boolean)).toBe(true);
    // A fifth worker is refused by the shared share, again and again: its own ten minutes are not spent on that.
    for (let n = 0; n < 30; n++) expect(take({ scope: "w5" })).toBeUndefined();
    for (const done of busy) done();
    for (let n = 0; n < 20; n++) {
      const one = take({ scope: "w5" });
      expect([n, Boolean(one)]).toEqual([n, true]);
      one!();
    }
    // Its own share is 20 in ten minutes, counted from the questions that were asked.
    expect(take({ scope: "w5" })).toBeUndefined();
    // Everything that holds the token has a share of its own.
    expect(take("full")).toBeDefined();
  });
});

describe("letting a task act unasked from the phone", () => {
  const remote = new Remote(hub);
  remote.configure(config);
  const phone = (path: string, body: object) => remote.api(new URL(`http://phone${path}`), true, body);

  test("approves only what is waiting that the phone can show whole; the rest waits for the computer", async () => {
    const task = hub.create({ prompt: "FAKE ask-two run the tests | run rm\u200B -rf build", cwd: folder(), manager: "you", agent: "beta", permissions: "ask" });
    await until("both requests to wait", () => (hub as any).runtime.get(task.id)?.permissions.length === 2 && task);
    await phone(`/api/tasks/${task.id}/permissions`, { mode: "allow" });
    expect(task.permissions).toBe("allow");
    // The one with a hidden character is still waiting, and is shown to be answered.
    await until("the hidden one to be shown", () => task.pendingPermission?.title.includes("\u200B") && task);
    expect(infos(task, "approved: run the tests")).toBe(1);
    expect(infos(task, "approved: run rm")).toBe(0);
    hub.resolvePermission(task.id, "no", task.pendingPermission!.id);
    await ended(task);
    expect(task.output).toContain("allowed refused");
  });

  test("is refused for a task started outside the app, which keeps asking", async () => {
    const task = hub.create({ prompt: "FAKE ask risky", cwd: folder(), manager: "you", agent: "beta", permissions: "ask", outside: true });
    await until("it to ask", () => task.status === "needs_approval" && task.pendingPermission && task);
    await expect(phone(`/api/tasks/${task.id}/permissions`, { mode: "allow" })).rejects.toThrow(/started outside the app/);
    expect({ permissions: task.permissions, outside: task.outside, waiting: task.status }).toEqual({ permissions: "ask", outside: true, waiting: "needs_approval" });
    await hub.cancel(task.id);
    await ended(task);
  });

  test("leaves a turn a program asked for asking", async () => {
    const task = hub.create({ prompt: "FAKE say first", cwd: folder(), manager: "you", agent: "beta", permissions: "ask" });
    await ended(task);
    hub.send(task.id, "FAKE ask risky", "program");
    await until("it to ask", () => task.status === "needs_approval" && task.pendingPermission && task);
    await phone(`/api/tasks/${task.id}/permissions`, { mode: "allow" });
    expect(runtime(task.id).narrow).toBe(true);
    expect(task.status).toBe("needs_approval");
    approve(task);
    await ended(task);
    // The user's next turn has the freedom the phone gave.
    hub.send(task.id, "FAKE ask risky\nFAKE say own", undefined, undefined, true);
    await ended(task);
    expect(infos(task, "auto-approved: risky")).toBe(1);
  });
});
