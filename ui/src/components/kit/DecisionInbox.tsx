// What waits for the user, each with its answers as buttons. An answered row says what was
// answered for a moment, then folds away. Ported from affectUI's decision-inbox (MIT, Copyright
// (c) 2026 Florian Höller (adfects); ui/NOTICE.md). There an answer counts at once; here only when the
// daemon has taken it, and a question may have more than two answers.
import { useEffect, useRef, useState } from "react";
import { Icon } from "../icons";

export interface Answer {
  label: string;
  look?: "primary" | "danger";
  /** Resolves to whether the answer was taken. An answer that only opens something else leaves this out. */
  send?: () => Promise<boolean>;
  open?: () => void;
}
export interface Decision {
  id: string;
  title: string;
  /** Who asks, and about what. */
  from: string;
  detail?: string;
  answers: Answer[];
}

/** How long an answered row stays to be read, and how long it takes to fold (kit.css), in ms. */
const READ_MS = 1100, FOLD_MS = 320;

export function DecisionInbox({ decisions }: { decisions: Decision[] }) {
  // Answered rows are held here until they have folded away: the daemon stops listing them at once.
  const [answered, setAnswered] = useState<Record<string, { decision: Decision; label: string; at: number; stage: "said" | "folding" | "gone" }>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  const later = (ms: number, run: () => void) => { const timer = setTimeout(() => { timers.current.delete(timer); run(); }, ms); timers.current.add(timer); };

  const give = async (decision: Decision, answer: Answer, at: number) => {
    if (!answer.send) { answer.open?.(); return; }
    if (busy) return;
    setBusy(decision.id);
    const taken = await answer.send().catch(() => false);
    setBusy(null);
    if (!taken) return;
    const stage = (to: "said" | "folding" | "gone") => setAnswered((all) => ({ ...all, [decision.id]: { decision, label: answer.label, at, stage: to } }));
    stage("said");
    later(READ_MS, () => stage("folding"));
    later(READ_MS + FOLD_MS, () => stage("gone"));
  };

  const waiting = decisions.filter((decision) => !answered[decision.id]);
  // An answered row keeps the place it had.
  const rows = [...waiting];
  for (const held of Object.values(answered).sort((a, b) => a.at - b.at)) if (held.stage !== "gone") rows.splice(held.at, 0, held.decision);
  return (
    <section className="kit-tray" aria-label="Waiting for you">
      <header className={waiting.length ? "warn" : "ok"} aria-live="polite">
        <Icon name={waiting.length ? "alert" : "checkCircle"} />
        <h2>{waiting.length ? `${waiting.length} ${waiting.length === 1 ? "needs" : "need"} your answer` : "Nothing needs your answer"}</h2>
      </header>
      <div className="kit-sheet kit-inbox">
        {rows.length ? rows.map((decision, index) => {
          const done = answered[decision.id];
          return (
            <div key={decision.id} className={`item ${done?.stage === "folding" ? "gone" : ""}`} inert={done?.stage === "folding"}>
              <div className="clip"><div className="in">
                <div className="who">{decision.from}</div>
                <div className="title selectable">{decision.title}</div>
                {decision.detail && decision.detail !== decision.title ? <div className="detail selectable">{decision.detail}</div> : null}
                <div className="answers">
                  {done ? <span className="status ok" role="status"><Icon name="checkCircle" />{done.label}</span>
                    : decision.answers.map((answer, at) => <button key={at} className={`small ${answer.look ?? ""}`} disabled={busy === decision.id} onClick={() => void give(decision, answer, index)}>{answer.label}</button>)}
                </div>
              </div></div>
            </div>
          );
        }) : <p className="note">Questions and permission requests from agents show up here.</p>}
      </div>
    </section>
  );
}
