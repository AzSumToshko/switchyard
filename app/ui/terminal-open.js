// Opening an agent's conversation in a terminal, from the main window.
//
// Every agent Switchyard shows is a Claude Code, Codex or Cursor session with an id and a folder.
// "Open in terminal" starts that tool's own command-line program on the session, in its folder,
// in the terminal window (terminal.html), so the conversation can be taken over by hand.
//
// A session can only have one writer at a time. When it is still open somewhere else (working
// in Zed, waiting in another terminal, or running as a Switchyard task), opening it a second time
// would make two programs append to one conversation. Then the choice is offered to open a copy
// instead (Claude's --fork-session, `codex fork`), which carries the history over under a new id.
//
// Outside the desktop app (bun dev/ui-dev.ts) there is no terminal to start, so the command is
// shown to copy instead; and when the built-in terminal cannot start, Windows Terminal is offered.

const TERMINAL_TOOLS = new Set(["claude", "codex", "cursor"]);
/** Which of the tools this computer has, read once from the app. Null until known, and in a browser. */
let terminalTools = null;
if (TAURI) bridge.invoke("terminal_tools").then((tools) => { terminalTools = tools; }).catch(() => {});

/** The command that does the same, for pasting into a terminal of one's own. */
function terminalCommand(provider, sessionId, cwd, fork) {
  const id = String(sessionId).replace(/[^\w-]/g, "");
  const run = provider === "claude" ? `claude --resume ${id}${fork ? " --fork-session" : ""}`
    : provider === "codex" ? `codex ${fork ? "fork" : "resume"} ${id}`
    : `agent --resume=${id}`;
  return cwd ? `Set-Location -LiteralPath '${String(cwd).replace(/'/g, "''")}'; ${run}` : run;
}

/** Where else the session is open, and whether it is working there right now; null when it is not open anywhere known. */
function elsewhere(sessionId) {
  const task = state.tasks.find((t) => t.sessionId === sessionId && isActive(t));
  if (task) {
    const working = task.status === "running" || task.status === "needs_approval";
    return { working: working || task.status === "paused", text: working ? "Switchyard's agent is working in this conversation right now." : `It is ${STATUS[task.status]?.label.toLowerCase() ?? "waiting"} as a Switchyard task, which will carry on in it.` };
  }
  const live = (state.live ?? []).find((agent) => agent.sessionId === sessionId && agent.kind === "session" && !agent.taskId);
  if (!live) return null;
  const where = { editor: "in Zed", terminal: "in another terminal", desktop: "in the desktop app" }[live.source] ?? "elsewhere";
  return live.state === "working" || live.state === "stalled"
    ? { working: true, text: `It is working ${where} right now.` }
    : { working: false, text: `It is still open ${where}, waiting for you.` };
}

/**
 * Opens a conversation in the terminal window. Asks first when the session is in use elsewhere.
 * `title` names the tab.
 */
function openInTerminal({ provider, sessionId, cwd, title }) {
  if (!TAURI) return showTerminalCommand(provider, sessionId, cwd);
  const busy = elsewhere(sessionId);
  if (!busy) return void startTerminal({ provider, sessionId, cwd, title, fork: false });
  const canFork = provider !== "cursor";
  const go = (fork) => () => { close(); void startTerminal({ provider, sessionId, cwd, title, fork }); };
  const { close, overlay } = openDialog((close) => [
    h("div", { class: "dialog-body" },
      h("h1", { id: "dialog-title" }, "This conversation is open somewhere else"),
      h("p", { class: "muted" }, busy.text),
      h("p", { class: "muted" }, canFork
        ? "Two programs writing to one conversation mix up its history. A copy carries everything said so far into a new session of its own, and leaves the original alone."
        : "Cursor cannot copy a chat. If you open it here, use it in one place only.")),
    h("div", { class: "dialog-foot" },
      h("button", { class: "quiet", title: "Opens it in Windows Terminal, outside Switchyard", onclick: () => { close(); void openOutside({ provider, sessionId, cwd, title, fork: canFork && busy.working }); } }, "Windows Terminal"),
      h("span", { class: "grow" }),
      h("button", { onclick: close }, "Cancel"),
      canFork
        ? [h("button", { class: busy.working ? "" : "primary", id: busy.working ? null : "terminal-first", onclick: go(false) }, "Open the same session"),
           h("button", { class: busy.working ? "primary" : "", id: busy.working ? "terminal-first" : null, onclick: go(true) }, "Open a copy")]
        : h("button", { class: "primary", id: "terminal-first", onclick: go(false) }, "Open it anyway")),
  ], "medium");
  overlay.querySelector("#terminal-first")?.focus();
}

