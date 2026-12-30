#!/usr/bin/env bun
import { join, resolve } from "node:path";
import type { Client } from "./client";
import type { LogEntry, Task } from "./types";
import { existsSync } from "./files";

const [command = "help", ...argv] = process.argv.slice(2);

// Agents run the hook before and after every file edit, so nothing else is loaded for it.
if (command === "hook") {
  const { runHook } = await import("./hook");
  await runHook(argv[0] ?? "", argv[1]);
  process.exit(0);
}
// The daemon runs agents' pattern searches in processes of this kind (src/toolbox/searchchild.ts),
// which it can stop at a search's deadline; nothing else is loaded for them.
if (command === "search-child") {
  const { runSearchChild } = await import("./toolbox/searchchild");
  await runSearchChild();
  process.exit(0);
}
const { CONFIG_PATH, DAEMON_LOG_PATH } = await import("./config");

/** Flags that take a value; every other flag is a switch. */
const VALUED = new Set(["agent", "kind", "cwd", "timeout", "title", "file", "selection", "row", "only", "tool", "model", "system"]);
const SHORT: Record<string, string> = { f: "follow", j: "json", h: "help" };

/** The command line after the command: words in order, and flags (`--name value`, `--switch`, `-f`). */
function parse(args: string[]): { words: string[]; flags: Map<string, string | true> } {
  const words: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      words.push(...args.slice(i + 1));
      break;
    }
    const long = arg.match(/^--([\w-]+)(?:=(.*))?$/);
    const short = arg.match(/^-([a-z])$/i);
    if (long) {
      const [, name, inline] = long as unknown as [string, string, string | undefined];
      if (inline !== undefined) flags.set(name, inline);
      else if (VALUED.has(name) && i + 1 < args.length) flags.set(name, args[++i]!);
      else flags.set(name, true);
    } else if (short) flags.set(SHORT[short[1]!] ?? short[1]!, true);
    else words.push(arg);
  }
  return { words, flags };
}

// ---- policy: "tools call" takes the tool's arguments in --json, and the session to act as ----
if (command === "tools" && argv[0] === "call") for (const name of ["json", "as"]) VALUED.add(name);
if (command === "tools" && argv[0] === "list") VALUED.add("as");
if (command === "memory") for (const name of ["type", "tag", "text", "summary", "as"]) VALUED.add(name);
const { words, flags } = parse(argv);
const flag = (name: string): string | undefined => {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
};
const json = flags.get("json") === true;

/** Exit codes, so scripts and agents running these commands can tell outcomes apart. */
const EXIT = { ok: 0, failed: 1, usage: 2, daemon: 3, timeout: 124 } as const;

