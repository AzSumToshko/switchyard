// Settings, Advanced: what is rarely needed, such as ports and what an agent's own desktop gets,
// how each agent is named and described, and the settings file itself.
import { AgentMark } from "../../components/basics";
import { Icon } from "../../components/icons";
import { copyText } from "../../components/overlay";
import { inApp } from "../../lib/bridge";
import { openFolder } from "../state";
import { NeedsNewer, SettingRow, useSetting } from "./controls";
import { useSettings } from "./draft";
import { Section } from "./fields";

export const ADVANCED_KEYS = ["port", "remote.port", "desktop.mode", "desktop.memory_mb", "desktop.vgpu"];

function Names() {
  const { draft, edit } = useSettings();
  return (
    <div className="table-box">
      {Object.entries(draft.config.agents).map(([id, agent]) => (
        <div key={id} className="set-row name-row"><AgentMark id={id} size={18} />
          <label className="field"><span className="label">Name</span><input value={agent.label} maxLength={40} spellCheck={false} onChange={(event) => edit((d) => { d.config.agents[id]!.label = event.target.value; })} onBlur={() => edit((d) => { const own = d.config.agents[id]!; own.label = own.label.trim() || id; })} /></label>
          <label className="field grow"><span className="label">What it is good at</span><input value={agent.description} maxLength={300} onChange={(event) => edit((d) => { d.config.agents[id]!.description = event.target.value; })} /></label></div>
      ))}
    </div>
  );
}

export function AdvancedSection() {
  const { storage, draft } = useSettings();
  const own = useSetting("desktop.mode")?.setting.value === "own" || Object.values(draft.config.desktop?.agents ?? {}).includes("own");
  const off = !own && "Used when agents have a desktop of their own.";
  const folder = storage?.config.replace(/[\\/][^\\/]*$/, "");
  return (
    <Section id="advanced" title="Advanced" keys={ADVANCED_KEYS} text="Rarely needed. A new port is used after the service is started again.">
      <NeedsNewer />
      <h3 className="set-sub">Agents' names</h3>
      <p className="note set-lead">Other agents read the description when they choose whom to hand work to.</p>
      <Names />
      <h3 className="set-sub">Where agents use windows</h3>
      <div className="table-box">
        <SettingRow k="desktop.mode" />
        <SettingRow k="desktop.memory_mb" off={off} />
        <SettingRow k="desktop.vgpu" off={off} />
      </div>
      <h3 className="set-sub">Ports</h3>
      <div className="table-box"><SettingRow k="port" /><SettingRow k="remote.port" /></div>
      {storage ? (
        <>
          <h3 className="set-sub">The settings file</h3>
          <div className="table-box"><div className="set-row"><div className="text"><h2>config.toml</h2><p className="mono selectable">{storage.config}</p><p>It can be edited by hand while the service is stopped, or followed by a restart under Maintenance.</p></div>
            <div className="row"><button className="small" onClick={() => void copyText(storage.config, "Path copied")}><Icon name="copy" size={14} />Copy path</button>{inApp && folder ? <button className="small" onClick={() => void openFolder(folder)}><Icon name="folder" size={14} />Open the folder</button> : null}</div></div></div>
        </>
      ) : null}
    </Section>
  );
}
