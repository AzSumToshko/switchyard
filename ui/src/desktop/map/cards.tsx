// The cards of the map: a project's folder, an agent, and a command an agent waits on.
// Each keeps its element from one redraw to the next (React keys them by the card's id), so a
// card slides to a new place instead of jumping, and one under the pointer or with a pressed
// button is not replaced by the refresh that comes every second.
import { useCallback, useRef, useState, type KeyboardEvent, type MouseEvent, type RefObject } from "react";
import { AgentMark } from "../../components/basics";
import { Icon } from "../../components/icons";
import { openMenu } from "../../components/overlay";
import { agentName, formatAgo, formatDuration, formatTokens } from "../../lib/format";
import { useNow } from "../../lib/store";
import { navigate } from "../navigate";
import { nodeActions, projectActions, waitActions, type MapAction, type MapActionEntry } from "./actions";
import { BUSY, CARD_H, CARD_W, HUB_H, HUB_W, MAP_QUIET_MS, MAP_STATE, MAP_WAIT_LONG_MS, SOURCE, WAIT_H, WAIT_W, mapState, shortFile, shortSpan, waitKind, type MapNode, type ShownProject } from "./model";
import { drawn, selectOnMap } from "./view";

/**
 * What every card needs: its element kept where the page can find it by the card's key (to
 * scroll to it, to focus it), and whether it has just appeared, in which case it fades in. A
 * card that was on the map when the page was last open does not fade in again.
 */
function useCard(key: string): { ref: (el: HTMLDivElement | null) => void; el: RefObject<HTMLDivElement | null>; enter: string } {
  const el = useRef<HTMLDivElement | null>(null);
  const [fresh] = useState(() => !drawn.known.has(key));
  const ref = useCallback((node: HTMLDivElement | null) => {
    el.current = node;
    if (node) { drawn.els.set(key, node); drawn.known.add(key); }
    else drawn.els.delete(key);
  }, [key]);
  return { ref, el, enter: fresh ? "enter" : "" };
}

/** A duration that counts up once a second without the map being drawn again; it turns to a warning when it has run long. */
export function SinceClock({ since, now }: { since: number; now: number }) {
  // The shared clock may be a moment behind when nothing else was ticking; never show less than the page just drew with.
  const at = Math.max(useNow(), now);
  return <span className={`map-time num ${at - since > MAP_WAIT_LONG_MS ? "warn" : ""}`} data-since={String(since)}>{formatDuration(at - since)}</span>;
}

/** A press on a button of a card is that button's alone: the card under it is neither selected nor opened. */
const own = { onDoubleClick: (event: MouseEvent) => event.stopPropagation() };
const alone = <E extends HTMLElement>(run: (event: MouseEvent<E>) => void) => (event: MouseEvent<E>) => { event.stopPropagation(); run(event); };

/**
 * A card answers the keyboard as it answers the mouse: Enter and Space do what a click does, and
 * Enter on a card that is already selected does what a double click does. Keys pressed on one of
 * the card's own buttons are that button's.
 */
const cardKeys = (click: (event: KeyboardEvent<HTMLElement>) => void, again?: (() => void) | null) => (event: KeyboardEvent<HTMLElement>) => {
  if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
  event.preventDefault();
  if (event.key === "Enter" && again) again();
  else click(event);
};

/**
 * A card's buttons. More is always there and opens everything that can be done with the card, the
 * same list a right click opens; the few most useful actions come out beside it when the pointer
 * or the keyboard is on the card, and Tab goes through them.
 */
export function QuickBar({ actions }: { actions: MapActionEntry[] }) {
  const quick = actions.filter((action): action is MapAction => action !== "-" && Boolean(action.quick) && !action.disabled).slice(0, 3);
  return (
    <>
      {quick.length ? (
        <div className="map-quick">
          {quick.map((action, index) => (
            <button key={index} className={`icon-button ${action.primary ? "primary" : action.danger ? "danger" : ""}`} title={action.hint ? `${action.label}\n${action.hint}` : action.label} aria-label={action.label} onClick={alone(action.run)} {...own}>
              <Icon name={action.icon ?? ""} size={14} />
            </button>
          ))}
        </div>
      ) : null}
      <button className="icon-button quiet map-more-button" title="More actions" aria-label="More actions" aria-haspopup="menu" onClick={alone<HTMLButtonElement>((event) => openMenu(event.currentTarget, actions))} {...own}><Icon name="more" size={14} /></button>
    </>
  );
}

