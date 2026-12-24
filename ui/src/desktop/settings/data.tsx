// Settings, Data and storage, and Privacy: how much room Switchyard's files take and how much is
// kept, and what leaves this computer with the present settings, each with where to change it.
import { useState } from "react";
import { Icon, type IconName } from "../../components/icons";
import { attempt, confirmAction, toast } from "../../components/overlay";
import { bridge, inApp } from "../../lib/bridge";
import { openFolder } from "../state";
import { setView } from "../navigate";
import { NeedsNewer, SettingRow } from "./controls";
import { useSettings } from "./draft";
import { Row, Section } from "./fields";
import { openSettings } from "./place";
import { nameOf } from "../../lib/voice-panel";

export const DATA_KEYS = ["tasks.history", "reports.keep"];

export const formatBytes = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${Math.round(bytes / 1024)} KB` : bytes < 1024 ** 3 ? `${(bytes / 1024 ** 2).toFixed(bytes < 10 * 1024 ** 2 ? 1 : 0)} MB` : `${(bytes / 1024 ** 3).toFixed(1)} GB`);

/** Small things this window remembers that are worth forgetting on their own. The look and the editor's settings are not among them. */
const REMEMBERED = ["templates", "lastCwd", "isolate", "mapRange", "mapShut", "mapZoom", "mapCollapsed", "mapOrder", "inspectorWidth", "appLater", "updateLater", "code.expanded", "lastView"];

export function DataSection() {
  const { storage } = useSettings();
  const total = storage?.parts.reduce((sum, part) => sum + part.bytes, 0) ?? 0;
  const [forgotten, setForgotten] = useState(false);
  return (
    <Section id="data" title="Data and storage" keys={DATA_KEYS} text={storage ? `Switchyard keeps ${formatBytes(total)} on this computer.` : "What Switchyard keeps on this computer, and for how long."}
      actions={storage && inApp ? <button className="small" onClick={() => void openFolder(storage.home)}><Icon name="folder" size={14} />Open the folder</button> : null}>
      {storage ? (
        <>
          <div className="store-bar" aria-hidden="true">{storage.parts.filter((part) => part.bytes / (total || 1) > 0.004).map((part) => <i key={part.id} className={`part-${storage.parts.indexOf(part) % 8}`} style={{ flexGrow: part.bytes }} />)}</div>
          <div className="table-box">
            {storage.parts.map((part, index) => (
              <div key={part.id} className="set-row compact"><span className={`store-dot part-${index % 8}`} aria-hidden="true" /><div className="text"><h2>{part.title}</h2><p>{part.text}</p></div>
                <span className="help num">{`${part.more ? "over " : ""}${part.files.toLocaleString()} ${part.files === 1 ? "file" : "files"}`}</span><b className="num store-size">{`${part.more ? "> " : ""}${formatBytes(part.bytes)}`}</b></div>
            ))}
          </div>
          <p className="note selectable mono">{storage.home}</p>
        </>
      ) : <NeedsNewer />}
      <h3 className="set-sub">How much is kept</h3>
      <div className="table-box"><SettingRow k="tasks.history" /><SettingRow k="reports.keep" /></div>
      <h3 className="set-sub">Make room</h3>
      <div className="table-box">
        <Row title="Clear finished tasks" text="Removes finished tasks from the list and from history. Tasks with unapplied isolated work are kept.">
          <button onClick={() => confirmAction("Clear finished tasks?", "Their history is deleted. Files the agents wrote are not touched.", "Clear", async () => { const result = await attempt(() => bridge.post<{ removed: number; kept?: number }>("/clear")); if (result) toast(`${result.removed} removed${result.kept ? `, ${result.kept} kept with unapplied work` : ""}`); })}>Clear</button></Row>
        <Row title="Isolated copies and leftovers" text="Copies of projects, and processes that agents left behind."><button onClick={() => setView("cleanup")}>Open Cleanup</button></Row>
        <Row title="What this window remembers" text="Your task templates, the last folder, the map's zoom. The look, the editor's settings and open files stay.">
          <button disabled={forgotten} onClick={() => confirmAction("Forget what this window remembers?", "Your saved task templates are deleted. Files are not touched.", "Forget", () => { for (const key of REMEMBERED) localStorage.removeItem(key); setForgotten(true); toast("Forgotten. It shows after the next start."); })}>{forgotten ? "Forgotten" : "Forget"}</button></Row>
      </div>
    </Section>
  );
}

interface Flow { title: string; to: string; what: string; on: boolean; icon: IconName; open?: () => void; where?: string }

export function PrivacySection() {
  const { loaded } = useSettings();
  const { config } = loaded;
  const voice = config.voice;
  const speaking = voice?.enabled && voice.tts !== "off";
  // Which engine speaks each language: the language's own, or the one for all.
  const engines = speaking ? (voice.languages?.length ? voice.languages : ["bg", "en"]).map((language) => (language === "bg" ? voice.tts_bg : language === "en" ? voice.tts_en : "") || voice.tts) : [];
  const servers = Object.values(config.custom_models ?? {}).filter((model) => model.enabled !== false);
  const host = (address: string) => { try { return new URL(address).host; } catch { return "an address that cannot be read"; } };
  const flows: Flow[] = [
    { title: "The agents' own work", to: "Anthropic, OpenAI and Cursor, through their own tools", what: "Whatever the agent sends to its provider. Switchyard starts the tool and does not change that traffic.", on: Object.values(config.agents).some((agent) => agent.enabled && !agent.custom), icon: "spark", open: () => openSettings("agents"), where: "Agents" },
    ...(servers.length ? [{ title: "Your own models", to: [...new Set(servers.map((server) => host(server.base_url)))].join(", "), what: "The work given to those models.", on: true, icon: "box", open: () => openSettings("custom-models"), where: "Custom models" } satisfies Flow] : []),
    { title: "Usage limits", to: "Each agent's provider", what: "A request for your plan's usage, signed with the sign-in the agent's own tool saved here.", on: config.read_usage === true, icon: "gauge", open: () => openSettings("behaviour"), where: "Limits and safety" },
    { title: "Push notifications", to: config.notify_url ? host(config.notify_url) : "The ntfy address you enter", what: config.notifications?.hide_details && config.notifications.hide_details !== "off" ? "Only that something happened: details are hidden." : "The title of the task and a line about it.", on: Boolean(config.notify_url) && config.notifications?.phone !== false, icon: "bell", open: () => openSettings("notifications"), where: "Notifications" },
    { title: "The phone page", to: "Phones you paired, over your Tailscale network", what: config.remote.screen ? "What the page shows, and a picture of the screen when a phone asks for one." : "What the page shows: tasks, conversations, changes and pictures.", on: config.remote.enabled === true, icon: "phone", open: () => openSettings("phone"), where: "Phone" },
    { title: "Voice commands", to: voice?.brain_custom ? "Your own model" : "Anthropic, through Claude Code", what: "The words of a command as text, with a short summary of your tasks. Never sound.", on: voice?.enabled === true, icon: "mic", open: () => openSettings("voice"), where: nameOf(voice?.name) },
    { title: "Spoken replies", to: "Microsoft's speech service", what: "The text of each reply, for a language with an online voice.", on: engines.includes("edge"), icon: "mic", open: () => openSettings("voice"), where: nameOf(voice?.name) },
    { title: "Looking for updates", to: "GitHub, npm and the tools' own servers", what: "Ordinary download requests, also when nothing installs by itself. Nothing about you or your tasks.", on: true, icon: "download", open: () => openSettings("updates"), where: "Updates" },
  ];
  const active = flows.filter((flow) => flow.on).length;
  return (
    <Section id="privacy" title="Privacy" text="Switchyard has no account, no server of its own and no telemetry. This is what leaves this computer with the settings as they are saved now."
      more={["Everything Switchyard keeps is in its folder on this computer (Data and storage).", "Agents run under your Windows account and can read what you can. Tool permissions and approvals decide what they may do unasked."]}>
      <div className="privacy-sum"><b className="num">{active}</b><span>{`of ${flows.length} are on`}</span></div>
      <div className="table-box">
        {flows.map((flow) => (
          <div key={flow.title} className={`set-row flow${flow.on ? "" : " is-off"}`}><span className="flow-icon"><Icon name={flow.icon} /></span>
            <div className="text"><h2>{flow.title}</h2><p>{flow.what}</p><p className="flow-to"><Icon name="arrowRight" size={12} />{flow.to}</p></div>
            <span className={`badge flow-state${flow.on ? " is-on" : ""}`}>{flow.on ? "On" : "Off"}</span>
            {flow.open ? <button className="small quiet" onClick={flow.open} aria-label={`${flow.title}: open ${flow.where}`}>{flow.where}<Icon name="chevronRight" size={12} /></button> : null}
          </div>
        ))}
      </div>
    </Section>
  );
}
