// History: every task the computer still lists, to search and narrow down, and the conversations
// held with agents outside Switchyard, each opening with what was asked in it.
import { useEffect, useState } from "react";
import { cap } from "../lib/format";
import { useStore } from "../lib/store";
import { api, message } from "./api";
import { Fact, join, Sheet, Who } from "./parts";
import { go, openTask, search, setDraft, setOpen, setQuery, type Open, type Ui } from "./state";
import { money, see, useRead, type PastTalk, type TaskFilter, type TaskPage } from "./see";
import { ago, clock, count, STATUS, taskTone, tokens } from "./words";
import { pressKey } from "../lib/keys";

const STATES: [string, string][] = [["", "All"], ["active", "Working"], ["waiting", "To decide"], ["done", "Done"], ["failed", "Failed"], ["stopped", "Stopped"]];
const setFilter = (change: Partial<TaskFilter>) => see.set((v) => ({ filter: { ...v.filter, ...change } }));
const address = (f: TaskFilter, from: number) => "/tasks?" + new URLSearchParams({ q: f.q.trim(), state: f.state, project: f.project, agent: f.agent, from: String(from) });

function TaskList() {
  const { filter, tasks } = useStore(see, (v) => v);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [turn, setTurn] = useState(0);
  const asked = JSON.stringify(filter);
  // The first page is read a moment after the last letter, and again now and then while nothing more was loaded below it.
  useEffect(() => {
    let gone = false;
    const read = async (quiet: boolean) => {
      try { const page = await api<TaskPage>("GET", address(filter, 0)); if (!gone) { see.set({ tasks: page }); setError(""); } }
      catch (err) { if (!gone && !quiet) setError(message(err)); }
    };
    const soon = setTimeout(() => void read(false), filter.q ? 300 : 0);
    const timer = setInterval(() => { if (!document.hidden && (see.get().tasks?.tasks.length ?? 0) <= 30) void read(true); }, 8000);
    return () => { gone = true; clearTimeout(soon); clearInterval(timer); };
  }, [asked, turn]);
  const more = async () => {
    if (!tasks) return;
    setBusy(true);
    try {
      const page = await api<TaskPage>("GET", address(filter, tasks.tasks.length));
      // One that moved down a place since the first page was read is not shown twice.
      if (JSON.stringify(see.get().filter) === asked) see.set((v) => ({ tasks: { ...page, tasks: [...(v.tasks?.tasks ?? []), ...page.tasks.filter((t) => !v.tasks?.tasks.some((known) => known.id === t.id))] } }));
    } catch (err) { setError(message(err)); }
    setBusy(false);
  };
  const narrowed = Boolean(filter.q.trim() || filter.state || filter.project || filter.agent);
  return (
    <>
      <input type="search" placeholder="Search tasks" value={filter.q} aria-label="Search tasks" autoComplete="off" onChange={(event) => setFilter({ q: event.target.value })} />
      <div className="chips seg" role="group" aria-label="Which tasks">{STATES.map(([id, label]) => <button key={id} className={"chip" + (filter.state === id ? " on" : "")} aria-pressed={filter.state === id} onClick={() => setFilter({ state: id })}>{label}</button>)}</div>
      {tasks && (tasks.projects.length > 1 || tasks.agents.length > 1) ? <div className="pair">
        <select aria-label="Project" value={filter.project} onChange={(event) => setFilter({ project: event.target.value })}><option value="">Every project</option>{tasks.projects.map((name) => <option key={name} value={name}>{name}</option>)}</select>
        <select aria-label="Agent" value={filter.agent} onChange={(event) => setFilter({ agent: event.target.value })}><option value="">Every agent</option>{tasks.agents.map((id) => <option key={id} value={id}>{cap(id)}</option>)}</select></div> : null}
      {error ? <div className="card attn"><div className="t">The tasks could not be read</div><div className="m">{error}</div><div className="btns"><button className="b" onClick={() => setTurn(turn + 1)}>Try again</button></div></div> : null}
      {!tasks ? error ? null : <div className="empty">Loading…</div>
        : !tasks.tasks.length ? <div className="empty"><div className="t">{narrowed ? "Nothing matches" : "No tasks yet"}</div>
          {narrowed ? <div className="btns"><button className="b" onClick={() => see.set({ filter: { q: "", state: "", project: "", agent: "" } })}>Show all tasks</button></div> : <div className="m" style={{ marginTop: "8px" }}>Tasks you start appear here and stay after they finish.</div>}</div>
        : <>
          <h2>{count(tasks.total, "task")}</h2>
          {tasks.tasks.map((t) => <div key={t.id} className={"card tap" + (t.ask ? " attn" : "")} role="button" tabIndex={0} onClick={() => void openTask(t.id)} onKeyDown={pressKey(() => void openTask(t.id))}>
            <div className="row"><Who id={t.agent} /><div className="grow"><div className="t two">{t.title}</div>
              <div className="m">{join([t.pending ? "Waits for your decision" : t.active ? t.activity || STATUS[t.status] : (STATUS[t.status] || t.status) + " " + ago(t.endedAt || t.createdAt), t.project])}</div>
              <div className="meta">{[t.review ? "review" : "", t.files ? count(t.files, "file") : "", tokens(t.tokens), money(t.cost), t.check === "failed" ? "check failed" : "", t.committed ? "committed" : ""].filter(Boolean).map((text) => <span key={text} className={text === "check failed" ? "warn" : ""}>{text}</span>)}</div></div>
              <span className={"dot " + (t.pending ? "asking" : taskTone(t))} /></div></div>)}
          {tasks.tasks.length < tasks.total ? <div className="btns"><button className="b" disabled={busy} onClick={() => void more()}>{busy ? "Loading…" : `Show more (${tasks.total - tasks.tasks.length} left)`}</button></div> : null}
        </>}
    </>
  );
}