async function startTerminal({ provider, sessionId, cwd, title, fork }) {
  const name = `${agentName(provider)}${fork ? " (copy)" : ""}: ${title ?? ""}`.replace(/: $/, "");
  try {
    await bridge.invoke("terminal_resume", { provider, sessionId, cwd, fork, title: name.length > 48 ? `${name.slice(0, 47)}…` : name });
  } catch (err) {
    const message = String(err?.message ?? err);
    // A missing tool or folder would fail outside Switchyard too; anything else may be the built-in terminal itself.
    if (/not found|does not exist|does not look right|cannot/i.test(message)) return toast(message, "error");
    confirmAction("The terminal did not start", `${message} Open it in Windows Terminal instead?`, "Open there", () => openOutside({ provider, sessionId, cwd, title, fork }));
  }
}

const openOutside = ({ provider, sessionId, cwd, title, fork }) =>
  attempt(() => bridge.invoke("terminal_external", { provider: provider ?? null, sessionId: sessionId ?? null, cwd, fork: Boolean(fork), title: title ?? null }));

/** In a browser there is no terminal to start: the command is shown to copy. */
function showTerminalCommand(provider, sessionId, cwd) {
  const command = terminalCommand(provider, sessionId, cwd, false);
  openDialog((close) => [
    h("div", { class: "dialog-body" },
      h("h1", { id: "dialog-title" }, "Open it in a terminal"),
      h("p", { class: "muted" }, "The built-in terminal is part of the desktop app. Paste this into PowerShell to open the conversation in its folder:"),
      h("pre", { class: "md selectable" }, command)),
    h("div", { class: "dialog-foot" }, h("span", { class: "grow" }), h("button", { onclick: close }, "Close"),
      h("button", { class: "primary", onclick: () => { close(); void copyText(command, "Command copied"); } }, icon("copy", 14), "Copy")),
  ], "medium");
}

/** A plain shell in a folder, in the terminal window. */
function openShellHere(cwd) {
  if (!TAURI) return toast("The built-in terminal is part of the desktop app.", "error");
  return attempt(() => bridge.invoke("terminal_shell", { cwd, title: baseName(cwd) }));
}

/**
 * The "Open in terminal" action for a task or a live agent, for the menus and buttons that list
 * actions ({ label, icon, hint, disabled, run }). Null when there is no conversation to open.
 */
function terminalAction(task, agent) {
  const provider = task ? task.agent : agent?.kind === "session" ? agent.provider : null;
  const sessionId = task ? task.sessionId : agent?.sessionId;
  if (!TERMINAL_TOOLS.has(provider) || !sessionId) return null;
  // A task in an isolated copy held its conversation in the copy; once that is closed the folder is gone.
  const cwd = task ? (task.worktree ? (task.worktree.state === "active" ? task.worktree.path : null) : task.cwd) : agent.cwd;
  const missing = Boolean(terminalTools && !terminalTools[provider]);
  const hint = !cwd ? "Its isolated copy is closed, so the folder the conversation belongs to is gone."
    : missing ? `The ${agentName(provider)} command-line tool was not found on this computer.`
    : "Opens this conversation in Switchyard's terminal, to carry on with it yourself.";
  return { label: "Open in terminal", icon: "terminal", hint, disabled: !cwd || missing, run: () => openInTerminal({ provider, sessionId, cwd, title: task?.title ?? agent?.title }) };
}

/** The same as a small button, for a detail panel's header. */
function terminalButton(task, agent) {
  const action = terminalAction(task, agent);
  if (!action) return null;
  return h("button", { class: "small", title: action.hint, disabled: action.disabled, onclick: action.run }, icon("terminal", 14), "Terminal");
}
