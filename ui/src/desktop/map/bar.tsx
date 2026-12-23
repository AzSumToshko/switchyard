// Above the map: the usage of each agent, the filters, and the strip of what waits for the user.
import { AgentMark, IconButton, Meter } from "../../components/basics";
import { Icon } from "../../components/icons";
import { agentName, percent } from "../../lib/format";
import type { UsageSnapshot } from "../../lib/types";
import { setView } from "../navigate";
import { nodeActions, type MapAction } from "./actions";
import { limitSoon, mapState, shortSpan, type MapModel, type MapNode } from "./model";
import { mapView, saveMapChoices, selectOnMap } from "./view";

/** Each agent's tightest limit, small, in the page's header. A click opens the Usage page. */
export function MapUsage({ usage, now }: { usage: UsageSnapshot[]; now: number }) {
  return (
    <div className="map-usage" id="map-usage">
      {(usage ?? []).filter((u) => (u.status === "ok" || u.status === "estimated" || u.status === "stale") && u.windows.length).map((u) => {
        const worst = [...u.windows].sort((a, b) => b.used - a.used)[0];
        if (!worst) return null;
        const soon = limitSoon(usage, u.provider, now);
        return (
          <div key={u.provider} className={`map-limit ${u.status === "stale" ? "is-stale" : ""} ${soon ? "warn" : ""}`} role="button" tabIndex={0} onClick={() => setView("usage")}
            title={`${agentName(u.provider)}, ${worst.label.toLowerCase()}: ${percent(worst.used)}% used${soon ? `. At this pace it runs out in about ${shortSpan(soon)}` : ""}${u.status === "stale" ? " (last known reading)" : ""}`}>
            <AgentMark id={u.provider} size={14} /><Meter used={worst.used} className="thin" /><span className="num">{soon ? `${shortSpan(soon)} left` : `${percent(worst.used)}%`}</span>
          </div>
        );
      })}
    </div>
  );
}

function Tab({ value, current, label, count = 0, set }: { value: string; current: string; label: string; count?: number; set: (value: string) => void }) {
  return <button className={current === value ? "on" : ""} aria-pressed={current === value} onClick={() => set(value)}>{label}{count ? <span className="count">{count}</span> : null}</button>;
}

/** Which agents the map shows: all, the working ones, the ones that need the user; and of which kind. */
export function MapTabs({ only, agent, busy, needing, providers }: { only: string; agent: string; busy: number; needing: number; providers: string[] }) {
  const setOnly = (value: string) => mapView.set({ only: value });
  const setAgent = (value: string) => mapView.set({ agent: value });
  return (
    <>
      <div className="tabs" id="map-only" role="group" aria-label="Which agents">
        <Tab value="" current={only} label="All" set={setOnly} />
        <Tab value="working" current={only} label="Working" count={busy} set={setOnly} />
        <Tab value="needs" current={only} label="Needs you" count={needing} set={setOnly} />
      </div>
      <div className="tabs" id="map-agent" role="group" aria-label="Which kind of agent">
        {providers.length > 1 ? <><Tab value="" current={agent} label="Any agent" set={setAgent} />{providers.map((id) => <Tab key={id} value={id} current={agent} label={agentName(id)} set={setAgent} />)}</> : null}
      </div>
    </>
  );
}

/** What waits for the user, with the one thing each needs, so it can be dealt with from here. */
export function MapNeeds({ model, needing, selected }: { model: MapModel; needing: MapNode[]; selected: string | null }) {
  if (!needing.length) return <div className="map-needs" id="map-needs" hidden />;
  const step = (by: number, from: string | null = mapView.get().selected) => {
    const index = needing.findIndex((node) => node.id === from);
    const next = needing[(index + by + needing.length) % needing.length] ?? needing[0];
    if (!next) return;
    const project = model.projects.find((p) => p.nodes.some((node) => node.id === next.id));
    const view = mapView.get();
    // Whatever hides it is lifted, or stepping to it would show nothing.
    if (project && view.collapsed.has(project.key)) {
      const collapsed = new Set(view.collapsed);
      collapsed.delete(project.key);
      mapView.set({ collapsed });
      saveMapChoices();
    }
    if (view.focus && project && project.key !== view.focus) mapView.set({ focus: "" });
    selectOnMap(next.id, true);
  };
  return (
    <div className="map-needs" id="map-needs">
      <span className="status warn"><Icon name="alert" size={14} /></span>
      <b>{`${needing.length} ${needing.length === 1 ? "needs" : "need"} you`}</b>
      <IconButton icon="arrowUp" label="Previous one that needs you" className="quiet map-prev" onClick={() => step(-1)} />
      <IconButton icon="arrowRight" label="Next one that needs you" onClick={() => step(1)} />
      <div className="map-needs-list">
        {needing.slice(0, 3).map((node) => {
          const asks = node.task?.pendingPermission?.title;
          const actions = nodeActions(node).filter((action): action is MapAction => action !== "-" && Boolean(action.primary || (node.state === "asking" && action.quick)));
          return (
            <div key={node.id} className={`map-need ${node.id === selected ? "on" : ""}`}>
              <button className="quiet map-need-name" title={node.clash ?? asks ?? mapState(node.state)?.label} onClick={() => step(0, node.id)}>
                {node.provider ? <AgentMark id={node.provider} size={14} /> : <Icon name="tasks" size={14} />}<span className="truncate">{node.title}</span>
                <span className="faint truncate">{asks ?? (node.clash ? "same file as another agent" : mapState(node.state)?.label.toLowerCase())}</span>
              </button>
              {actions.slice(0, 2).map((action, index) => <button key={index} className={`small ${action.primary ? "primary" : action.danger ? "danger" : ""}`} title={action.hint ?? ""} onClick={action.run}>{action.label}</button>)}
            </div>
          );
        })}
        {needing.length > 3 ? <span className="faint map-more">{`and ${needing.length - 3} more`}</span> : null}
      </div>
    </div>
  );
}
