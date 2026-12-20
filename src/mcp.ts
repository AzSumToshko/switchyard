import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { connect } from "./client";
import type { Task, TaskSummary } from "./types";

const MAX_WAIT_S = 840;

function duration(task: TaskSummary): string {
  const start = task.startedAt ?? task.createdAt;
  const seconds = Math.round(((task.endedAt ?? Date.now()) - start) / 1000);
  return seconds < 90 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

function describe(task: Task): string {
  const head = `Task ${task.id} [${task.status}] - ${task.agent} (${task.routeReason}), ${duration(task)}, ${task.toolCalls} tool calls`;
  const files = task.filesChanged.length ? `\nFiles changed:\n${task.filesChanged.map((f) => `- ${f}`).join("\n")}` : "";
  switch (task.status) {
    case "done": {
      const isolated = task.worktree?.state === "active"
        ? `\nThe work is in an isolated copy at ${task.worktree.path} (${task.worktree.summary ?? "changes recorded"}), not in the user's working tree yet. Tell the user to review and apply it in the Switchyard app.`
        : "";
      const check = task.check && task.check.status !== "running"
        ? `\nThe project's check (${task.check.command}) ${task.check.status}.${task.check.status === "failed" ? ` End of its output:\n${task.check.output?.slice(-1200) ?? ""}` : ""}`
        : "";
      const loop = task.pipeline
        ? `\nReview loop with ${task.pipeline.reviewer}: ${task.pipeline.state}${task.pipeline.note ? ` (${task.pipeline.note})` : ""}.${["building", "reviewing", "fixing"].includes(task.pipeline.state) ? " The loop is still running; call task_wait again for the final result." : ""}`
        : "";
      return `${head}${files}${isolated}${check}${loop}\n\nReport from ${task.agent}:\n${task.output || "(the agent finished without a written report)"}`;
    }
    case "scheduled":
      return `${head}\nNot started: ${task.scheduledReason ?? "scheduled"}. It will start by itself around ${new Date(task.runAt ?? Date.now()).toLocaleString()}. Do not wait for it; tell the user, or pick another agent if the work cannot wait.`;
    case "failed":
      return `${head}\nFailed: ${task.error ?? task.stopReason ?? "unknown error"}${files}${task.output ? `\n\nPartial output:\n${task.output}` : ""}`;
    case "cancelled":
    case "interrupted":
      return `${head}${files}${task.output ? `\n\nPartial output:\n${task.output}` : ""}`;
    case "needs_approval":
      return `${head}\nThe worker is waiting for the user to approve "${task.pendingPermission?.title}" in the Switchyard dashboard. Tell the user, then call task_wait.`;
    default: {
      const last = task.log.findLast((e) => e.type === "tool" || e.type === "text");
      return `${head}\nStill working${last ? `; latest activity: ${last.text.trim().slice(-200)}` : ""}.\nCall task_wait with id "${task.id}" to keep waiting, or carry on with other work first.`;
    }
  }
}

/**
 * How long a tool call may block by default. Claude Code allows long MCP calls;
 * Codex and Zed's own agent give tools about 60 seconds, so stay inside that.
 */
const defaultWait = (manager: string) => (manager === "claude" ? 240 : 45);

const text = (value: string, isError = false) => ({ content: [{ type: "text" as const, text: value }], isError });

export async function runMcp(): Promise<void> {
  const client = await connect();
  const roster = (await client.agents()).filter((a) => a.enabled);
  const rosterText = roster
    .map((a) => `- ${a.id}: ${a.description}${a.available ? "" : ` (UNAVAILABLE: ${a.unavailableReason})`}`)
    .join("\n");
  const kinds = [...new Set(roster.flatMap((a) => [...a.kinds, ...a.never]))];

  const server = new McpServer({ name: "switchyard", version: "0.1.0" });

  const managerName = (): string => {
    if (process.env.SWITCHYARD_AGENT) return process.env.SWITCHYARD_AGENT;
    const reported = server.server.getClientVersion()?.name?.toLowerCase() ?? "";
    return roster.find((a) => reported.includes(a.id))?.id ?? (reported || "unknown");
  };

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

  server.registerTool(
    "delegate",
    {
      title: "Delegate a task to another coding agent",
      description:
        `Hand a self-contained task to another coding agent and get its report back. Use this when the work fits another agent better than you, or to run work in parallel.\n\n` +
        `Agents:\n${rosterText}\n\n` +
        `Set "kind" so Switchyard can route the task (known kinds: ${kinds.join(", ")}), or name an "agent" yourself. ` +
        `The worker starts with no knowledge of your conversation: put everything it needs in "task" - goal, relevant file paths, constraints, and what "done" looks like. ` +
        `The worker edits files directly in the working directory.`,
      inputSchema: {
        task: z.string().describe("Complete, self-contained instructions for the worker."),
        kind: z.string().optional().describe(`Type of work, used for routing. One of: ${kinds.join(", ")}.`),
        agent: z.string().optional().describe(`Agent id to use (${roster.map((a) => a.id).join(", ")}), or "auto" (default) to route by kind.`),
        title: z.string().optional().describe("Short label shown in the dashboard."),
        cwd: z.string().optional().describe("Absolute path of the project directory the worker should work in. Pass your current project root."),
        review_by: z.string().optional().describe("Agent id that should review the result. Switchyard then runs a loop on its own: the worker builds, this agent reviews, findings go back to the worker, up to two rounds. Use it for work that should be checked before you rely on it; pick a different agent than the worker."),
        isolate: z.boolean().optional().describe("Run the worker in an isolated copy of the git repository (its own branch and folder), so it cannot collide with your edits or with other workers. Use it when delegating several tasks in parallel that touch the same project. The user applies or discards the result in the Switchyard app."),
        wait_seconds: z.number().optional().describe("How long to wait for the result before returning a still-running status. 0 returns immediately so you can delegate several tasks in parallel and collect them with task_wait."),
      },
    },
    ({ task, kind, agent, title, cwd, isolate, review_by, wait_seconds }) =>
      guard(async () => {
        const manager = managerName();
        const created = await client.create({
          prompt: task, kind, agent, title, manager, isolate,
          pipeline: review_by ? { reviewer: review_by } : undefined,
          cwd: await resolveCwd(cwd),
          parentId: process.env.SWITCHYARD_PARENT_TASK,
        });
        const waitS = Math.min(wait_seconds ?? defaultWait(manager), MAX_WAIT_S);
        if (waitS <= 0) return `Task ${created.id} started on ${created.agent} (${created.routeReason}). Collect the result with task_wait.`;
        return describe(await client.wait(created.id, waitS * 1000));
      }),
  );

  server.registerTool(
    "task_wait",
    {
      title: "Wait for a delegated task",
      description: "Wait for a delegated task to finish and return its report. Returns early with a status if it is still running when the wait ends.",
      inputSchema: {
        id: z.string().describe("Task id returned by delegate."),
        wait_seconds: z.number().optional().describe("Maximum time to wait."),
      },
    },
    ({ id, wait_seconds }) =>
      guard(async () => describe(await client.wait(id, Math.min(wait_seconds ?? defaultWait(managerName()), MAX_WAIT_S) * 1000))),
  );

  server.registerTool(
    "task_message",
    {
      title: "Send a follow-up to a finished task",
      description: "Send a follow-up message to a finished task. The same worker continues in the same session, so it remembers its earlier work. Use it for corrections or next steps.",
      inputSchema: {
        id: z.string().describe("Task id."),
        message: z.string().describe("The follow-up instruction."),
        wait_seconds: z.number().optional().describe("Maximum time to wait for the reply."),
      },
    },
    ({ id, message, wait_seconds }) =>
      guard(async () => {
        await client.message(id, message);
        const waitS = Math.min(wait_seconds ?? defaultWait(managerName()), MAX_WAIT_S);
        return describe(await client.wait(id, waitS * 1000));
      }),
  );

  server.registerTool(
    "task_cancel",
    {
      title: "Cancel a delegated task",
      description: "Stop a delegated task that is still running.",
      inputSchema: { id: z.string().describe("Task id.") },
    },
    ({ id }) => guard(async () => `Task ${id} is now ${(await client.cancel(id)).status}.`),
  );

  server.registerTool(
    "list_tasks",
    {
      title: "List delegated tasks",
      description: "List recent delegated tasks with their agent, manager and status.",
      inputSchema: {},
    },
    () =>
      guard(async () => {
        const tasks = await client.tasks();
        if (!tasks.length) return "No tasks yet.";
        return tasks.slice(-25).map((t) => `${t.id} [${t.status}] ${t.manager} -> ${t.agent}: ${t.title} (${duration(t)})`).join("\n");
      }),
  );

  server.registerTool(
    "list_agents",
    {
      title: "List agents",
      description: "List the agents Switchyard can delegate to, what each is best at, and whether it is available right now.",
      inputSchema: {},
    },
    () =>
      guard(async () =>
        (await client.agents())
          .map((a) => `${a.id} - ${a.available ? `available, ${a.running} running` : `unavailable: ${a.unavailableReason}`}${a.limit ? `\n  subscription limit: ${Math.round(a.limit.used * 100)}% of ${a.limit.label} used${a.limit.used >= 0.995 ? " (exhausted until the reset; do not send it work)" : ""}` : ""}\n  best for: ${a.kinds.join(", ") || "-"}${a.never.length ? `\n  never: ${a.never.join(", ")}` : ""}\n  ${a.description}`)
          .join("\n"),
      ),
  );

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
