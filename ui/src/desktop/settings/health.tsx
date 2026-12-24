// Settings, Health: what Switchyard found on this computer, one line per thing it checked.
import { Icon } from "../../components/icons";
import { copyText } from "../../components/overlay";
import { agentName, cap } from "../../lib/format";
import { openFolder } from "../state";
import { healthOf } from "./custom-models";
import { useSettings, type Doctor } from "./draft";
import { HealthRow, Section } from "./fields";
import { WakeHealthRow } from "./power";

const SIGN_IN: Record<string, [boolean | null, string | null]> = { ok: [true, "Signed in; limits are being read."], stale: [true, "Signed in; showing the last reading."], estimated: [true, "Signed in; estimated from local use between readings."], needsAuth: [false, null], error: [false, null], absent: [null, "Not installed or never signed in."] };

function HealthRows({ doctor }: { doctor: Doctor }) {
  return (
    <>
      <HealthRow ok={true} title="Background service" text={`Version ${doctor.version}, running on port ${doctor.port}.`} />
      {doctor.configError ? <HealthRow ok={false} title="Settings file" text={doctor.configError} /> : null}
      <HealthRow ok={doctor.git} title="Git" text={doctor.git ? "Found. Tasks can run in isolated copies." : "Not found on PATH. Isolated copies are unavailable until git is installed."} />
      <HealthRow ok={doctor.zed.installed ? doctor.zed.configured : null} title="Zed integration"
        text={!doctor.zed.installed ? "Zed's settings file was not found. Switchyard still works from this app."
          : doctor.zed.configured ? "Agents in Zed can delegate through Switchyard."
          : "Zed does not list Switchyard under context_servers, so its agents cannot delegate. Copy the entry and paste it into Zed's settings.json."}
        action={doctor.zed.installed && !doctor.zed.configured ? <button className="small" onClick={() => void copyText(doctor.zed.snippet, "Copied. Paste it inside \"context_servers\" in Zed's settings.")}><Icon name="copy" size={14} />Copy entry</button> : null} />
      {/* An agent that simply is not installed is not a fault; anything else that stops it is. */}
      {doctor.agents.filter((a) => a.enabled).map((agent) => <HealthRow key={agent.id} ok={agent.ok ? true : /not installed/i.test(agent.detail) ? null : false} title={`${agent.label} adapter`} text={agent.ok ? agent.detail : cap(agent.detail)} />)}
      {/* The user's own model servers: whether each answered at its last check. */}
      {(doctor.customModels ?? []).filter((m) => m.enabled).map((m) => { const [ok, text] = healthOf(true, m); return <HealthRow key={`custom:${m.id}`} ok={ok} title={`${m.label} (your model)`} text={`${m.base_url}, ${m.model}. ${text}`} />; })}
      {doctor.processGuard ? <HealthRow ok={true} title="Agent processes" text={doctor.processGuard} /> : null}
      {/* Sleep and wake (power.tsx): fills itself in, since Windows takes a few seconds to say. */}
      <WakeHealthRow />
      {doctor.readUsage === false ? <HealthRow ok={null} title="Usage limits" text={"Not read. Turn on \"Read usage limits\" under Limits and safety to see them."} />
        : doctor.usage.map((u) => { const [ok, text] = SIGN_IN[u.status] ?? [null, u.status]; return <HealthRow key={u.provider} ok={ok} title={`${agentName(u.provider)} sign-in`} text={text ?? u.note ?? "Could not read the limits."} />; })}
    </>
  );
}

export function HealthSection({ doctor }: { doctor: Doctor }) {
  const { reload } = useSettings();
  return (
    <Section id="health" title="Health" text="What Switchyard found on this computer."
      actions={<><button onClick={() => void openFolder(doctor.home)}><Icon name="folder" />Open data folder</button><button onClick={reload}><Icon name="refresh" />Check again</button></>}>
      <div className="table-box"><HealthRows doctor={doctor} /></div>
    </Section>
  );
}
