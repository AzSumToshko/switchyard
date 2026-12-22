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
import { Icon } from "../components/icons";
import { attempt, confirmAction, copyText, openDialog, toast, type MenuItem } from "../components/overlay";
import { bridge, inApp } from "../lib/bridge";
import { agentName, baseName, isActive, statusMeta } from "../lib/format";
import type { AnyTask, LiveAgent } from "../lib/types";
import { app } from "./state";

const TERMINAL_TOOLS = new Set(["claude", "codex", "cursor"]);
/** Which of the tools this computer has, read once from the app. Null until known, and in a browser. */
let terminalTools: Record<string, boolean> | null = null;
if (inApp) bridge.invoke<Record<string, boolean>>("terminal_tools").then((tools) => { terminalTools = tools; }).catch(() => {});

/** A conversation to open: whose it is, its id, the folder it belongs to, and what to call the tab. */
export interface TerminalTarget { provider: string; sessionId: string; cwd?: string | null; title?: string | null }

/** The command that does the same, for pasting into a terminal of one's own. */
function terminalCommand(provider: string, sessionId: string, cwd: string | null | undefined, fork: boolean): string {
  const id = String(sessionId).replace(/[^\w-]/g, "");
  const run = provider === "claude" ? `claude --resume ${id}${fork ? " --fork-session" : ""}`
    : provider === "codex" ? `codex ${fork ? "fork" : "resume"} ${id}`
    : `agent --resume=${id}`;
  return cwd ? `Set-Location -LiteralPath '${String(cwd).replace(/'/g, "''")}'; ${run}` : run;
}

/** Where else the session is open, and whether it is working there right now; null when it is not open anywhere known. */
export function elsewhere(sessionId: string | null | undefined): { working: boolean; text: string } | null {
  const state = app.get();
  const task = state.tasks.find((t) => t.sessionId === sessionId && isActive(t));
  if (task) {
    const working = task.status === "running" || task.status === "needs_approval";
    return { working: working || task.status === "paused", text: working ? "Switchyard's agent is working in this conversation right now." : `It is ${statusMeta(task.status).label.toLowerCase()} as a Switchyard task, which will carry on in it.` };
  }
  const live = state.live.find((agent) => agent.sessionId === sessionId && agent.kind === "session" && !agent.taskId);
  if (!live) return null;
  const where = ({ editor: "in Zed", terminal: "in another terminal", desktop: "in the desktop app" } as Record<string, string>)[live.source] ?? "elsewhere";
  return live.state === "working" || live.state === "stalled"
    ? { working: true, text: `It is working ${where} right now.` }
    : { working: false, text: `It is still open ${where}, waiting for you.` };
}

/**
 * Opens a conversation in the terminal window. Asks first when the session is in use elsewhere.
 * `title` names the tab.
 */
export function openInTerminal({ provider, sessionId, cwd, title }: TerminalTarget): void {
  if (!inApp) return showTerminalCommand(provider, sessionId, cwd);
  const busy = elsewhere(sessionId);
  if (!busy) return void startTerminal({ provider, sessionId, cwd, title, fork: false });
  const canFork = provider !== "cursor";
  openDialog((close) => {
    const go = (fork: boolean) => () => { close(); void startTerminal({ provider, sessionId, cwd, title, fork }); };
    return (
      <>
        <div className="dialog-body">
          <h1 id="dialog-title">This conversation is open somewhere else</h1>
          <p className="muted">{busy.text}</p>
          <p className="muted">{canFork
            ? "Two programs writing to one conversation mix up its history. A copy carries everything said so far into a new session of its own, and leaves the original alone."
            : "Cursor cannot copy a chat. If you open it here, use it in one place only."}</p>
        </div>
        <div className="dialog-foot">
          <button className="quiet" title="Opens it in Windows Terminal, outside Switchyard" onClick={() => { close(); void openOutside({ provider, sessionId, cwd, title, fork: canFork && busy.working }); }}>Windows Terminal</button>
          <span className="grow" />
          <button onClick={close}>Cancel</button>
          {/* The safer of the two has the focus: the same session when it only waits elsewhere, a copy when it is working there. */}
          {canFork ? (
            <>
              <button className={busy.working ? "" : "primary"} id={busy.working ? undefined : "terminal-first"} autoFocus={!busy.working} onClick={go(false)}>Open the same session</button>
              <button className={busy.working ? "primary" : ""} id={busy.working ? "terminal-first" : undefined} autoFocus={busy.working} onClick={go(true)}>Open a copy</button>
            </>
          ) : <button className="primary" id="terminal-first" autoFocus onClick={go(false)}>Open it anyway</button>}
        </div>
      </>
    );
  }, "medium");
}

