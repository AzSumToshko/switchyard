// Tray popup: limits at a glance, what is running, and the few actions worth having one click away.
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { AgentMark, ElapsedLabel, Meter, StatusIcon } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, openMenu, OverlayHost } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { agentName, baseName, ESTIMATE_NOTE, formatAgo, formatSpan, isActive, pace, percent, taskModel, usageLive } from "../../lib/format";
import { pressKey } from "../../lib/keys";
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

type Pending = NonNullable<TaskRow["pendingPermission"]>;
type Answer = Pending["options"][number];

/**
 * The order the answers are offered in: the ones that hold for this once before the ones that
 * last, so "Always allow" is never the nearest button, and an answer of a kind this version does
 * not know comes last.
 */
const ANSWER_ORDER = ["allow_once", "reject_once", "reject_always", "allow_always"];
const answerRank = (kind: string): number => { const at = ANSWER_ORDER.indexOf(kind); return at < 0 ? ANSWER_ORDER.length : at; };
/** How many answers get a button of their own; the rest are under More. */
const ANSWERS_SHOWN = 3;
/** The same looks as in the main window: the one-time yes stands out, a no is red. */
const answerLook = (kind: string): string => (kind === "allow_once" ? "primary" : kind.startsWith("allow") ? "" : "danger");

/** Sends the answer that was pressed, by its own id: nothing is picked by its place in the list. */
const answer = (task: TaskRow, pending: Pending, option: Answer) =>
  void attempt(() => bridge.post(`/tasks/${task.id}/permission`, { optionId: option.optionId, askId: pending.id }));

/** For a button inside a row: the press is the button's alone, the row does not open. */
const stopClick = <E extends HTMLElement>(run: (event: MouseEvent<E>) => void) => (event: MouseEvent<E>) => {
  event.stopPropagation();
  run(event);
};

/**
 * What an agent asks permission for, with every answer it offered in its own words ("Allow once",
 * "Always allow", "Deny"), as the main window shows them.
 */
function Answers({ task, pending }: { task: TaskRow; pending: Pending }) {
  const options = [...pending.options].sort((a, b) => answerRank(a.kind) - answerRank(b.kind));
  const shown = options.length > ANSWERS_SHOWN ? options.slice(0, ANSWERS_SHOWN - 1) : options;
  const rest = options.slice(shown.length);
  return (
    <div className="pop-answers">
      {shown.map((option) => <button key={option.optionId} className={`small ${answerLook(option.kind)}`} onClick={stopClick(() => answer(task, pending, option))}>{option.name}</button>)}
      {rest.length ? (
        <button className="small" aria-haspopup="menu" title="The other answers it offered" onClick={stopClick<HTMLButtonElement>((event) => openMenu(event.currentTarget, rest.map((option) => ({ label: option.name, danger: !option.kind.startsWith("allow"), run: () => answer(task, pending, option) })), { start: true }))}>
          More<Icon name="chevronDown" size={12} />
        </button>
      ) : null}
      {/* It offered no answers of its own: the main window shows the request in full. */}
      {options.length ? null : <button className="small" onClick={stopClick(() => openMain(`task:${task.id}`))}>See the request</button>}
    </div>
  );
}

function PopTask({ task }: { task: TaskRow }) {
  // "5m ago" goes stale without a redraw when the minute turns.
  useNow(60_000);
  const pending = task.pendingPermission;
  const open = () => openMain(`task:${task.id}`);
  return (
    <div className={`pop-task ${pending ? "asking" : ""}`} role="button" tabIndex={0} onClick={open} onKeyDown={pressKey(open)}>
      <StatusIcon status={task.status} />
      <div className="lines">
        <div className="title truncate">{task.title}</div>
        <div className="sub">
          {pending
            ? <span className="truncate" title={pending.title}>{`${agentName(task.agent)} asks to: ${pending.title}`}</span>
            : <><AgentMark id={task.agent} size={13} /><span className="truncate">{[agentName(task.agent), taskModel(task)].filter(Boolean).join(" · ")}</span></>}
        </div>
        {/* What exactly it wants to do: the command, the file, the address. */}
        {pending?.detail && pending.detail !== pending.title ? <div className="pop-detail mono truncate" title={pending.detail}>{pending.detail}</div> : null}
        {pending ? <Answers task={task} pending={pending} /> : null}
      </div>
      {pending ? null
        : isActive(task)
          ? <><span className="when"><ElapsedLabel task={task} /></span><button className="quiet icon-button" title="Stop this task" aria-label="Stop this task" onClick={stopClick(() => void attempt(() => bridge.post(`/tasks/${task.id}/cancel`), "Stopping the task"))}><Icon name="stop" size={14} /></button></>
          : <span className="when">{formatAgo(task.endedAt ?? task.createdAt)}</span>}
    </div>
  );
}

/** An agent Switchyard did not start: shown so it is not forgotten, opened on the map. */
function OutsideRow({ agent }: { agent: LiveAgent }) {
  return (
    <div className="pop-task" role="button" tabIndex={0} onClick={() => openMain("map")} onKeyDown={pressKey(() => openMain("map"))} title={`${agent.title}\n${agent.activity ?? ""}`}>
      <span className="status"><span className="spinner" /></span>
      <div className="lines">
        <div className="title truncate">{agent.title}</div>
        <div className="sub"><AgentMark id={agent.provider} size={13} /><span className="truncate">{`${baseName(agent.project || agent.cwd)} · ${agent.activity ?? "Working"}`}</span></div>
      </div>
      <span className="when">{agent.kind === "subagent" ? "Sub-agent" : agent.source === "terminal" ? "Terminal" : "Zed"}</span>
    </div>
  );
}

/**
 * What the lists are drawn from: the tasks that wait for an answer, who works outside Switchyard,
 * the other tasks under way, and the last few that ended. The ones that wait come first: the
 * window is small, and they are what it was opened for.
 */
function sorted(latest: DaemonState) {
  const outside = (latest.live ?? []).filter((agent) => !agent.taskId && agent.state === "working");
  const active = latest.tasks.filter(isActive).sort((a, b) => b.createdAt - a.createdAt);
  const asking = active.filter((task) => task.pendingPermission);
  const running = active.filter((task) => !task.pendingPermission);
  const recent = latest.tasks.filter((t) => !isActive(t)).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0)).slice(0, active.length ? 3 : 5);
  return { outside, active, asking, running, recent };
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

  const { outside, active, asking, running, recent } = latest ? sorted(latest) : { outside: [], active: [], asking: [], running: [], recent: [] };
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

  // Enter pressed twice, or a click while the first start is still on its way, must not start two agents.
  const starting = useRef(false);
  async function quickStart() {
    if (starting.current) return;
    const box = promptBox.current!;
    const prompt = box.value.trim();
    if (!prompt) return box.focus();
    const cwd = project;
    // Without a known folder the full form is the right place: it has the folder picker.
    if (!cwd) return openMain("new");
    try { localStorage.setItem("quickProject", cwd); } catch { /* only means it is not remembered */ }
    starting.current = true;
    try {
      const created = await attempt(() => bridge.post("/tasks", { prompt, cwd, manager: "you", agent }), "Task started");
      if (created) box.value = "";
    } finally {
      starting.current = false;
    }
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
              {asking.length ? <><div className="pop-label">Waiting for you</div>{asking.map((task) => <PopTask key={task.id} task={task} />)}</> : null}
              {running.length ? <><div className="pop-label">Running</div>{running.map((task) => <PopTask key={task.id} task={task} />)}</> : null}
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
