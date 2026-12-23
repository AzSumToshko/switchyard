// What can be done with a card of the map: an agent, a command it waits on, a project.
// The menu, the buttons on the card and the panel all draw from these lists.
import { attempt, confirmAction, copyText, toast, type MenuItem } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { agentName, isActive, resumeCommand } from "../../lib/format";
import type { LiveAgent, Wait } from "../../lib/types";
import { openFolderInEditor, openTaskInEditor } from "../code/reveal";
import { navigate, setView } from "../navigate";
import { app } from "../state";
import { openNewTask } from "../tasks/NewTask";
import { openSessionReport, sessionReports } from "../tasks/session-reports";
import { openShellHere, terminalAction } from "../terminal-open";
import { BUSY, type MapNode, type ShownProject } from "./model";
import { drawn, mapView, saveMapChoices, selectOnMap } from "./view";

/** One thing that can be done. `quick` ones get a button on the card, `primary` is the one the card is waiting for. */
export interface MapAction extends MenuItem { primary?: boolean; quick?: boolean }
export type MapActionEntry = MapAction | "-";

export const mapPost = <T = unknown>(path: string, body?: unknown, done?: string) => attempt(() => bridge.post<T>(path, body ?? {}), done);

/** The things that can be done with an agent, most useful first. The menu, the buttons on the card and the panel all draw from this. */
export function nodeActions(node: MapNode): MapActionEntry[] {
  const out: MapActionEntry[] = [];
  const task = node.task;
  const agent = node.agent;
  let folder: string | null = null;
  if (task) {
    const pending = task.pendingPermission;
    for (const option of pending?.options ?? []) {
      const allow = option.kind.startsWith("allow");
      out.push({ label: option.name, icon: allow ? "check" : "x", primary: option.kind === "allow_once", danger: !allow, quick: true, run: () => mapPost(`/tasks/${task.id}/permission`, { optionId: option.optionId, askId: pending?.id }) });
    }
    if (node.state === "limited") out.push({ label: "Continue", icon: "play", primary: true, quick: true, hint: "Picks the work up where the limit stopped it. If the limit has not reset yet, it waits and starts by itself.", run: () => mapPost(`/tasks/${task.id}/resume`, {}, "It will continue") });
    if (node.pendingWork) out.push({ label: "Review and apply", icon: "check", primary: true, quick: true, run: () => navigate(`task:${task.id}`) });
    out.push({ label: "Open the task", icon: "arrowRight", run: () => navigate(`task:${task.id}`) });
    out.push({ label: "Open in the editor", icon: "braces", hint: "Its folder, its conversation and the files it changed, on the Code page.", run: () => void openTaskInEditor(task) });
    if (task.status === "paused") out.push({ label: "Resume", icon: "play", primary: true, quick: true, run: () => mapPost(`/tasks/${task.id}/unpause`, {}, "Resumed") });
    else if (isActive(task)) out.push({ label: "Pause", icon: "pause", quick: true, hint: "Stops after the step it is on and keeps its session, to resume later.", run: () => mapPost(`/tasks/${task.id}/pause`, {}, "Paused") });
    if (isActive(task)) out.push({ label: "Stop", icon: "stop", danger: true, quick: true, run: () => confirmAction("Stop this task?", task.title, "Stop task", () => mapPost(`/tasks/${task.id}/cancel`, {}, "Stopping")) });
    if (["running", "needs_approval", "paused"].includes(task.status)) out.push({ label: "Kill now", icon: "xCircle", danger: true, hint: "Ends its agent and everything it started at once, mid-step. For when Stop does not work.", run: () => confirmAction("Kill this task now?", `${task.title}\nIts agent and everything it started end at once, in the middle of what they are doing. Use this when Stop does not work.`, "Kill now", () => mapPost(`/tasks/${task.id}/kill`, {}, "Killed")) });
    folder = task.worktree?.path ?? task.cwd;
  } else if (agent) {
    if (agent.state === "limited") out.push({ label: "Continue in Switchyard", icon: "play", primary: true, quick: true, hint: "Picks the same session up as a Switchyard task.", run: async () => { const made = await mapPost<{ id?: string }>("/live/resume", { id: agent.id }, "It will continue as a task"); if (made?.id) navigate(`task:${made.id}`); } });
    if (agent.state === "working" || agent.state === "stalled") {
      out.push(node.watched
        ? { label: "Stop telling me about it", icon: "bell", run: () => mapPost("/watch", { id: agent.id, on: false }, "You will not be told") }
        : { label: "Tell me when it stops", icon: "bell", quick: true, hint: "One notification, here and on your phone, the next time it finishes, waits for you, gets stuck or runs out of its limit.", run: () => mapPost("/watch", { id: agent.id, on: true }, "You will be told when it stops") });
    }
    // The report of its last turn that changed something (src/turnlog.ts).
    const last = agent.kind === "session" ? sessionReports.get().list.find((brief) => brief.liveId === agent.id) : undefined;
    if (last) out.push({ label: "Open the last report", icon: "review", quick: !BUSY.has(node.state), hint: last.headline, run: () => openSessionReport(last) });
    if (agent.kind === "session") {
      out.push({ label: "Copy the command that resumes it", icon: "copy", run: () => copyText(resumeCommand(agent.provider, agent.sessionId, agent.cwd), "Command copied") });
    }
    out.push(...outsideControls(agent));
    folder = agent.cwd;
  } else if (node.plan && !node.step) {
    out.push({ label: "Open the plan", icon: "arrowRight", primary: node.needs, quick: node.needs, run: () => setView("tasks") });
  } else if (node.schedule) {
    const schedule = node.schedule;
    out.push({ label: "Run it now", icon: "play", quick: true, run: async () => { const made = await mapPost<{ id?: string }>(`/schedules/${schedule.id}/run`, {}, "Started"); if (made?.id) navigate(`task:${made.id}`); } });
    out.push({ label: "Open schedules", icon: "calendar", run: () => setView("schedules") });
  } else if (node.ended) {
    out.push({ label: "Find it in History", icon: "clock", run: () => setView("history") });
  }
  const terminal = terminalAction(task, task ? null : agent); // terminal-open.tsx
  if (terminal) out.push(terminal);
  if (folder) {
    const path = folder;
    out.push("-");
    if (!task) out.push({ label: "Open in the editor", icon: "braces", hint: "Opens this folder on the Code page, beside the ones already open.", run: () => void openFolderInEditor(path) });
    out.push({ label: "Open in Zed", icon: "open", run: () => void bridge.invoke("open_in_editor", { path }).catch(() => {}) });
    out.push({ label: "Open the folder", icon: "folder", run: () => void bridge.invoke("open_folder", { path }).catch(() => {}) });
  }
  return out;
}

