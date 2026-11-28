#!/usr/bin/env bun
import { CONFIG_PATH, DAEMON_LOG_PATH } from "./config";

const [command = "help", ...rest] = process.argv.slice(2);

function flag(name: string): string | undefined {
  const index = rest.indexOf(`--${name}`);
  return index >= 0 ? rest[index + 1] : undefined;
}

const HELP = `Switchyard - routes tasks between coding agents

  switchyard ui                 Open the dashboard (run it in a Zed terminal tab)
  switchyard run "<task>"       Delegate a task from the shell
        [--agent <id>] [--kind <kind>] [--cwd <dir>]
  switchyard agents             Show the roster and what is available
  switchyard tasks              List recent tasks
  switchyard send               Hand the editor's current file or selection to the app as a new task
  switchyard stop               Stop the background daemon and its workers
  switchyard daemon             Run the daemon in the foreground
  switchyard mcp                Run the MCP server (started by agents, not by hand)

Config: ${CONFIG_PATH}
Log:    ${DAEMON_LOG_PATH}`;

switch (command) {
  case "daemon": {
    const { runDaemon } = await import("./daemon");
    runDaemon();
    break;
  }
  case "mcp": {
    const { runMcp } = await import("./mcp");
    await runMcp();
    break;
  }
  case "ui": {
    const { runUi } = await import("./tui");
    await runUi();
    break;
  }
  case "agents": {
    const { connect } = await import("./client");
    for (const a of await (await connect()).agents()) {
      console.log(`${a.available ? "+" : "-"} ${a.id.padEnd(8)} ${a.available ? "available" : a.unavailableReason}`);
      console.log(`    best for: ${a.kinds.join(", ") || "-"}${a.never.length ? `   never: ${a.never.join(", ")}` : ""}`);
    }
    break;
  }
  case "tasks": {
    const { connect } = await import("./client");
    const tasks = await (await connect()).tasks();
    if (!tasks.length) console.log("No tasks yet.");
    for (const t of tasks) console.log(`${t.id}  ${t.status.padEnd(14)} ${t.manager} -> ${t.agent}  ${t.title}`);
    break;
  }
  case "run": {
    const prompt = rest.find((arg, i) => !arg.startsWith("--") && !rest[i - 1]?.startsWith("--"));
    if (!prompt) {
      console.error('Usage: switchyard run "<task>" [--agent <id>] [--kind <kind>] [--cwd <dir>]');
      process.exit(1);
    }
    const { connect } = await import("./client");
    const client = await connect();
    let task = await client.create({
      prompt, agent: flag("agent"), kind: flag("kind"), cwd: flag("cwd") ?? process.cwd(), manager: "you",
    });
    console.log(`[${task.id}] ${task.agent} - ${task.routeReason}`);
    let printed = 0;
    let waitingShown = false;
    for (;;) {
      task = await client.wait(task.id, 2000);
      task = await client.task(task.id);
      for (const entry of task.log.slice(printed)) {
        if (entry.type === "tool") console.log(`  > ${entry.text}`);
        else if (entry.type === "info" || entry.type === "error") console.log(`  [${entry.type}] ${entry.text}`);
      }
      printed = task.log.length;
      if (task.status === "needs_approval") {
        if (!waitingShown) console.log(`  waiting for approval in the dashboard: ${task.pendingPermission?.title}`);
        await Bun.sleep(1500);
      }
      waitingShown = task.status === "needs_approval";
      if (task.status === "scheduled") {
        console.log(`  ${task.scheduledReason ?? "Scheduled"}; it starts ${new Date(task.runAt ?? Date.now()).toLocaleString()}. Follow it in the app.`);
        process.exit(0);
      }
      if (["done", "failed", "cancelled", "interrupted"].includes(task.status)) break;
    }
    console.log(`\n[${task.status}] ${task.error ?? ""}\n${task.output}`);
    if (task.filesChanged.length) console.log(`\nFiles changed:\n${task.filesChanged.map((f) => `  ${f}`).join("\n")}`);
    process.exit(task.status === "done" ? 0 : 1);
  }
  case "scan-usage": {
    // Started by the daemon in its own process, because the session logs are large.
    const { scan } = await import("./insights");
    const result = await scan();
    console.log(`Scanned: ${result.projects.length} projects over ${result.days.length} days.`);
    break;
  }
  case "send": {
    // Called from the editor: hands the current file or selection to the app as a task being composed.
    const { connect } = await import("./client");
    // Zed gives a task its context as ZED_* environment variables. They are read from there, not
    // from the command line: selected code can contain anything, and must never pass through a shell.
    const file = flag("file") ?? process.env.ZED_FILE;
    const selection = flag("selection") ?? process.env.ZED_SELECTED_TEXT;
    const row = flag("row") ?? process.env.ZED_ROW;
    const cwd = flag("cwd") ?? process.env.ZED_WORKTREE_ROOT ?? process.cwd();
    const relative = file?.startsWith(cwd) ? file.slice(cwd.length).replace(/^[\\/]/, "") : file;
    const context = [
      relative ? `File: ${relative}${row && selection ? ` (around line ${row})` : ""}` : "",
      selection?.trim() ? `Selected code:\n\`\`\`\n${selection.trim()}\n\`\`\`` : "",
    ].filter(Boolean).join("\n\n");
    await (await connect()).draft(`\n\n${context}`.trimEnd(), cwd);
    console.log("Sent to Switchyard. Finish the task in the app.");
    break;
  }
  case "stop": {
    const { connect, daemonRunning } = await import("./client");
    if (!(await daemonRunning())) console.log("The daemon is not running.");
    else {
      await (await connect({ autostart: false })).shutdown();
      console.log("Daemon stopped.");
    }
    break;
  }
  default:
    console.log(HELP);
}
