// The kill switch: one button that stops every agent, and the one that lets them go on. The
// section in Settings, and the small row in the sidebar that is there on every page.
import { useEffect, useState } from "react";
import { Icon } from "../../components/icons";
import { attempt } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { formatClock } from "../../lib/format";
import { createStore, useStore } from "../../lib/store";
import type { PolicyService } from "../../../../src/policygate";
import { Section } from "./fields";

/** GET /policy/frozen: since when, why, and which tasks were paused by it. */
type Frozen = ReturnType<PolicyService["freeze"]>;

/** `known` is false until the daemon has said; an older one has no kill switch and never does. */
const stop = createStore({ known: false, frozen: null as Frozen | null, busy: false });

async function look(): Promise<void> {
  try {
    const answer = await bridge.get<{ frozen?: Frozen | null } | null>("/policy/frozen");
    // Pressed while this was on its way: what it says may already be old.
    if (stop.get().busy) return;
    if (!answer || !("frozen" in answer)) return stop.set({ known: false, frozen: null });
    const frozen = answer.frozen ?? null;
    if (JSON.stringify(frozen) !== JSON.stringify(stop.get().frozen) || !stop.get().known) stop.set({ known: true, frozen });
  } catch {
    // Not answering: the page says so elsewhere, and what was known last stays.
  }
}

async function press(frozen: boolean, reason = ""): Promise<void> {
  stop.set({ busy: true });
  await attempt(() => bridge.post("/tools/freeze", frozen ? { frozen, ...(reason ? { reason } : {}) } : { frozen }), frozen ? "All agents are stopped" : "Agents may go on");
  stop.set({ busy: false });
  await look();
}

/** In the sidebar on every page. It also keeps what is shown current: the command line and Jarvis can press the switch too. */
export function StopRow() {
  const { known, frozen, busy } = useStore(stop, (state) => state);
  useEffect(() => {
    void look();
    const timer = setInterval(() => { if (!document.hidden) void look(); }, 3000);
    return () => clearInterval(timer);
  }, []);
  if (!known) return null;
  return (
    <button className={`side-stop${frozen ? " stopped" : ""}`} disabled={busy} onClick={() => void press(!frozen)}
      title={frozen ? `All agents are stopped${frozen.reason ? `: ${frozen.reason}` : ""}. Click to let them go on.` : "Pauses every task and lets agents only look at things, until you let them go on."}>
      <Icon name={frozen ? "play" : "stop"} />
      <span className="grow truncate">{frozen ? "Stopped. Let them go on" : "Stop all agents"}</span>
    </button>
  );
}

function StoppedText({ frozen }: { frozen: Frozen }) {
  const count = frozen.paused?.length ?? 0;
  return <p>{`Since ${formatClock(frozen.since)}${frozen.reason ? `: ${frozen.reason}` : ""}. ${count ? `${count} ${count === 1 ? "task is" : "tasks are"} paused and will go on where ${count === 1 ? "it" : "they"} stopped.` : "No task was running."}`}</p>;
}

export function StopSection() {
  const { known, frozen, busy } = useStore(stop, (state) => state);
  const [reason, setReason] = useState("");
  const go = () => void press(true, reason.trim()).then(() => setReason(""));
  return (
    <Section id="stop" title="Stop all agents" text="Pauses every task and starts no new one."
      more={["Agents you started yourself may only look at things.", "It stays this way, also after a restart, until you let them go on."]}>
      <div className={`table-box${frozen ? " stop-on" : ""}`}>
        {!known ? <div className="set-row"><div className="text"><p>Not available. The background service may be older than this window.</p></div></div>
          : frozen ? (
            <div className="set-row">
              <span className="status bad"><Icon name="alert" /></span>
              <div className="text" role="status"><h2>All agents are stopped</h2><StoppedText frozen={frozen} /></div>
              <button className="primary" disabled={busy} onClick={() => void press(false)}><Icon name="play" />Let them go on</button>
            </div>
          ) : (
            <div className="set-row">
              <span className="status ok"><Icon name="checkCircle" /></span>
              <div className="text"><h2>Agents may work</h2><p>You can say why you stop them. The agents are told.</p></div>
              <input className="stop-reason" aria-label="Why, if you want to say" placeholder="Reason (optional)" maxLength={200} value={reason} onChange={(event) => setReason(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") go(); }} />
              <button className="danger" disabled={busy} onClick={go}><Icon name="stop" />Stop all agents</button>
            </div>
          )}
      </div>
    </Section>
  );
}
