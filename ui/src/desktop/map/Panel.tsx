// The panel beside the map: everything about the selected agent, what it waits on, its latest
// steps, and what can be done with it.
import { useEffect, useState, type ReactNode } from "react";
import { AgentMark, IconButton } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { agentName, baseName, formatAgo, formatClock, formatDuration, formatTokens, isActive } from "../../lib/format";
import { pressKey } from "../../lib/keys";
import { useStore } from "../../lib/store";
import type { LiveAgent, TaskDetail } from "../../lib/types";
import { openFile, openFolderInEditor, openTaskInEditor } from "../code/later";
import { SessionReportRows, sessionReports } from "../tasks/session-reports";
import { canStopOutside, mapPost, nodeActions, stoppableWait, waitActions, type MapAction } from "./actions";
import { SinceClock } from "./cards";
import { BUSY, MAP_STATE, SOURCE, mapState, shortFile, waitKind, type MapNode } from "./model";
import { drawn, mapView, selectOnMap } from "./view";

/** What can and cannot be done from here with an agent Switchyard did not start. */
function outsideHelp(agent: LiveAgent): string {
  const stoppable = canStopOutside(agent);
  if (agent.kind === "subagent") return stoppable ? "A sub-agent started by another agent. It cannot be stopped on its own: Stop its session ends the session that started it." : "A sub-agent started by another agent. Switchyard can show it but not stop or message it.";
  if (stoppable) return "Started outside Switchyard. It can be stopped from here, which ends its process; to talk to it, use the window it runs in.";
  return agent.provider === "codex" ? "Started outside Switchyard, inside the Codex app or an editor with other conversations, so it is stopped there." : "Started outside Switchyard, so it can be watched from here but not stopped or messaged.";
}

/** The panel's list of what an agent or task waits on, with the whole command and a way to stop each. */
function WaitsPanel({ node, now }: { node: MapNode; now: number }) {
  const list = node.task ? (isActive(node.task) ? node.task.waits ?? [] : []) : node.agent && node.state !== "done" ? node.agent.waits ?? [] : [];
  if (!list.length) return null;
  const stoppable = node.agent && canStopOutside(node.agent);
  return (
    <>
      <h3>Waiting on</h3>
      <div className="map-waits">
        {list.map((wait) => {
          const kind = waitKind(wait.kind);
          return (
            <div key={wait.id} className="map-wait-row">
              <div className="map-wait-head">
                <span className="map-glyph" title={kind.label}><Icon name={kind.icon} size={14} /></span>
                <span className="truncate grow" title={wait.label}>{wait.label}</span>
                {wait.background ? <span className="kind" title="The agent's turn goes on without waiting for it">background</span> : null}
                <SinceClock since={wait.since} now={now} />
                {stoppable && stoppableWait(wait) ? <button className="small danger" title="Ends this command only; the agent carries on" onClick={() => waitActions({ wait, owner: node })[0]?.run()}>Stop</button> : null}
              </div>
              {wait.detail && wait.detail !== wait.label ? <div className="map-wait-command mono selectable">{wait.detail}</div> : null}
            </div>
          );
        })}
      </div>
    </>
  );
}

const Fact = ({ label, children }: { label: string; children: ReactNode }) => (children ? <div className="map-fact"><span className="faint">{label}</span>{children}</div> : null);

/**
 * One agent's panel. It is made once per agent (the page keys it by the card's id), so what is
 * being typed into it, and how far it is scrolled, survive the map's refreshes.
 */
