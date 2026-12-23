// The pages that open over the tabs, other than a task's: what a task changed, committing it,
// the computer's screen, choosing a folder, an agent started elsewhere, a plan, a past
// conversation, and the forms for a new plan and a new schedule.
import { useEffect, useState, type ReactNode } from "react";
import { AGENT_MARKS } from "../components/marks";
import { cap } from "../lib/format";
import { WORK_KIND } from "../lib/report";
import { api, type LiveAgent, type Made, type SessionReport } from "./api";
import { Clip, Composer, Fact, Glyph, ICONS, LiveCard, Sheet, ToggleRow, WaitList, Who } from "./parts";
import { act, ask, commit, go, grabScreen, openFolders, openTask, setCommit, setCompose, setDraft, setOpen, showPicture, toast, ui, writeCommitMessage, written, type Open, type OpenCommit, type OpenScreen, type OpenSession, type PlanDraft, type SchedDraft, type Ui } from "./state";
import { ago, clock, count, lineDiff, liveLine, PLAN, STEP, stepTone, tokens } from "./words";

const loading = <div className="empty">Loading…</div>;

// ---- what a task changed ----
export function DiffSheet({ open }: { open: Open & { kind: "diff" } }) {
  const d = open.data;
  const back = () => void openTask(open.id);
  if (!d) return <Sheet title="Changes" back={back}>{loading}</Sheet>;
  const rows: ReactNode[] = [];
  const row = (className: string, text: string) => rows.push(<div key={rows.length} className={className || undefined}>{text}</div>);
  if (d.diff !== undefined) {
    for (const line of d.diff.split("\n").slice(0, 6000)) row(line.startsWith("diff --git") ? "file" : line.startsWith("@@") ? "hunk" : line.startsWith("+") && !line.startsWith("+++") ? "add" : line.startsWith("-") && !line.startsWith("---") ? "del" : "", line || " ");
    if (!d.diff.trim()) row("", "No changes.");
  } else {
    for (const c of d.changes || []) {
      row("file", c.path + (c.created ? " (new)" : ""));
      if (c.truncated) { row("hunk", "Too large to show here."); continue; }
      for (const [kind, text] of lineDiff(c.oldText || "", c.newText || "")) row(kind, (kind === "add" ? "+ " : kind === "del" ? "- " : "  ") + (text || " "));
    }
    if (!(d.changes || []).length) row("", "No changes were recorded.");
  }
  return <Sheet title="Changes" back={back}><div className="m" style={{ margin: "4px 4px 8px" }}>{open.title}</div><pre className="diff">{rows}</pre></Sheet>;
}

// ---- committing a task's work ----
export function CommitSheet({ open: c }: { open: OpenCommit }) {
  const back = () => void openTask(c.id);
  if (!c.info) return <Sheet title="Commit" back={back}>{loading}</Sheet>;
  const i = c.info;
  const set = (change: Partial<OpenCommit>) => setCommit(c.id, change);
  return (
    <Sheet title="Commit" back={back} actions={<button className="b go" onClick={() => void commit(c)}>{c.push ? "Commit and push" : "Commit"}</button>}>
      <div className="card"><div className="t">{count(i.files.length, "file") + " on " + i.branch}</div><div className="m">{i.files.slice(0, 20).join(", ")}</div></div>
      <label>Message</label>
      <textarea value={c.message} placeholder="What the change does" aria-label="Commit message" onChange={(event) => set({ message: event.target.value })} />
      <div className="btns"><button className="b" disabled={c.writing} onClick={() => void writeCommitMessage(c.id)}>{c.writing ? "Writing…" : "Write it for me"}</button></div>
      <h2>Where</h2>
      <div className="card">
        <ToggleRow title="On a new branch" text={c.branch ? null : "Otherwise it goes on " + i.branch + "."} on={c.branch} flip={() => set({ branch: !c.branch })} />
        {c.branch ? <input type="text" value={c.name} aria-label="Branch name" style={{ marginBottom: "8px" }} onChange={(event) => set({ name: event.target.value })} /> : null}
        {i.remote ? <ToggleRow title={"Push to " + i.remote} on={c.push} flip={() => set({ push: !c.push })} /> : null}
        {i.remote && i.gh && c.push ? <ToggleRow title="Open a pull request" on={c.pr} flip={() => set({ pr: !c.pr })} /> : null}
      </div>
    </Sheet>
  );
}

