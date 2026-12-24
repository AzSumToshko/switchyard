// What an agent is doing and has done: the line that says what it does right now, its own list of
// steps, and the whole conversation on a page that follows it as it arrives. A step opens to show
// what was run and what came back.
import { useEffect, useRef, useState } from "react";
import { RELAYED } from "../lib/format";
import type { LogEntry, TaskDetail } from "./api";
import { join, Sheet } from "./parts";
import { openTask, type Open } from "./state";
import { money, openOutput, useRead, type StepDetail, type Talk, type TalkEntry } from "./see";
import { count, lasted, tokens } from "./words";

const QUIET_MS = 120_000;
const mark = (status?: string) => (status === "failed" ? "✕" : status === "completed" ? "✓" : "…");

/** What a working task does right now, from the end of its conversation. Opens the whole of it. */
export function DoingNow({ t }: { t: TaskDetail }) {
  if (!t.canStop || t.status === "scheduled" || t.status === "queued" || t.status === "paused" || !t.log?.length) return null;
  const log = t.log.filter((entry) => entry.type === "tool" || entry.type === "text" || entry.type === "thought");
  const last: LogEntry | undefined = log.at(-1);
  if (!last) return null;
  const running = last.type === "tool" && last.status !== "completed" && last.status !== "failed";
  const since = last.t ? Date.now() - last.t : 0;
  return (
    <button className="card tap doing" onClick={() => openOutput(t)}>
      <span className="m">{running ? "Doing now" : last.type === "text" ? "Said last" : last.type === "thought" ? "Thinking" : "Did last"}{since > 5000 ? <em className={since > QUIET_MS && !running ? "warn" : ""}>{" · " + (running ? "for " + lasted(since) : lasted(since) + " ago")}</em> : null}</span>
      <span className="t two">{last.type === "thought" ? "Working out what to do" : last.text}</span>
      <span className="m under">Follow it live</span>
    </button>
  );
}

/** The agent's own list of what it means to do, as it keeps it. */
export function OwnSteps({ t }: { t: TaskDetail }) {
  if (!t.planSteps?.length) return null;
  const done = t.planSteps.filter((step) => step.status === "completed").length;
  return (
    <><h2>{"Its steps · " + done + " of " + t.planSteps.length + " done"}</h2>
      <div className="card">{t.planSteps.map((step, index) => <div key={index} className={"ownstep " + step.status}><span aria-hidden="true">{step.status === "completed" ? "✓" : step.status === "in_progress" ? "●" : "○"}</span>
        <span className="sr">{step.status === "completed" ? "Done: " : step.status === "in_progress" ? "Now: " : "To do: "}</span><span className="grow">{step.text}</span></div>)}</div></>
  );
}

/** What a step was called with is JSON; its fields are easier to read one below the other. */
function argLines(args: string): string {
  try {
    const read = JSON.parse(args) as unknown;
    if (read && typeof read === "object" && !Array.isArray(read)) return Object.entries(read).map(([key, value]) => key + ": " + (typeof value === "string" ? value : JSON.stringify(value))).join("\n");
  } catch { /* cut short, so not whole JSON any more: shown as it is */ }
  return args;
}

function Step({ id, entry }: { id: string; entry: TalkEntry }) {
  const [open, setOpened] = useState(false);
  const { data, error } = useRead<StepDetail>(open && entry.step ? `/tasks/${id}/step?id=${encodeURIComponent(entry.step)}` : null, 0, entry.status);
  const took = entry.endedAt && entry.endedAt - entry.t > 1000 ? lasted(entry.endedAt - entry.t) : "";
  return (
    <div className={"toolstep" + (entry.status === "failed" ? " failed" : "")}>
      <button aria-expanded={open} onClick={() => setOpened(!open)}><span className="mark" aria-label={entry.status === "failed" ? "Failed" : entry.status === "completed" ? "Done" : "Running"}>{mark(entry.status)}</span><span className={open ? "grow whole" : "grow one"}>{entry.text}</span>{took ? <small>{took}</small> : null}</button>
      {open ? <div className="inside">
        {!entry.opens ? <div className="m">Nothing more was kept of this step.</div> : error ? <div className="m warn">{error}</div> : !data ? <div className="m">Loading…</div> : <>
          {data.command && data.command !== data.text ? <><div className="m">Command</div><pre className="detail">{data.command}</pre></> : null}
          {data.args ? <><div className="m">Called with</div><pre className="detail">{argLines(data.args)}</pre></> : null}
          {data.result ? <><div className="m">What came back</div><pre className="detail tall">{data.result}</pre></> : null}
          {!data.command && !data.args && !data.result ? <div className="m">Nothing more was kept of this step.</div> : null}</>}
      </div> : null}
    </div>
  );
}

