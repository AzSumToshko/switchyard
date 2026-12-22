// The first-run dialog, shown once on a new installation: what was found, and the few choices
// worth making up front.
import { useState } from "react";
import { Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, dialogOpen, openDialog, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import type { Config } from "../../lib/types";
import type { Doctor } from "./draft";

type Zed = Doctor["zed"];

let setupShown = false;

const Mark = ({ ok }: { ok: boolean | undefined }) => <span className={`status ${ok ? "ok" : "warn"}`}><Icon name={ok ? "check" : "alert"} size={14} /></span>;

function SetupDialog({ doctor, config, startsWithWindows, close }: { doctor: Doctor; config: Config; startsWithWindows: boolean; close: () => void }) {
  const [autostart, setAutostart] = useState(startsWithWindows);
  const [ask, setAsk] = useState(() => Object.values(config.agents).every((agent) => agent.permissions === "ask"));
  const [zed, setZed] = useState<Zed>(doctor.zed);
  const zedText = !zed.installed ? "Zed's settings were not found. Switchyard still works from this window and the command line."
    : zed.current ? "Agents in Zed can delegate through Switchyard."
    : zed.configured ? "Zed has an entry for another copy of Switchyard."
    : "Zed's agents do not have the delegation tools yet.";
  const finish = async () => {
    const agents = Object.fromEntries(Object.entries(config.agents).map(([id, agent]) => [id, { ...agent, permissions: ask ? "ask" as const : "allow" as const }]));
    if (!(await attempt(() => bridge.post("/config", { ...config, agents })))) return;
    await bridge.invoke("autostart_set", { enabled: autostart }).catch(() => {});
    await bridge.post("/setup/done").catch(() => {});
    close();
    toast("Setup finished. Start with New task, or ask an agent in Zed to delegate.");
  };
  return (
    <>
      <div className="dialog-head"><h1 className="grow" id="dialog-title">Welcome to Switchyard</h1></div>
      <div className="dialog-body">
        <p className="muted">Switchyard lets your coding agents hand work to each other, and shows you what each one is doing. A minute of setup:</p>
        <div className="table-box">
          <div className="set-row"><div className="text"><h2>Agents</h2>
            {doctor.agents.filter((a) => a.enabled).map((a) => <p key={a.id} className="row"><Mark ok={a.ok} /><b>{a.label}</b><span className="truncate">{a.ok ? "found" : a.detail}</span></p>)}
            <p>Each agent uses its own sign-in. If one is missing, install it in Zed (Agent panel, External Agents) and sign in there once.</p></div></div>
          <div className="set-row"><div className="text"><h2>Zed</h2>
            <p className="row"><Mark ok={zed.current} />{zedText}</p>
            {zed.installed && !zed.current ? <p>Adds one entry to Zed's settings. The previous file is kept beside it as settings.json.before-switchyard.</p> : null}</div>
            {zed.installed && !zed.current ? <button className="small" onClick={async () => { const result = await attempt(() => bridge.post<Zed>("/setup/zed"), "Added to Zed"); if (result?.settingsPath) setZed(result); }}>{zed.configured ? "Update the entry" : "Add to Zed"}</button> : null}</div>
          <label className="set-row"><div className="text"><h2>Ask before agents act</h2>
            <p>On: when a delegated agent asks for permission to do something, it waits for your answer here. Off: such requests are approved automatically, which keeps work moving but means an agent can do whatever its own settings allow. You can change this per agent in Settings.</p></div>
            <Toggle checked={ask} onChange={setAsk} label="Ask before agents act" /></label>
          <label className="set-row"><div className="text"><h2>Start with Windows</h2><p>Keeps Switchyard in the tray so agents can reach it at any time.</p></div>
            <Toggle checked={autostart} onChange={setAutostart} label="Start with Windows" /></label>
        </div>
      </div>
      <div className="dialog-foot"><span className="help grow">Everything here can be changed later in Settings.</span>
        <button className="primary" onClick={() => void finish()}>Finish setup</button></div>
    </>
  );
}

/** Shown once on a new installation: what was found, and the few choices worth making up front. */
export async function openSetup(): Promise<void> {
  if (setupShown || dialogOpen()) return;
  setupShown = true;
  const [doctor, config] = await Promise.all([bridge.get<Doctor>("/doctor").catch(() => null), bridge.get<Config>("/config").catch(() => null)]);
  if (!doctor || !config?.agents) return void (setupShown = false);
  const autostart = Boolean(await bridge.invoke("autostart_get").catch(() => false));
  openDialog((close) => <SetupDialog doctor={doctor} config={config} startsWithWindows={autostart} close={close} />);
}
