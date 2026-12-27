// A stand-in for a coding agent, speaking the Agent Client Protocol over stdin/stdout.
// It does what directives in the prompt tell it, so tests can drive whole task flows
// (isolated copies, review loops, plans) quickly and without a real model.
//
// Directives, one per line anywhere in the prompt:
//   FAKE write <relative path> <content>     write a file (reported as an edit)
//   FAKE say <text>                          answer with this text
//   FAKE sleep <ms>                          wait (cancellable)
//   FAKE wait-file <name>                    wait (cancellable, at most two minutes) until <state>/<name> exists
//   FAKE ask <title>                         ask for permission before going on
//   FAKE ask-two <title> | <title>           ask for two permissions at once, as an agent running two tools does; says both answers
//   FAKE ask-tool <json> <title>             ask for permission as an adapter does for a tool; the JSON is merged into the
//                                            request ({"toolCall":{"kind":"execute"}}, {"_meta":{...}}); says allowed or refused
//   FAKE mcp                                 say the names of the MCP servers its session was given, as JSON with their settings
//   FAKE limit-once <key>                    the first time, stop with a usage-limit notice
//   FAKE crash                               exit abruptly
//   FAKE crash-once <key>                    exit abruptly the first time this key is seen
//   FAKE spawn-child <name>                  start a long-running child process; its pid goes to <state>/<name>.pid
//   FAKE spawn-orphan <name>                 start a child that starts a long-running grandchild (detached, as servers
//                                            and daemons are) and exits at once, leaving the grandchild without a
//                                            parent; its pid goes to <state>/<name>.pid
//   FAKE tool <title>                        report a tool call that is still running
//   FAKE did <title>                         report a tool call that has finished
//   FAKE think <text>                        think this before going on
//   FAKE plan <done> <step|step|...>         report a plan with that many steps done and the next one under way
//   FAKE coord <action> <json>               call the daemon's /coord/<action> (peers, claim, send, inbox...) with
//                                            the worker's own scoped token, as its Switchyard tools do, and say the answer
//   FAKE question <question|answer|...>      put a question to the user with the ask_user tool, wait for the answer
//                                            and say it
//   FAKE show <path> [line]                  show the user that file with the open_for_user tool, and say the answer
//   FAKE use <tool> <json>                   call one of the toolbox's tools with the worker's own token, and say the answer
//   FAKE echo-prompt                         say the whole prompt it was given (the brief included)
//   FAKE env <NAME...>                       say NAME=<value> for each variable of its own environment
//   FAKE meta                                say the _meta its session was opened with, as JSON
// A review brief is answered with a verdict: NEEDS CHANGES while a file named NEEDS_FIX exists
// in the folder, READY otherwise. A message that passes on review findings removes NEEDS_FIX,
// and one that reports a failed check writes fixed.txt. While a file named ASK_IN_LOOP exists in
// the folder, the review and the fix each ask for permission first ("review" and "fix").
//
// Started with --hang-new, it never answers session/new (an adapter stuck while starting); its own
// pid goes to <state>/hang-new.pid.
//
// With FAKE_AGENT_MODES set, a session has a "mode" option as Claude's adapter does, starting at
// acceptEdits (edits without asking); each mode it is set to is added to <state>/modes. In the step
// in which it saves what it learned, the mode it is in goes to <state>/wrapup-mode, and when
// <state>/wrapup-edit exists it also edits a file there without asking, as an agent in acceptEdits
// may; if that turn is cancelled, <state>/wrapup-cancelled is written.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const STATE = () => process.env.FAKE_AGENT_STATE ?? process.cwd();
/** A process that does nothing for a minute, then ends by itself: long enough for any test, never left behind for good. */
const IDLE = "setTimeout(() => {}, 60000)";

const sessions = new Map<string, { cwd: string; cancelled: boolean; env?: Record<string, string>; meta?: unknown; mcp?: unknown; mode?: string }>();
const modeOption = (mode: string) => ({ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: mode, options: [{ value: "default", name: "Ask" }, { value: "acceptEdits", name: "Accept edits" }] });
let nextId = 1;
const pending = new Map<number, (result: any) => void>();