/** A project: the folder its agents hang from. Clicking it opens what can be done there. */
export function HubCard({ project, x, y, collapsed }: { project: ShownProject; x: number; y: number; collapsed: boolean }) {
  const key = `hub:${project.key}`;
  const card = useCard(key);
  const actions = projectActions(project);
  const agents = project.all.filter((node) => !node.wait);
  const working = agents.filter((node) => BUSY.has(node.state)).length;
  const waiting = project.all.filter((node) => node.needs).length;
  const today = project.today;
  const todayText = today ? [today.tasks.length ? `${today.tasks.length} ${today.tasks.length === 1 ? "task" : "tasks"}` : "", today.commits.length ? `${today.commits.length} ${today.commits.length === 1 ? "commit" : "commits"}` : "", today.tokens ? formatTokens(today.tokens) : ""].filter(Boolean).join(" · ") : "";
  const menu = (event: MouseEvent<HTMLElement>) => openMenu(event.currentTarget, projectActions(project));
  return (
    <div ref={card.ref} role="button" tabIndex={0} data-key={key} data-kind="hub"
      className={`map-hub ${waiting ? "needs" : ""} ${collapsed ? "collapsed" : ""} ${card.enter}`}
      style={{ left: `${x - HUB_W / 2}px`, top: `${y - HUB_H / 2}px`, width: `${HUB_W}px`, height: `${HUB_H}px` }}
      title={`${project.path}\nClick for what can be done here`}
      onClick={menu} onKeyDown={cardKeys((event) => openMenu(event.currentTarget, projectActions(project)))} onContextMenu={(event) => { event.preventDefault(); menu(event); }}>
      <Icon name={collapsed ? "chevronRight" : "folder"} />
      <div className="truncate">
        <b className="truncate">{project.name}</b>
        <span className="truncate">{[working ? `${working} working` : `${agents.length} ${agents.length === 1 ? "agent" : "agents"}`, waiting ? `${waiting} ${waiting === 1 ? "needs" : "need"} you` : "", collapsed ? "hidden" : ""].filter(Boolean).join(" · ")}</span>
        {todayText ? <span className="truncate map-today" title="Today in this project: tasks that ended, commits, tokens used">{`Today ${todayText}`}</span> : null}
      </div>
      <QuickBar actions={actions} />
    </div>
  );
}

/** A command or check an agent waits on: a small card under it, with how long it has been running. */
export function WaitCard({ node, x, y, now, selected }: { node: MapNode & { wait: NonNullable<MapNode["wait"]>; owner: MapNode }; x: number; y: number; now: number; selected: string | null }) {
  const card = useCard(node.id);
  const { wait, owner } = node;
  const kind = waitKind(wait.kind);
  const long = now - wait.since > MAP_WAIT_LONG_MS;
  const actions = waitActions(node);
  const task = owner.task;
  return (
    <div ref={card.ref} role="button" tabIndex={0} data-key={node.id} data-kind="wait"
      className={`map-node map-wait-card ${wait.background ? "background" : ""} ${long ? "long" : ""} ${owner.id === selected ? "owner" : ""} ${card.enter}`}
      style={{ left: `${x - WAIT_W / 2}px`, top: `${y - WAIT_H / 2}px`, width: `${WAIT_W}px`, height: `${WAIT_H}px` }}
      title={[`${kind.label}${wait.background ? ", running in the background" : ""}: ${wait.label}`, wait.detail && wait.detail !== wait.label ? wait.detail : "",
        `Running for ${formatDuration(now - wait.since)}`, long ? "It has been running a long time and may be stuck." : ""].filter(Boolean).join("\n")}
      // A command an agent waits on is shown with its agent: clicking it selects the agent, whose panel lists it in full.
      onClick={() => selectOnMap(owner.id)}
      onDoubleClick={() => { if (task) navigate(`task:${task.id}`); }}
      onKeyDown={cardKeys(() => selectOnMap(owner.id), task && owner.id === selected ? () => navigate(`task:${task.id}`) : null)}
      onContextMenu={(event) => { event.preventDefault(); openMenu(event.currentTarget, waitActions(node)); }}>
      <span className="map-glyph"><Icon name={kind.icon} size={14} /></span>
      <span className="map-wait-label truncate">{wait.label}</span>
      <SinceClock since={wait.since} now={now} />
      <QuickBar actions={actions} />
    </div>
  );
}

