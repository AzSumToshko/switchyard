// Tray popup: limits at a glance, what is running, and the few actions worth having one click away.
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { AgentMark, ElapsedLabel, Meter, StatusIcon } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, OverlayHost } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { agentName, baseName, ESTIMATE_NOTE, formatAgo, formatSpan, isActive, pace, percent, taskModel, usageLive } from "../../lib/format";
import { saved } from "../../lib/storage";
import { useNow } from "../../lib/store";
import type { DaemonState, LiveAgent, TaskRow, UsageSnapshot } from "../../lib/types";

const openMain = (view?: string) => {
  void bridge.invoke("open_main", { view: view ?? null });
  void bridge.invoke("hide_popup");
};

interface Project { path: string; name: string }

/** The projects a quick task can start in: the ones tasks and agents have worked in, most recent first. */
function knownProjects(latest: DaemonState): Project[] {
  const seen = new Map<string, Project>();
  const add = (path: string | undefined, name?: string) => { if (path && !seen.has(path.toLowerCase())) seen.set(path.toLowerCase(), { path, name: name || baseName(path) }); };
  const last = saved.get<string>("lastCwd", "");
  for (const task of [...latest.tasks].sort((a, b) => b.createdAt - a.createdAt)) add(task.projectRoot ?? task.worktree?.repo ?? task.cwd, task.projectName);
  for (const agent of latest.live ?? []) add(agent.project, agent.projectName);
  add(last);
  return [...seen.values()].slice(0, 20);
}

/** The project the quick box was last used with. Written as plain text, not JSON, as it always was. */
function lastQuickProject(): string {
  try { return localStorage.getItem("quickProject") || ""; } catch { return ""; }
}

function Limits({ usage }: { usage: UsageSnapshot[] }) {
  // The countdowns are written to the minute: drawn again when it turns, even if nothing else changed.
  useNow(60_000);
  const now = Date.now();
  const providers = usage.filter((u) => u.windows.length);
  return (
    <div className="pop-limits" id="limits" hidden={!providers.length}>
      {providers.flatMap((snapshot) => snapshot.windows.slice(0, 2).map((window, index) => (
        <div key={`${snapshot.provider}:${index}`} className={`pop-limit${usageLive(snapshot) ? "" : " is-stale"}`} title={`${agentName(snapshot.provider)} ${window.label}${window.estimated ? ` (${ESTIMATE_NOTE})` : usageLive(snapshot) ? "" : " (last known reading)"}`}>
          {index === 0 ? <AgentMark id={snapshot.provider} size={14} /> : <span />}
          <span className="what truncate">{window.label}</span>
          <Meter used={window.used} tick={pace(window, now)?.elapsed} className="thin" />
          <span className="num">{`${percent(window.used)}%`}</span>
          <span className="sub num">{window.resetsAt ? `Resets in ${formatSpan(window.resetsAt - now)}` : ""}</span>
        </div>
      )))}
    </div>
  );
}

function decide(task: TaskRow, allow: boolean) {
  const pending = task.pendingPermission;
  if (!pending) return;
  const wanted = allow ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
  const option = pending.options.find((o) => wanted.includes(o.kind));
  void attempt(() => bridge.post(`/tasks/${task.id}/permission`, { optionId: option?.optionId ?? null, askId: pending.id }));
}

/** For a button inside a row: the press is the button's alone, the row does not open. */
const stopClick = (run: () => void) => (event: MouseEvent) => {
  event.stopPropagation();
  run();
};

function PopTask({ task }: { task: TaskRow }) {
  // "5m ago" goes stale without a redraw when the minute turns.
  useNow(60_000);
  const pending = task.pendingPermission;
  return (
    <div className="pop-task" onClick={() => openMain(`task:${task.id}`)}>
      <StatusIcon status={task.status} />
      <div className="lines">
        <div className="title truncate">{task.title}</div>
        <div className="sub">
          {pending
            ? <span className="truncate">{`Asks to: ${pending.title}`}</span>
            : <><AgentMark id={task.agent} size={13} /><span className="truncate">{[agentName(task.agent), taskModel(task)].filter(Boolean).join(" · ")}</span></>}
        </div>
      </div>
      {pending
        ? <><button className="small primary" onClick={stopClick(() => decide(task, true))}>Allow</button><button className="small danger" onClick={stopClick(() => decide(task, false))}>Deny</button></>
        : isActive(task)
          ? <><span className="when"><ElapsedLabel task={task} /></span><button className="quiet icon-button" title="Stop this task" onClick={stopClick(() => void attempt(() => bridge.post(`/tasks/${task.id}/cancel`), "Stopping the task"))}><Icon name="stop" size={14} /></button></>
          : <span className="when">{formatAgo(task.endedAt ?? task.createdAt)}</span>}
    </div>
  );
}

/** An agent Switchyard did not start: shown so it is not forgotten, opened on the map. */
function OutsideRow({ agent }: { agent: LiveAgent }) {
  return (
    <div className="pop-task" onClick={() => openMain("map")} title={`${agent.title}\n${agent.activity ?? ""}`}>
      <span className="status"><span className="spinner" /></span>
      <div className="lines">
        <div className="title truncate">{agent.title}</div>
        <div className="sub"><AgentMark id={agent.provider} size={13} /><span className="truncate">{`${baseName(agent.project || agent.cwd)} · ${agent.activity ?? "Working"}`}</span></div>
      </div>
      <span className="when">{agent.kind === "subagent" ? "Sub-agent" : agent.source === "terminal" ? "Terminal" : "Zed"}</span>
    </div>
  );
}