// ---- the computer's screen ----
export function ScreenSheet({ open: s }: { open: OpenScreen }) {
  return (
    <Sheet title="Screen" actions={<button className="b go" disabled={s.loading} onClick={() => void grabScreen()}>{s.loading ? "Taking…" : "Take another"}</button>}>
      {s.error ? <div className="card attn"><div className="t">Could not see the screen</div><div className="m">{s.error}</div></div> : null}
      {s.url ? <button className="pic" onClick={() => showPicture(s.url, "Screen at " + clock(s.at))}><img src={s.url} alt="The computer's screen" style={{ aspectRatio: "auto", objectFit: "contain" }} /><span>{"Taken " + clock(s.at) + " · tap to zoom"}</span></button> : null}
      {!s.url && s.loading ? <div className="empty">Taking a picture of the screen…</div> : null}
      <div className="m" style={{ margin: "12px 4px" }}>A picture of everything on the computer's screens, taken when you ask. Nothing is recorded.</div>
    </Sheet>
  );
}

// ---- choosing a folder for a task ----
export function FoldersSheet({ open }: { open: Open & { kind: "folders" } }) {
  const f = open.data;
  if (!f) return <Sheet title="Folder">{loading}</Sheet>;
  const row = (icon: string, title: string, sub: string | null, run: () => void) => <div key={icon + title} className="folder" role="button" tabIndex={0} onClick={run}><Glyph paths={icon} /><div className="grow"><div className="t one">{title}</div>{sub ? <div className="m one">{sub}</div> : null}</div></div>;
  return (
    <Sheet title={f.name || "Folders"} actions={f.path ? <button className="b go" onClick={() => { setDraft({ folder: { path: f.path, name: f.name }, cwd: f.path }); setOpen(null); }}>{"Work in " + f.name}</button> : null}>
      <div className="card">
        {f.path ? row(ICONS.up, "Up", f.parent ? null : "The folders open to the phone", () => void openFolders(f.parent || "")) : null}
        {f.folders.length ? f.folders.map((x) => row(ICONS.folder, x.name, x.repo ? "git repository" : null, () => void openFolders(x.path))) : <div className="m" style={{ padding: "12px 0" }}>No folders inside.</div>}
      </div>
    </Sheet>
  );
}

// ---- an agent Switchyard did not start ----

/** Stop and Dismiss for an agent Switchyard did not start. A sub-agent has no process of its own,
 *  so stopping it stops the session that started it, and the button says so. */
function OutsideControls({ a }: { a: LiveAgent }) {
  return (
    <>
      {a.canStop && a.state !== "done" ? (a.kind === "subagent"
        ? <button className="b no" onClick={() => ask("Stop the session that started it? A sub-agent cannot be stopped on its own. Its session, all its agents and their commands end. The conversation is kept.", "Stop session", () => act("POST", "/live/stop", { id: a.id }, "Session stopped"))}>Stop its session</button>
        : <button className="b no" onClick={() => ask("Stop this session? Its process, its sub-agents and every command it runs end. The conversation is kept and can be resumed.", "Stop session", () => act("POST", "/live/stop", { id: a.id }, "Session stopped"))}>Stop session</button>) : null}
      {a.canDismiss ? <button className="b" onClick={() => ask("Dismiss this session? It leaves the map until it is busy again. It keeps running where it is.", "Dismiss", () => act("POST", "/live/dismiss", { id: a.id }, "Dismissed").then((done) => { if (done !== undefined) setOpen(null); }), "go")}>Dismiss</button> : null}
    </>
  );
}

/** Closes a page whose subject is no longer in what the computer sends. */
function Gone() {
  useEffect(() => setOpen(null), []);
  return null;
}

