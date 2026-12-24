// Settings, Overview: how Switchyard stands at a glance (the service, the agents, the phone, the
// voice, the limits), the switches people flip most, what is worth a look, and the last change.
import type { ReactNode } from "react";
import { AgentMark, Meter, Toggle } from "../../components/basics";
import { Icon, type IconName } from "../../components/icons";
import { agentName, formatAgo, percent, usageLive } from "../../lib/format";
import { usePrefs } from "../../lib/prefs";
import { useApp } from "../state";
import { useCode } from "../code/state";
import { setView } from "../navigate";
import { useChanged } from "./backup";
import { useSetting } from "./controls";
import { formatBytes } from "./data";
import { useSettings } from "./draft";
import { Section } from "./fields";
import { openSettings } from "./place";

function Card({ icon, title, value, text, tone, open, children }: { icon: IconName; title: string; value: string; text: string; tone?: "ok" | "warn" | "bad" | "idle"; open: () => void; children?: ReactNode }) {
  return (
    <button type="button" className="over-card" onClick={open}>
      <span className="over-head"><Icon name={icon} size={14} /><span className="grow truncate">{title}</span>{tone ? <span className={`over-tone is-${tone}`} aria-hidden="true" /> : null}<Icon name="chevronRight" size={12} /></span>
      <b className="truncate">{value}</b><span className="over-text">{text}</span>{children}
    </button>
  );
}

function Quick({ k, icon, title }: { k: string; icon: IconName; title?: string }) {
  const found = useSetting(k);
  if (!found) return null;
  return <label className="quick"><Icon name={icon} /><span className="grow">{title ?? found.setting.title}</span><Toggle label={title ?? found.setting.title} checked={found.setting.value === true} onChange={found.set} /></label>;
}

interface Hint { icon: IconName; title: string; text: string; action: string; run: () => void }

