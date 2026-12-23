import { createHash } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { connect, type Client } from "./client";
import { activity, isFinished, liveLine, resultText, span, statusText, taskLine } from "./taskview";
import type { Task } from "./types";

const MAX_WAIT_S = 840;
/** How long a stop is given to take effect before its answer is written. A cancel turns into a hard stop after five seconds. */
const STOP_CONFIRM_MS = 8000;
/** An identical delegate call within this time is taken for a retry of the first one, not for new work. */
const RETRY_WINDOW_MS = 10 * 60_000;

/**
 * How long a tool call may block by default. Claude Code allows long MCP calls; Codex and Cursor
 * give a tool call about 60 seconds, and Zed's own agent about the same, so stay inside that.
 */
const defaultWait = (manager: string) => (manager === "claude" ? 240 : 45);

const text = (value: string, isError = false) => ({ content: [{ type: "text" as const, text: value }], isError });

/** Where the written report of a task is, when the daemon keeps one. */
async function reportLink(client: Client, task: Task): Promise<string | undefined> {
  if (!isFinished(task)) return undefined;
  const found = await client.report(task.id);
  // The daemon answers { report, summary }; a task with no report yet has report: null.
  const report = found?.report as { headline?: string; dir?: string } | null | undefined;
  if (!report) return undefined;
  const where = report.dir ? join(report.dir, "report.html") : `run "switchyard report ${task.id}" or open the task in the Switchyard app`;
  return report.headline ? `${report.headline} (${where})` : where;
}

/** The full answer for a task that has ended (or needs someone), the short one for a task still working. */
async function describe(client: Client, task: Task): Promise<string> {
  return resultText(task, await reportLink(client, task));
}

