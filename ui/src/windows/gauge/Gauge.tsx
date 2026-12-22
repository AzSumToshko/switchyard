// The usage gauge: a strip that stays on top of everything and shows, for each agent, how much
// of its session and weekly limit is used, and how many agents are working. Drag it anywhere;
// the arrow opens Switchyard. A click on the working count unfolds what each agent is doing.
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { AgentMark } from "../../components/basics";
import { Icon } from "../../components/icons";
import { bridge } from "../../lib/bridge";
import { activityLabel, agentName, formatSpan, level, percent, usageLive } from "../../lib/format";
import type { DaemonState, LimitWindow, UsageSnapshot } from "../../lib/types";

/** Everything in the strip except the buttons lets the window be dragged. */
const DRAG = { "data-tauri-drag-region": "" };

/** The two windows worth showing at this size: the short one (session) and the long one (weekly). */
function twoWindows(snapshot: UsageSnapshot): LimitWindow[] {
  const windows = snapshot.windows;
  const session = windows.find((w) => w.id === "session") ?? windows[0];
  const weekly = windows.find((w) => w !== session && /week/i.test(`${w.id} ${w.label}`)) ?? windows.find((w) => w !== session);
  return [session, weekly].filter((w): w is LimitWindow => Boolean(w));
}

function Bar({ window }: { window: LimitWindow }) {
  const used = Math.min(1, Math.max(0, window.used));
  return (
    <div className="gauge-row" {...DRAG}>
      <div className={`gauge-bar ${level(used)}`} {...DRAG}><i style={{ width: `${used * 100}%` }} /></div>
      <span className="num" {...DRAG}>{`${percent(used)}%`}</span>
    </div>
  );
}

interface Worker { id: string; provider: string; title: string; detail: string; asking: boolean; project: string }

const baseName = (path: string | undefined | null): string => String(path ?? "").split(/[\\/]/).filter(Boolean).pop() ?? "";

/** Everyone working right now: Switchyard's tasks and agents started elsewhere. */
function workers(state: DaemonState): Worker[] {
  const tasks = (state.tasks ?? []).filter((t) => t.status === "running" || t.status === "needs_approval")
    .map((t) => ({ id: `task:${t.id}`, provider: t.agent, title: t.title, detail: t.status === "needs_approval" ? "Needs your approval" : activityLabel(t), asking: t.status === "needs_approval", project: baseName(t.projectRoot ?? t.worktree?.repo ?? t.cwd) }));
  const outside = (state.live ?? []).filter((a) => !a.taskId && a.state === "working")
    .map((a) => ({ id: a.id, provider: a.provider, title: a.title, detail: a.activity ?? "Working", asking: false, project: baseName(a.project || a.cwd) }));
  return [...tasks, ...outside];
}

/** The soonest moment one of the shown limits would run out at the current pace. */
const runsOut = (snapshot: UsageSnapshot): number => Math.min(...twoWindows(snapshot).map((w) => w.exhaustsAt ?? Infinity));

function Agent({ snapshot }: { snapshot: UsageSnapshot }) {
  const shown = twoWindows(snapshot);
  const out = runsOut(snapshot);
  const lines = shown.map((w) => `${w.label}: ${percent(w.used)}% used${w.resetsAt ? `, resets in ${formatSpan(w.resetsAt - Date.now())}` : ""}${w.exhaustsAt ? `, at this pace used up in ${formatSpan(w.exhaustsAt - Date.now())}` : ""}`);
  return (
    <div className={`gauge-agent${usageLive(snapshot) ? "" : " is-stale"}`} {...DRAG}
      title={`${agentName(snapshot.provider)}${snapshot.status === "estimated" ? " (estimated since the last reading)" : usageLive(snapshot) ? "" : " (last known reading)"}\n${lines.join("\n")}`}>
      <AgentMark id={snapshot.provider} size={14} />
      <div className="gauge-bars" {...DRAG}>{shown.map((window, index) => <Bar key={index} window={window} />)}</div>
      {Number.isFinite(out) ? <span className="gauge-out num" {...DRAG}>{`${formatSpan(out - Date.now())} left`}</span> : null}
    </div>
  );
}

