// Settings, Phone: the page a paired phone opens, pairing, push notifications, seeing the screen,
// the folders open to the phone, and the phones that are paired.
import { useEffect, useState } from "react";
import { IconButton, Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction, copyText, openDialog } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { formatAgo, formatSpan } from "../../lib/format";
import { useNow } from "../../lib/store";
import { SettingRow } from "./controls";
import { useSettings } from "./draft";
import { Section } from "./fields";
import { WakeRows } from "./power";
import { shieldWait, useScreenShield } from "./shield";

interface Device { id: string; name: string; app?: boolean; createdAt: number; lastSeen: number }
interface Pairing { code: string; url: string; expiresAt: number }

/** The folders a phone may start tasks in, each removable, and one more added with the folder picker. */
function RootList() {
  const { draft, edit } = useSettings();
  const roots = draft.config.remote.roots ?? [];
  return (
    <div className="stack gap-6px margin-top-8px">
      {roots.map((path, index) => (
        <div key={path} className="row"><span className="mono grow truncate" title={path}>{path}</span>
          <IconButton icon="x" label={`Remove ${path}`} onClick={() => edit((d) => { d.config.remote.roots.splice(index, 1); })} /></div>
      ))}
      <div className="row"><button className="small" onClick={async () => {
        const picked = await bridge.pickFolder("");
        if (picked) edit((d) => { const list = (d.config.remote.roots ??= []); if (!list.includes(picked)) list.push(picked); });
      }}><Icon name="folder" size={14} />Add a folder</button></div>
    </div>
  );
}

/** The paired phones, each with when it was last used, and a way to forget just that one. */
function DeviceList() {
  const [devices, setDevices] = useState<Device[] | null>(null);
  useEffect(() => {
    let gone = false;
    bridge.get<Device[]>("/remote/devices").then((found) => { if (!gone) setDevices(found); }).catch(() => { if (!gone) setDevices([]); });
    return () => { gone = true; };
  }, []);
  return (
    <div className="set-row"><div className="text"><h2>Paired phones</h2>
      {devices === null ? <p className="muted">Loading…</p> : devices.length ? (
        <div className="stack gap-6px margin-top-8px">
          {devices.map((device) => (
            <div key={device.id} className="row">
              <Icon name="phone" size={14} /><span className="grow">{device.name}{device.app ? <span className="faint"> · app</span> : null}<span className="faint">{` · paired ${formatAgo(device.createdAt)}, last used ${formatAgo(device.lastSeen)}`}</span></span>
              <button className="small" onClick={() => confirmAction(`Forget ${device.name}?`, "It has to be paired again before it can open the page. Other phones stay paired.", "Forget", async () => {
                const left = await attempt(() => bridge.post<Device[]>("/remote/devices/forget", { id: device.id }), `${device.name} forgotten`);
                if (left) setDevices(left);
              })}>Forget</button>
            </div>
          ))}
        </div>
      ) : <p>No phone is paired.</p>}
    </div></div>
  );
}

function PairDialog({ pairing, close, done }: { pairing: Pairing; close: () => void; done: () => void }) {
  const now = useNow();
  // Anyone holding the code within its time can pair a phone: no screen picture shows it, so it is
  // drawn only once the window is hidden from them.
  const shield = useScreenShield();
  const base = pairing.url.split("/pair")[0];
  return (
    <>
      <div className="dialog-head"><h1 className="grow" id="dialog-title">Pair a phone</h1><IconButton icon="x" label="Close (Esc)" onClick={close} /></div>
      <div className="dialog-body">
        <p className="muted">On a phone that is on your tailnet, open this address and type the code. The page also offers the Android app, which asks for the same address when it first starts.</p>
        <div className="pair-box"><div className="mono selectable">{base}</div>{shield === "hidden" ? <div className="pair-code num selectable">{pairing.code}</div> : <div className="muted">{shieldWait(shield)}</div>}</div>
        <p className="note"><span className="num">{pairing.expiresAt > now ? `Valid for ${formatSpan(pairing.expiresAt - now)}, for one phone.` : "This code has expired. Close and make a new one."}</span> Screen pictures and recordings leave this window out while the code is shown.</p>
      </div>
      <div className="dialog-foot">
        <button title="A link that fills the code in. Send it to yourself only by a private channel." onClick={() => void copyText(pairing.url, "Link copied")}><Icon name="copy" size={14} />Copy link with code</button>
        <span className="grow" /><button className="primary" onClick={() => { close(); done(); }}>Done</button>
      </div>
    </>
  );
}

/** Makes a pairing code and shows it. `done` runs when the dialog is closed with Done: the page reads the paired phones again. */
export async function pairPhone(done: () => void): Promise<void> {
  const pairing = await attempt(() => bridge.post<Pairing>("/remote/pair"));
  if (!pairing?.code) return;
  openDialog((close) => <PairDialog pairing={pairing} close={close} done={done} />, "medium");
}