/** Something Switchyard said to the agent, not the user: one line, opening to the whole message. */
function Relayed({ entry }: { entry: TalkEntry }) {
  const [open, setOpened] = useState(false);
  return <div className="toolstep"><button aria-expanded={open} onClick={() => setOpened(!open)}><span className="mark" aria-hidden="true">↻</span><span className={open ? "grow whole" : "grow one"}>{RELAYED[entry.from!] ?? "A message from Switchyard"}</span></button>{open ? <div className="inside"><pre className="detail tall">{entry.text}</pre></div> : null}</div>;
}

/** The whole conversation of a task. It is read again while the agent works, and stays at its end unless the user scrolled up. */
export function OutputSheet({ open }: { open: Open & { kind: "output" } }) {
  const [last, setLast] = useState(60);
  const [thinking, setThinking] = useState(false);
  const { data: talk, error, again } = useRead<Talk>(`/tasks/${open.id}/log?last=${last}`, 2000);
  const end = useRef<HTMLDivElement>(null);
  const [atEnd, setAtEnd] = useState(true);
  const following = useRef(true);
  useEffect(() => {
    if (!end.current) return;
    const watch = new IntersectionObserver(([seen]) => { following.current = Boolean(seen?.isIntersecting); setAtEnd(following.current); }, { rootMargin: "0px 0px 120px 0px" });
    watch.observe(end.current);
    return () => watch.disconnect();
  }, [Boolean(talk)]);
  const newest = talk?.entries.at(-1);
  useEffect(() => { if (following.current) end.current?.scrollIntoView({ block: "end" }); }, [talk?.total, newest?.text, newest?.status]);
  const back = () => void openTask(open.id);
  const active = talk ? ["running", "needs_approval", "queued", "paused"].includes(talk.status) : false;
  const entries = (talk?.entries ?? []).filter((entry) => thinking || entry.type !== "thought");
  const first = talk ? talk.total - talk.entries.length : 0;
  const thoughts = talk?.entries.some((entry) => entry.type === "thought");
  return (
    <Sheet title="Conversation" back={back} actions={!atEnd ? <button className="b go" onClick={() => end.current?.scrollIntoView({ block: "end", behavior: "smooth" })}>{active ? "Follow the newest" : "Go to the end"}</button> : null}>
      <div className="m" style={{ margin: "4px 4px 8px" }}>{open.title}</div>
      {error && !talk ? <div className="card attn"><div className="t">The conversation could not be read</div><div className="m">{error}</div><div className="btns"><button className="b" onClick={again}>Try again</button></div></div> : null}
      {!talk && !error ? <div className="empty">Loading…</div> : null}
      {talk ? <>
        <div className="row filehead"><span className="grow m">{join([talk.toolCalls ? count(talk.toolCalls, "step") : "", tokens(talk.usage?.totalTokens), money(talk.usage?.cost)])}</span>
          {thoughts ? <button className={"chip" + (thinking ? " on" : "")} aria-pressed={thinking} onClick={() => setThinking(!thinking)}>Its thinking</button> : null}</div>
        {first > 0 ? last < 500 ? <button className="more" onClick={() => { following.current = false; setLast(Math.min(500, last + 120)); }}>{"Show earlier (" + first + " more)"}</button> : <div className="m cap">Only the newest 500 entries are shown here.</div> : null}
        {!talk.entries.length ? <div className="empty">{active ? "Nothing yet. It has only just started." : "Nothing was kept of this conversation."}</div> : null}
        <div className="chat">{entries.map((entry, index) => {
          const key = entry.step ?? entry.type + entry.t + ":" + index;
          if (entry.type === "tool") return <Step key={key} id={open.id} entry={entry} />;
          if (entry.type === "user" && entry.from) return <Relayed key={key} entry={entry} />;
          if (entry.type === "thought") return <div key={key} className="msg thought">{entry.text}</div>;
          return <div key={key} className={"msg " + entry.type + (entry.type === "info" ? " whole" : "")}>{entry.text}{entry.long ? <div className="m">Cut short here. The whole message is on the computer.</div> : null}</div>;
        })}</div>
        {active ? <div className="m livenote" role="status"><span className="dot working" />{talk.status === "needs_approval" ? "Waiting for your answer" : talk.status === "paused" ? "Paused" : talk.status === "queued" ? "Waiting for a free slot" : talk.phase === "checking" ? "Running the project's check" : talk.phase === "remembering" ? "Saving what it learned" : "Working. New lines appear here."}</div> : null}
        <div ref={end} className="end" />
      </> : null}
    </Sheet>
  );
}
