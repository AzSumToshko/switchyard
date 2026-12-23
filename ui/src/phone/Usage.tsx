// Usage: how much of each agent's limits is used, and the versions of the agents' software.
import { cap } from "../lib/format";
import type { PhoneState } from "./api";
import { Who } from "./parts";
import { act } from "./state";
import { ago, span } from "./words";

const WORD: Record<string, string> = { "up-to-date": "Up to date", "update-available": "Update available", updating: "Updating…", waiting: "Waiting", failed: "Update failed", unknown: "Installed" };

// ---- versions (toolchain): the agents' software, read only; Update all is the one action ----
function Versions({ state }: { state: PhoneState }) {
  const v = state.versions;
  if (!v || !v.tools.length) return null;
  const behind = v.tools.filter((t) => t.state === "update-available" || t.state === "failed" || t.state === "waiting").length;
  return (
    <><h2>Versions</h2><div className="card">
      {v.tools.map((t) => <div key={t.id} style={{ marginBottom: "10px" }}>
        <div className="row"><span className="grow t">{t.label}</span><span className={"m" + (t.state === "failed" ? " warn" : "")}>{WORD[t.state] || t.state}</span></div>
        <div className="m">{(t.current ? "In use " + t.current : "Version unknown") + (t.latest ? " · newest " + t.latest : "")}</div>
        {t.detail ? <div className="m warn">{t.detail}</div> : null}</div>)}
      <div className="m">{(v.auto ? "Updated automatically when nothing uses them." : "Automatic updates are off.") + (v.checkedAt ? " Checked " + ago(v.checkedAt) + "." : "")}</div>
      {behind ? <div className="btns"><button className="b go" onClick={() => void act("POST", "/toolchain/update", {}, "Updating")}>{"Update all (" + behind + ")"}</button></div> : null}
    </div></>
  );
}

export function UsageView({ state }: { state: PhoneState }) {
  const list = state.usage.filter((u) => u.windows.length);
  if (!list.length) return <><div className="empty">No usage readings yet.</div><Versions state={state} /></>;
  return (
    <>
      {list.map((u) => <div key={u.provider} className="card" style={{ padding: "16px" }}>
        <div className="row"><Who id={u.provider} /><div className="grow t">{cap(u.provider)}</div>{u.status === "ok" ? null : <span className="tag">{u.status === "estimated" ? "estimated" : "last known reading"}</span>}</div>
        {u.windows.map((w, index) => { const pct = Math.round(w.used * 100); return (
          <div key={index} style={{ marginTop: "16px" }}>
            <div className="row"><span className="grow m">{w.label}</span><b>{pct + "%"}</b></div>
            <div className={"bar " + (w.used >= 0.9 ? "bad" : w.used >= 0.75 ? "warn" : "")}><i style={{ width: Math.min(100, pct) + "%" }} /></div>
            <div className="m" style={{ marginTop: "4px" }}>{w.resetsAt ? "Resets in " + span(w.resetsAt - Date.now()) : ""}</div>
            {w.exhaustsAt ? <div className="m warn">{"At this pace it is used up in " + span(w.exhaustsAt - Date.now())}</div> : null}</div>
        ); })}</div>)}
      <Versions state={state} />
    </>
  );
}
