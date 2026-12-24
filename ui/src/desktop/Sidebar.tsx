// The main window's sidebar: where to go, who is on the roster, how full each limit is.
import { AgentMark, Meter } from "../components/basics";
import { Icon } from "../components/icons";
import { agentName, isActive, percent, usageLive } from "../lib/format";
import { usePrefs } from "../lib/prefs";
import { setView } from "./navigate";
import { BudgetToggle } from "./settings/budget";
import { StopRow } from "./settings/stop";
import { VoiceBlock } from "./settings/voice";
import { outsideAgents, useApp, VIEWS, type ViewId } from "./state";

// Thirteen destinations in one flat list read as twelve equal things; grouped, the work comes first. Schedules is with the work:
// a schedule is a task that starts by itself, and a heading over one item said nothing.
const NAV_GROUPS: [string, ViewId[]][] = [["", ["tasks", "code", "map", "coord", "memory", "computer", "schedules"]], ["Activity", ["today", "history"]], ["System", ["usage", "versions", "cleanup", "settings"]]];

export function Sidebar() {
  const view = useApp((s) => s.view);
  const tasks = useApp((s) => s.tasks);
  const agents = useApp((s) => s.agents);
  const usage = useApp((s) => s.usage);
  const live = useApp((s) => s.live);
  const online = useApp((s) => s.online);
  const loaded = useApp((s) => s.loaded);
  // What is listed here is chosen under Settings, Appearance. The page that is open is listed whatever was chosen.
  const prefs = usePrefs((s) => s);
  const listed = (id: ViewId) => id === view || !prefs.hidden.includes(id);

  const active = tasks.filter((t) => isActive(t) && t.status !== "paused").length;
  const outside = outsideAgents(live);
  /** How many agents of this kind are working, counting the ones started outside Switchyard. */
  const working = (agent: { id: string; running: number }) => agent.running + outside.filter((a) => a.provider === agent.id && a.state === "working").length;
  const limits = usage.filter((u) => prefs.sideLimits && u.windows.length).map((u) => ({ provider: u.provider, worst: u.windows.reduce((a, b) => (b.used > a.used ? b : a)), stale: !usageLive(u) }));

  return (
    <aside className="sidebar" id="sidebar">
      <div className="brand"><span className="logo" />Switchyard</div>
      {/* The middle scrolls in a short window; what is under it stays in sight (desktop.css). */}
      <div className="side-scroll">
        <nav aria-label="Sections">
          {NAV_GROUPS.filter(([, ids]) => ids.some(listed)).map(([group, ids]) => (
            <div key={group} style={{ display: "contents" }}>
              {group ? <div className="side-label nav-label">{group}</div> : null}
              {VIEWS.filter(([id]) => ids.includes(id) && listed(id)).map(([id, label, glyph]) => (
                <button key={id} className={`nav-item ${view === id ? "on" : ""}`} aria-current={view === id ? "page" : undefined} title={label} onClick={() => setView(id)}>
                  <Icon name={glyph} />{label}{id === "tasks" && active ? <span className="count">{`${active} running`}</span> : null}
                </button>
              ))}
            </div>
          ))}
        </nav>

        {prefs.sideAgents ? <div className="side-label">Agents</div> : null}
        {agents.filter((a) => prefs.sideAgents && a.enabled).map((agent) => (
          <div key={agent.id} className={`side-agent ${agent.available ? "" : "off"}`} title={agent.available ? agent.description : agent.unavailableReason}>
            <AgentMark id={agent.id} /><span className="truncate">{agent.label}</span>
            <span className="state">{working(agent) ? `${working(agent)} working` : !agent.available ? (agent.custom ? "Not answering" : "Not installed") : "Idle"}</span>
            {working(agent) ? <span className="spinner" /> : null}
          </div>
        ))}

        {limits.length ? <div className="side-label">Limits</div> : null}
        {limits.map(({ provider, worst, stale }) => (
          <div key={provider} className={`side-limit${stale ? " is-stale" : ""}`} role="button" tabIndex={0} title={`${worst.label}: ${percent(worst.used)}% used${stale ? " (last known)" : ""}`}
            onClick={() => setView("usage")} onKeyDown={(event) => { if (event.key === "Enter") setView("usage"); }}>
            <span>{agentName(provider)}</span><Meter used={worst.used} className="thin" /><span className="num">{`${percent(worst.used)}%`}</span>
          </div>
        ))}

        {loaded && prefs.sideBudget ? <BudgetToggle /> : null}
      </div>

      <div className="side-pinned">
        <StopRow />
        <VoiceBlock />
        <div className="side-foot" title={online ? "The background service is running" : "The background service is not responding"}>
          <span className={`dot ${online ? "" : "off"}`} /><span>{online ? "Service running" : "Service offline"}</span>
        </div>
      </div>
    </aside>
  );
}