/** The reports of the turns of a session started outside Switchyard, read when its page opens and now and then after. */
function SessionReports({ id }: { id: string }) {
  const [list, setList] = useState<SessionReport[]>([]);
  useEffect(() => {
    let gone = false;
    const read = () => { api<{ reports?: SessionReport[] }>("GET", "/reports/sessions?live=" + encodeURIComponent(id)).then((data) => { if (!gone) setList(data.reports || []); }).catch(() => {}); };
    read();
    const timer = setInterval(() => { if (!document.hidden) read(); }, 15000);
    return () => { gone = true; clearInterval(timer); };
  }, [id]);
  if (!list.length) return null;
  return <><h2>Reports</h2>{list.slice(0, 5).map((r) => <div key={r.id} className="card tap" role="button" tabIndex={0} onClick={() => void openTask(r.id)}>
    <div className="t">{r.headline || r.title}</div>
    <div className="m one">{[r.kind ? WORK_KIND[r.kind] : "", r.links?.some((link) => link.kind === "live") ? "live link" : "", r.pictures ? count(r.pictures, "screenshot") : "", ago(r.at)].filter(Boolean).join(" · ")}</div></div>)}</>;
}

export function LiveSheet({ s, id }: { s: Ui; id: string }) {
  const state = s.state!;
  const a = state.live.find((x) => x.id === id);
  if (!a) return <Gone />;
  const kids = state.live.filter((x) => x.parentId === a.id);
  const resume = async () => { const made = await act<Made>("POST", "/live/resume", { id: a.id }, "It will continue as a task"); if (made?.id) void openTask(made.id); };
  const carryOn = async () => { const text = written("live" + a.id); if (!text) return; const made = await act<Made>("POST", "/live/continue", { id: a.id, message: text }, "It carries on as a task"); if (made && made.id) { setCompose("live" + a.id, ""); void openTask(made.id); } };
  return (
    <Sheet title={a.title} actions={<><OutsideControls a={a} />{a.state === "limited" ? <button className="b go" onClick={() => void resume()}>Continue it from here</button> : null}</>}>
      <div className={"card" + (a.state === "limited" ? " attn" : "")}><div className="row"><Who id={a.provider} /><div className="grow"><div className="t">{liveLine(a)}</div><div className="m">{[cap(a.provider), a.kind === "subagent" ? "sub-agent" : a.source === "terminal" ? "started in a terminal" : "started in Zed"].join(" · ")}</div></div></div>
        {a.note ? <div className="m" style={{ marginTop: "8px" }}>{a.note}</div> : null}</div>
      {a.state === "limited" ? <div className="m" style={{ margin: "4px 4px 12px" }}>Continuing picks the same session up as a Switchyard task. If the limit has not reset yet, it waits and starts by itself.</div>
        : a.canContinue ? <><h2>Tell it what to do next</h2><Composer s={s} name={"live" + a.id} placeholder="It carries on in the same conversation, as a task you can steer from here" />
          <div className="m" style={{ margin: "8px 4px 0" }}>Close it where it runs first (Zed or the terminal), or both will write to the same conversation.</div>
          <div className="btns"><button className="b go" onClick={() => void carryOn()}>Continue the conversation</button></div></>
        : <div className="m" style={{ margin: "4px 4px 12px" }}>{a.state === "working" ? "This agent was not started by Switchyard. While it works it can be watched here; once it stops you can tell it what to do next." : "This agent was not started by Switchyard, so it can be watched here."}</div>}
      <WaitList waits={a.waits} agent={a} />
      <div className="card"><Fact label="Project" value={a.project} /><Fact label="Doing" value={a.activity} /><Fact label="Used" value={tokens(a.tokens)} /><Fact label="Last active" value={ago(a.lastAt)} /></div>
      {a.kind === "session" ? <SessionReports id={a.id} /> : null}
      {kids.length ? <><h2>Agents it started</h2>{kids.map((k) => <LiveCard key={k.id} a={k} />)}</> : null}
    </Sheet>
  );
}