function Talks({ s }: { s: Ui }) {
  const { found, query } = s;
  useEffect(() => { if (found === null) void search(); }, [found]);
  return (
    <>
      <input type="search" placeholder="Search what you asked" value={query} aria-label="Search past conversations" autoComplete="off" onChange={(event) => setQuery(event.target.value)} />
      <div id="found" style={{ marginTop: "12px" }}>
        {found === null ? <div className="empty">Searching…</div>
          : !found.length ? <div className="empty">{query.trim() ? "No conversation matches. Every word has to appear in what you asked or in the project's name." : "No conversations in the last 30 days."}</div>
          : found.map((session, index) => <div key={session.id ?? index} className="card tap" role="button" tabIndex={0} onClick={() => setOpen(session.id ? { kind: "past", id: session.id, provider: session.provider, title: session.title } : { kind: "session", ...session })} onKeyDown={pressKey(() => setOpen(session.id ? { kind: "past", id: session.id, provider: session.provider, title: session.title } : { kind: "session", ...session }))}>
            <div className="row"><Who id={session.provider} /><div className="grow"><div className="t two">{session.title}</div><div className="m one">{[session.project, session.turns + (session.turns === 1 ? " prompt" : " prompts"), ago(session.lastAt)].join(" · ")}</div>
              {session.match ? <div className="m two">{session.match}</div> : null}</div></div></div>)}
      </div>
    </>
  );
}

export function HistoryView({ s }: { s: Ui }) {
  const which = useStore(see, (v) => v.history);
  const tab = (id: "tasks" | "talks", label: string) => <button className={"chip" + (which === id ? " on" : "")} aria-pressed={which === id} onClick={() => see.set({ history: id })}>{label}</button>;
  return <><div className="chips seg back-to" role="group" aria-label="What to look through">{tab("tasks", "Tasks")}{tab("talks", "Conversations")}</div>{which === "tasks" ? <TaskList /> : <Talks s={s} />}</>;
}

/** One past conversation with an agent outside Switchyard: everything that was asked in it, oldest first. */
export function PastSheet({ open }: { open: Open & { kind: "past" } }) {
  const { data, error, again } = useRead<PastTalk>("/session?id=" + encodeURIComponent(open.id));
  const reuse = (prompt: string) => { setDraft({ prompt }); go("new"); };
  return (
    <Sheet title="Conversation" actions={<button className="b go" onClick={() => reuse(data?.prompts[0]?.text ?? open.title)}>New task from this prompt</button>}>
      <div className="card"><div className="row"><Who id={open.provider} /><div className="grow t">{open.title}</div></div></div>
      {error ? <div className="card attn"><div className="t">It could not be read</div><div className="m">{error}</div><div className="btns"><button className="b" onClick={again}>Try again</button></div></div> : !data ? <div className="empty">Loading…</div> : <>
        <div className="card"><Fact label="Agent" value={cap(data.provider) + (data.delegated ? ", started by Switchyard" : "")} /><Fact label="Project" value={data.project} /><Fact label="Used" value={tokens(data.tokens)} /><Fact label="Started" value={ago(data.startedAt)} /><Fact label="Last active" value={ago(data.lastAt)} /></div>
        <h2>{"What you asked · " + count(data.turns, "prompt")}</h2>
        {data.turns > data.prompts.length ? <div className="m cap">{"Showing the last " + data.prompts.length + "."}</div> : null}
        <div className="chat">{data.prompts.map((prompt, index) => <div key={index} className="msg text asked"><small>{new Date(prompt.t).toLocaleDateString([], { day: "numeric", month: "short" }) + " " + clock(prompt.t)}</small>{prompt.text}</div>)}</div>
        <div className="m cap">Only what you asked is kept here. The answers are in the tool where the conversation ran.</div></>}
    </Sheet>
  );
}