export function Gauge() {
  const [latest, setLatest] = useState<DaemonState | null>(null);
  const [offline, setOffline] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const shell = useRef<HTMLDivElement>(null);
  /** Which way the panel unfolds, as worked out the last time the strip was drawn from a reading. */
  const up = useRef(false);

  useEffect(() => bridge.subscribe(
    (next) => {
      setLatest(next);
      setOffline(false);
      if (!workers(next).length) setExpanded(false);
    },
    // When the daemon stops answering, the strip says so instead of freezing on the last reading.
    () => { setOffline(true); setExpanded(false); },
  ), []);

  const providers = latest && !offline ? (latest.usage ?? []).filter((u) => u.windows.length) : [];
  const working = latest && !offline ? workers(latest) : [];
  const asking = working.filter((w) => w.asking).length;
  const open = expanded && working.length > 0;
  // Parked in the lower half of the screen, the panel unfolds above the strip; otherwise below it.
  if (latest && !offline) up.current = window.screenY + window.outerHeight / 2 > screen.availHeight / 2;

  // What the strip shows, as one string: the window is fitted again whenever it changes, and once
  // a minute (the "left" forecast is written to the minute), not on every reading.
  const drawn = offline ? "offline" : !latest ? null
    : JSON.stringify([providers.map((u) => [u.provider, u.status, twoWindows(u).map((w) => [w.label, percent(w.used), w.exhaustsAt ? Math.round(w.exhaustsAt / 60000) : 0])]), working.map((w) => [w.id, w.title, w.detail]), open, Math.floor(Date.now() / 60000)]);
  // The window is made exactly as large as what it shows, so no invisible area around it catches clicks.
  useLayoutEffect(() => {
    if (drawn === null) return;
    const box = shell.current!.getBoundingClientRect();
    void bridge.invoke("gauge_resize", { width: Math.ceil(box.width), height: Math.ceil(box.height) });
  }, [drawn]);

  const openButton = (view: string | null) => (
    <button className="gauge-open" title="Open Switchyard" aria-label="Open Switchyard" onClick={() => void bridge.invoke("open_main", { view })}><Icon name="open" size={14} /></button>
  );
  // A double click on the strip opens Switchyard too.
  const onDoubleClick = (event: MouseEvent) => { if (!(event.target as Element).closest("button")) void bridge.invoke("open_main", { view: null }); };

  return (
    <div className={`gauge-shell${up.current ? " up" : ""}`} id="gauge-shell" ref={shell}>
      <div className="gauge" id="gauge" {...DRAG} onDoubleClick={onDoubleClick}>
        {offline ? (
          <>
            <span className="gauge-empty" {...DRAG} title="The Switchyard service is not answering. It restarts by itself; open Switchyard to check.">Not connected</span>
            {openButton(null)}
          </>
        ) : latest ? (
          <>
            {providers.length ? providers.map((snapshot) => <Agent key={snapshot.provider} snapshot={snapshot} />) : <span className="gauge-empty" {...DRAG}>No usage yet</span>}
            {working.length ? (
              <button className={`gauge-work ${asking ? "asking" : ""}`} title={`${asking ? `${asking} waiting for your approval. ` : ""}${working.length} ${working.length === 1 ? "agent is" : "agents are"} working. Click to see them.`} aria-expanded={open}
                onClick={() => setExpanded(!open)}>
                {/* A still dot, not a spinner: this window is always on screen, and anything that moves in it
                    makes the whole strip redraw sixty times a second. */}
                <i className="gauge-dot" /><span className="num">{working.length}</span>
              </button>
            ) : null}
            {openButton(asking ? "tasks" : null)}
          </>
        ) : null}
      </div>
      <div className="gauge-panel" id="gauge-panel" hidden={!open}>
        {open ? (
          <>
            {working.slice(0, 8).map((worker) => (
              <button key={worker.id} className="gauge-line" title={`${worker.title}\n${worker.detail}`} onClick={() => void bridge.invoke("open_main", { view: worker.id.startsWith("task:") ? worker.id : "map" })}>
                <AgentMark id={worker.provider} size={14} />
                <span className="gauge-line-text"><b className="truncate">{worker.title}</b><span className={`truncate ${worker.asking ? "asking" : ""}`}>{`${worker.project} · ${worker.detail}`}</span></span>
              </button>
            ))}
            {working.length > 8 ? <div className="gauge-more">{`and ${working.length - 8} more`}</div> : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
