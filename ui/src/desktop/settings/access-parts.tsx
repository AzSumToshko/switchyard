// Pieces the sections about tools, MCP servers and secrets are made of: the on / ask / off
// control, the mark that says how much a tool can do, and the choice of agents or projects.
import { useId } from "react";
import { baseName, agentName } from "../../lib/format";
import { useSettings } from "./draft";
import { RISKS, type PolicyValue, type Risk } from "./access";

const VALUES: [PolicyValue, string, string][] = [["on", "On", "Agents may use it"], ["ask", "Ask", "You are asked before it is used"], ["off", "Off", "Agents may not use it"]];

/** On, ask or off. No button is pressed when `value` is undefined: a group whose tools differ. */
export function ValueControl({ value, label, disabled, onChange }: { value: PolicyValue | undefined; label: string; disabled?: boolean; onChange: (value: PolicyValue) => void }) {
  return (
    <span className="access-value" role="group" aria-label={label}>
      {VALUES.map(([id, text, title]) => (
        <button key={id} className={`${id}${value === id ? " on-now" : ""}`} aria-pressed={value === id} title={title} disabled={disabled} onClick={() => { if (value !== id) onChange(id); }}>{text}</button>
      ))}
    </span>
  );
}

export function RiskBadge({ risk }: { risk: Risk }) {
  const about = RISKS[risk] ?? RISKS.act;
  return <span className={`access-risk ${risk}`} title={about.text}>{about.label}</span>;
}

export interface Names { agent: (id: string) => string; project: (path: string) => string }

const plain = (path: string) => path.toLowerCase().replace(/\\/g, "/").replace(/\/+$/, "");

/** The names, and the lists to choose from. A dialog is given them: it is drawn outside the Settings page. */
export interface NameLists extends Names { agents: [string, string][]; projects: [string, string][] }

/** What agents and projects are called, from the settings that are in force. */
export function useNames(): NameLists {
  const { loaded } = useSettings();
  const agents = Object.entries(loaded.config.agents).map(([id, agent]): [string, string] => [id, agent.label]);
  const projects = loaded.projects.map((project): [string, string] => [project.path, project.name || baseName(project.path)]);
  return {
    agents, projects,
    agent: (id) => agents.find(([one]) => one === id)?.[1] ?? agentName(id),
    project: (path) => projects.find(([one]) => plain(one) === plain(path))?.[1] ?? baseName(path),
  };
}

/** Everyone, or only the ones ticked. `value` is null for everyone. */
export function LimitField({ label, all, some, options, value, onChange }: { label: string; all: string; some: string; options: [string, string][]; value: string[] | null; onChange: (value: string[] | null) => void }) {
  const id = useId();
  // One that was chosen before and is no longer in the list can still be seen and taken away.
  const listed = [...options, ...(value ?? []).filter((one) => !options.some(([other]) => other === one)).map((one): [string, string] => [one, one])];
  return (
    <div className="field">
      <label className="label" htmlFor={id}>{label}</label>
      <select id={id} value={value ? "some" : "all"} onChange={(event) => onChange(event.target.value === "all" ? null : [])}>
        <option value="all">{all}</option><option value="some">{some}</option>
      </select>
      {value ? (
        <div className="access-picks" role="group" aria-label={label}>
          {listed.map(([one, name]) => (
            <label key={one} className="access-pick" title={one}>
              <input type="checkbox" checked={value.includes(one)} onChange={(event) => onChange(event.target.checked ? [...value, one] : value.filter((other) => other !== one))} />
              <span className="truncate">{name}</span>
            </label>
          ))}
          {listed.length ? null : <span className="help">There is nothing to choose from yet.</span>}
        </div>
      ) : null}
      {value && !value.length && listed.length ? <span className="help">Choose at least one.</span> : null}
    </div>
  );
}
