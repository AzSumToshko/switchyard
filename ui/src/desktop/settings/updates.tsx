// Settings, Updates: whether a newer version of Switchyard installs itself or asks first, looking
// for one now, and the licence with where the source is (SOURCE.md) and what else the app carries.
import { useState } from "react";
import { Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt } from "../../components/overlay";
import { bridge, inApp } from "../../lib/bridge";
import { SettingRow } from "./controls";
import { useSettings } from "./draft";
import { Section } from "./fields";

interface Update { version: string; notes?: string }

/** Where the installers are, each with the source it was built from. */
const RELEASES = "https://github.com/AzSumToshko/switchyard-releases/releases";
const openReleases = () => attempt(async () => { if (inApp) await bridge.invoke("open_link", { url: RELEASES }); else window.open(RELEASES, "_blank", "noopener,noreferrer"); });
/** The list of the other software inside Switchyard and their licences, installed beside the app. */
const openNotices = () => attempt(() => bridge.invoke("open_notices"));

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
    <Section id="updates" title="Updates" keys={["auto_update", "updates.auto", "updates.check_hours"]} text="Switchyard looks for a newer version when it starts and every few hours, and asks before installing it."
      more={["Downloads are verified against the project's key before they run.", "The Android app updates itself from this computer, so it follows along."]}>
      <div className="table-box">
        <div className="set-row"><div className="text"><h2>Install updates automatically</h2><p>A newer version is installed without asking once this window is closed, no task is running and nothing runs in a terminal. Turned off, Switchyard asks first, and you can also install it here.</p></div>
          <Toggle checked={draft.config.auto_update === true} onChange={(value) => edit((d) => { d.config.auto_update = value; })} label="Install updates automatically" /></div>
        <SettingRow k="updates.auto" title="Keep the agents' tools current" />
        <SettingRow k="updates.check_hours" />
        <div className="set-row"><div className="text"><h2>Version</h2><p>{status}</p></div>
          <div className="row">
            {update
              ? <button className="small primary" disabled={installing} onClick={() => void install()}>{`Install ${update.version}`}</button>
              : <button className="small" disabled={checking} onClick={() => void check()}><Icon name="refresh" size={14} />Check for updates</button>}
          </div></div>
        <div className="set-row"><div className="text"><h2>Licence and source</h2><p>Switchyard is free software under the GNU General Public License, version 3 or later, and comes with no warranty. Each version on the releases page has its complete source attached, next to the installer. It also carries other free software, listed with their licences.</p></div>
          <div className="row">
            {inApp && <button className="small" onClick={() => void openNotices()}>Licences</button>}
            <button className="small" onClick={() => void openReleases()}><Icon name="globe" size={14} />Releases page</button>
          </div></div>
      </div>
    </Section>
  );
}