// ---- coordination: agents of one project working together ----
/** The claims and clashes of one project, what its agents told each other, and a box to write to them. */
export function CoordSheet({ s, id }: { s: Ui; id: string }) {
  const p = (s.state!.coord || []).find((one) => one.root === id);
  if (!p) return <Sheet title="Working together"><div className="empty">Nobody is working on this project any more.</div></Sheet>;
  const key = "coord:" + p.root;
  const to = s.compose[key + ":to"] || "all";
  const send = async () => {
    const text = written(key);
    if (!text) return;
    if (await act("POST", "/coord/post", { to, message: text, project: p.root }, "Sent")) setCompose(key, "");
  };
  return (
    <Sheet title={"Working together · " + p.name} actions={<button className="b go" onClick={() => void send()}>Send</button>}>
      {p.conflicts.map((c, index) => <div key={index} className="card attn"><div className="t">{c.file}</div>
        <div className="m">{c.kind === "claimed" ? c.titles.join(" and ") + " both claimed it. Each has been told." : c.titles[0] + " claimed it; " + c.titles[1] + " just edited it. Each has been told."}</div></div>)}
      <h2>Claimed</h2>
      {p.claims.length ? p.claims.map((c) => <div key={c.id} className="card"><div className="row">
        <div className="grow"><div className="t one">{c.shown}</div><div className="m one">{c.title + (c.reason ? " · " + c.reason : "")}</div></div>
        <button className="b" style={{ flex: "none", minWidth: "88px" }} onClick={() => ask("Clear the claim on " + c.shown + "? Use this when it is stale.", "Clear", () => act("POST", "/coord/clear", { id: c.id }, "Claim cleared"))}>Clear</button></div></div>) : <div className="m">Nothing is claimed.</div>}
      <h2>Messages</h2>
      {p.messages.length ? <div className="card">{p.messages.slice().reverse().map((m, index) => <div key={index} style={{ marginBottom: "12px" }}>
        <div className="m">{clock(m.at) + " · " + m.from + " → " + m.to}</div><div>{m.text}</div></div>)}</div> : <div className="m">None yet.</div>}
      <h2>Write to them</h2>
      {/* Whoever was picked is kept with what is being written; one who has left shows as everyone, as the page always did. */}
      <select aria-label="To" value={p.peers.some((peer) => peer.id === to) ? to : "all"} style={{ marginBottom: "8px" }} onChange={(event) => setCompose(key + ":to", event.target.value)}>
        <option value="all">Everyone here</option>{p.peers.map((peer) => <option key={peer.id} value={peer.id}>{peer.title}</option>)}
      </select>
      <Composer s={s} name={key} placeholder="What should they know? They read it at their next step." />
    </Sheet>
  );
}

// ---- plans ----
export function PlanSheet({ s, id }: { s: Ui; id: string }) {
  const p = s.state!.plans.find((x) => x.id === id);
  if (!p) return <Gone />;
  const run = (action: string, done: string) => act("POST", `/plans/${p.id}/${action}`, {}, done);
  const actions = (
    <>
      {p.state !== "applied" ? <button className="b no" onClick={() => ask("Discard this plan? Everything its steps wrote is deleted. Your project is not touched.", "Discard plan", () => run("discard", "Plan discarded"))}>Discard</button> : null}
      {p.state === "running" ? <button className="b" onClick={() => void run("stop", "Plan stopped")}>Stop</button> : null}
      {p.state === "ready" ? <button className="b go" onClick={() => void run("apply", "Applied to " + p.project)}>Apply to project</button>
        : (p.state === "blocked" || p.state === "stopped") && p.merged ? <button className="b go" onClick={() => ask(p.merged + " of " + p.steps.length + " steps are merged. Only those are added to " + p.project + "; the rest are dropped.", "Apply what is merged", () => run("apply", "Applied to " + p.project), "go")}>Apply what is merged</button> : null}
    </>
  );
  return (
    <Sheet title="Plan" actions={actions}>
      <div className={"card" + (p.state === "ready" || p.state === "blocked" ? " attn" : "")}><div className="t">{PLAN[p.state] || p.state}</div><div className="m">{p.project + " · " + p.merged + " of " + p.steps.length + " steps merged"}</div>{p.note ? <div className="m" style={{ marginTop: "8px" }}>{p.note}</div> : null}</div>
      <h2>Goal</h2><div className="card"><Clip s={s} name={"goal" + p.id} text={p.goal} /></div>
      <h2>Steps</h2><div className="card">{p.steps.map((step, index) => { const taskId = step.taskId; return (
        <div key={index} className="step" role={taskId ? "button" : undefined} tabIndex={taskId ? 0 : undefined} onClick={taskId ? () => void openTask(taskId) : undefined}>
          <span className={"dot " + stepTone[step.state]} /><div className="grow"><div className="t">{(index + 1) + ". " + step.title}</div><div className="m">{step.note || STEP[step.state] || step.state}</div></div></div>
      ); })}</div>
    </Sheet>
  );
}