const HELP = `Switchyard - routes tasks between coding agents

Tasks
  switchyard run "<task>"           Delegate a task from the shell and follow it to the end
        [--agent <id>] [--kind <kind>] [--cwd <dir>] [--title <text>] [--isolate] [--detach]
  switchyard ps [--all]             Tasks that are working or waiting, and agents running outside
                                    Switchyard, with what each is doing and waits on
  switchyard tasks                  List recent tasks
  switchyard status <id>            What a task is doing right now
  switchyard logs <id> [-f]         A task's log; -f follows it until the task ends
  switchyard wait <id...>           Wait for tasks to end  [--any] [--timeout <seconds>]
  switchyard message <id> "<text>"  Follow up in the task's session  [--interrupt: stop what it does now]
  switchyard stop <id...|all>       Stop tasks (with everything they started), or agents running
                                    outside Switchyard by their id from "ps" (claude:<session>)  [--now]
  switchyard report <id>            The task's written report
  switchyard open <id>              Bring up the Switchyard app for a task, and print where it stands

Your own models (Settings > Custom models)
  switchyard ask "<question>"       Ask one of them and print the answer  [--model <name>] [--system "<text>"]
                                    (with no question given, it is read from standard input)
  switchyard models                 Your custom models and whether their servers answer
        Run a task on one: switchyard run "<task>" --agent <its id>

Agents and the daemon
  switchyard agents                 Show the roster and what is available
  switchyard ui                     Open the dashboard (run it in a Zed terminal tab)
  switchyard send                   Hand the editor's current file or selection to the app as a new task
  switchyard shutdown               Stop the background daemon and its workers ("stop" with no id does the same)
  switchyard daemon                 Run the daemon in the foreground
  switchyard mcp                    Run the MCP server (started by agents, not by hand)

Tools for agents (a browser of their own, dev servers, requests, questions to you)
  switchyard tools status           Where the switchyard-tools server is registered
  switchyard tools install [claude] [codex] [cursor] [zed]
                                    Register it with those programs (all that are set up here, when none is named)
  switchyard tools remove [...]     Take it out again
  switchyard tools browser [edge|chrome]
                                    Connect your own browser, so an agent can work in tabs there: the steps and the
                                    pairing code. With a name, opens that browser and the extension's folder too.
  switchyard tools browser new-code Make a new pairing code (the app's alone; from source only); paired browsers are disconnected
  switchyard tools playwright       What replaces each Playwright MCP tool, and how to turn that server off
  switchyard tools list             Every tool and MCP server, and whether you let it be used in this folder  [--agent <id>]
  switchyard tools call <tool>      Use one of Switchyard's tools from here  [--json '{"url":"..."}', or --json - to read
                                    it from standard input]  [--as <session name>: a browser of its own per name]
  switchyard stop-all               Stop every agent on this computer: tasks are paused, tools refused
  switchyard go-on                  Let them go on (the app's alone, so an agent cannot release itself; works only when run from source)
  switchyard tools mcp              Run the tools server (started by agents, not by hand)  [--only browser|toolbox|docker|git|blender|…]

Memory (notes agents and you keep for the agents after them; the Memory page shows them all)
  switchyard memory list            The notes for the project in this folder  [--type <type>] [--tag <tag>]
  switchyard memory search <words>  Find notes
  switchyard memory show <id...>    Print notes in full
  switchyard memory add "<title>"   Write one  --text "<note>" (or standard input)  [--type <type>] [--tag <tag,tag>] [--global]
  switchyard memory path            The folder they are kept in

Agents working on the same project
  switchyard coord status           Whether Switchyard's hooks are in Claude Code's, Codex's and Cursor's settings
  switchyard coord install          Add them (only Switchyard's entries; a dated copy of each file is kept)
  switchyard coord remove           Take them out again
        [--tool claude|codex|cursor] [--dry-run: show the entries, change nothing]
  switchyard hook <tool> [event]    Run by those hooks, not by hand

  --json prints the result as JSON. Exit codes: 0 done, 1 failed or stopped, 2 wrong usage,
  3 the daemon is not running, 124 a wait ran out of time.

Config: ${CONFIG_PATH}
Log:    ${DAEMON_LOG_PATH}`;

function fail(message: string, code: number = EXIT.failed): never {
  if (json) console.log(JSON.stringify({ error: message }));
  else console.error(message);
  process.exit(code);
}

function usage(line: string): never {
  fail(`Usage: ${line}`, EXIT.usage);
}

/** The daemon, started when needed. Stopping things never starts a daemon: with none running, nothing is running. */
async function daemon(autostart = true): Promise<Client> {
  const { connect } = await import("./client");
  try {
    return await connect({ autostart });
  } catch (err) {
    fail((err as Error).message, EXIT.daemon);
  }
}

/** Runs a command; an error from the daemon is printed as it is, without a stack. */
async function run(body: () => Promise<number | void>): Promise<void> {
  try {
    process.exit((await body()) ?? EXIT.ok);
  } catch (err) {
    fail((err as Error).message);
  }
}

/** Who uses a tool from this command line. An agent that runs the command counts as itself: what is off for it is off here too. */
async function caller(): Promise<{ agent?: string; as: { id: string; proof: string; client: string; cwd: string; roots: string[] } }> {
  const env = process.env;
  const agent = flag("agent") ?? env.SWITCHYARD_AGENT ?? (env.CLAUDECODE || env.CLAUDE_CODE_SESSION_ID ? "claude" : env.CODEX_SESSION_ID || env.CODEX_THREAD_ID ? "codex" : env.CURSOR_AGENT || env.CURSOR_SESSION_ID ? "cursor" : undefined);
  const id = flag("as") ?? env.SWITCHYARD_SESSION ?? env.CLAUDE_CODE_SESSION_ID ?? env.CODEX_SESSION_ID ?? "command-line";
  // With the session's proof (src/toolbox/proofs.ts), so the command line acting for a session is that session.
  const { cleanSession, proofFor } = await import("./toolbox/proofs");
  const name = cleanSession(id);
  return { agent, as: { id: name, proof: proofFor(name), client: agent ?? "command line", cwd: process.cwd(), roots: [process.cwd()] } };
}

