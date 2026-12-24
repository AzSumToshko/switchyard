// Sleep and wake (src/power.ts): putting this computer to sleep, letting the phone wake it, and
// the wake relay that does that while the phone is away from home. Shown in Settings, Phone, and
// as one line of Health. Reading which adapters can wake the computer takes Windows a few seconds,
// so these rows draw at once and fill in when the answer comes.
import { useEffect, useRef, useState } from "react";
import { attempt, confirmAction, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { useSettings } from "./draft";
import { HealthRow } from "./fields";

/** GET /power, as far as these rows read it. */
interface WakeInfo {
  adapter?: { name: string; mac: string };
  ready: boolean;
  problems: string[];
  fix?: string;
  relay: { url: string; configured: boolean };
  refusal?: string;
}

const UNKNOWN = "Could not find out. The background service may be older than this window.";

/** Asks Windows, through the user's approval, to let the adapter wake the computer. */
export async function fixWake(after?: () => void): Promise<void> {
  const done = await attempt(() => bridge.post<{ ready?: boolean }>("/power/fix"));
  if (!done) return;
  if (done.ready) {
    toast("This computer can be woken already.");
    after?.();
    return;
  }
  toast("Approve the prompt Windows shows. This page updates when Windows has the change.");
  // The script runs only after the prompt is approved, and changing the adapter takes a few
  // seconds more, so Windows is asked again for a while until it says the computer can be woken.
  for (let tries = 0; tries < 30; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const info = await bridge.get<WakeInfo>("/power?fresh=1").catch(() => null);
    if (info?.ready && !info.fix) {
      toast("This computer can be woken from the phone now.");
      break;
    }
  }
  after?.();
}

/** Puts the computer to sleep, asking first; asks again, saying why, when work would be cut off. */
export async function sleepComputer(): Promise<void> {
  const info = await attempt(() => bridge.get<WakeInfo>("/power"));
  if (!info) return;
  const ahead = info.ready ? "The phone app can wake it again." : "The phone cannot wake it yet; see Settings, Health.";
  confirmAction(info.refusal ? "Sleep anyway?" : "Put this computer to sleep?", info.refusal ? `${info.refusal} ${ahead}` : `It goes to sleep in a few seconds. ${ahead}`, "Sleep", () =>
    attempt(() => bridge.post("/power/sleep", { force: true }), "Going to sleep"));
}

/** What /power says, once it has: null while Windows is still being asked, "failed" when it could not be read. */
function usePower(): WakeInfo | "failed" | null {
  return usePowerNow()[0];
}

/** The same, with a way to ask Windows again (`fresh`), for the row that changes what Windows says. */
function usePowerNow(): [WakeInfo | "failed" | null, () => void] {
  const [info, setInfo] = useState<WakeInfo | "failed" | null>(null);
  const gone = useRef(false);
  const load = (fresh: boolean) => { bridge.get<WakeInfo>(fresh ? "/power?fresh=1" : "/power").then((found) => { if (!gone.current) setInfo(found); }).catch(() => { if (!gone.current) setInfo("failed"); }); };
  useEffect(() => {
    gone.current = false;
    load(false);
    return () => { gone.current = true; };
  }, []);
  return [info, () => load(true)];
}

/** The Health line: whether the phone can wake this computer, and the fix when it cannot. */
export function WakeHealthRow() {
  // Only this row is read again after "Allow waking", so unsaved changes elsewhere on the page stay.
  const [info, reload] = usePowerNow();
  if (info === null) return <HealthRow ok={null} title="Wake from the phone" text="Checking which network adapter can wake this computer…" />;
  // An answer that is not what /power sends (an older service) reads as not knowing, as a failed request does.
  if (info === "failed" || !Array.isArray(info.problems)) return <HealthRow ok={null} title="Wake from the phone" text={UNKNOWN} />;
  const name = info.adapter ? `${info.adapter.name} (${info.adapter.mac})` : "";
  const good = info.ready && !info.problems.length;
  const text = good
    ? `${name} wakes this computer from sleep when the phone sends a magic packet. To wake it after a full shut down as well, turn on Wake on LAN in the BIOS and turn off fast startup in Windows.`
    : `${info.problems.join(" ")}${info.fix ? " Allowing it needs an administrator: Windows asks once." : ""}`;
  return <HealthRow ok={good ? true : info.adapter ? false : null} title="Wake from the phone" text={text}
    action={info.fix ? <button className="small" title={info.fix} onClick={() => void fixWake(reload)}>Allow waking</button> : null} />;
}

/** Settings, Phone: sleeping, and the wake relay for when the phone is away. Saved on their own, not with Save changes. */
export function WakeRows() {
  const info = usePower();
  const url = useRef<HTMLInputElement>(null);
  const secret = useRef<HTMLInputElement>(null);
  const [configured, setConfigured] = useState(false);
  const known = info !== null && info !== "failed" && Array.isArray(info.problems) && Boolean(info.relay) ? info : null;
  useEffect(() => {
    if (!known) return;
    if (url.current) url.current.value = known.relay.url;
    setConfigured(known.relay.configured);
  }, [known]);
  const status = info === null ? "Checking…"
    : !known ? UNKNOWN
    : !known.adapter ? known.problems.join(" ")
    : known.ready ? `The phone wakes it through ${known.adapter.name} (${known.adapter.mac}) on the home Wi-Fi${known.relay.configured ? ", and through the relay when away" : ""}. Open the Switchyard app once while the computer is on, so it learns how.`
    : `The phone cannot wake it yet: ${known.problems.join(" ")} See Health.`;
  return (
    <>
      <div className="set-row"><div className="text"><h2>Sleep and wake</h2>
        <p>{status}</p>
        <div className="row margin-top-8px"><button className="small" onClick={() => void sleepComputer()}>Sleep now</button></div></div>
      </div>
      <div className="set-row"><div className="text"><h2>Wake relay</h2>
        <p>A small program on a machine that is always on, on the same network as this computer, sends the wake-up for the phone when it is away from home. Install it with tools/wake-relay/install.sh, which fills these in. At home the phone wakes the computer itself.</p>
        <div className="row set-inline margin-top-8px">
          <label className="field"><span className="label">Relay address</span>
            <input ref={url} placeholder="http://100.101.102.103:47619" spellCheck={false} /></label>
          <label className="field short"><span className="label">Relay secret</span>
            <input ref={secret} type="password" placeholder={configured ? "Saved; type to replace" : ""} autoComplete="off" spellCheck={false} /></label>
          <button className="small" onClick={async () => {
            const address = url.current?.value ?? "";
            const saved = await attempt(() => bridge.post<{ configured: boolean }>("/power/relay", { url: address, secret: secret.current?.value ?? "" }), address.trim() ? "Wake relay saved" : "Wake relay removed");
            if (saved) { if (secret.current) secret.current.value = ""; setConfigured(Boolean(saved.configured)); }
          }}>Save</button>
          <button className="small" onClick={async () => { const result = await attempt(() => bridge.post<{ message: string }>("/power/relay/test")); if (result) toast(result.message); }}>Test</button>
        </div></div>
      </div>
    </>
  );
}