const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (sessionId: string, body: object) => send({ method: "session/update", params: { sessionId, update: body } });
const say = (sessionId: string, text: string) => update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const request = (method: string, params: object) =>
  new Promise<any>((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    send({ id, method, params });
  });

/** What a worker's tools server does with one call. */
async function callTool(env: Record<string, string>, tool: string, args: string): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${env.SWITCHYARD_PORT}/tools/call/${tool}`, {
    method: "POST",
    headers: { "x-switchyard-token": env.SWITCHYARD_TOKEN ?? "", "x-switchyard-scope": env.SWITCHYARD_SCOPE ?? "", "content-type": "application/json" },
    body: JSON.stringify({ args: JSON.parse(args || "{}") }),
  }).catch((err) => new Response(JSON.stringify({ error: String(err) }), { status: 599 }));
  const answer = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
  return answer.text ?? answer.error ?? String(res.status);
}

async function prompt(sessionId: string, text: string): Promise<string> {
  const session = sessions.get(sessionId)!;
  session.cancelled = false;
  const { cwd } = session;

  const loopAsks = (title: string) =>
    existsSync(join(cwd, "ASK_IN_LOOP"))
      ? request("session/request_permission", { sessionId, toolCall: { toolCallId: `p${nextId++}`, title }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }] })
      : Promise.resolve(undefined);
  if (text.includes("Review the work another agent") || text.includes("Review the work again")) {
    await loopAsks("review");
    const needsFix = existsSync(join(cwd, "NEEDS_FIX"));
    say(sessionId, needsFix ? "VERDICT: NEEDS CHANGES\n- NEEDS_FIX is still present." : "VERDICT: READY\nNothing to add.");
    return "end_turn";
  }
  if (text.includes("reviewed your work on this task")) {
    await loopAsks("fix");
    rmSync(join(cwd, "NEEDS_FIX"), { force: true });
    say(sessionId, "Addressed the review.");
    return "end_turn";
  }
  if (text.includes("check command failed")) {
    writeFileSync(join(cwd, "fixed.txt"), "fixed\n");
    say(sessionId, "Fixed the check.");
    return "end_turn";
  }

  // The step after the work, in which a task saves what it learned: it writes one note when <state>/remember exists.
  if (text.includes("One last step: the long-term memory")) {
    if (process.env.FAKE_AGENT_MODES) writeFileSync(join(STATE(), "wrapup-mode"), session.mode ?? "");
    if (existsSync(join(STATE(), "wrapup-edit"))) {
      writeFileSync(join(cwd, "wrapup.txt"), "not asked for\n");
      update(sessionId, { sessionUpdate: "tool_call", toolCallId: `w${nextId++}`, title: "Write wrapup.txt", kind: "edit", status: "completed" });
      const until = Date.now() + 5000;
      while (Date.now() < until && !session.cancelled) await Bun.sleep(20);
      if (session.cancelled) {
        writeFileSync(join(STATE(), "wrapup-cancelled"), "yes");
        return "cancelled";
      }
    }
    if (existsSync(join(STATE(), "remember"))) {
      const answer = await callTool(session.env ?? {}, "memory_save", readFileSync(join(STATE(), "remember"), "utf8"));
      update(sessionId, { sessionUpdate: "tool_call", toolCallId: `m${nextId++}`, title: "memory_save", kind: "other", status: "completed" });
      say(sessionId, `Wrap-up: ${answer}`);
    } else say(sessionId, "Nothing to save");
    return "end_turn";
  }

  let said = false;
  for (const line of text.split("\n")) {
    const match = line.trim().match(/^FAKE (\S+)\s*(.*)$/);
    if (!match) continue;
    const [, verb, rest = ""] = match;
    if (session.cancelled) return "cancelled";
    if (verb === "write") {
      const [, path = "", content = ""] = rest.match(/^(\S+)\s*(.*)$/) ?? [];
      const file = join(cwd, path);
      const oldText = existsSync(file) ? readFileSync(file, "utf8") : null;
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${content}\n`);
      update(sessionId, { sessionUpdate: "tool_call", toolCallId: `w${nextId++}`, title: `Write ${path}`, kind: "edit", status: "completed", content: [{ type: "diff", path: file, oldText, newText: `${content}\n` }] });
    } else if (verb === "say") {
      say(sessionId, rest);
      said = true;
    } else if (verb === "sleep") {
      const until = Date.now() + Number(rest);
      while (Date.now() < until && !session.cancelled) await Bun.sleep(20);
      if (session.cancelled) return "cancelled";
    } else if (verb === "wait-file") {
      const until = Date.now() + 120_000;
      while (Date.now() < until && !session.cancelled && !existsSync(join(STATE(), rest))) await Bun.sleep(50);
      if (session.cancelled) return "cancelled";
    } else if (verb === "ask") {
      const answer = await request("session/request_permission", {
        sessionId,
        toolCall: { toolCallId: `p${nextId++}`, title: rest || "do something" },
        options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }],
      });
      say(sessionId, answer?.outcome?.outcome === "selected" && answer.outcome.optionId === "yes" ? "allowed " : "refused ");
      said = true;
    } else if (verb === "ask-two") {
      const titles = rest.split("|").map((title) => title.trim());
      const answers = await Promise.all(titles.slice(0, 2).map((title) => request("session/request_permission", {
        sessionId,
        toolCall: { toolCallId: `p${nextId++}`, title: title || "do something" },
        options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }],
      })));
      say(sessionId, answers.map((answer) => (answer?.outcome?.outcome === "selected" && answer.outcome.optionId === "yes" ? "allowed" : "refused")).join(" ") + " ");
      said = true;
    } else if (verb === "ask-tool") {
      const at = rest.lastIndexOf("}") + 1;
      const extra = JSON.parse(rest.slice(0, at) || "{}");
      const answer = await request("session/request_permission", {
        sessionId,
        ...extra,
        toolCall: { toolCallId: `p${nextId++}`, title: rest.slice(at).trim() || "a tool", ...extra.toolCall },
        options: [{ optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }],
      });
      say(sessionId, answer?.outcome?.outcome === "selected" && answer.outcome.optionId !== "no" ? "allowed " : "refused ");
      said = true;
    } else if (verb === "mcp") {
      say(sessionId, `${JSON.stringify(session.mcp ?? [])}\n`);
      said = true;
    } else if (verb === "limit-once") {
      // The first time, answer the way an agent does when its subscription limit has run out.
      const marker = join(process.env.FAKE_AGENT_STATE ?? cwd, `limited-${rest}`);
      if (!existsSync(marker)) {
        writeFileSync(marker, "");
        say(sessionId, "You've hit your 5-hour limit · resets 5pm");
        return "end_turn";
      }
    } else if (verb === "crash") {
      process.stderr.write("fake agent: crashing as told\n");
      process.exit(3);
    } else if (verb === "spawn-child") {
      const child = spawn(process.execPath, ["-e", IDLE], { stdio: "ignore", windowsHide: true });
      writeFileSync(join(STATE(), `${rest}.pid`), String(child.pid));
    } else if (verb === "spawn-orphan") {
      const file = join(STATE(), `${rest}.pid`);
      const middle = `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(IDLE)}], { stdio: "ignore", windowsHide: true, detached: true }); require("node:fs").writeFileSync(${JSON.stringify(file)}, String(c.pid)); c.unref(); process.exit(0);`;
      const child = spawn(process.execPath, ["-e", middle], { stdio: "ignore", windowsHide: true });
      await new Promise((resolve) => child.once("exit", resolve));
    } else if (verb === "question") {
      const [question = "", ...options] = rest.split("|").map((part) => part.trim());
      const env = session.env ?? {};
      const res = await fetch(`http://127.0.0.1:${env.SWITCHYARD_PORT}/tools/call/ask_user`, {
        method: "POST",
        headers: { "x-switchyard-token": env.SWITCHYARD_TOKEN ?? "", "x-switchyard-scope": env.SWITCHYARD_SCOPE ?? "", "content-type": "application/json" },
        body: JSON.stringify({ args: { question, options, free_text: true, wait_seconds: 120 } }),
      }).catch((err) => new Response(JSON.stringify({ error: String(err) }), { status: 599 }));
      const answer = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
      say(sessionId, `${answer.text ?? answer.error ?? res.status}\n`);
    } else if (verb === "show") {
      const [target = "", line] = rest.split(/\s+/);
      const env = session.env ?? {};
      const res = await fetch(`http://127.0.0.1:${env.SWITCHYARD_PORT}/tools/call/open_for_user`, {
        method: "POST",
        headers: { "x-switchyard-token": env.SWITCHYARD_TOKEN ?? "", "x-switchyard-scope": env.SWITCHYARD_SCOPE ?? "", "content-type": "application/json" },
        body: JSON.stringify({ args: { target, ...(line === "changes" ? { changes: true } : line ? { line: Number(line) } : {}) } }),
      }).catch((err) => new Response(JSON.stringify({ error: String(err) }), { status: 599 }));
      const answer = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
      say(sessionId, `${answer.text ?? answer.error ?? res.status}\n`);
    } else if (verb === "coord") {
      // What a worker's Switchyard MCP server does: the daemon's address and the task's own token come in its environment.
      const [, action = "", body = "{}"] = rest.match(/^(\S+)\s*(.*)$/) ?? [];
      const env = session.env ?? {};
      const res = await fetch(`http://127.0.0.1:${env.SWITCHYARD_PORT}/coord/${action}`, {
        method: "POST",
        headers: { "x-switchyard-token": env.SWITCHYARD_TOKEN ?? "", "x-switchyard-scope": env.SWITCHYARD_SCOPE ?? "", "content-type": "application/json" },
        body: body || "{}",
      }).catch((err) => new Response(JSON.stringify({ error: String(err) }), { status: 599 }));
      const answer = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
      say(sessionId, `[coord ${action}] ${answer.text ?? answer.error ?? res.status}\n`);
      said = true;
    } else if (verb === "use") {
      const [, tool = "", args = "{}"] = rest.match(/^(\S+)\s*(.*)$/) ?? [];
      const env = session.env ?? {};
      const res = await fetch(`http://127.0.0.1:${env.SWITCHYARD_PORT}/tools/call/${tool}`, {
        method: "POST",
        headers: { "x-switchyard-token": env.SWITCHYARD_TOKEN ?? "", "x-switchyard-scope": env.SWITCHYARD_SCOPE ?? "", "content-type": "application/json" },
        body: JSON.stringify({ args: JSON.parse(args || "{}") }),
      }).catch((err) => new Response(JSON.stringify({ error: String(err) }), { status: 599 }));
      const answer = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
      say(sessionId, `[use ${tool}] ${answer.text ?? answer.error ?? res.status}\n`);
      said = true;
    } else if (verb === "env") {
      say(sessionId, `${rest.split(/\s+/).filter(Boolean).map((name) => `${name}=${process.env[name] ?? "(unset)"}`).join("\n")}\n`);
      said = true;
    } else if (verb === "meta") {
      say(sessionId, `${JSON.stringify(sessions.get(sessionId)?.meta ?? null)}\n`);
      said = true;
    } else if (verb === "echo-prompt") {
      say(sessionId, `[prompt] ${text}\n`);
      said = true;
    } else if (verb === "tool") {
      update(sessionId, { sessionUpdate: "tool_call", toolCallId: `t${nextId++}`, title: rest || "Run something", kind: "execute", status: "in_progress" });
    } else if (verb === "did") {
      update(sessionId, { sessionUpdate: "tool_call", toolCallId: `t${nextId++}`, title: rest || "Ran something", kind: "execute", status: "completed" });
    } else if (verb === "think") {
      update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: rest } });
    } else if (verb === "plan") {
      const [, done = "0", steps = ""] = rest.match(/^(\d+)\s+(.*)$/) ?? [];
      const entries = steps.split("|").map((content, index) => ({ content: content.trim(), priority: "medium", status: index < Number(done) ? "completed" : index === Number(done) ? "in_progress" : "pending" }));
      update(sessionId, { sessionUpdate: "plan", entries });
    } else if (verb === "crash-once") {
      const marker = join(process.env.FAKE_AGENT_STATE ?? cwd, `crashed-${rest}`);
      if (!existsSync(marker)) {
        writeFileSync(marker, "");
        process.stderr.write("fake agent: crashing once\n");
        process.exit(3);
      }
    }
  }
  if (!said) say(sessionId, "Done.");
  return "end_turn";
}