export function PhoneSection() {
  const { draft, loaded, doctor, edit, reload } = useSettings();
  const config = draft.config;
  // What is said about the page is what is in force: the loaded settings, not a switch flipped since.
  const saved = loaded.config;
  const remote = doctor?.remote ?? {};
  const live = saved.remote.enabled && remote.url;
  // The saved token is never put into the field, where the field's own button or a screen picture
  // could show it: the field holds only what is typed now, and an empty field keeps the saved one.
  const tokenKept = Boolean(saved.notify_token);
  const tokenGone = tokenKept && !config.notify_token;
  const tokenShown = config.notify_token && config.notify_token !== saved.notify_token ? config.notify_token : "";
  const pairedText = remote.paired ? `${remote.paired} ${remote.paired === 1 ? "phone is" : "phones are"} paired.` : "No phone is paired yet.";
  return (
    <Section id="phone" title="Phone" grow={false} text="Run your agents from the phone."
      more={["The page is served on this computer's Tailscale address only, to phones you pair.", "A paired phone can start, steer, pause, resume, stop and kill tasks, answer permission requests, read the whole conversation, see the changes and pictures, commit, and carry on conversations started elsewhere.", "It works in projects this computer knows and in the folders you open to it below.", "It can also change settings, unless you turn that off below. What gives agents more freedom, or lets more leave this computer, can only be turned down there and never up."]}>
      <div className="table-box">
        <div className="set-row"><div className="text"><h2>Phone page</h2>
          <p>{!remote.tailscale ? "Tailscale is not connected on this computer." : saved.remote.enabled ? (remote.url ? `On at ${remote.url}. ${pairedText}` : remote.reason ?? "Save to turn it on.") : "Off."}</p>
          {live ? (
            <div className="row margin-top-8px">
              <button className="small" onClick={() => void pairPhone(reload)}><Icon name="plus" size={14} />Pair a phone</button>
              {remote.paired ? <button className="small" onClick={() => confirmAction("Forget every paired phone?", "Each phone has to be paired again before it can open the page.", "Forget phones", async () => { if (await attempt(() => bridge.post("/remote/unpair"), "Phones forgotten")) reload(); })}>Forget paired phones</button> : null}
            </div>
          ) : null}</div>
          <Toggle checked={config.remote.enabled === true} onChange={(value) => edit((d) => { d.config.remote.enabled = value; })} label="Phone page" /></div>
        <div className="set-row"><div className="text"><h2>Push notifications</h2>
          <p>The address of an ntfy topic, on your own server or on ntfy.sh. Switchyard posts there when a task finishes, fails or needs approval. Task titles are part of the message, so use a server that asks for a token, or a topic only you know.</p>
          <div className="row set-inline margin-top-8px">
            <label className="field"><span className="label">Topic address</span>
              <input value={config.notify_url ?? ""} placeholder="https://ntfy.example.com/my-topic" spellCheck={false} onChange={(event) => { const value = event.target.value.trim(); edit((d) => { d.config.notify_url = value; }); }} /></label>
            <label className="field short"><span className="label">Access token (optional)</span>
              <input type="password" value={tokenShown} placeholder={tokenKept ? (tokenGone ? "Removed when you save" : "Saved; type a new one to replace it") : ""} autoComplete="off" spellCheck={false}
                onChange={(event) => { const value = event.target.value.trim(); edit((d) => { d.config.notify_token = value || (saved.notify_token ?? ""); }); }} /></label>
            {tokenKept && !tokenGone ? <button className="small" onClick={() => edit((d) => { d.config.notify_token = ""; })}>Remove token</button> : null}
            <button className="small" disabled={!saved.notify_url} title="Save first, then send a test" onClick={() => void attempt(() => bridge.post("/notify-test"), "Test sent")}>Send test</button>
          </div></div></div>
        <div className="set-row"><div className="text"><h2>See the screen from the phone</h2>
          <p>Lets a paired phone take a picture of this computer's screens when you ask, and lets tasks photograph the screen when they finish. Nothing is recorded; a picture is taken only on request. Anyone holding a paired phone can see what is on the screen, so leave this off if others use this computer.</p></div>
          <Toggle checked={config.remote.screen === true} onChange={(value) => edit((d) => { d.config.remote.screen = value; })} label="See the screen from the phone" /></div>
        <SettingRow k="remote.settings" />
        <div className="set-row"><div className="text"><h2>Folders open to the phone</h2>
          <p>Besides the projects Switchyard already knows, a phone may start tasks in these folders and the folders inside them. Nothing outside them can be chosen.</p>
          <RootList /></div></div>
        <SettingRow k="remote.device_days" text="A phone that has not opened the page for this long has to be paired again." />
        {/* Sleep and wake, and the wake relay (power.tsx). Saved on their own, not with Save changes. */}
        <WakeRows />
        {remote.paired ? <DeviceList /> : null}
      </div>
    </Section>
  );
}