async function startTerminal({ provider, sessionId, cwd, title, fork }: TerminalTarget & { fork: boolean }): Promise<void> {
  const name = `${agentName(provider)}${fork ? " (copy)" : ""}: ${title ?? ""}`.replace(/: $/, "");
  try {
    await bridge.invoke("terminal_resume", { provider, sessionId, cwd, fork, title: name.length > 48 ? `${name.slice(0, 47)}…` : name });
  } catch (err) {
    const message = String((err as Error)?.message ?? err);
    // A missing tool or folder would fail outside Switchyard too; anything else may be the built-in terminal itself.
    if (/not found|does not exist|does not look right|cannot/i.test(message)) return toast(message, "error");
    confirmAction("The terminal did not start", `${message} Open it in Windows Terminal instead?`, "Open there", () => openOutside({ provider, sessionId, cwd, title, fork }));
  }
}

const openOutside = ({ provider, sessionId, cwd, title, fork }: Partial<TerminalTarget> & { fork?: boolean }) =>
  attempt(() => bridge.invoke("terminal_external", { provider: provider ?? null, sessionId: sessionId ?? null, cwd, fork: Boolean(fork), title: title ?? null }));

/** In a browser there is no terminal to start: the command is shown to copy. */
function showTerminalCommand(provider: string, sessionId: string, cwd: string | null | undefined): void {
  const command = terminalCommand(provider, sessionId, cwd, false);
  openDialog((close) => (
    <>
      <div className="dialog-body">
        <h1 id="dialog-title">Open it in a terminal</h1>
        <p className="muted">The built-in terminal is part of the desktop app. Paste this into PowerShell to open the conversation in its folder:</p>
        <pre className="md selectable">{command}</pre>
      </div>
      <div className="dialog-foot">
        <span className="grow" />
        <button onClick={close}>Close</button>
        <button className="primary" onClick={() => { close(); void copyText(command, "Command copied"); }}><Icon name="copy" size={14} />Copy</button>
      </div>
    </>
  ), "medium");
}

/** A plain shell in a folder, in the terminal window. */
export function openShellHere(cwd: string) {
  if (!inApp) return toast("The built-in terminal is part of the desktop app.", "error");
  return attempt(() => bridge.invoke("terminal_shell", { cwd, title: baseName(cwd) }));
}

/**
 * The "Open in terminal" action for a task or a live agent, for the menus and buttons that list
 * actions ({ label, icon, hint, disabled, run }). Null when there is no conversation to open.
 */
export function terminalAction(task: AnyTask | null | undefined, agent?: LiveAgent | null): MenuItem | null {
  const provider = task ? task.agent : agent?.kind === "session" ? agent.provider : null;
  const sessionId = task ? task.sessionId : agent?.sessionId;
  if (!provider || !TERMINAL_TOOLS.has(provider) || !sessionId) return null;
  // A task in an isolated copy held its conversation in the copy; once that is closed the folder is gone.
  const cwd = task ? (task.worktree ? (task.worktree.state === "active" ? task.worktree.path : null) : task.cwd) : agent?.cwd;
  const missing = Boolean(terminalTools && !terminalTools[provider]);
  const hint = !cwd ? "Its isolated copy is closed, so the folder the conversation belongs to is gone."
    : missing ? `The ${agentName(provider)} command-line tool was not found on this computer.`
    : "Opens this conversation in Switchyard's terminal, to carry on with it yourself.";
  return { label: "Open in terminal", icon: "terminal", hint, disabled: !cwd || missing, run: () => openInTerminal({ provider, sessionId, cwd, title: task?.title ?? agent?.title }) };
}

/** The same as a small button, for a detail panel's header. */
export function TerminalButton({ task, agent }: { task?: AnyTask | null; agent?: LiveAgent | null }) {
  const action = terminalAction(task, agent);
  if (!action) return null;
  return <button className="small" title={action.hint} disabled={action.disabled} onClick={action.run}><Icon name="terminal" size={14} />Terminal</button>;
}
