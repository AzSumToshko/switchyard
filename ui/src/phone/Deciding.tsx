// Deciding on a result: applying or discarding work that waits in a copy, asking another agent for
// a review, sending a review's findings back, stopping a review loop, and choosing between two
// agents that did the same work.
import { useState } from "react";
import { cap } from "../lib/format";
import { api, message, type Made, type TaskDetail } from "./api";
import { Clip, Composer, Fact, join, Sheet, Who } from "./parts";
import { act, ask, load, openTask, setCompose, setOpen, toast, type Open, type Ui } from "./state";
import { money, openChanges, useRead, type Rival } from "./see";
import { count, lasted, STATUS, taskTone, tokens } from "./words";

const after = (id: string) => (result: unknown) => { if (result !== undefined) void openTask(id); };

/** Discard and Apply for work that waits in a copy of its own. Discarding is asked about first: it cannot be brought back. */
export function DecideButtons({ t }: { t: TaskDetail }) {
  if (!t.canDecide) return null;
  return <>
    <button className="b no" onClick={() => ask("Discard this work? It cannot be brought back.", "Discard", () => act("POST", `/tasks/${t.id}/discard`, {}, "Discarded").then(after(t.id)))}>Discard</button>
    <button className="b go" onClick={() => void act("POST", `/tasks/${t.id}/apply`, {}, "Applied to the project").then(after(t.id))}>Apply to project</button></>;
}

// ---- the build, review and fix loop ----
const LOOP: Record<string, string> = { building: "Building", reviewing: "Being reviewed", fixing: "Fixing what the review found", ready: "Reviewed and ready", exhausted: "Out of rounds, findings remain", stopped: "Review loop stopped" };

export function LoopCard({ t }: { t: TaskDetail }) {
  const loop = t.pipeline;
  if (!loop) return null;
  const going = ["building", "reviewing", "fixing"].includes(loop.state);
  const reviewId = t.reviewId;
  return (
    <div className={"card" + (loop.state === "exhausted" ? " attn" : "")}><div className="t">{LOOP[loop.state] ?? loop.state}</div>
      <div className="m">{join(["Reviewed by " + cap(loop.reviewer), loop.round ? "fixes " + loop.round + " of " + loop.maxRounds : "up to " + count(loop.maxRounds, "round") + " of fixes"])}</div>
      {loop.note ? <div className="m">{loop.note}</div> : null}
      {reviewId || going ? <div className="btns">
        {going ? <button className="b no" onClick={() => ask("Stop the review loop? The task finishes what it is doing now, and nothing more goes back and forth.", "Stop the loop", () => act("POST", `/tasks/${t.id}/stop-loop`, {}, "Loop stopped").then((result) => { if (result !== undefined) void openTask(t.id, true); }))}>Stop the loop</button> : null}
        {reviewId ? <button className="b" onClick={() => void openTask(reviewId)}>Open the review</button> : null}</div> : null}
    </div>
  );
}

// ---- a review's findings, and sending them back ----
export function FindingsCard({ t }: { t: TaskDetail }) {
  const other = t.reviewed;
  if (!other) return null;
  const who = cap(other.agent);
  const send = () => ask(`Send these findings to ${who}? It continues the work it did and addresses them.`, "Send findings", async () => {
    // The same words the computer uses for this.
    const text = `${cap(t.agent)} reviewed your work on this task. Address its findings, then report what you changed and anything you disagree with.\n\nReview:\n${t.output}`;
    if (await act("POST", `/tasks/${other.id}/message`, { text }, "Findings sent") !== undefined) void openTask(other.id);
  }, "go");
  return (
    <div className="card"><div className="t">{"A review of: " + other.title}</div>
      {t.status === "done" && !other.canMessage ? <div className="m">{who + " cannot continue that work now: it is still running, or its copy is closed."}</div> : null}
      <div className="btns"><button className="b" onClick={() => void openTask(other.id)}>Open that task</button>
        {t.status === "done" && t.output && other.canMessage ? <button className="b go" onClick={send}>{"Send findings to " + who}</button> : null}</div></div>
  );
}

