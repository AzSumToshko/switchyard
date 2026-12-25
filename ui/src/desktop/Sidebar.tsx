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
import { pressKey } from "../lib/keys";

// Thirteen destinations in one flat list read as twelve equal things; grouped, the work comes first. Schedules is with the work:
// a schedule is a task that starts by itself, and a heading over one item said nothing.
const NAV_GROUPS: [string, ViewId[]][] = [["", ["tasks", "code", "map", "coord", "memory", "docker", "computer", "schedules"]], ["Activity", ["today", "history"]], ["System", ["usage", "versions", "cleanup", "settings"]]];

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
  const roster = agents.filter((a) => prefs.sideAgents && a.enabled);

  // The app's name is in the title bar above (TitleBar.tsx). Every group is spaced the same, and
  // one with nothing in it is left out with its heading.
  return (
    <aside className="sidebar" id="sidebar">
      {/* The middle scrolls in a short window; what is under it stays in sight (desktop.css). */}
      <div className="side-scroll">
        <nav aria-label="Sections">
          {NAV_GROUPS.filter(([, ids]) => ids.some(listed)).map(([group, ids]) => (
            <div key={group} className="side-group">
              {group ? <div className="side-label nav-label">{group}</div> : null}
              {VIEWS.filter(([id]) => ids.includes(id) && listed(id)).map(([id, label, glyph]) => (
                <button key={id} className={`nav-item ${view === id ? "on" : ""}`} aria-current={view === id ? "page" : undefined} title={label} onClick={() => setView(id)}>
                  <Icon name={glyph} />{label}{id === "tasks" && active ? <span className="count">{`${active} running`}</span> : null}
                </button>
              ))}
            </div>
          ))}
        </nav>

        {roster.length ? (
          <div className="side-group">
            <div className="side-label">Agents</div>
            {roster.map((agent) => (
              <div key={agent.id} className={`side-agent ${agent.available ? "" : "off"}`} title={agent.available ? agent.description : agent.unavailableReason}>
                <AgentMark id={agent.id} /><span className="truncate">{agent.label}</span>
                <span className="state">{working(agent) ? `${working(agent)} working` : !agent.available ? (agent.custom ? "Not answering" : "Not installed") : "Idle"}</span>
                {working(agent) ? <span className="spinner" /> : null}
              </div>
            ))}
          </div>
        ) : null}

        {limits.length ? (
          <div className="side-group">
            <div className="side-label">Limits</div>
            {limits.map(({ provider, worst, stale }) => (
              <div key={provider} className={`side-limit${stale ? " is-stale" : ""}`} role="button" tabIndex={0} title={`${worst.label}: ${percent(worst.used)}% used${stale ? " (last known)" : ""}`}
                onClick={() => setView("usage")} onKeyDown={pressKey(() => setView("usage"))}>
                <AgentMark id={provider} size={14} /><span className="truncate">{agentName(provider)}</span><Meter used={worst.used} className="thin" /><span className="num">{`${percent(worst.used)}%`}</span>
              </div>
            ))}
            {loaded && prefs.sideBudget ? <BudgetToggle /> : null}
          </div>
        ) : loaded && prefs.sideBudget ? <div className="side-group"><BudgetToggle /></div> : null}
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