// ---- stopping and dismissing agents Switchyard did not start ----

/** Whether Switchyard can end this agent's session: it knows the process (Claude Code says which), or it is Codex run from a terminal. */
export const canStopOutside = (agent: LiveAgent): boolean => (agent.provider === "claude" ? Boolean(agent.pid) : agent.provider === "codex" && agent.source === "terminal");

/** Stop and Dismiss for an agent Switchyard did not start. */
export function outsideControls(agent: LiveAgent): MapAction[] {
  const out: MapAction[] = [];
  const session = agent.kind === "subagent" ? (app.get().live ?? []).find((one) => one.id === agent.parentId) : null;
  if (canStopOutside(agent) && agent.state !== "done") {
    out.push(agent.kind === "subagent"
      ? { label: "Stop its session", icon: "stop", danger: true, hint: "A sub-agent cannot be stopped on its own: this stops the session that started it.",
        run: () => confirmAction("Stop the session that started it?", `A sub-agent cannot be stopped on its own. This ends "${session?.title ?? "its session"}" with all of its agents and the commands they run. The conversation is kept and can be resumed.`, "Stop session", () => mapPost("/live/stop", { id: agent.id }, "Session stopped")) }
      : { label: "Stop session", icon: "stop", danger: true, quick: agent.state === "working" || agent.state === "stalled",
        run: () => confirmAction("Stop this session?", `This ends "${agent.title}": its ${agentName(agent.provider)} process, its sub-agents and every command it is running. The conversation is kept and can be resumed.`, "Stop session", () => mapPost("/live/stop", { id: agent.id }, "Session stopped")) });
  }
  if (agent.kind === "session" && (agent.state === "waiting" || agent.state === "limited")) {
    out.push({ label: "Dismiss", icon: "x", quick: true, hint: "Takes it off the map until it is busy again. It stays in History.",
      run: () => confirmAction("Dismiss this session?", `"${agent.title}" leaves the map until it is busy again. It keeps running where it is, and it stays in History.`, "Dismiss", async () => { await mapPost("/live/dismiss", { id: agent.id }, "Dismissed"); if (mapView.get().selected === agent.id) selectOnMap(null); }) });
  }
  return out;
}

