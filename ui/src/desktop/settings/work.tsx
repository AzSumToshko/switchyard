// Settings, the sections about the work itself: what a new task starts with, which agent gets it,
// saving one agent's limit, what happens to a task that hangs, and what is written down at the end.
// All of them are drawn from the settings the daemon describes (controls.tsx).
import { AgentMark } from "../../components/basics";
import { agentName } from "../../lib/format";
import { useApp } from "../state";
import { NeedsNewer, SettingRow, useSetting } from "./controls";
import { useSettings } from "./draft";
import { Section } from "./fields";

export const TASK_KEYS = ["tasks.isolate", "tasks.review", "tasks.rounds", "tasks.capture", "max_concurrent", "idle_minutes"];
export const ROUTING_KEYS = ["default_agent", "utility_agent", "max_depth", "tasks.reserve_percent", "wait_for_reset", "auto_resume", "tasks.auto_resumes", "budget.enabled", "budget.protect", "budget.effort", "budget.keep_kinds"];
export const BEHAVIOUR_KEYS = ["stuck_minutes", "turn_timeout_minutes", "notify_outside", "read_usage", "usage_refresh_seconds"];
export const REPORT_KEYS = ["reports.auto", "reports.written", "reports.screenshots", "reports.sessions"];

export function TasksSection() {
  return (
    <Section id="tasks" title="New tasks" keys={TASK_KEYS} text="Where the switches stand when you open a new task. Each task can still be given something else.">
      <NeedsNewer />
      <h3 className="set-sub">What a task starts with</h3>
      <div className="table-box">
        <SettingRow k="tasks.isolate" />
        <SettingRow k="tasks.review" />
        <SettingRow k="tasks.rounds" />
        <SettingRow k="tasks.capture" />
      </div>
      <h3 className="set-sub">How much runs</h3>
      <div className="table-box">
        <SettingRow k="max_concurrent" />
        <SettingRow k="idle_minutes" />
      </div>
    </Section>
  );
}

/** Which agent takes what, as the working copy has it: read, not edited, so a rule can be checked at a glance. */
function RouteTable() {
  const { draft } = useSettings();
  const roster = Object.entries(draft.config.agents).filter(([, agent]) => agent.enabled);
  const kinds = [...new Set(roster.flatMap(([, agent]) => agent.kinds))].sort();
  const budget = draft.config.budget;
  if (!roster.length) return <p className="note">No agent is on. Turn one on under Agents.</p>;
  const takes = (kind: string): string => {
    const preferred = roster.filter(([, agent]) => agent.kinds.includes(kind)).map(([id]) => id);
    const spared = budget.enabled && !budget.keep_kinds.includes(kind) ? budget.protect : null;
    const free = preferred.filter((id) => id !== spared);
    // With budget mode on, the saved agent's work goes to whoever else may take it.
    return free[0] ?? roster.find(([id, agent]) => id !== spared && !agent.never.includes(kind))?.[0] ?? preferred[0] ?? draft.config.default_agent;
  };
  return (
    <div className="route-map" aria-label="Which agent takes which kind of work">
      {kinds.map((kind) => { const id = takes(kind); return <div key={kind} className="route-chip"><span className="truncate">{kind}</span><AgentMark id={id} size={14} /><span className="muted truncate">{draft.config.agents[id]?.label ?? agentName(id)}</span></div>; })}
      <div className="route-chip is-rest"><span className="truncate">Anything else</span><AgentMark id={draft.config.default_agent} size={14} /><span className="muted truncate">{draft.config.agents[draft.config.default_agent]?.label ?? "Not set"}</span></div>
    </div>
  );
}

export function RoutingSection() {
  const budget = useSetting("budget.enabled")?.setting.value === true;
  const resume = useSetting("auto_resume")?.setting.value !== false;
  const off = !budget && "Used while budget mode is on.";
  return (
    <Section id="routing" title="Routing" keys={ROUTING_KEYS} text="A task goes to the agent that was named, else by its kind, else to the default agent. An agent that has used up its limit is skipped.">
      <NeedsNewer />
      <RouteTable />
      <h3 className="set-sub">Who gets it</h3>
      <div className="table-box">
        <SettingRow k="default_agent" />
        <SettingRow k="utility_agent" />
        <SettingRow k="max_depth" />
      </div>
      <h3 className="set-sub">When a limit runs out</h3>
      <div className="table-box">
        <SettingRow k="tasks.reserve_percent" />
        <SettingRow k="wait_for_reset" />
        <SettingRow k="auto_resume" />
        <SettingRow k="tasks.auto_resumes" off={!resume && "Used while tasks continue after a usage limit."} />
      </div>
      <h3 className="set-sub">Budget mode</h3>
      <div className="table-box">
        <SettingRow k="budget.enabled" />
        <SettingRow k="budget.protect" off={off} />
        <SettingRow k="budget.effort" off={off} />
        <SettingRow k="budget.keep_kinds" off={off} />
      </div>
    </Section>
  );
}

export function BehaviourSection() {
  const reading = useSetting("read_usage")?.setting.value === true;
  const usage = useApp((s) => s.usage);
  const readable = usage.filter((one) => one.windows.length).map((one) => agentName(one.provider));
  return (
    <Section id="behaviour" title="Limits and safety" keys={BEHAVIOUR_KEYS} text="What Switchyard watches by itself, and when it steps in.">
      <NeedsNewer />
      <h3 className="set-sub">Work that hangs</h3>
      <div className="table-box">
        <SettingRow k="stuck_minutes" />
        <SettingRow k="turn_timeout_minutes" />
        <SettingRow k="notify_outside" />
      </div>
      <h3 className="set-sub">Usage limits</h3>
      <div className="table-box">
        <SettingRow k="read_usage" text={`Shows how much of each agent's plan is used and routes around agents that ran out. Switchyard uses the sign-in the agents' own tools saved on this computer and asks each provider for the figures. Nothing else is sent.${reading && readable.length ? ` Read now: ${readable.join(", ")}.` : ""}`} />
        <SettingRow k="usage_refresh_seconds" off={!reading && "Used while usage limits are read."} />
      </div>
    </Section>
  );
}

export function ReportsSection() {
  const auto = useSetting("reports.auto")?.setting.value !== false;
  const off = !auto && "Used while reports are written.";
  return (
    <Section id="reports" title="Reports" keys={REPORT_KEYS} text="What is written down when work is finished: what changed, how it was checked, what is still open.">
      <NeedsNewer />
      <div className="table-box">
        <SettingRow k="reports.auto" />
        <SettingRow k="reports.written" off={off} />
        <SettingRow k="reports.screenshots" off={off} />
        <SettingRow k="reports.sessions" off={off} />
      </div>
    </Section>
  );
}