/** An agent: a task, a session started elsewhere, a sub-agent, a plan, a step or a schedule yet to start, a conversation that is over. */
export function NodeCard({ node, x, y, now, selected, soon }: { node: MapNode; x: number; y: number; now: number; selected: string | null; soon: number | null }) {
  const card = useCard(node.id);
  const meta = mapState(node.state) ?? MAP_STATE.waiting;
  const actions = nodeActions(node);
  const task = node.task;
  // An agent that is silent because a command it started is still running is not quiet: the command is shown under it.
  const blocked = (task?.waits ?? node.agent?.waits ?? []).some((wait) => !wait.background);
  const quiet = (node.state === "working" || node.state === "asking") && Boolean(node.lastAt) && now - node.lastAt > MAP_QUIET_MS && !node.plan && !blocked;
  const time = node.ghost ? "" : quiet ? `quiet ${shortSpan(now - node.lastAt)}` : BUSY.has(node.state) || node.state === "stalled" ? (node.startedAt ? shortSpan(now - node.startedAt) : "") : node.lastAt ? formatAgo(node.lastAt, now) : "";
  const files = node.files.length;
  return (
    <div ref={card.ref} role="button" tabIndex={0} data-key={node.id} data-kind="node"
      className={`map-node ${node.state} ${node.agent || node.ended ? "outside" : ""} ${node.clash ? "clash" : ""} ${node.needs ? "needs" : ""} ${node.ghost ? "ghost" : ""} ${node.past ? "past" : ""} ${node.id === selected ? "selected" : ""} ${card.enter}`}
      style={{ left: `${x - CARD_W / 2}px`, top: `${y - CARD_H / 2}px`, width: `${CARD_W}px`, height: `${CARD_H}px` }}
      title={[node.title, `${meta.label}${node.detail ? `: ${node.detail}` : ""}`, SOURCE[node.source] && !node.ghost ? `Started in ${SOURCE[node.source]}${node.isolated ? ", working in its own copy of the project" : ""}` : "",
        node.tokens ? `${formatTokens(node.tokens)} tokens used` : "", files ? `Edited: ${node.files.slice(-6).map(shortFile).join(", ")}` : "",
        node.claims ? `Claimed: ${node.claims.map((claim) => claim.shown).join(", ")}` : "", node.clash ?? "", soon && node.provider ? `${agentName(node.provider)}'s limit runs out in about ${shortSpan(soon)} at this pace` : "",
        node.watched ? "You will be told when it stops" : ""].filter(Boolean).join("\n")}
      onClick={() => selectOnMap(node.id)}
      onDoubleClick={() => { if (task) navigate(`task:${task.id}`); }}
      onKeyDown={cardKeys(() => selectOnMap(node.id), task && node.id === selected ? () => navigate(`task:${task.id}`) : null)}
      onContextMenu={(event) => { event.preventDefault(); openMenu(event.currentTarget, nodeActions(node)); }}>
      {node.provider ? <AgentMark id={node.provider} size={18} /> : <span className="map-glyph"><Icon name={node.schedule ? "calendar" : "tasks"} size={16} /></span>}
      <div className="map-text">
        <div className="map-top"><span className="map-title">{node.title}</span>{time ? <span className={`map-time num ${quiet ? "warn" : ""}`}>{time}</span> : null}</div>
        <div className="map-sub truncate">
          <span className={`status ${meta.tone}`}>{node.state === "working" ? <span className="spinner" /> : <i className={`map-dot ${node.state}`} />}</span>
          <span className="truncate map-doing">{node.clash ? "Same file as another" : node.detail ?? meta.label}</span>
          {node.tag && !(node.needs && node.tag === task?.kind) ? <span className="kind">{node.tag}</span> : null}
          {node.isolated && !task?.planId ? <span className="kind" title="Works in its own copy of the project, so it cannot overwrite anyone">copy</span> : null}
          {files ? <span className="map-chip">{`${files} ${files === 1 ? "file" : "files"}`}</span> : null}
          {node.claims?.[0] ? <span className="map-chip claim">{`claimed ${node.claims[0].shown.split("/").filter(Boolean).pop()}${node.claims.length > 1 ? ` +${node.claims.length - 1}` : ""}`}</span> : null}
          {soon ? <span className="map-chip warn"><Icon name="alert" size={12} /></span> : null}
          {node.watched ? <span className="map-chip"><Icon name="bell" size={12} /></span> : null}
        </div>
      </div>
      <QuickBar actions={actions} />
    </div>
  );
}