function PanelFrame({ node, now }: { node: MapNode; now: number }) {
  const task = node.task;
  const agent = node.agent;
  const taskId = task?.id;
  /** The newest steps of the selected task, read while it is selected. */
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [message, setMessage] = useState(() => (drawn.draft.key === node.id ? drawn.draft.text : ""));
  const write = (text: string) => { drawn.draft = { key: node.id, text }; setMessage(text); };

  useEffect(() => {
    if (!taskId) return;
    let gone = false;
    const read = async () => {
      try {
        const full = await bridge.get<TaskDetail>(`/tasks/${taskId}`);
        if (!gone && mapView.get().selected === `task:${taskId}`) setDetail(full);
      } catch {
        // the task list will say so if it is gone
      }
    };
    void read();
    const timer = setInterval(() => void read(), 2000);
    return () => { gone = true; clearInterval(timer); };
  }, [taskId]);

  const send = async () => {
    const text = message.trim();
    if (!text || !task) return;
    if (await mapPost(`/tasks/${task.id}/message`, { message: text }, "Sent")) write("");
  };

  const meta = mapState(node.state) ?? MAP_STATE.waiting;
  const full = task && detail?.id === task.id ? detail : null;
  const asked = task ? full?.prompt ?? task.prompt : agent?.prompt ?? node.step?.prompt ?? node.schedule?.prompt ?? (node.plan && !node.step ? node.plan.goal : null);
  const steps = (full?.log ?? []).filter((entry) => entry.type === "tool" || entry.type === "info" || entry.type === "error").slice(-8);
  const reports = useStore(sessionReports, (s) => s.list);
  const own = agent?.kind === "session" ? reports.filter((brief) => brief.liveId === agent.id).slice(0, 4) : [];
  const pending = task?.pendingPermission;
  const folder = agent?.cwd ?? task?.worktree?.path ?? task?.cwd;
  const branch = agent?.branch ?? task?.worktree?.branch;
  const source = SOURCE[node.source];
  const actions = nodeActions(node).filter((action): action is MapAction => action !== "-").slice(0, 5);
  /** One of the files it edited, shown in the editor: with its task when there is one, else in its folder. */
  const showFile = (file: string) => {
    if (task) void openTaskInEditor(task, file);
    else if (folder) void openFolderInEditor(folder).then(() => openFile(/^([a-zA-Z]:[\\/]|[\\/])/.test(file) ? file : `${folder}\\${file}`, { preview: true }));
  };
  return (
    <>
      <div className="map-panel-head">
        <span id="map-panel-mark">{node.provider ? <AgentMark id={node.provider} size={18} /> : <Icon name={node.schedule ? "calendar" : "tasks"} />}</span>
        <h2 className="grow truncate" id="map-panel-title">{node.title}</h2>
        <IconButton icon="x" label="Close (Esc)" onClick={() => selectOnMap(null)} />
      </div>
      <div className="map-panel-body" id="map-panel-body">
        {pending && task ? <div className="approval" role="alert"><div><div className="what">{`${agentName(task.agent)} is asking for permission`}</div><div className="selectable">{pending.title}</div></div></div> : null}
        {node.clash ? <div className="stale-note"><Icon name="alert" size={14} /><span className="grow">{`${node.clash}. One may overwrite the other's work.`}</span></div> : null}
        <div className="table-box map-facts">
          <Fact label="State"><span className={`status ${meta.tone}`}>{agent?.note ? `${meta.label}: ${agent.note}` : meta.label}</span></Fact>
          <Fact label="Doing">{node.detail && BUSY.has(node.state) ? <span className="mono">{node.detail}</span> : null}</Fact>
          <Fact label="Project"><span>{node.projectName ?? baseName(node.project ?? "")}</span></Fact>
          <Fact label="Started in">{!node.ghost && source ? <span>{`${source}${node.isolated ? ", in its own copy" : ""}`}</span> : null}</Fact>
          <Fact label="Working for">{node.startedAt && (BUSY.has(node.state) || node.state === "stalled") ? <span className="num">{formatDuration(now - node.startedAt)}</span> : null}</Fact>
          <Fact label="Last activity">{!node.ghost && node.lastAt ? <span className="num">{formatAgo(node.lastAt, now)}</span> : null}</Fact>
          <Fact label="Runs">{node.schedule ? <span className="num">{new Date(node.schedule.nextRunAt).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}</span> : null}</Fact>
          <Fact label="Tokens">{node.tokens ? <span className="num">{formatTokens(node.tokens)}</span> : null}</Fact>
          {/* Only an agent started elsewhere says which model it runs on; a task's is in its own page. */}
          <Fact label="Model">{agent?.model ? <span className="mono">{agent.model}</span> : null}</Fact>
          <Fact label="Branch">{(agent?.branch && agent.branch !== "HEAD") || task?.worktree?.branch ? <span className="mono">{branch}</span> : null}</Fact>
          <Fact label="Folder">{(agent?.cwd || task?.cwd) && folder ? <span className="link mono" role="button" tabIndex={0} title="Open in Explorer" onClick={() => void bridge.invoke("open_folder", { path: folder }).catch(() => {})} onKeyDown={pressKey(() => void bridge.invoke("open_folder", { path: folder }).catch(() => {}))}>{folder}</span> : null}</Fact>
        </div>
        <WaitsPanel node={node} now={now} />
        {asked ? <><h3>{node.plan && !node.step ? "Goal" : "Asked"}</h3><div className="map-asked selectable">{asked}</div></> : null}
        {node.claims ? (
          <>
            <h3>Claimed</h3>
            <div className="map-claims">
              {node.claims.map((claim) => (
                <div key={claim.id}><span className="mono truncate" title={claim.pattern}>{claim.shown}</span><span className="faint truncate grow">{claim.reason ?? ""}</span>
                  <button className="small quiet" title="Clear this claim if it is no longer true" onClick={() => void attempt(() => bridge.post("/coord/clear", { id: claim.id }), "Claim cleared")}>Clear</button></div>
              ))}
            </div>
          </>
        ) : null}
        {node.files.length ? <><h3>Files it edited</h3><div className="map-files">{node.files.slice(-12).map((file, index) => <div key={index} className="mono truncate link" role="button" tabIndex={0} title={`Open ${file} in the editor`} onClick={() => showFile(file)} onKeyDown={pressKey(() => showFile(file))}>{shortFile(file)}</div>)}</div></> : null}
        {steps.length ? <><h3>Latest steps</h3><div className="map-steps">{steps.map((entry, index) => <div key={index} className={`map-step ${entry.type}`}><span className="faint num">{formatClock(entry.t)}</span><span className="truncate" title={entry.text}>{entry.text}</span></div>)}</div></> : null}
        {own.length ? <><h3>Reports</h3><SessionReportRows list={own} /></> : null}
        {full?.output && task && !isActive(task) ? <><h3>Answer</h3><div className="map-asked selectable">{full.output.length > 1200 ? `${full.output.slice(0, 1200)}…` : full.output}</div></> : null}
        {agent ? <p className="help">{outsideHelp(agent)}</p> : null}
      </div>
      {/* A finished task with a session can be given a follow-up from here. */}
      {task ? (
        <div className="map-panel-say" id="map-panel-say" hidden={!(!isActive(task) && task.sessionId && (!task.worktree || task.worktree.state === "active"))}>
          <textarea className="map-message" rows={2} placeholder="Follow up: say what to do next" aria-label="Follow up" value={message}
            onChange={(event) => write(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void send(); } }} />
          <button className="small" onClick={() => void send()}>Send</button>
        </div>
      ) : null}
      <div className="map-panel-foot" id="map-panel-foot">
        {actions.map((action, index) => (
          <button key={index} className={`small ${action.primary ? "primary" : action.danger ? "danger" : ""}`} title={action.hint ?? ""} disabled={action.disabled} onClick={action.run}>
            <Icon name={action.icon ?? ""} size={14} />{action.label}
          </button>
        ))}
      </div>
    </>
  );
}

/** The panel, shown while an agent is selected and on the map. */
export function MapPanel({ node, now }: { node: MapNode | null; now: number }) {
  return (
    <aside className="map-panel" id="map-panel" aria-label="The selected agent" hidden={!node}>
      {node ? <PanelFrame key={node.id} node={node} now={now} /> : null}
    </aside>
  );
}
