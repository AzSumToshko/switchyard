// Settings, Routing and Behaviour: where a task goes when no agent was named, how much runs at
// once, budget mode, and what Switchyard does by itself.
import { useState } from "react";
import { Toggle } from "../../components/basics";
import type { Config } from "../../lib/types";
import { useSettings } from "./draft";
import { Row, Section, TagInput } from "./fields";

type NumberKey = "max_concurrent" | "max_depth" | "idle_minutes" | "usage_refresh_seconds" | "stuck_minutes" | "turn_timeout_minutes";

function NumberRow({ name, title, text, min = 1 }: { name: NumberKey; title: string; text: string; min?: number }) {
  const { loaded, edit } = useSettings();
  // What is typed goes to the working copy as it is. A number the service would refuse is said here, before Save changes says it.
  const [low, setLow] = useState(false);
  return (
    <label className="set-row">
      <div className="text"><h2>{title}</h2><p>{text}</p>{low ? <p className="error-text" role="alert">{`Type ${min} or more.`}</p> : null}</div>
      <input type="number" min={min} aria-invalid={low} defaultValue={loaded.config[name]} onChange={(event) => { const value = Number(event.target.value); setLow(!(value >= min)); edit((d) => { d.config[name] = value; }); }} />
    </label>
  );
}

// Minutes where 0 means "off", so the field accepts it.
function MinutesRow({ name, title, text }: { name: NumberKey; title: string; text: string }) {
  const { loaded, edit } = useSettings();
  return (
    <label className="set-row">
      <div className="text"><h2>{title}</h2><p>{text}</p></div>
      <input type="number" min={0} defaultValue={loaded.config[name] ?? 0} onChange={(event) => { const value = Math.max(0, Number(event.target.value) || 0); edit((d) => { d.config[name] = value; }); }} />
    </label>
  );
}

function RoutingExtras() {
  const { draft, edit } = useSettings();
  const config = draft.config;
  const agents = Object.entries(config.agents);
  const budget = config.budget;
  return (
    <>
      <Row title="Wait for a limit to reset" text="A task for an agent with no quota left is held and starts by itself after the reset, instead of failing.">
        <Toggle checked={config.wait_for_reset !== false} onChange={(value) => edit((d) => { d.config.wait_for_reset = value; })} label="Wait for a limit to reset" /></Row>
      <Row title="Budget mode" text="Saves one agent's limit: work is routed to the others unless it is one of the kinds kept for that agent. Naming an agent yourself always wins.">
        <Toggle checked={budget.enabled === true} onChange={(value) => edit((d) => { d.config.budget.enabled = value; })} label="Budget mode" /></Row>
      <div className="set-row align-items-flex-start">
        {/* What budget mode uses. The values are kept while it is off, and cannot be changed then. */}
        <fieldset className="set-agent-body padding-0 border-none flex-1" disabled={budget.enabled !== true}>
          <label className="field"><span className="label">Agent to save</span>
            <select value={budget.protect} onChange={(event) => { const value = event.target.value; edit((d) => { d.config.budget.protect = value; }); }}>{agents.map(([id, a]) => <option key={id} value={id}>{a.label}</option>)}</select></label>
          <label className="field"><span className="label">Effort while saving</span>
            <select value={budget.effort ?? ""} onChange={(event) => { const value = event.target.value; edit((d) => { d.config.budget.effort = value; }); }}>{[["", "Unchanged"], ["low", "Low"], ["medium", "Medium"], ["high", "High"]].map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <div className="field span-all"><span className="label">Kinds it still receives</span><TagInput values={budget.keep_kinds} onChange={(values) => edit((d) => { d.config.budget.keep_kinds = values; })} placeholder="Add a kind of work" label="Kinds kept for the saved agent" /></div>
        </fieldset>
      </div>
      <label className="set-row"><div className="text"><h2>Helper agent</h2><p>Does small jobs such as writing a commit message.</p></div>
        <select value={config.utility_agent} onChange={(event) => { const value = event.target.value; edit((d) => { d.config.utility_agent = value; }); }}>{agents.map(([id, a]) => <option key={id} value={id}>{a.label}</option>)}</select></label>
    </>
  );
}

export function RoutingSection() {
  const { draft, edit } = useSettings();
  const config = draft.config;
  return (
    <Section id="routing" title="Routing" text="A task goes to the agent that was named, else by its kind, else to the default agent. An agent that has used up its limit is skipped.">
      <div className="table-box">
        <label className="set-row"><div className="text"><h2>Default agent</h2><p>Takes work that no agent is preferred for.</p></div>
          <select value={config.default_agent} onChange={(event) => { const value = event.target.value; edit((d) => { d.config.default_agent = value; }); }}>{Object.entries(config.agents).map(([id, a]) => <option key={id} value={id}>{a.label}</option>)}</select></label>
        <NumberRow name="max_concurrent" title="Tasks at the same time" text="Further tasks wait in a queue." />
        <NumberRow name="max_depth" title="Delegation depth" text="With 1, a worker cannot hand work on to another agent." />
        <NumberRow name="idle_minutes" title="Keep idle workers for (minutes)" text="A worker that stays loaded answers follow-ups sooner." />
        <NumberRow name="usage_refresh_seconds" min={15} title="Refresh usage every (seconds)" text="How often the limits are read again. At least 15. If a provider asks for a pause, Switchyard waits as long as it says." />
        <RoutingExtras />
      </div>
    </Section>
  );
}

type Switch = "auto_resume" | "notify_outside" | "read_usage";

export function BehaviourSection() {
  const { draft, edit } = useSettings();
  const config: Config = draft.config;
  const set = (key: Switch) => (value: boolean) => edit((d) => { d.config[key] = value; });
  return (
    <Section id="behaviour" title="Behaviour" text="What Switchyard does by itself.">
      <div className="table-box">
        <Row title="Continue after a usage limit" text="When a task stops because its agent ran out of quota, continue it in the same session once the limit has reset, without being asked.">
          <Toggle checked={config.auto_resume !== false} onChange={set("auto_resume")} label="Continue after a usage limit" /></Row>
        <Row title="Tell me about agents started elsewhere" text="A notification when a session you started in Zed or a terminal finishes its turn, when one of its sub-agents finishes, or when one seems stuck.">
          <Toggle checked={config.notify_outside !== false} onChange={set("notify_outside")} label="Tell me about agents started elsewhere" /></Row>
        <Row title="Read usage limits" text="Shows how much of each agent's plan is used and routes around agents that ran out. To read it, Switchyard uses the sign-in the agents' own tools saved on this computer and asks each provider for the figures. Nothing else is sent, and the sign-in never leaves this computer. Off until you turn it on.">
          <Toggle checked={config.read_usage === true} onChange={set("read_usage")} label="Read usage limits" /></Row>
        <MinutesRow name="stuck_minutes" title="Tell me when a task seems stuck after (minutes)" text="A task that shows no activity for this long is reported once, here and on the phone. 0 turns this off." />
        <MinutesRow name="turn_timeout_minutes" title="Stop a turn after (minutes)" text="A turn that runs longer than this is stopped and marked failed, so a hung agent cannot hold a slot for ever. 0 means no limit." />
      </div>
    </Section>
  );
}