export function OverviewSection() {
  const { loaded, doctor, history, storage } = useSettings();
  const { config } = loaded;
  const agents = useApp((s) => s.agents), usage = useApp((s) => s.usage), online = useApp((s) => s.online);
  const theme = useCode((s) => s.settings.theme);
  const scale = usePrefs((s) => s.scale);
  const changed = useChanged();
  const on = agents.filter((agent) => agent.enabled), ready = on.filter((agent) => agent.available);
  const limits = usage.filter((one) => usageLive(one) && one.windows.length).map((one) => ({ provider: one.provider, worst: one.windows.reduce((a, b) => (b.used > a.used ? b : a)) }));
  const quiet = config.notifications?.quiet_from && config.notifications.quiet_to ? `Quiet from ${config.notifications.quiet_from} to ${config.notifications.quiet_to}` : "No quiet hours";
  const places = [config.notifications?.desktop !== false ? "computer" : "", config.notifications?.phone !== false && (config.notify_url || config.remote.enabled) ? "phone" : ""].filter(Boolean);
  const paired = doctor?.remote?.paired ?? 0;
  const roots = config.remote.roots?.length ?? 0;
  const free = Object.values(config.agents).filter((agent) => agent.enabled && agent.permissions !== "ask").length;

  const hints: Hint[] = [
    ...(doctor?.configError ? [{ icon: "alert", title: "The settings file has a mistake", text: doctor.configError, action: "Open Health", run: () => openSettings("health") } satisfies Hint] : []),
    ...(doctor && !doctor.git ? [{ icon: "alert", title: "Git was not found", text: "Tasks cannot run in isolated copies until it is installed.", action: "Open Health", run: () => openSettings("health") } satisfies Hint] : []),
    ...on.filter((agent) => !agent.available).map((agent): Hint => ({ icon: "alert", title: `${agent.label} is on but cannot be used`, text: agent.unavailableReason ?? "It did not answer.", action: agent.custom ? "Open Custom models" : "Open Versions", run: () => (agent.custom ? openSettings("custom-models") : setView("versions")) })),
    ...(config.read_usage !== true ? [{ icon: "gauge", title: "Usage limits are not read", text: "Work cannot be routed around an agent that is about to run out.", action: "Turn it on", run: () => openSettings("behaviour") } satisfies Hint] : []),
    ...(!config.remote.enabled ? [{ icon: "phone", title: "The phone is not set up", text: "Start, steer and approve work from it, over your own Tailscale network.", action: "Set it up", run: () => openSettings("phone") } satisfies Hint] : []),
  ].slice(0, 4);

  return (
    <Section id="overview" title="Overview" text={doctor ? `Switchyard ${doctor.version}. ${changed.length ? `${changed.length} ${changed.length === 1 ? "setting differs" : "settings differ"} from the defaults.` : "Everything is as on a new installation."}` : undefined}>
      <div className="over-grid">
        <Card icon="bolt" title="Service" value={online ? "Running" : "Not answering"} tone={online ? "ok" : "bad"} text={doctor ? `Port ${doctor.port}` : "Started with the app"} open={() => openSettings("health")} />
        <Card icon="spark" title="Agents" value={`${ready.length} of ${on.length} ready`} tone={ready.length === on.length && on.length ? "ok" : "warn"} text={free ? `${free} ${free === 1 ? "works" : "work"} without asking first` : "All ask before they act"} open={() => openSettings("agents")}><span className="over-marks">{on.slice(0, 6).map((agent) => <AgentMark key={agent.id} id={agent.id} size={14} />)}</span></Card>
        <Card icon="bell" title="Notifications" value={places.length ? `On the ${places.join(" and ")}` : "Off"} tone={places.length ? "ok" : "idle"} text={quiet} open={() => openSettings("notifications")} />
        <Card icon="phone" title="Phone" value={!config.remote.enabled ? "Off" : paired ? `${paired} paired` : "On, none paired"} tone={!config.remote.enabled ? "idle" : doctor?.remote?.url ? "ok" : "warn"} text={config.remote.enabled ? `${roots} ${roots === 1 ? "folder" : "folders"} open to it, settings ${config.remote.settings === false ? "locked" : "open"}` : "Run your agents from anywhere"} open={() => openSettings("phone")} />
        <Card icon="mic" title={config.voice?.name || "Voice"} value={config.voice?.enabled ? "Listening for the name" : "Off"} tone={config.voice?.enabled ? "ok" : "idle"} text={config.voice?.enabled ? "On this computer's microphone" : "Speak to Switchyard"} open={() => openSettings("voice")} />
        <Card icon="sliders" title="Look" value={theme ?? "Follows Windows"} text={`Drawn at ${scale}%`} open={() => openSettings("appearance")} />
        {storage ? <Card icon="box" title="Storage" value={formatBytes(storage.parts.reduce((sum, part) => sum + part.bytes, 0))} text={storage.parts[0] ? `Mostly ${storage.parts[0].title.toLowerCase()}` : "Nothing yet"} open={() => openSettings("data")} /> : null}
        <Card icon="undo" title="Last change" value={history?.[0] ? formatAgo(history[0].at) : "None yet"} text={history?.[0]?.changes[0] ?? "Changes can be taken back"} open={() => openSettings("backup")} />
      </div>

      {hints.length ? (
        <>
          <h3 className="set-sub">Worth a look</h3>
          <div className="table-box">{hints.map((hint) => <div key={hint.title} className="set-row hint-row"><span className="flow-icon"><Icon name={hint.icon} /></span><div className="text"><h2>{hint.title}</h2><p>{hint.text}</p></div><button className="small" onClick={hint.run}>{hint.action}</button></div>)}</div>
        </>
      ) : null}

      <h3 className="set-sub">Quick switches</h3>
      <div className="quick-grid">
        <Quick k="notifications.desktop" icon="bell" />
        <Quick k="notifications.phone" icon="phone" />
        <Quick k="budget.enabled" icon="gauge" />
        <Quick k="auto_resume" icon="loop" />
        <Quick k="wait_for_reset" icon="clock" />
        <Quick k="tasks.review" icon="review" title="Review loop for new tasks" />
        <Quick k="reports.auto" icon="list" title="Report when a task ends" />
        <Quick k="notify_outside" icon="terminal" />
      </div>

      {limits.length ? (
        <>
          <h3 className="set-sub">Limits now</h3>
          <div className="table-box">{limits.map(({ provider, worst }) => <div key={provider} className="set-row compact"><AgentMark id={provider} /><div className="text over-limit"><h2>{agentName(provider)}</h2></div><span className="muted">{worst.label}</span><Meter used={worst.used} /><span className="num over-percent">{`${percent(worst.used)}%`}</span></div>)}</div>
        </>
      ) : null}
    </Section>
  );
}