const out = (value: unknown, text: () => string) => console.log(json ? JSON.stringify(value, null, 2) : text());
const isDone = (task: Pick<Task, "status">) => ["done", "failed", "cancelled", "interrupted"].includes(task.status);
const outcome = (task: Pick<Task, "status">) => (task.status === "done" ? EXIT.ok : EXIT.failed);

function entryText(entry: LogEntry): string {
  const at = new Date(entry.t).toLocaleTimeString();
  switch (entry.type) {
    case "user":
      return `${at}  > ${entry.text}`;
    case "tool":
      return `${at}  [tool${entry.status ? ` ${entry.status}` : ""}] ${entry.text}`;
    case "thought":
      return `${at}  (thinking) ${entry.text}`;
    case "info":
    case "error":
      return `${at}  [${entry.type}] ${entry.text}`;
    default:
      return entry.text;
  }
}

/** Prints a task's log as it grows. Text entries grow in place while the agent writes, so only what was added is printed. */
async function follow(client: Client, id: string, print: (text: string) => void): Promise<Task> {
  let last = { t: 0, type: "", length: 0 };
  for (;;) {
    const task = await client.task(id);
    // Entries are in time order; an entry counts as new when it is later than the last one printed.
    const fresh = task.log.filter((entry) => entry.t > last.t || (entry.t === last.t && entry.type === last.type));
    for (const entry of fresh) {
      if (entry.t === last.t && entry.type === last.type) {
        if (entry.text.length > last.length) process.stdout.write(entry.text.slice(last.length));
      } else {
        if (last.type === "text" || last.type === "thought") print("");
        if (entry.type === "text") process.stdout.write(entry.text);
        else print(entryText(entry));
      }
      last = { t: entry.t, type: entry.type, length: entry.text.length };
    }
    if (isDone(task)) {
      if (last.type === "text") print("");
      return task;
    }
    await client.wait(id, 1500).catch(() => undefined);
  }
}