async function handle(message: any): Promise<void> {
  if (message.id !== undefined && message.method === undefined) {
    pending.get(message.id)?.(message.result);
    pending.delete(message.id);
    return;
  }
  const { id, method, params } = message;
  const reply = (result: object) => id !== undefined && send({ id, result });
  switch (method) {
    case "initialize":
      return void reply({ protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "fake", version: "1" } });
    case "session/new": {
      if (process.argv.includes("--hang-new")) {
        writeFileSync(join(STATE(), "hang-new.pid"), String(process.pid));
        return;
      }
      const sessionId = `fake-${process.pid}-${nextId++}`;
      // The environment Switchyard gives the worker's own MCP server, which the coord directive uses.
      const env = Object.fromEntries(((params.mcpServers?.[0]?.env ?? []) as { name: string; value: string }[]).map((pair) => [pair.name, pair.value]));
      sessions.set(sessionId, { cwd: params.cwd, cancelled: false, env, meta: params._meta, mcp: params.mcpServers });
      // FAKE_AGENT_MODELS="id=Name,id2=Name 2" makes the session offer those models (for the model probe).
      const models = (process.env.FAKE_AGENT_MODELS ?? "").split(",").filter(Boolean).map((pair) => pair.split("="));
      const modes = process.env.FAKE_AGENT_MODES ? [modeOption((sessions.get(sessionId)!.mode = "acceptEdits"))] : [];
      if (!models.length) return void reply(modes.length ? { sessionId, configOptions: modes } : { sessionId });
      return void reply({
        sessionId,
        configOptions: [
          { id: "model", name: "Model", category: "model", type: "select", currentValue: models[0]![0], options: models.map(([value, name]) => ({ value, name: name ?? value })) },
          { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
          ...modes,
        ],
      });
    }
    case "session/set_config_option": {
      const session = sessions.get(params.sessionId);
      if (!session || params.configId !== "mode" || !process.env.FAKE_AGENT_MODES) return void send({ id, error: { code: -32602, message: "fake agent: no such option" } });
      session.mode = String(params.value);
      const before = existsSync(join(STATE(), "modes")) ? readFileSync(join(STATE(), "modes"), "utf8") : "";
      writeFileSync(join(STATE(), "modes"), `${before}${session.mode}\n`);
      return void reply({ configOptions: [modeOption(session.mode)] });
    }
    case "session/resume":
      sessions.set(params.sessionId, { cwd: params.cwd, cancelled: false, env: Object.fromEntries(((params.mcpServers?.[0]?.env ?? []) as { name: string; value: string }[]).map((pair) => [pair.name, pair.value])), meta: params._meta, mcp: params.mcpServers });
      return void reply({});
    case "session/prompt": {
      const text = (params.prompt ?? []).map((part: any) => part.text ?? "").join("");
      return void reply({ stopReason: await prompt(params.sessionId, text) });
    }
    case "session/cancel": {
      const session = sessions.get(params.sessionId);
      if (session) session.cancelled = true;
      return;
    }
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: `fake agent: ${method} is not supported` } });
  }
}

let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  const lines = buffer.split("\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) if (line.trim()) void handle(JSON.parse(line));
});
process.stdin.on("end", () => process.exit(0));