export async function runMcp(): Promise<void> {
  const client = await connect();
  const roster = (await client.agents()).filter((a) => a.enabled);
  const rosterText = roster
    .map((a) => `- ${a.id}: ${a.description}${a.available ? "" : ` (UNAVAILABLE: ${a.unavailableReason})`}`)
    .join("\n");
  const kinds = [...new Set(roster.flatMap((a) => [...a.kinds, ...a.never]))];
  /** Set for a worker's own server: it may only see and stop what it delegated itself. */
  const scoped = Boolean(process.env.SWITCHYARD_SCOPE);

  const server = new McpServer(
    { name: "switchyard", version: "0.2.0" },
    {
      instructions:
        "Switchyard hands work to other coding agents (Claude, Codex, Cursor) and brings their results back.\n" +
        "- delegate: give a self-contained brief; the worker knows nothing of your conversation. Name files with context_files instead of pasting them.\n" +
        "- To run several tasks at once: delegate each with wait_seconds 0, then collect them with one task_wait call that lists all ids. It returns as soon as one finishes; call it again with the ids still running.\n" +
        "- task_wait never fails because time ran out: it says what each task is doing. Do not poll in a tight loop; each call already waits.\n" +
        "- Use isolate: true when tasks may touch the same files, or when you are editing the project yourself meanwhile.\n" +
        "- task_status says what a worker is doing right now; stop ends a task (or, outside a worker, an agent from list_live).\n" +
        "- Other agents may be working on the same project at the same time. Before changing code, call peers to see who is working on what; claim the files you are about to change; " +
        "when a file is claimed or was just edited by another agent, message it with send instead of overwriting its work; read inbox when told you have messages.",
    },
  );

  const managerName = (): string => {
    if (process.env.SWITCHYARD_AGENT) return process.env.SWITCHYARD_AGENT;
    const reported = server.server.getClientVersion()?.name?.toLowerCase() ?? "";
    return roster.find((a) => reported.includes(a.id))?.id ?? (reported || "unknown");
  };
  const waitFor = (seconds?: number) => Math.min(Math.max(0, seconds ?? defaultWait(managerName())), MAX_WAIT_S);

  const resolveCwd = async (given?: string): Promise<string> => {
    if (given) return given;
    try {
      const { roots } = await server.server.listRoots();
      const first = roots.find((r) => r.uri.startsWith("file:"));
      if (first) return fileURLToPath(first.uri);
    } catch {
      // the client does not expose roots
    }
    // A worker's MCP server runs in the worker's folder, which is the right place for its sub-tasks.
    if (process.env.SWITCHYARD_PARENT_TASK) return process.cwd();
    // Anywhere else the server's own folder is a guess (often the editor's install folder), and the
    // worker would get full access there. Better to ask.
    throw new Error('Switchyard could not tell which project you are working in. Call delegate again with "cwd" set to the absolute path of the project root.');
  };

  const guard = async (run: () => Promise<string>) => {
    try {
      return text(await run());
    } catch (err) {
      return text((err as Error).message, true);
    }
  };

  // ---- policy (src/policygate.ts): each tool asks the daemon first whether the user lets it be used ----
  const register = server.registerTool.bind(server) as (name: string, config: object, run: (args: any, extra: any) => unknown) => unknown;
  (server as { registerTool: unknown }).registerTool = (name: string, config: object, run: (args: any, extra: any) => unknown) =>
    register(name, config, async (args, extra) => {
      const meta = extra?._meta ?? {};
      const session = [process.env.SWITCHYARD_SESSION, process.env.CLAUDE_CODE_SESSION_ID, meta.sessionId, meta.threadId].find((id) => typeof id === "string" && id) ?? `mcp-${process.pid}`;
      const cwd = args?.cwd?.trim?.() || (await resolveCwd().catch(() => process.env.CLAUDE_PROJECT_DIR || process.cwd()));
      // A daemon that cannot answer this cannot carry out the call either, which then says why.
      const verdict = await client.policyCheck(name, args, { id: session, client: managerName(), cwd }).catch(() => ({ allow: true as const, reason: "" }));
      return verdict.allow ? run(args, extra) : text(verdict.reason, true);
    });
  // ---- end policy ----

  /** Identical delegate calls in this session, so that a call repeated after a timeout does not start the work twice. */
  const recent = new Map<string, { id: string; at: number }>();

  server.registerTool(
    "delegate",
    {
      title: "Delegate a task to another coding agent",
      description:
        `Hand a self-contained task to another coding agent and get its report back. Use it when the work fits another agent better than you, or to run work in parallel while you do something else.\n\n` +
        `Agents:\n${rosterText}\n\n` +
        `Set "kind" so Switchyard can route the task (known kinds: ${kinds.join(", ")}), or name an "agent" yourself. ` +
        `The worker starts with no knowledge of your conversation: put everything it needs in "task" - the goal, constraints, and what "done" looks like - and list the files it should read first in "context_files". ` +
        `The worker edits files directly in the working directory unless "isolate" is set.\n\n` +
        `Waiting: by default the call waits a while for the result and otherwise returns the task id with what it is doing. For parallel work pass wait_seconds: 0 to each delegate, then collect all of them with one task_wait call.`,
      inputSchema: {
        task: z.string().describe("Complete, self-contained instructions for the worker: goal, constraints, what done looks like."),
        kind: z.string().optional().describe(`Type of work, used for routing. One of: ${kinds.join(", ")}.`),
        agent: z.string().optional().describe(`Agent id to use (${roster.map((a) => a.id).join(", ")}), or "auto" (default) to route by kind.`),
        title: z.string().optional().describe("Short label shown in the dashboard."),
        cwd: z.string().optional().describe("Absolute path of the project directory the worker should work in. Pass your current project root."),
        context_files: z.array(z.string()).optional().describe("Files the worker should read before it starts (absolute, or relative to cwd): the code it changes, specs, notes you wrote for it. Cheaper and more exact than pasting their contents into the task."),
        review_by: z.string().optional().describe("Agent id that should review the result. Switchyard then runs a loop on its own: the worker builds, this agent reviews, findings go back to the worker, up to two rounds. Use it for work that should be checked before you rely on it; pick a different agent than the worker."),
        isolate: z.boolean().optional().describe("Run the worker in an isolated copy of the git repository (its own branch and folder), so it cannot collide with your edits or with other workers. Use it when delegating several tasks in parallel that touch the same project, or when you keep editing the project yourself. The user applies or discards the result in the Switchyard app."),
        wait_seconds: z.number().optional().describe("How long to wait for the result before returning the task's progress. 0 returns at once, to start several tasks in parallel and collect them with task_wait."),
        key: z.string().optional().describe("Any string unique to this piece of work. If this call is repeated with the same key (for example after a timeout), Switchyard returns the task already started instead of starting a second one."),
      },
    },
    ({ task, kind, agent, title, cwd, context_files, isolate, review_by, wait_seconds, key }) =>
      guard(async () => {
        const manager = managerName();
        const folder = await resolveCwd(cwd);
        const files = (context_files ?? []).map((file) => file.trim()).filter(Boolean).map((file) => (isAbsolute(file) ? file : join(folder, file)));
        const prompt = files.length ? `${task}\n\nRead these files before you start:\n${files.map((file) => `- ${file}`).join("\n")}` : task;
        // Without a key of its own, an identical call made a moment ago (one that timed out on the
        // manager's side, then was sent again) is the same work.
        const fingerprint = createHash("sha256").update(JSON.stringify([manager, folder, prompt, kind ?? "", agent ?? "", Boolean(isolate), review_by ?? ""])).digest("hex");
        const earlier = !key ? recent.get(fingerprint) : undefined;
        if (earlier && Date.now() - earlier.at < RETRY_WINDOW_MS) {
          const known = await client.task(earlier.id).catch(() => undefined);
          if (known && !["failed", "cancelled", "interrupted"].includes(known.status)) {
            const waited = waitFor(wait_seconds) > 0 ? await client.wait(known.id, waitFor(wait_seconds) * 1000) : known;
            return `The same task was delegated a moment ago, so no second one was started.\n${await describe(client, waited)}`;
          }
        }
        const created = await client.create({
          prompt, kind, agent, title, manager, isolate, key: key ? `${manager}:${key}` : undefined,
          pipeline: review_by ? { reviewer: review_by } : undefined,
          cwd: folder,
          parentId: process.env.SWITCHYARD_PARENT_TASK,
        });
        recent.set(fingerprint, { id: created.id, at: Date.now() });
        const waitS = waitFor(wait_seconds);
        if (waitS <= 0) return `Task ${created.id} started on ${created.agent} (${created.routeReason}). Collect the result with task_wait.`;
        return describe(client, await client.wait(created.id, waitS * 1000));
      }),
  );

  server.registerTool(
    "task_wait",
    {
      title: "Wait for delegated tasks",
      description:
        "Wait for one or more delegated tasks and return their reports. With several ids it returns as soon as any of them finishes (mode \"any\", the default) or when all have (mode \"all\"). " +
        "It never fails because time ran out: tasks still working are listed with what they are doing, so call it again with the ids still running. " +
        "A question for the user, or a pause, is reported once; waiting again then holds until it is answered.",
      inputSchema: {
        id: z.string().optional().describe("Task id returned by delegate."),
        ids: z.array(z.string()).optional().describe("Several task ids, to collect parallel work in one call."),
        mode: z.enum(["any", "all"]).optional().describe('"any" (default) returns when one of the tasks finishes; "all" when every one has.'),
        wait_seconds: z.number().optional().describe("Maximum time to wait. Defaults to what this client allows a tool call."),
      },
    },
    ({ id, ids, mode, wait_seconds }) =>
      guard(async () => {
        const wanted = [...new Set([...(ids ?? []), ...(id ? [id] : [])].map((one) => one.trim()).filter(Boolean))];
        if (!wanted.length) throw new Error('Give the task id ("id"), or several ("ids").');
        const ms = waitFor(wait_seconds) * 1000;
        if (wanted.length === 1) return describe(client, await client.wait(wanted[0]!, ms));
        // Unknown ids are reported, not waited for.
        const known = await Promise.all(wanted.map((one) => client.task(one).then((task) => task, (err: Error) => err)));
        const missing = wanted.filter((_, i) => known[i] instanceof Error);
        const live = wanted.filter((_, i) => !(known[i] instanceof Error));
        if (!live.length) throw new Error(missing.map((one, i) => `${one}: ${(known[wanted.indexOf(one)] as Error).message}`).join("\n") || "No such tasks.");
        const stop = new AbortController();
        const waits = live.map((one) => client.wait(one, ms, stop.signal).catch(() => undefined));
        if ((mode ?? "any") === "any") await Promise.race(waits);
        else await Promise.all(waits);
        stop.abort();
        const tasks = await Promise.all(live.map((one) => client.task(one)));
        const ready = tasks.filter((task) => isFinished(task) || task.status === "needs_approval" || task.status === "paused" || task.status === "scheduled");
        const working = tasks.filter((task) => !ready.includes(task));
        const parts = await Promise.all(ready.map((task) => describe(client, task)));
        if (working.length) {
          parts.push(`Still working (${working.length}):\n${working.map((task) => { const doing = activity(task); return `- ${task.id} on ${task.agent}, ${span(Date.now() - (task.startedAt ?? task.createdAt))}: ${doing.now}`; }).join("\n")}\nCall task_wait with ids ${JSON.stringify(working.map((task) => task.id))} to collect them.`);
        }
        if (missing.length) parts.push(`Not found: ${missing.join(", ")}`);
        return parts.join("\n\n---\n\n");
      }),
  );

  server.registerTool(
    "task_status",
    {
      title: "What a delegated task is doing now",
      description: "Say what a delegated task is doing right now without waiting: its current tool call or command and for how long, whether it waits for approval, how long it has been quiet, its plan. Without an id, covers every task that is still working.",
      inputSchema: { id: z.string().optional().describe("Task id. Leave it out for all tasks still working.") },
    },
    ({ id }) =>
      guard(async () => {
        if (id) return statusText(await client.task(id));
        const active = (await client.tasks()).filter((task) => !isFinished(task));
        if (!active.length) return "No task is working right now.";
        const tasks = await Promise.all(active.slice(-12).map((task) => client.task(task.id)));
        return tasks.map((task) => statusText(task)).join("\n\n");
      }),
  );

  server.registerTool(
    "task_message",
    {
      title: "Send a follow-up to a task",
      description:
        "Send a follow-up message to a task. The same worker continues in the same session, so it remembers its earlier work: use it for corrections and next steps instead of delegating again. " +
        "A task that is still working only takes a message with interrupt: true, which stops what it is doing and tells it this instead.",
      inputSchema: {
        id: z.string().describe("Task id."),
        message: z.string().describe("The follow-up instruction."),
        interrupt: z.boolean().optional().describe("The task is still working: stop its current step and give it this message now."),
        wait_seconds: z.number().optional().describe("Maximum time to wait for the reply."),
      },
    },
    ({ id, message, interrupt, wait_seconds }) =>
      guard(async () => {
        if (interrupt) await client.interrupt(id, message);
        else await client.message(id, message);
        const waitS = waitFor(wait_seconds);
        return describe(client, waitS > 0 ? await client.wait(id, waitS * 1000) : await client.task(id));
      }),
  );

  /** Stops a task and says how it ended, once it has. */
  const stopTask = async (id: string, now: boolean): Promise<string> => {
    const before = await client.task(id);
    if (isFinished(before)) return `Task ${id} had already ended (${before.status}).`;
    if (now) await client.kill(id);
    else await client.cancel(id);
    const after = await client.wait(id, STOP_CONFIRM_MS);
    return isFinished(after) ? `Task ${id} is stopped (${after.status}).` : `Task ${id} is being stopped (now ${after.status}); it ends within a few seconds.`;
  };

  server.registerTool(
    "task_cancel",
    {
      title: "Stop a delegated task",
      description: "Stop a delegated task that is still working, with everything it started. Its session is kept: task_message starts it again where it was.",
      inputSchema: {
        id: z.string().describe("Task id."),
        now: z.boolean().optional().describe("End its processes at once instead of asking the agent to stop first."),
      },
    },
    ({ id, now }) => guard(() => stopTask(id, now === true)),
  );

  if (!scoped) {
    server.registerTool(
      "stop",
      {
        title: "Stop a task or a running agent",
        description:
          "Stop a Switchyard task (an id like \"t…\"), an agent working outside Switchyard (an id from list_live such as \"claude:<session>\"), or with \"all\" every Switchyard task that is working. " +
          "With wait_id it stops only one thing a live agent waits on (a sub-agent or a background command), leaving the agent itself running.",
        inputSchema: {
          id: z.string().describe('Task id, live agent id, or "all".'),
          now: z.boolean().optional().describe("For tasks: end the processes at once instead of asking the agent to stop first."),
          wait_id: z.string().optional().describe("For a live agent: the id of the one wait to stop, from list_live."),
        },
      },
      ({ id, now, wait_id }) =>
        guard(async () => {
          const target = id.trim();
          if (target === "all") return `Stopped ${(await client.stopAll()).cancelled} working task(s). Tasks waiting for a start time or paused are left as they are.`;
          if (target.includes(":")) {
            const done = wait_id ? await client.liveStopWait(target, wait_id) : await client.liveStop(target);
            return done.stopped ? `Stopped ${wait_id ? `${wait_id} of ` : ""}${done.id ?? target}.` : `${target} was not stopped.`;
          }
          return stopTask(target, now === true);
        }),
    );

    server.registerTool(
      "list_live",
      {
        title: "List running agents",
        description: "List the coding agents running on this computer right now, also those Switchyard did not start (Claude Code and Codex sessions, their sub-agents): what each is doing, what it waits on, and its id for stop.",
        inputSchema: {},
      },
      () =>
        guard(async () => {
          const { agents } = await client.live();
          const shown = agents.filter((agent) => agent.state !== "done");
          return shown.length ? shown.map((agent) => liveLine(agent)).join("\n") : "No agent is running right now.";
        }),
    );
  }

  server.registerTool(
    "list_tasks",
    {
      title: "List delegated tasks",
      description: "List recent delegated tasks with their agent, manager, status and how long they took.",
      inputSchema: { active: z.boolean().optional().describe("Only tasks that have not ended.") },
    },
    ({ active }) =>
      guard(async () => {
        const tasks = (await client.tasks()).filter((task) => !active || !isFinished(task));
        if (!tasks.length) return active ? "No task is working right now." : "No tasks yet.";
        return tasks.slice(-25).map((task) => taskLine(task)).join("\n");
      }),
  );

  server.registerTool(
    "list_agents",
    {
      title: "List agents",
      description: "List the agents Switchyard can delegate to, what each is best at, and whether it is available right now (installed, signed in, limit left).",
      inputSchema: {},
    },
    () =>
      guard(async () =>
        (await client.agents())
          .map((a) => `${a.id} - ${a.available ? `available, ${a.running} running` : `unavailable: ${a.unavailableReason}`}${a.limit ? `\n  subscription limit: ${Math.round(a.limit.used * 100)}% of ${a.limit.label} used${a.limit.used >= 0.995 ? " (exhausted until the reset; do not send it work)" : ""}` : ""}\n  best for: ${a.kinds.join(", ") || "-"}${a.never.length ? `\n  never: ${a.never.join(", ")}` : ""}\n  ${a.description}`)
          .join("\n"),
      ),
  );

  // ---- custom models (src/custom.ts): a quick question to one of the user's own models ----
  // Offered only when the user has set one up; delegating a whole task to one goes through delegate.
  const ownModels = roster.filter((a) => a.custom);
  if (ownModels.length) {
    server.registerTool(
      "ask_model",
      {
        title: "Ask one of the user's own models",
        description:
          `Send one question to a model on the user's own server and get its answer back. No tools, no files, no project: only the text you send. ` +
          `It costs nothing on any subscription, so use it for small self-contained jobs (summarise this text, draft a message, a quick second opinion). For work in the project, delegate to it instead.\n\n` +
          `Models:\n${ownModels.map((a) => `- ${a.id}: ${a.custom!.model}${a.available ? "" : ` (UNAVAILABLE: ${a.unavailableReason})`}`).join("\n")}`,
        inputSchema: {
          question: z.string().describe("The whole question, with any text it is about. The model knows nothing else."),
          model: z.string().optional().describe(`Which one: ${ownModels.map((a) => a.id).join(", ")}, or "<id>/<model name>". Defaults to the first that answers.`),
          system: z.string().optional().describe("Instructions for how to answer (tone, format, length)."),
        },
      },
      ({ question, model, system }) =>
        guard(async () => {
          const answer = await client.ask(question, model, system);
          return `${answer.answer || "(The model gave an empty answer.)"}\n\n[${answer.label}: ${answer.model}, ${(answer.ms / 1000).toFixed(1)} s]`;
        }),
    );
  }
  // ---- end custom models ----

  // ---- coordination with the other agents working on the same project (src/coord.ts) ----
  /**
   * Who this server speaks for. A worker's server is its task (the daemon knows from its token).
   * Claude Code gives its MCP servers the session id in CLAUDE_CODE_SESSION_ID; Codex sends it with
   * every tool call (_meta.sessionId). Anything else is worked out by the daemon from the folder.
   */
  const caller = async (given: { cwd?: string; as?: string }, extra: { _meta?: Record<string, unknown> }) => {
    const manager = managerName();
    const tool = ["claude", "codex", "cursor"].find((one) => manager.includes(one)) ?? (process.env.CLAUDE_CODE_SESSION_ID ? "claude" : manager);
    const meta = extra?._meta ?? {};
    const session = process.env.CLAUDE_CODE_SESSION_ID || (typeof meta.sessionId === "string" ? meta.sessionId : typeof meta.threadId === "string" ? meta.threadId : undefined);
    let cwd = given.cwd?.trim();
    if (!cwd) cwd = await resolveCwd().catch(() => process.env.CLAUDE_PROJECT_DIR || process.cwd());
    return { cwd, tool: session && process.env.CLAUDE_CODE_SESSION_ID ? "claude" : tool, session, as: given.as?.trim() || undefined, pid: process.pid };
  };
  const whoParams = {
    cwd: z.string().optional().describe("Absolute path of the folder you work in. Defaults to your project."),
    as: z.string().optional().describe("Your own agent id, if Switchyard told you one (for example in a hook message). Usually not needed."),
  };

  server.registerTool(
    "peers",
    {
      title: "See the other agents working on this project",
      description:
        "List the other coding agents working on this project right now (Claude Code, Codex and Cursor sessions, their sub-agents, Switchyard tasks): what each is doing, which files it claimed or just edited, and its id for send. " +
        "Call it before you start changing code, and before larger edits, so you do not overwrite someone else's work. It also returns messages other agents sent you.",
      inputSchema: { ...whoParams },
    },
    (args, extra) => guard(async () => (await client.coord("peers", await caller(args, extra))).text),
  );

  server.registerTool(
    "claim",
    {
      title: "Claim files you are about to change",
      description:
        "Tell the other agents working on this project which files or folders you are about to change, so they leave them to you. Call it before editing files that others may also touch (shared modules, configuration, anything peers shows as busy). " +
        "It answers at once with any conflict: who already holds a file, why, and what it is doing. A file someone else holds is not claimed for you: message its holder with send instead of overwriting its work. " +
        "Claims stay while you work and end when you finish; release them as soon as you are done.",
      inputSchema: {
        paths: z.array(z.string()).describe("Files or folders, relative to your folder or absolute. Globs work: src/ui/**, app/*.ts. A folder covers everything in it."),
        reason: z.string().optional().describe("What you are changing, in a few words; other agents see it."),
        minutes: z.number().optional().describe("How long the claim lasts without activity (default 30, at most 240). It is renewed while you work."),
        force: z.boolean().optional().describe("Claim even what another agent holds. Only when the user wants you to go ahead regardless."),
        ...whoParams,
      },
    },
    (args, extra) => guard(async () => (await client.coord("claim", { ...(await caller(args, extra)), paths: args.paths, reason: args.reason, minutes: args.minutes, force: args.force })).text),
  );

  server.registerTool(
    "release",
    {
      title: "Release files you claimed",
      description: "Give up claims on files you have finished with, so other agents may change them. Without paths, releases all of yours.",
      inputSchema: { paths: z.array(z.string()).optional().describe("The claimed paths to release. Leave it out to release everything you claimed."), ...whoParams },
    },
    (args, extra) => guard(async () => (await client.coord("release", { ...(await caller(args, extra)), paths: args.paths })).text),
  );

  server.registerTool(
    "send",
    {
      title: "Message another agent working on this project",
      description:
        'Send a message to another agent working on this project (its id from peers, such as "claude:<session>", "codex:<session>" or a task id), or to "all" of them. ' +
        "Use it instead of changing a file someone else holds: say what you need changed, ask when it will be free, or tell an agent what you changed in a file it uses. " +
        "Agents with Switchyard's hooks get it during their turn; others when they next read their inbox.",
      inputSchema: {
        to: z.string().describe('An agent id from peers, a task id, or "all" for everyone working on this project.'),
        message: z.string().describe("The message: short and specific, with file names."),
        ...whoParams,
      },
    },
    (args, extra) => guard(async () => (await client.coord("send", { ...(await caller(args, extra)), to: args.to, message: args.message })).text),
  );

  server.registerTool(
    "inbox",
    {
      title: "Read messages from other agents",
      description: "Read the messages other agents working on this project, or the user, sent you. Each one is delivered once. Check it when told you have messages, while you wait on another agent, and before you finish work in a project others are working on.",
      inputSchema: { ...whoParams },
    },
    (args, extra) => guard(async () => (await client.coord("inbox", await caller(args, extra))).text),
  );
  // ---- end coordination ----

  // A worker can hand back pictures of its work, which the user sees on the computer and the phone.
  const ownTask = process.env.SWITCHYARD_PARENT_TASK;
  if (ownTask) {
    server.registerTool(
      "attach_image",
      {
        title: "Attach a screenshot or image to your task",
        description:
          "Attach an image file (PNG, JPEG, GIF or WebP, up to 12 MB) to the task you are working on, so the user can look at the result from the Switchyard app or their phone. " +
          "Use it whenever your work has a visible result: take screenshots of the pages or screens you built or changed (with a headless browser, Playwright, or the project's own tooling), save them inside the project folder or the temp folder, and attach each with a caption saying what it shows. " +
          "Images you create as part of the work are attached automatically when you finish.",
        inputSchema: {
          path: z.string().describe("Path of the image file: absolute, or relative to your working folder."),
          caption: z.string().optional().describe("What the image shows, in a few words."),
        },
      },
      ({ path, caption }) => guard(async () => `Attached ${(await client.attach(ownTask, path, caption)).file}.`),
    );
    server.registerTool(
      "capture_page",
      {
        title: "Screenshot a web page for the user",
        description:
          "Take a screenshot of a web page (an http(s) address such as your dev server, or an HTML file in your folder) with a headless browser on this computer, and attach it to your task for the user to look at. " +
          "Use it to show the visible result of UI work once the page is running. Omit the address to capture the project's configured preview page.",
        inputSchema: {
          url: z.string().optional().describe("http(s) address, or a path to an HTML file inside your folder."),
          caption: z.string().optional().describe("What the screenshot shows."),
        },
      },
      ({ url, caption }) => guard(async () => `Captured and attached ${(await client.capture(ownTask, url, caption)).file}.`),
    );
  }

  // Exit with the agent that started us, so no server process is left behind.
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("close", () => process.exit(0));
  await server.connect(new StdioServerTransport());
}