/** Asking for a review: who should do it, and what they should look at most closely. */
export function ReviewSheet({ s, open }: { s: Ui; open: Open & { kind: "review" } }) {
  const [agent, setAgent] = useState("auto");
  const name = "review" + open.id;
  const agents = (s.state?.agents ?? []).filter((one) => one.available);
  const start = async () => {
    const made = await act<Made>("POST", `/tasks/${open.id}/review`, { agent: agent === "auto" ? undefined : agent, note: (s.compose[name] || "").trim() || undefined }, "Review started");
    if (made?.id) { setCompose(name, ""); void openTask(made.id); }
  };
  return (
    <Sheet title="Have it reviewed" back={() => void openTask(open.id)} actions={<button className="b go" onClick={() => void start()}>Start the review</button>}>
      <div className="card"><div className="t">{open.title}</div><div className="m">The reviewer reads what was asked, the result and the changed files, then reports what it finds. It edits nothing.</div></div>
      <h2>Who</h2>
      <div className="chips" role="radiogroup" aria-label="Reviewer">{[{ id: "auto", label: "Choose for me" }, ...agents].map((one) => <button key={one.id} className={"chip" + (agent === one.id ? " on" : "")} role="radio" aria-checked={agent === one.id} onClick={() => setAgent(one.id)}>{one.label}</button>)}</div>
      <h2>What to look at most closely</h2>
      <Composer s={s} name={name} placeholder="Optional, for example: the error handling in the upload" />
    </Sheet>
  );
}

// ---- agents that did the same work, side by side ----
export function RivalsSheet({ s, open }: { s: Ui; open: Open & { kind: "rivals" } }) {
  const { data, error, again } = useRead<TaskDetail>(`/tasks/${open.id}`, 5000);
  const back = () => void openTask(open.id);
  const rivals = data?.rivals ?? [];
  const label = (r: Rival) => s.state?.agents.find((one) => one.id === r.agent)?.label ?? cap(r.agent);
  const waiting = rivals.filter((r) => r.active).length;
  const use = (r: Rival) => {
    const others = rivals.filter((other) => other.id !== r.id && other.copy === "active");
    ask(`Use ${label(r)}'s version? Its changes go into the project as uncommitted edits${others.length ? `, and the other ${others.length === 1 ? "version is" : "versions are"} discarded. That cannot be undone` : ""}.`, "Apply this one", async () => {
      if (await act("POST", `/tasks/${r.id}/apply`, {}) === undefined) return;
      // The choice is made by now; one that cannot be discarded is named, and the rest still go.
      const kept: string[] = [];
      for (const other of others) await api("POST", `/tasks/${other.id}/discard`, {}).catch((err) => { kept.push(`${label(other)}'s version was not discarded: ${message(err)}`); });
      toast(kept[0] ?? `Applied ${label(r)}'s version`);
      void load();
      void openTask(r.id);
    }, "go");
  };
  return (
    <Sheet title="Compare" back={back}>
      <div className="m" style={{ margin: "4px 4px 12px" }}>{open.title}</div>
      {error && !data ? <div className="card attn"><div className="t">Could not be read</div><div className="m">{error}</div><div className="btns"><button className="b" onClick={again}>Try again</button></div></div> : null}
      {!data && !error ? <div className="empty">Loading…</div> : null}
      {waiting ? <div className="m cap">{waiting === rivals.length ? "They are still working." : "One is still working. Its result may change what you choose."}</div> : null}
      {rivals.map((r) => <div key={r.id} className="card rival">
        <div className="row"><Who id={r.agent} /><div className="grow"><div className="t">{label(r)}</div><div className="m one">{join([STATUS[r.status] || r.status, r.model])}</div></div><span className={"dot " + taskTone(r)} /></div>
        <div className="stats">
          <div><b>{r.startedAt ? lasted((r.endedAt ?? Date.now()) - r.startedAt) : "–"}</b><small>Time</small></div>
          <div><b>{r.files}</b><small>{r.files === 1 ? "File" : "Files"}</small></div>
          <div><b>{tokens(r.tokens).replace(" tokens", "") || "–"}</b><small>Tokens</small></div>
          {r.cost ? <div><b>{money(r.cost)}</b><small>Cost</small></div> : null}
          {r.check ? <div><b className={r.check === "passed" ? "okc" : r.check === "failed" ? "bad" : ""}>{r.check === "passed" ? "Passed" : r.check === "failed" ? "Failed" : "…"}</b><small>Check</small></div> : null}</div>
        {r.summary ? <div className="m">{r.summary}</div> : null}
        {r.output ? <div className="own"><Clip s={s} name={"rival" + r.id} text={r.output} /></div> : null}
        {r.copy && r.copy !== "active" ? <Fact label="Version" value={cap(r.copy)} /> : null}
        <div className="btns"><button className="b" onClick={() => void openTask(r.id)}>Open</button><button className="b" disabled={!r.files} onClick={() => openChanges({ id: r.id, title: open.title })}>Changes</button></div>
        {r.decide ? <div className="btns" style={{ marginTop: "8px" }}><button className="b go" disabled={!r.files} onClick={() => use(r)}>Apply this one</button></div> : null}
      </div>)}
    </Sheet>
  );
}

export const openReview = (t: { id: string; title: string }): void => setOpen({ kind: "review", id: t.id, title: t.title });
export const openRivals = (t: { id: string; title: string }): void => setOpen({ kind: "rivals", id: t.id, title: t.title });