export function SessionSheet({ open: session }: { open: OpenSession }) {
  return (
    <Sheet title="Conversation" actions={<button className="b go" onClick={() => { setDraft({ prompt: session.title }); go("new"); }}>New task from this prompt</button>}>
      <div className="card"><div className="row"><Who id={session.provider} /><div className="grow t">{session.title}</div></div></div>
      <div className="card"><Fact label="Agent" value={cap(session.provider)} /><Fact label="Project" value={session.project} /><Fact label="Prompts" value={String(session.turns)} /><Fact label="Last active" value={ago(session.lastAt)} /></div>
      {session.match ? <><h2>Where it matched</h2><div className="card"><div className="m">{session.match}</div></div></> : null}
    </Sheet>
  );
}

// ---- the forms ----

/** The project a plan or a schedule is for. The first one known is chosen until another is. */
export function ProjectSelect({ s, cwd, choose }: { s: Ui; cwd: string; choose: (path: string) => void }) {
  const projects = s.state!.projects;
  const first = projects[0]?.path;
  useEffect(() => { if (!cwd && first) choose(first); });
  return projects.length ? <select aria-label="Project" value={cwd || first} onChange={(event) => choose(event.target.value)}>{projects.map((p) => <option key={p.path} value={p.path}>{p.name}</option>)}</select>
    : <div className="m">No project is known yet. Start one task from the computer first.</div>;
}

const setPlanDraft = (change: Partial<PlanDraft>) => ui.set((state) => ({ planDraft: { ...state.planDraft, ...change } }));
const setSchedDraft = (change: Partial<SchedDraft>) => ui.set((state) => ({ schedDraft: { ...state.schedDraft, ...change } }));

