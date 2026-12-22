// Settings, Updates: whether a newer version of Switchyard installs itself, and looking for one now.
import { useState } from "react";
import { Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import { bridge } from "../../lib/bridge";
import { useSettings } from "./draft";
import { Section } from "./fields";

interface Update { version: string; notes?: string }

export function UpdateSection() {
  const { draft, doctor, edit } = useSettings();
  const version = doctor?.version ?? "?";
  const [status, setStatus] = useState(`This is version ${version}.`);
  const [checking, setChecking] = useState(false);
  const [update, setUpdate] = useState<Update | null>(null);
  const [installing, setInstalling] = useState(false);
  const check = async () => {
    setChecking(true);
    setStatus("Checking…");
    try {
      const found = await bridge.invoke<Update>("update_check");
      if (!found) {
        setStatus(`Version ${version} is the newest.`);
      } else {
        setStatus(`Version ${found.version} is available.${found.notes ? ` ${String(found.notes).split("\n")[0]!.slice(0, 160)}` : ""}`);
        // The button that installs it takes the place of the one that looked for it.
        setUpdate(found);
      }
    } catch (err) {
      setStatus(String((err as Error)?.message ?? err));
    }
    setChecking(false);
  };
  const install = async () => {
    setInstalling(true);
    setStatus("Downloading and installing. Switchyard restarts when it is done.");
    try {
      await bridge.invoke("update_install");
    } catch (err) {
      setStatus(String((err as Error)?.message ?? err));
      setInstalling(false);
    }
  };
  return (
    <Section id="updates" title="Updates" grow={false} text="Switchyard looks for a newer version when it starts and every few hours. Downloads are verified against the project's key before they run. The Android app updates itself from this computer, so it follows along.">
      <div className="table-box">
        <div className="set-row"><div className="text"><h2>Install updates automatically</h2><p>A newer version is installed by itself when no task is running and this window is closed. Turned off, you are told about it and install it here.</p></div>
          <Toggle checked={draft.config.auto_update !== false} onChange={(value) => edit((d) => { d.config.auto_update = value; })} label="Install updates automatically" /></div>
        <div className="set-row"><div className="text"><h2>Version</h2><p>{status}</p></div>
          <div className="row">
            {update
              ? <button className="small primary" disabled={installing} onClick={() => void install()}>{`Install ${update.version}`}</button>
              : <button className="small" disabled={checking} onClick={() => void check()}><Icon name="refresh" size={14} />Check for updates</button>}
          </div></div>
      </div>
    </Section>
  );
}