/** What the lists are drawn from: who works outside Switchyard, the tasks under way, and the last few that ended. */
function sorted(latest: DaemonState) {
  const outside = (latest.live ?? []).filter((agent) => !agent.taskId && agent.state === "working");
  const active = latest.tasks.filter(isActive).sort((a, b) => b.createdAt - a.createdAt);
  const recent = latest.tasks.filter((t) => !isActive(t)).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0)).slice(0, active.length ? 3 : 5);
  return { outside, active, recent };
}

export function Popup() {
  const [latest, setLatest] = useState<DaemonState | null>(null);
  const [offline, setOffline] = useState(false);
  const promptBox = useRef<HTMLTextAreaElement>(null);

  useEffect(() => bridge.subscribe(
    (next) => { setLatest(next); setOffline(false); },
    // The daemon is not answering: say so rather than keep showing tasks that may have moved on.
    () => setOffline(true),
  ), []);
  useEffect(() => bridge.listen("popup-shown", () => promptBox.current?.focus()), []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") void bridge.invoke("hide_popup"); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const { outside, active, recent } = latest ? sorted(latest) : { outside: [], active: [], recent: [] };
  const waiting = active.filter((t) => t.status === "needs_approval").length;
  const summary = offline ? "Not connected" : !latest ? "" : waiting ? `${waiting} waiting for you` : active.length + outside.length ? `${active.length + outside.length} working` : "Idle";
  const nothing = Boolean(latest) && !active.length && !recent.length && !outside.length;

  // The two pickers keep what was chosen in them until the list they offer changes; then the
  // agent goes back to Automatic, and the project stays if it is still offered (the one used
  // last time is taken when nothing was chosen yet).
  const ids = ["auto", ...(latest?.agents ?? []).filter((a) => a.enabled && a.available).map((a) => a.id)];
  const idsKey = ids.join();
  const [agent, setAgent] = useState("auto");
  const [agentsSeen, setAgentsSeen] = useState<string | null>(null);
  if (latest && idsKey !== agentsSeen) {
    setAgentsSeen(idsKey);
    setAgent("auto");
  }
  const projects = latest ? knownProjects(latest) : [];
  const projectsKey = projects.map((p) => p.path).join("|");
  const [project, setProject] = useState("");
  const [projectsSeen, setProjectsSeen] = useState<string | null>(null);
  if (latest && projectsKey !== projectsSeen) {
    const chosen = project || lastQuickProject();
    setProjectsSeen(projectsKey);
    setProject(projects.some((p) => p.path === chosen) ? chosen : projects[0]?.path ?? "");
  }

  async function quickStart() {
    const box = promptBox.current!;
    const prompt = box.value.trim();
    if (!prompt) return box.focus();
    const cwd = project;
    // Without a known folder the full form is the right place: it has the folder picker.
    if (!cwd) return openMain("new");
    try { localStorage.setItem("quickProject", cwd); } catch { /* only means it is not remembered */ }
    const created = await attempt(() => bridge.post("/tasks", { prompt, cwd, manager: "you", agent }), "Task started");
    if (created) box.value = "";
  }

  return (
    <>
      <div className="pop">
        <div className="pop-head">
          <div className="brand grow"><span className="logo" />Switchyard</div>
          <span className="faint" id="summary">{summary}</span>
          <button className="quiet small" id="open-main" title="Open the full window" onClick={() => openMain()}>Open</button>
        </div>
        {latest ? <Limits usage={latest.usage} /> : <div className="pop-limits" id="limits" />}
        <div className="pop-list" id="tasks" style={nothing ? { display: "flex" } : undefined}>
          {offline ? <div className="pop-label">Switchyard is not answering. It restarts by itself; open the main window to check.</div> : (
            <>
              {active.length ? <><div className="pop-label">Running</div>{active.map((task) => <PopTask key={task.id} task={task} />)}</> : null}
              {outside.length ? <><div className="pop-label">Working outside Switchyard</div>{outside.slice(0, 6).map((item) => <OutsideRow key={item.id} agent={item} />)}</> : null}
              {recent.length ? <><div className="pop-label">Recent</div>{recent.map((task) => <PopTask key={task.id} task={task} />)}</> : null}
              {nothing ? <div className="empty"><p>Nothing has been delegated yet.</p></div> : null}
            </>
          )}
        </div>
        <div className="pop-quick">
          <textarea ref={promptBox} id="quick-prompt" rows={2} placeholder="Start a task" onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void quickStart();
            }
          }} />
          <div className="row">
            <select id="quick-agent" value={agent} onChange={(event) => setAgent(event.target.value)}>
              {latest ? ids.map((id) => <option key={id} value={id}>{id === "auto" ? "Automatic" : agentName(id)}</option>) : null}
            </select>
            <select id="quick-project" className="grow" aria-label="Project the task starts in" value={project} onChange={(event) => setProject(event.target.value)}>
              {!latest ? null : projects.length
                ? projects.map((p) => <option key={p.path} value={p.path} title={p.path}>{`in ${p.name}`}</option>)
                : <option value="">Choose a folder…</option>}
            </select>
            <button className="primary" id="quick-send" onClick={() => void quickStart()}>Start</button>
          </div>
        </div>
      </div>
      <OverlayHost />
    </>
  );
}