export function PlanFormSheet({ s }: { s: Ui }) {
  const state = s.state!;
  const draft = s.planDraft;
  const result = draft.result;
  const again = () => setPlanDraft({ id: "", result: null });
  const goal = <><h2>Goal</h2><div className="card"><Clip s={s} name="goalnew" text={draft.goal} /></div></>;
  if (!draft.id) {
    const write = async () => {
      if (!draft.goal.trim()) return toast("Describe what you want built.");
      const made = await act<Made>("POST", "/plans/draft", { goal: draft.goal, cwd: draft.cwd });
      if (made?.id) setPlanDraft({ id: made.id, result: { state: "working" } });
    };
    return (
      <Sheet title="New plan" actions={<button className="b go" disabled={!state.projects.length} onClick={() => void write()}>Write the plan</button>}>
        <label style={{ marginTop: "4px" }}>What do you want built?</label>
        <textarea placeholder="The goal, in as much detail as you would give a colleague. An agent reads the project and breaks this into steps; nothing starts until you approve them." value={draft.goal} aria-label="Goal" onChange={(event) => setPlanDraft({ goal: event.target.value })} />
        <label>Project</label><ProjectSelect s={s} cwd={draft.cwd} choose={(cwd) => setPlanDraft({ cwd })} />
      </Sheet>
    );
  }
  if (!result || result.state === "working") {
    return (
      <Sheet title="New plan" actions={<button className="b" onClick={again}>Cancel</button>}>
        <div className="card"><div className="row"><span className="dot working" /><div className="grow"><div className="t">An agent is reading the project</div><div className="m">It writes the steps next. This takes a minute or two. You can leave this page; the plan waits for you under More, Plans.</div></div></div></div>
        {goal}
      </Sheet>
    );
  }
  if (result.state === "failed") {
    return (
      <Sheet title="New plan" actions={<button className="b go" onClick={again}>Change the goal and try again</button>}>
        <div className="card attn" role="alert"><div className="t">The plan could not be written</div><div className="m" style={{ marginTop: "8px" }}>{result.error || "The agent did not return a plan."}</div></div>
      </Sheet>
    );
  }
  const steps = result.steps || [];
  const startPlan = async () => {
    const made = await act<Made>("POST", "/plans", { draft: draft.id }, "Plan started");
    if (made?.id) { ui.set({ planDraft: { goal: "", cwd: draft.cwd, id: "", result: null } }); setOpen({ kind: "plan", id: made.id }); }
  };
  return (
    <Sheet title="New plan" actions={<><button className="b" onClick={again}>Change the goal</button><button className="b go" onClick={() => void startPlan()}>Start the plan</button></>}>
      <div className="card"><div className="t">{count(steps.length, "step") + " in " + result.project}</div><div className="m" style={{ marginTop: "8px" }}>Each step runs in its own copy of the project. Nothing reaches the project until you apply the finished plan.</div></div>
      <h2>Steps</h2><div className="card">{steps.map((step, index) => (
        <div key={index} className="step top">
          <span className="num">{index + 1}</span><div className="grow"><div className="t">{step.title}</div>
            <div className="m">{[step.agent && step.agent !== "auto" ? (state.agents.find((a) => a.id === step.agent)?.label || cap(step.agent)) : "Automatic", step.kind ? cap(step.kind) : "", step.after?.length ? "after step " + step.after.map((n) => n + 1).join(" and ") : ""].filter(Boolean).join(" · ")}</div>
            <Clip s={s} name={"step" + index} text={step.prompt} /></div>
        </div>
      ))}</div>
      {goal}
    </Sheet>
  );
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const RHYTHMS: [string, string][] = [["day", "Every day"], ["weekdays", "Monday to Friday"], ["week", "Once a week"], ["hours", "Every few hours"]];

/** One choice among a few. Shows the agent's mark when it stands for an agent. */
export function Chip({ label, on, click, mark }: { label: string; on: boolean; click: () => void; mark?: string }) {
  const paths = mark ? AGENT_MARKS[mark] : undefined;
  return <button className={"chip" + (on ? " on" : "")} aria-pressed={on || undefined} onClick={click}>{paths ? <Glyph paths={paths} /> : null}{label}</button>;
}

export function SchedFormSheet({ s }: { s: Ui }) {
  const state = s.state!;
  const d = s.schedDraft;
  const agents: [string, string][] = [["auto", "Automatic"], ...state.agents.filter((a) => a.available).map((a): [string, string] => [a.id, a.label])];
  const save = async () => {
    if (!d.prompt.trim()) return toast("Write what should be done.");
    if (d.every === "hours" && !(d.hours >= 1 && d.hours <= 168)) return toast("Between 1 and 168 hours.");
    const made = await act<Made>("POST", "/schedules", d, "Schedule saved");
    if (made?.id) { ui.set({ schedDraft: { ...d, name: "", prompt: "" } }); setOpen(null); }
  };
  return (
    <Sheet title="New schedule" actions={<button className="b go" disabled={!state.projects.length} onClick={() => void save()}>Save schedule</button>}>
      <label style={{ marginTop: "4px" }}>Task</label>
      <textarea placeholder="What should be done each time? The agent starts with no other context." value={d.prompt} aria-label="Task" onChange={(event) => setSchedDraft({ prompt: event.target.value })} />
      <label>Name (optional)</label><input type="text" value={d.name} maxLength={80} placeholder="The first line of the task is used" aria-label="Name" onChange={(event) => setSchedDraft({ name: event.target.value })} />
      <label>Project</label><ProjectSelect s={s} cwd={d.cwd} choose={(cwd) => setSchedDraft({ cwd })} />
      <label>Agent</label><div className="chips">{agents.map(([id, label]) => <Chip key={id} label={label} on={d.agent === id} click={() => setSchedDraft({ agent: id })} mark={id} />)}</div>
      <label>How often</label><div className="chips">{RHYTHMS.map(([id, label]) => <Chip key={id} label={label} on={d.every === id} click={() => setSchedDraft({ every: id })} />)}</div>
      {d.every === "week" ? <><label>Day</label><select aria-label="Day" value={d.weekday} onChange={(event) => setSchedDraft({ weekday: Number(event.target.value) })}>{WEEKDAYS.map((day, index) => <option key={index} value={index}>{day}</option>)}</select></> : null}
      {d.every === "hours" ? <><label>Every how many hours</label><input type="number" inputMode="numeric" min={1} max={168} value={Number.isNaN(d.hours) || d.hours === 0 ? "" : d.hours} aria-label="Hours" onChange={(event) => setSchedDraft({ hours: Number(event.target.value) })} /></>
        : <><label>Time</label><input type="time" value={d.time} aria-label="Time" onChange={(event) => setSchedDraft({ time: event.target.value })} /></>}
    </Sheet>
  );
}