/** The kinds of wait that are a process of their own, which can be stopped without stopping the agent. */
export const stoppableWait = (wait: Wait): boolean => Boolean(wait.detail) && !["web", "tool", "wait"].includes(wait.kind);

/** What can be done with a command or check an agent waits on. */
export function waitActions({ wait, owner }: { wait: Wait; owner: MapNode }): MapAction[] {
  const out: MapAction[] = [];
  const agent = owner.agent;
  const task = owner.task;
  if (agent && canStopOutside(agent) && stoppableWait(wait)) {
    out.push({ label: "Stop this command", icon: "stop", danger: true, quick: true, hint: "Ends this command only. The agent carries on and sees it fail.",
      run: () => confirmAction("Stop this command?", `Only "${wait.label}" ends. ${owner.title} carries on and sees it fail.`, "Stop command", () => mapPost("/live/stop-wait", { id: agent.id, waitId: wait.id }, "Command stopped")) });
  }
  if (task && isActive(task)) {
    out.push({ label: "Stop the task", icon: "stop", danger: true, quick: !agent, hint: "A task's single command cannot be stopped on its own; this stops the task.",
      run: () => confirmAction("Stop this task?", task.title, "Stop task", () => mapPost(`/tasks/${task.id}/cancel`, {}, "Stopping")) });
  }
  const detail = wait.detail;
  if (detail) out.push({ label: "Copy the command", icon: "copy", run: () => copyText(detail, "Command copied") });
  out.push({ label: task ? "Show the task" : "Show the agent", icon: "arrowRight", run: () => selectOnMap(owner.id, true) });
  return out;
}

export function projectActions(project: ShownProject): MapActionEntry[] {
  const view = mapView.get();
  const running = project.all.filter((node) => node.task && isActive(node.task));
  const collapsed = view.collapsed.has(project.key);
  const keys = drawn.projects.map((p) => p.key);
  const move = (by: number) => {
    const at = keys.indexOf(project.key);
    const next = [...keys];
    next.splice(at, 1);
    next.splice(Math.max(0, Math.min(next.length, at + by)), 0, project.key);
    mapView.set({ order: next });
    saveMapChoices();
  };
  return [
    { label: "New task here", icon: "plus", quick: true, run: () => openNewTask({ cwd: project.path }) },
    { label: "Open in the editor", icon: "braces", run: () => void openFolderInEditor(project.path) },
    { label: running.length ? `Stop all ${running.length} here` : "Nothing to stop here", icon: "stop", danger: true, disabled: !running.length, run: () => confirmAction(`Stop everything in ${project.name}?`, `${running.length} ${running.length === 1 ? "task" : "tasks"} Switchyard started. Agents started elsewhere are not touched.`, "Stop them", async () => { for (const node of running) if (node.task) await mapPost(`/tasks/${node.task.id}/cancel`, {}); toast("Stopping"); }) },
    "-",
    { label: collapsed ? "Show its agents" : "Hide its agents", icon: collapsed ? "chevronDown" : "chevronRight", quick: true, run: () => {
      const next = new Set(mapView.get().collapsed);
      if (collapsed) next.delete(project.key); else next.add(project.key);
      mapView.set({ collapsed: next });
      saveMapChoices();
    } },
    view.focus === project.key ? { label: "Show all projects", icon: "graph", run: () => mapView.set({ focus: "" }) } : { label: "Show only this project", icon: "search", run: () => mapView.set({ focus: project.key }) },
    { label: "Move earlier", icon: "arrowUp", disabled: keys.indexOf(project.key) <= 0, run: () => move(-1) },
    { label: "Move later", icon: "arrowRight", disabled: keys.indexOf(project.key) >= keys.length - 1, run: () => move(1) },
    "-",
    { label: "Open in Zed", icon: "open", run: () => void bridge.invoke("open_in_editor", { path: project.path }).catch(() => {}) },
    { label: "Open the folder", icon: "folder", run: () => void bridge.invoke("open_folder", { path: project.path }).catch(() => {}) },
    { label: "New terminal here", icon: "terminal", run: () => void openShellHere(project.path) },
  ];
}
