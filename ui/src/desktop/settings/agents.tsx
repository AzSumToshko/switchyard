// Settings, Agents: who is on the roster, which kinds of work each one gets, how its permission
// requests are answered, and the session options it starts with.
import { AgentMark, Toggle } from "../../components/basics";
import { cap } from "../../lib/format";
import type { AgentInfo, OptionChoice } from "../../lib/types";
import { useApp } from "../state";
import { useSettings } from "./draft";
import { Section, TagInput } from "./fields";

/** The session options worth a default of their own (the same list the new-task dialog offers). */
const TUNABLE_OPTIONS = ["model", "effort", "reasoning_effort", "mode"];

function OptionField({ agentId, optionId, choice }: { agentId: string; optionId: string; choice?: OptionChoice }) {
  const { draft, loaded, edit } = useSettings();
  const current = draft.config.agents[agentId]?.options?.[optionId];
  // What was saved decides whether a value the agent no longer offers is listed; it stays listed after another is chosen.
  const first = loaded.config.agents[agentId]?.options?.[optionId];
  const set = (value: string) => edit((d) => {
    const options = (d.config.agents[agentId]!.options ??= {});
    if (value === "") delete options[optionId]; else options[optionId] = value;
  });
  return (
    <label className="field"><span className="label">{`Default ${(choice?.name ?? optionId.replace(/_/g, " ")).toLowerCase()}`}</span>
      {choice ? (
        <select value={current == null ? "" : String(current)} onChange={(event) => set(event.target.value)}>
          <option value="">Agent's own default</option>
          {choice.values.map((v) => <option key={v.value} value={v.value}>{v.name}</option>)}
          {first != null && !choice.values.some((v) => v.value === String(first)) ? <option value={String(first)}>{`${first} (no longer offered)`}</option> : null}
        </select>
      ) : <input defaultValue={current == null ? "" : String(current)} spellCheck={false} onChange={(event) => set(event.target.value.trim())} />}
    </label>
  );
}

function AgentBlock({ id, info }: { id: string; info?: AgentInfo }) {
  const { draft, loaded, edit } = useSettings();
  const agent = draft.config.agents[id]!;
  const saved = loaded.config.agents[id];
  // The options that were saved and the ones the agent offers; clearing one does not take its field away.
  const optionIds = [...new Set([...Object.keys(saved?.options ?? {}), ...(info?.choices ?? []).filter((c) => TUNABLE_OPTIONS.includes(c.id)).map((c) => c.id)])];
  return (
    <div className={`set-agent ${agent.enabled ? "" : "off"}`}>
      <div className="set-agent-head">
        <AgentMark id={id} size={18} /><h2>{agent.label}</h2>
        <span className="muted">{info && !info.available && saved?.enabled ? cap(info.unavailableReason ?? "") : ""}</span>
        <span className="grow" />
        <Toggle checked={agent.enabled} onChange={(value) => edit((d) => { d.config.agents[id]!.enabled = value; })} label={`Use ${agent.label}`} />
      </div>
      {/* An agent that is off keeps its settings, and they cannot be changed until it is on again. */}
      <fieldset className="set-agent-body" disabled={!agent.enabled}>
        <div className="field"><span className="label">Preferred for</span><TagInput values={agent.kinds} onChange={(values) => edit((d) => { d.config.agents[id]!.kinds = values; })} placeholder="Add a kind of work" label={`Kinds ${agent.label} is preferred for`} /><span className="help">Tasks of these kinds are routed here.</span></div>
        <div className="field"><span className="label">Never receives</span><TagInput values={agent.never} onChange={(values) => edit((d) => { d.config.agents[id]!.never = values; })} placeholder="Add a kind of work" label={`Kinds ${agent.label} never receives`} /><span className="help">Refused even when the agent is named.</span></div>
        <label className="field"><span className="label">When it asks for permission</span>
          <select value={agent.permissions === "ask" ? "ask" : "allow"} onChange={(event) => edit((d) => { d.config.agents[id]!.permissions = event.target.value as "allow" | "ask"; })}>
            <option value="allow">Approve automatically</option>
            <option value="ask">Ask me each time</option>
          </select></label>
        {optionIds.map((optionId) => <OptionField key={optionId} agentId={id} optionId={optionId} choice={info?.choices.find((c) => c.id === optionId)} />)}
      </fieldset>
    </div>
  );
}

export function AgentsSection() {
  const { draft } = useSettings();
  const agents = useApp((s) => s.agents);
  return (
    <Section id="agents" title="Agents" text="Who is on the roster and which kinds of work each one gets.">
      <div className="stack">{Object.keys(draft.config.agents).map((id) => <AgentBlock key={id} id={id} info={agents.find((a) => a.id === id)} />)}</div>
    </Section>
  );
}
