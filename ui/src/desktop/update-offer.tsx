// A newer version of Switchyard itself.
//
// Opening the window is when a newer version is offered: a dialog with what changed and a button
// that installs it. "Later" holds for a day. The app also asks once per version on its own, from
// the tray (keep_updated in app/src/main.rs). Nothing installs unasked unless "Install updates
// automatically" is on in Settings, and then only once this window is closed, no task is running
// and nothing runs in a terminal.
import { useState } from "react";
import { dialogOpen, openDialog } from "../components/overlay";
import { bridge } from "../lib/bridge";
import { saved } from "../lib/storage";
import { app } from "./state";

interface Update { version: string; current: string; notes?: string }

function UpdateDialog({ update, working, close }: { update: Update; working: number; close: () => void }) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState(working
    ? `${working === 1 ? "A task is" : `${working} tasks are`} still running. Update when ${working === 1 ? "it has" : "they have"} finished.`
    : "It takes a moment, and Switchyard restarts by itself when it is done.");
  const notes = String(update.notes ?? "").split("\n").map((line) => line.trim()).filter(Boolean).slice(0, 4).join(" ").slice(0, 320);
  const install = async () => {
    setBusy(true);
    setStatus("Downloading and installing. Switchyard restarts when it is done.");
    try {
      await bridge.invoke("update_install");
    } catch (err) {
      setStatus(String((err as Error)?.message ?? err));
      setBusy(false);
    }
  };
  return (
    <>
      <div className="dialog-body">
        <h1 id="dialog-title">{`Version ${update.version} is available`}</h1>
        <p className="muted">{`You have ${update.current}.${notes ? ` ${notes}` : ""}`}</p>
        <p className="muted">{status}</p>
      </div>
      <div className="dialog-foot">
        <span className="grow" />
        <button disabled={busy} onClick={() => { saved.set("updateLater", { version: update.version, at: Date.now() }); close(); }}>Later</button>
        <button className="primary" id="update-yes" autoFocus disabled={busy} onClick={() => void install()}>Update now</button>
      </div>
    </>
  );
}

export async function offerUpdate(): Promise<void> {
  if (dialogOpen()) return;
  let update: Update | null = null;
  try { update = await bridge.invoke<Update>("update_check"); } catch { return; }
  if (!update || dialogOpen()) return;
  const later = saved.get<{ version: string; at: number } | null>("updateLater", null);
  if (later?.version === update.version && Date.now() - later.at < 86_400_000) return;
  const working = app.get().tasks.filter((task) => ["queued", "running", "needs_approval"].includes(task.status)).length;
  const found = update;
  openDialog((close) => <UpdateDialog update={found} working={working} close={close} />, "confirm");
}