// A command given --help only prints the help: "tools install --help" must not install anything.
if (flags.has("help")) {
  console.log(HELP);
  process.exit(EXIT.ok);
}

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
  // ---- toolbox (src/toolbox): the tools server, and registering it with the agents' programs ----
  case "tools": {
    const sub = words[0] ?? "status";
    if (sub === "mcp") {
      const { runToolsMcp } = await import("./toolbox/mcp");
      await runToolsMcp(flag("only"));
      break;
    }
    // ---- policy (src/policygate.ts): the tools from the command line, under the same permissions ----
    if (sub === "call" || sub === "list") {
      await run(async () => {
        const client = await daemon();
        const { agent, as } = await caller();
        if (sub === "list") {
          const [{ groups }, { values }] = await Promise.all([client.policyCatalog(), client.policyEffective(agent ?? "", process.cwd())]);
          out({ agent: agent ?? null, folder: process.cwd(), groups: groups.map((group) => ({ ...group, entries: group.entries.map((entry) => ({ ...entry, value: values[entry.id]?.value ?? null })) })) }, () =>
            groups.map((group) => `${group.title}\n${group.entries.filter((entry) => values[entry.id]).map((entry) => `  ${values[entry.id]!.value.padEnd(4)} ${entry.risk.padEnd(8)} ${entry.id.padEnd(44)} ${entry.title}`).join("\n")}`).filter((text) => text.includes("\n  ")).join("\n\n"));
          return;
        }
        const tool = words[1];
        if (!tool) usage("switchyard tools call <tool> [--json '{...}'] [--as <session name>]");
        const given = flags.get("json");
        const source = given === "-" ? await new Response(Bun.stdin.stream()).text() : typeof given === "string" ? given : "{}";
        let args: unknown;
        try {
          args = JSON.parse(source.trim() || "{}");
        } catch (err) {
          usage(`switchyard tools call ${tool} --json '{"name":"value"}'. What was given is not JSON: ${(err as Error).message}`);
        }
        if (!args || typeof args !== "object" || Array.isArray(args)) usage("the tool's arguments are a JSON object, e.g. --json '{\"url\":\"http://localhost:3000\"}'");
        // The tool waits for its own time; this only ends a call nothing answers any more.
        const result = await client.tool(tool, args, as, 20 * 60_000);
        (result.isError ? console.error : console.log)(result.text);
        for (const image of result.images ?? []) if (!result.text.includes(image.path)) console.log(`Picture: ${image.path}`);
        return result.isError ? EXIT.failed : EXIT.ok;
      });
      break;
    }
    // ---- end policy ----
    // These change other programs' settings, so a flag they do not know (a --dry-run, say) stops them.
    const unknown = [...flags.keys()].filter((name) => name !== "json");
    if (unknown.length) {
      console.error(`"switchyard tools" takes no --${unknown[0]}. Usage: switchyard tools status | install [claude] [codex] [cursor] [zed] | remove [...] | browser [edge|chrome|new-code] | playwright | mcp`);
      process.exit(EXIT.usage);
    }
    if (sub === "browser") {
      const { connect } = await import("./client");
      const daemon = await connect();
      const what = words[1];
      if (what && !["edge", "chrome", "new-code"].includes(what)) {
        console.error("Usage: switchyard tools browser [edge | chrome | new-code]");
        process.exit(EXIT.usage);
      }
      if (what === "new-code") await daemon.newBrowserCode();
      else if (what) await daemon.openBrowserExtension(what);
      const info = await daemon.browserExtension();
      if (json) console.log(JSON.stringify(info, null, 2));
      else {
        console.log(info.connected.length ? `Connected now: ${info.connected.map((one) => one.browser).join(", ")}` : "No browser of yours is connected yet.");
        for (const browser of info.browsers) if (!what || what === "new-code" || browser.name === what) console.log(`\n${browser.name === "edge" ? "Edge" : "Chrome"}:\n${browser.steps.map((step, index) => `  ${index + 1}. ${step}`).join("\n")}`);
        console.log(info.code ? `\nPairing code (keep it to yourself): ${info.code}` : "\nThe pairing code is shown in the Switchyard app only: Computer, then Browser.");
      }
      break;
    }
    const { PLAYWRIGHT_MAP, ToolsetupError, toolsetup } = await import("./toolbox/install");
    const { selfCommand } = await import("./self");
    const server = [...selfCommand("tools"), "mcp"];
    const show = (targets: ReturnType<typeof toolsetup.status>) => {
      for (const target of targets) {
        console.log(`${target.label.padEnd(12)} ${!target.present ? "not set up on this computer" : target.error ? target.error : target.current ? "registered" : target.installed ? "registered, but for another copy of Switchyard (install again)" : "not registered"}   ${target.path}`);
        if (target.playwright) console.log(`${"".padEnd(12)} Playwright's server is registered here as "${target.playwright}". To turn it off: ${target.playwrightHint}`);
      }
    };
    try {
      if (sub === "status") {
        const targets = toolsetup.status(server);
        if (json) console.log(JSON.stringify(targets, null, 2));
        else show(targets);
      } else if (sub === "install" || sub === "remove" || sub === "restore") {
        // "restore" registers it again where `tools status --json` (saved to a file) found it, for the installer (src/reinstate.ts).
        let targets: string[] = words.slice(1);
        if (sub === "restore") {
          const { readSnapshot, toolsToRestore } = await import("./reinstate");
          if (!words[1]) usage("switchyard tools restore <file written by tools status --json>");
          targets = toolsToRestore(readSnapshot(words[1]!));
          if (!targets.length) break;
        }
        const result = sub === "remove" ? toolsetup.remove(targets, undefined, server) : toolsetup.install(server, targets);
        if (json) console.log(JSON.stringify(result, null, 2));
        else for (const line of result.changes) console.log(line);
      } else if (sub === "playwright") {
        console.log("Playwright MCP tool -> Switchyard tool");
        for (const [from, to] of PLAYWRIGHT_MAP) console.log(`  ${from}\n      -> ${to}`);
        console.log("\nSwitchyard never turns Playwright's server off for you. Where it is registered:");
        show(toolsetup.status(server).filter((target) => target.playwright));
      } else {
        console.error("Usage: switchyard tools status | install [claude] [codex] [cursor] [zed] | remove [...] | browser [edge|chrome|new-code] | playwright | mcp");
        process.exit(EXIT.usage);
      }
    } catch (err) {
      if (!(err instanceof ToolsetupError)) throw err;
      console.error(err.message);
      process.exit(EXIT.usage);
    }
    break;
  }
  // ---- end toolbox ----
  case "ui": {
    const { runUi } = await import("./tui");
    await runUi();
    break;
  }
  case "agents":
    await run(async () => {
      const agents = await (await daemon()).agents();
      out(agents, () => agents.map((a) => `${a.available ? "+" : "-"} ${a.id.padEnd(8)} ${a.available ? `available, ${a.running} running` : a.unavailableReason}\n    best for: ${a.kinds.join(", ") || "-"}${a.never.length ? `   never: ${a.never.join(", ")}` : ""}`).join("\n"));
    });
    break;
  case "tasks":
    await run(async () => {
      const { taskLine } = await import("./taskview");
      const tasks = await (await daemon()).tasks();
      out(tasks, () => (tasks.length ? tasks.map((t) => taskLine(t)).join("\n") : "No tasks yet."));
    });
    break;
  case "ps":
    await run(async () => {
      const { liveLine, taskLine, statusText } = await import("./taskview");
      const client = await daemon();
      const [tasks, live] = await Promise.all([client.tasks(), client.live().then((r) => r.agents, () => [])]);
      const shown = flags.has("all") ? tasks : tasks.filter((t) => !isDone(t));
      const outside = live.filter((agent) => !agent.taskId && agent.state !== "done");
      const detail = await Promise.all(shown.filter((t) => !isDone(t)).slice(-20).map((t) => client.task(t.id).catch(() => undefined)));
      out({ tasks: shown, live: outside }, () => {
        const lines: string[] = [];
        lines.push(shown.length ? `Switchyard tasks${flags.has("all") ? "" : " working or waiting"}:` : "No Switchyard task is working.");
        for (const task of shown) {
          const full = detail.find((d) => d?.id === task.id);
          lines.push(full ? statusText(full).split("\n").map((line, i) => (i ? `    ${line}` : `  ${line}`)).join("\n") : `  ${taskLine(task)}`);
        }
        lines.push("", outside.length ? "Agents running outside Switchyard:" : "No agent is running outside Switchyard.");
        for (const agent of outside) lines.push(liveLine(agent).split("\n").map((line) => `  ${line}`).join("\n"));
        return lines.join("\n");
      });
    });
    break;
  case "status":
    await run(async () => {
      const [id] = words;
      if (!id) usage("switchyard status <task id>");
      const { statusText } = await import("./taskview");
      const task = await (await daemon()).task(id);
      out(task, () => statusText(task));
    });
    break;
  case "logs":
    await run(async () => {
      const [id] = words;
      if (!id) usage("switchyard logs <task id> [-f]");
      const client = await daemon();
      if (flags.has("follow") && !json) return outcome(await follow(client, id, (line) => console.log(line)));
      const task = await client.task(id);
      out(task.log, () => `${task.log.map(entryText).join("\n")}\n[${task.status}]${task.error ? ` ${task.error}` : ""}`);
      return isDone(task) ? outcome(task) : EXIT.ok;
    });
    break;
  case "wait":
    await run(async () => {
      if (!words.length) usage("switchyard wait <task id...> [--any] [--timeout <seconds>]");
      const client = await daemon();
      const seconds = Number(flag("timeout") ?? 0);
      if (!Number.isFinite(seconds) || seconds < 0) usage("--timeout takes a number of seconds");
      const deadline = seconds ? Date.now() + seconds * 1000 : Infinity;
      // Waits are made in steps the daemon allows, until every task (or with --any, one) has ended.
      let tasks = await Promise.all(words.map((id) => client.task(id)));
      for (;;) {
        const ended = tasks.filter(isDone);
        if (flags.has("any") ? ended.length > 0 : ended.length === tasks.length) break;
        const left = deadline - Date.now();
        if (left <= 0) {
          out(tasks.map(({ id, status }) => ({ id, status })), () => `Timed out. Still working: ${tasks.filter((t) => !isDone(t)).map((t) => `${t.id} [${t.status}]`).join(", ")}`);
          return EXIT.timeout;
        }
        const step = Math.min(left, 10 * 60_000);
        const stop = new AbortController();
        const waits = tasks.filter((t) => !isDone(t)).map((t) => client.wait(t.id, step, stop.signal).catch(() => undefined));
        await (flags.has("any") ? Promise.race(waits) : Promise.all(waits));
        stop.abort();
        tasks = await Promise.all(words.map((id) => client.task(id)));
        // A task that waits for approval or is paused does not end the wait; it is said once.
        for (const task of tasks) if (task.status === "needs_approval" && !json) console.error(`${task.id} waits for approval: ${task.pendingPermission?.title}`);
      }
      out(tasks.map(({ id, status, error }) => ({ id, status, error })), () => tasks.map((t) => `${t.id} [${t.status}]${t.error ? ` ${t.error}` : ""}`).join("\n"));
      return tasks.filter(isDone).every((t) => t.status === "done") ? EXIT.ok : EXIT.failed;
    });
    break;
  case "message":
    await run(async () => {
      const [id, ...rest] = words;
      const text = rest.join(" ").trim();
      if (!id || !text) usage('switchyard message <task id> "<text>" [--interrupt]');
      const client = await daemon();
      const task = flags.has("interrupt") ? await client.interrupt(id, text) : await client.message(id, text);
      out(task, () => `Sent to ${task.id} (now ${task.status}). Follow it with: switchyard logs ${task.id} -f`);
    });
    break;
  // ---- policy: the kill switch ----
  case "stop-all":
  case "go-on":
    await run(async () => {
      const { daemonRunning } = await import("./client");
      if (!(await daemonRunning())) fail("The Switchyard daemon is not running, so no agent of Switchyard's is working, and agents outside it cannot be reached.", EXIT.daemon);
      const stop = command === "stop-all";
      const result = await (await daemon(false)).freeze(stop, words.join(" ").trim() || "stopped from the command line");
      out(result, () => (stop ? "All agents are stopped. Their tools only look at things until you let them go on in the Switchyard app." : "Agents may go on; the tasks that were paused continue."));
    });
    break;
  // ---- end policy ----
  case "stop":
  case "shutdown": {
    const { daemonRunning } = await import("./client");
    // With no id, "stop" stops the daemon, as it always has.
    if (command === "shutdown" || !words.length) {
      await run(async () => {
        if (!(await daemonRunning())) return void out({ stopped: false }, () => "The daemon is not running.");
        await (await daemon(false)).shutdown();
        out({ stopped: true }, () => `Daemon stopped.${command === "stop" ? ' (To stop a task instead: switchyard stop <task id>, or "all".)' : ""}`);
      });
      break;
    }
    await run(async () => {
      if (!(await daemonRunning())) fail("The Switchyard daemon is not running, so nothing of it is running either.", EXIT.daemon);
      const client = await daemon(false);
      const now = flags.has("now");
      const results: { id: string; stopped: boolean; status?: string; error?: string }[] = [];
      for (const id of words) {
        try {
          if (id === "all") {
            results.push({ id, stopped: true, status: `${(await client.stopAll()).cancelled} tasks stopped` });
          } else if (id.includes(":")) {
            const done = await client.liveStop(id);
            results.push({ id, stopped: done.stopped });
          } else {
            const before = await client.task(id);
            if (isDone(before)) {
              results.push({ id, stopped: false, status: before.status, error: "had already ended" });
              continue;
            }
            if (now) await client.kill(id);
            else await client.cancel(id);
            const after = await client.wait(id, 8000);
            results.push({ id, stopped: isDone(after), status: after.status });
          }
        } catch (err) {
          results.push({ id, stopped: false, error: (err as Error).message });
        }
      }
      out(results, () => results.map((r) => `${r.id}: ${r.error ? r.error : r.stopped ? `stopped${r.status ? ` (${r.status})` : ""}` : `being stopped (now ${r.status})`}`).join("\n"));
      return results.some((r) => r.error && r.error !== "had already ended") ? EXIT.failed : EXIT.ok;
    });
    break;
  }
  case "report":
    await run(async () => {
      const [id] = words;
      if (!id) usage("switchyard report <task id>");
      const client = await daemon();
      const found = await client.report(id);
      // The daemon answers { report, summary }: the report's manifest and its written summary.
      const report = found?.report as { headline?: string; dir?: string; state?: string } | null | undefined;
      if (report) {
        const where = report.dir ? `\n\nFull report: ${join(report.dir, "report.html")}` : "";
        const body = typeof found!.summary === "string" && found!.summary.trim() ? found!.summary.trim() : report.headline ?? `The report is ${report.state ?? "being made"}.`;
        return void out(found, () => body + where);
      }
      // No written report (or a daemon that keeps none): the agent's own report is the next best thing.
      const { resultText } = await import("./taskview");
      const task = await client.task(id);
      out({ id: task.id, status: task.status, output: task.output }, () => resultText(task));
    });
    break;
  case "open":
    await run(async () => {
      const [id] = words;
      if (!id) usage("switchyard open <task id>");
      const client = await daemon();
      const task = await client.task(id);
      // The installed app; it shows its window when it is already running. It is told which task is meant.
      const app = [process.env.SWITCHYARD_APP, process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Switchyard", "Switchyard.exe")].find((path): path is string => Boolean(path && existsSync(path)));
      if (app) {
        const { spawn } = await import("./files");
        spawn(app, ["--open", `task:${task.id}`], { detached: true, stdio: "ignore", windowsHide: false }).unref();
      }
      const { statusText } = await import("./taskview");
      out({ id: task.id, app: app ?? null }, () => `${app ? "Opened the Switchyard app." : "The Switchyard app is not installed here; the task is:"}\n${statusText(task)}`);
    });
    break;
  case "run":
    await run(async () => {
      const prompt = words.join(" ").trim();
      if (!prompt) usage('switchyard run "<task>" [--agent <id>] [--kind <kind>] [--cwd <dir>] [--title <text>] [--isolate] [--detach]');
      const client = await daemon();
      // Relative to where the command runs, not to wherever the daemon happens to run.
      const cwd = resolve(flag("cwd") ?? process.cwd());
      let task = await client.create({ prompt, agent: flag("agent"), kind: flag("kind"), title: flag("title"), cwd, manager: "you", isolate: flags.has("isolate") || undefined });
      if (flags.has("detach")) return void out(task, () => `[${task.id}] ${task.agent} - ${task.routeReason}\nFollow it with: switchyard logs ${task.id} -f`);
      if (!json) console.log(`[${task.id}] ${task.agent} - ${task.routeReason}`);
      if (task.status === "scheduled") {
        out(task, () => `  ${task.scheduledReason ?? "Scheduled"}; it starts ${new Date(task.runAt ?? Date.now()).toLocaleString()}. Follow it in the app.`);
        return EXIT.ok;
      }
      // Ctrl+C stops the task too, rather than leaving it running unseen.
      process.once("SIGINT", () => {
        console.error(`\nStopping ${task.id}...`);
        void client.cancel(task.id).finally(() => process.exit(EXIT.failed));
      });
      task = json ? await (async () => { for (;;) { const t = await client.wait(task.id, 600_000); if (isDone(t) || t.status === "scheduled") return client.task(t.id); } })() : await follow(client, task.id, (line) => console.log(`  ${line}`));
      out(task, () => `\n[${task.status}]${task.error ? ` ${task.error}` : ""}${task.filesChanged.length ? `\n\nFiles changed:\n${task.filesChanged.map((f) => `  ${f}`).join("\n")}` : ""}`);
      return outcome(task);
    });
    break;
  // ---- custom models (src/custom.ts) ----
  case "ask":
    await run(async () => {
      let question = words.join(" ").trim();
      // With no question on the command line it is read from standard input (switchyard ask < notes.txt).
      // Only then: an agent running the command may leave its input open, and reading it would never end.
      if (!question && !process.stdin.isTTY) question = (await new Response(Bun.stdin.stream()).text()).trim();
      if (!question) usage('switchyard ask "<question>" [--model <name>] [--system "<text>"]');
      const answer = await (await daemon()).ask(question, flag("model"), flag("system"));
      out(answer, () => answer.answer || "(The model gave an empty answer.)");
      if (!json) console.error(`\n[${answer.label}: ${answer.model}, ${(answer.ms / 1000).toFixed(1)} s]`);
    });
    break;
  case "models":
    await run(async () => {
      const { models } = await (await daemon()).customModels();
      out(models, () => (models.length ? models.map((m) => {
        const state = !m.enabled ? "turned off" : m.unavailableReason ? m.unavailableReason : m.health.state === "ok" ? `answers${m.health.latencyMs != null ? ` (${m.health.latencyMs} ms)` : ""}` : "not checked yet";
        return `${m.enabled && m.health.state !== "down" ? "+" : "-"} ${m.id.padEnd(12)} ${m.label}\n    ${m.models.join(", ") || "no model chosen"} on ${m.base_url}, run through ${m.harnessUsed === "claude" ? "Claude Code" : "Codex"}\n    ${state}`;
      }).join("\n") : "No custom models. Add one in the app: Settings > Custom models."));
    });
    break;
  // ---- end custom models ----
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
  case "memory": {
    // The memory tools from the command line, for sessions without the tool server. They see what an
    // agent working in this folder sees: the project's notes and those that hold everywhere.
    const [sub = "list", ...rest] = words;
    const line = "switchyard memory list | search <words> | show <id...> | add \"<title>\" --text \"<note>\" | path";
    await run(async () => {
      if (sub === "path") {
        const { VAULT } = await import("./memory");
        return out({ path: VAULT }, () => VAULT);
      }
      const filter = { type: flag("type"), tag: flag("tag") };
      let tool: string;
      let args: Record<string, unknown>;
      if (sub === "list") [tool, args] = ["memory_search", { ...filter, limit: 60 }];
      else if (sub === "search") {
        if (!rest.length) usage("switchyard memory search <words> [--type <type>] [--tag <tag>]");
        [tool, args] = ["memory_search", { query: rest.join(" "), ...filter }];
      } else if (sub === "show") {
        if (!rest.length) usage("switchyard memory show <id...>");
        [tool, args] = ["memory_read", { ids: rest.map((id) => id.replace(/^\[\[|\]\]$/g, "")) }];
      } else if (sub === "add") {
        const title = rest.join(" ");
        const body = flag("text") ?? (process.stdin.isTTY ? "" : await new Response(Bun.stdin.stream()).text());
        if (!title || !body.trim()) usage('switchyard memory add "<title>" --text "<note>" [--type <type>] [--tag <tag,tag>] [--summary "<text>"] [--global]  (without --text the note is read from standard input)');
        [tool, args] = ["memory_save", { title, body, type: filter.type, summary: flag("summary"), tags: filter.tag?.split(",").map((tag) => tag.trim()).filter(Boolean), scope: flags.has("global") ? "global" : undefined, force: flags.has("force") || undefined }];
      } else usage(line);
      const result = await (await daemon()).tool(tool, args, (await caller()).as);
      if (result.isError) fail(result.text);
      out({ text: result.text }, () => result.text);
    });
    break;
  }
  case "coord": {
    const setup = await import("./hooksetup");
    const action = words[0] ?? "status";
    const chosen = flag("tool") ?? "all";
    if (chosen !== "all" && !setup.HOOK_TOOLS.includes(chosen as never)) usage("switchyard coord status|install|remove [--tool claude|codex|cursor]");
    const tools = chosen === "all" ? setup.HOOK_TOOLS : [chosen as (typeof setup.HOOK_TOOLS)[number]];
    if (!["status", "install", "remove", "restore"].includes(action)) usage("switchyard coord status|install|remove [--tool claude|codex|cursor] [--dry-run]");
    if (action === "restore") {
      // Puts back the hooks `coord status --json` (saved to a file) found, for the installer (src/reinstate.ts).
      const { hooksToRestore, readSnapshot } = await import("./reinstate");
      if (!words[1]) usage("switchyard coord restore <file written by coord status --json>");
      for (const tool of hooksToRestore(readSnapshot(words[1]!))) {
        try {
          setup.installHooks(tool);
        } catch (err) {
          console.error(`${tool}: ${(err as Error).message}`);
        }
      }
      break;
    }
    const line = (state: { tool: string; file: string; state: string; found: number; expected: number; note?: string }) =>
      `${state.tool.padEnd(7)} ${state.state.padEnd(10)} ${state.file}${state.state === "outdated" ? ` (${state.found} of ${state.expected} entries, or another copy of Switchyard)` : ""}${state.note ? `\n        ${state.note}` : ""}`;
    if (action === "status" || flags.has("dry-run")) {
      const states = tools.map((tool) => ({ ...setup.hookStatus(tool), ...(flags.has("dry-run") ? { adds: setup.entriesFor(tool) } : {}) }));
      out(states, () => states.map((state) => `${line(state)}${"adds" in state ? `\n${action === "remove" ? "Would remove Switchyard's entries of" : "Would add, under \"hooks\""}:\n${JSON.stringify(state.adds, null, 2)}` : ""}`).join("\n"));
      break;
    }
    await run(async () => {
      const results = tools.map((tool) => {
        try {
          return action === "install" ? setup.installHooks(tool) : setup.removeHooks(tool);
        } catch (err) {
          return { tool, file: setup.hookFile(tool), state: "unreadable", found: 0, expected: 0, changed: false, note: (err as Error).message };
        }
      });
      out(results, () => results.map((result) => `${line(result)}${result.changed ? "\n        changed" : "\n        nothing to change"}${"backup" in result && result.backup ? `; the old file is kept as ${result.backup}` : ""}`).join("\n"));
      return results.some((result) => result.state === "unreadable") ? EXIT.failed : EXIT.ok;
    });
    break;
  }
  case "help":
  case "--help":
  case "-h":
    console.log(HELP);
    break;
  default:
    console.error(`Unknown command "${command}".\n`);
    console.log(HELP);
    process.exit(EXIT.usage);
}
