// More: the day, plans, schedules, past conversations, and what is rarely needed (stopping
// everything, putting the computer to sleep, this phone's own settings).
import { useEffect, type ReactNode } from "react";
import { cap } from "../lib/format";
import { api, message, sleepRequest, type Made } from "./api";
import { PlanCard } from "./Now";
import { Who } from "./parts";
import { act, appCode, ask, flipExpanded, isoDay, loadDigest, openForm, openTask, redraw, search, setMoreTab, setOpen, setQuery, shell, toast, type MoreTab, type Ui } from "./state";
import { ago, count, span } from "./words";

function DayView({ s }: { s: Ui }) {
  const { digest, digestDate } = s;
  useEffect(() => { if (!digestDate) void loadDigest(isoDay(Date.now())); }, [digestDate]);
  if (!digestDate) return <div className="empty">Putting the day together…</div>;
  const shift = (by: number) => { const [y = 0, m = 1, d = 1] = digestDate.split("-").map(Number); void loadDigest(isoDay(new Date(y, m - 1, d + by).getTime())); };
  const today = digestDate === isoDay(Date.now());
  const head = <div className="row" style={{ margin: "8px 0" }}><button className="chip" aria-label="The day before" onClick={() => shift(-1)}>‹</button><div className="grow t" style={{ textAlign: "center" }}>{today ? "Today" : digestDate}</div><button className="chip" aria-label="The day after" disabled={today} onClick={() => shift(1)}>›</button></div>;
  if (!digest) return <>{head}<div className="empty">Putting the day together…</div></>;
  if (!digest.projects.length) return <>{head}<div className="empty">Nothing that day.</div></>;
  return (
    <>{head}{digest.projects.map((p) => {
      const key = "commits" + p.name + digestDate;
      const commits = s.expanded[key] ? p.commits : p.commits.slice(0, 4);
      return [
        <h2 key={"h" + p.name}>{p.name}</h2>,
        p.open.length ? <div key={"o" + p.name} className="card attn"><div className="t">Still open</div>{p.open.map((text, index) => <div key={index} className="m">{text}</div>)}</div> : null,
        p.sessions.length || p.tasks.length ? <div key={"w" + p.name} className="card">
          {p.sessions.map((session, index) => <div key={"s" + index} className="line"><b>{"Asked " + cap(session.provider) + ": "}</b>{session.title}</div>)}
          {p.tasks.map((t, index) => <div key={"t" + index} className="line"><b>{cap(t.agent) + " " + t.status + ": "}</b>{t.title}</div>)}</div> : null,
        p.commits.length ? <div key={"c" + p.name} className="card"><div className="m" style={{ marginBottom: "8px" }}>{count(p.commits.length, "commit")}</div>
          {commits.map((c, index) => <div key={index} className="line one">{c.subject}</div>)}
          {p.commits.length > 4 ? <button className="more" onClick={() => flipExpanded(key)}>{s.expanded[key] ? "Show fewer" : "Show all " + p.commits.length}</button> : null}</div> : null];
    })}</>
  );
}

function PlansView({ s }: { s: Ui }) {
  const state = s.state!;
  const draft = s.planDraft;
  const drafting = draft.id ? (draft.result?.state === "ready" ? "Your plan is ready to look at" : draft.result?.state === "failed" ? "The plan could not be written" : "A plan is being written…") : "";
  const make = <div className="btns" style={{ marginTop: 0, marginBottom: "12px" }}><button className={"b" + (drafting ? " go" : "")} disabled={!state.projects.length} onClick={() => openForm("planform")}>{drafting || "New plan"}</button></div>;
  if (!state.plans.length) return <>{make}<div className="empty"><div className="t">No plans</div><div className="m" style={{ marginTop: "8px" }}>A plan breaks a larger goal into steps for several agents, each working in its own copy of the project. You apply the result when it is ready.</div></div></>;
  return <>{make}{state.plans.map((p) => <PlanCard key={p.id} p={p} />)}</>;
}

function SchedulesView({ s }: { s: Ui }) {
  const state = s.state!;
  const make = <div className="btns" style={{ marginTop: 0, marginBottom: "12px" }}><button className="b" disabled={!state.projects.length} onClick={() => openForm("schedform")}>New schedule</button></div>;
  if (!state.schedules.length) return <>{make}<div className="empty"><div className="t">No schedules</div><div className="m" style={{ marginTop: "8px" }}>A schedule starts a task on a rhythm: every morning, on weekdays, once a week, or every few hours.</div></div></>;
  return (
    <>{make}{state.schedules.map((sched) => <div key={sched.id} className="card">
      <div className="open-it" role="button" tabIndex={0} aria-label={"Open " + sched.name} onClick={() => setOpen({ kind: "schedule", id: sched.id })}>
      <div className="t">{sched.name}</div><div className="m">{sched.when + " · " + sched.project}</div>
      <div className="m">{[sched.enabled ? sched.event || !sched.nextRunAt ? "" : "Next run in " + span((sched.nextRunAt as number) - Date.now()) : "Paused", sched.lastNote || (sched.lastRunAt ? "last ran " + ago(sched.lastRunAt) : "")].filter(Boolean).join(" · ")}</div></div>
      <div className="btns">
        <button className="b no" onClick={() => ask("Delete the schedule \"" + sched.name + "\"? Tasks it already started are kept.", "Delete schedule", () => act("POST", `/schedules/${sched.id}/delete`, {}, "Schedule deleted"))}>Delete</button>
        <button className="b" onClick={() => void act("POST", `/schedules/${sched.id}/${sched.enabled ? "pause" : "resume"}`, {}, sched.enabled ? "Paused" : "Resumed")}>{sched.enabled ? "Pause" : "Resume"}</button>
        <button className="b go" onClick={async () => { const made = await act<Made>("POST", `/schedules/${sched.id}/run`, {}, "Started"); if (made?.id) void openTask(made.id); }}>Run now</button></div></div>)}</>
  );
}

function HistoryView({ s }: { s: Ui }) {
  const { found, query } = s;
  useEffect(() => { if (found === null) void search(); }, [found]);
  return (
    <>
      <input type="search" placeholder="Search what you asked" value={query} aria-label="Search past conversations" autoComplete="off" onChange={(event) => setQuery(event.target.value)} />
      <div id="found" style={{ marginTop: "12px" }}>
        {found === null ? <div className="empty">Searching…</div>
          : !found.length ? <div className="empty">{query.trim() ? "No conversation matches. Every word has to appear in what you asked or in the project's name." : "No conversations in the last 30 days."}</div>
          : found.map((session, index) => <div key={index} className="card tap" role="button" tabIndex={0} onClick={() => setOpen({ kind: "session", ...session })}>
            <div className="row"><Who id={session.provider} /><div className="grow"><div className="t one">{session.title}</div><div className="m one">{[session.project, session.turns + (session.turns === 1 ? " prompt" : " prompts"), ago(session.lastAt)].join(" · ")}</div></div></div></div>)}
      </div>
    </>
  );
}

// ---- sleep and wake (src/power.ts) ----
// The computer can be put to sleep from here. Waking it is the Android app's work, since a sleeping
// computer cannot serve this page: the app's "can't reach" screen, its Quick actions widget and its
// notification have Wake. The app learns how to wake the computer while the computer is on.
const WAKES_SINCE = 1600;
function SleepControl() {
  const after = shell && appCode >= WAKES_SINCE ? "Wake it from this app when you need it." : shell ? "Update this app to wake it from here again." : "The Switchyard Android app can wake it again.";
  return <div className="btns"><button className="b" onClick={() => ask("Put the computer to sleep? Switchyard stops answering until it wakes. " + after, "Sleep", () => sleepComputer(false, after), "go")}>Sleep the computer</button></div>;
}
async function sleepComputer(force: boolean, after: string): Promise<void> {
  const res = await sleepRequest(force);
  if (!res) return toast("Not reachable.");
  // Work is running: say what, and let the user go ahead anyway.
  if (res.status === 409) return ask(res.error + " Sleep anyway?", "Sleep anyway", () => sleepComputer(true, after));
  if (!res.ok) return toast(res.status === 404 ? "Update Switchyard on the computer to put it to sleep from here." : res.error || "That did not work.");
  toast("Going to sleep. " + after);
}

// ---- this phone (Android app only) ----
// Notifications and widgets are the app's own: it keeps a connection to the computer open, shows
// what it hears as notifications with buttons, and keeps the home screen widgets current.
interface PhoneInfo { notifications?: boolean; live?: boolean; connected?: boolean; battery?: boolean; widgets?: number; canPin?: boolean }
function phoneInfo(): PhoneInfo | null {
  try { return shell && shell.phone ? (JSON.parse(shell.phone()) as PhoneInfo) : null; } catch { return null; }
}
function PhoneView() {
  const info = phoneInfo();
  if (!info || !shell) return null;
  const app = shell;
  const row = (title: string, text: string, good: boolean | undefined, button: ReactNode) => (
    <div className="card">
      <div className="t"><span className={"s " + (good ? "done" : "needs_approval")}>{good ? "● " : "○ "}</span>{title}</div>
      <div className="m">{text}</div>{button ? <div className="btns">{button}</div> : null}</div>
  );
  // The app's own settings change outside the page, so it is drawn again a moment after one was touched.
  const again = (run: () => void) => () => { run(); setTimeout(redraw, 600); };
  return (
    <><h2>This phone</h2>
      {row("Notifications", info.notifications ? "On. Approvals, finished work and alerts arrive here, with buttons to answer them." : "Off, so nothing from Switchyard can reach this phone.", info.notifications,
        info.notifications ? null : <button className="b go" onClick={again(() => app.allowNotifications())}>Turn on</button>)}
      {row("Live connection", !info.live ? "Off. Widgets refresh every 15 minutes and notifications go through ntfy, if it is set up." : info.connected ? "Connected. Notifications arrive at once and widgets follow along." : "Looking for your computer. Check that Tailscale is on.", info.live && info.connected,
        <button className={"b" + (info.live ? "" : " go")} onClick={again(() => app.setLive(!info.live))}>{info.live ? "Turn off" : "Turn on"}</button>)}
      {info.live ? row("Running in the background", info.battery ? "Allowed. Android will not put the connection to sleep." : "Restricted. Android may close the connection when the phone is idle, and notifications then arrive late.", info.battery,
        info.battery ? null : <button className="b go" onClick={again(() => app.batterySettings())}>Allow</button>) : null}
      <div className="btns">
        <button className="b" onClick={() => void act("POST", "/notify-test", {}, "Test notification sent")}>Test notification</button>
        {info.canPin ? <button className="b" onClick={() => app.pinWidget("overview")}>Add a widget</button> : null}</div>
      <div className="m" style={{ margin: "10px 4px 0" }}>{info.widgets ? count(info.widgets, "widget") + " on the home screen. Touch and hold the home screen, then Widgets, Switchyard for more." : "Touch and hold the home screen, then Widgets, Switchyard: overview, what needs you, limits, today and more, each in several sizes."}</div></>
  );
}

export function MoreView({ s }: { s: Ui }) {
  const state = s.state!;
  const moreTab = s.moreTab;
  const needs = state.plans.filter((p) => p.state === "ready" || p.state === "blocked").length;
  const tabs: [MoreTab, string][] = [["day", "Day"], ["plans", needs ? "Plans (" + needs + ")" : "Plans"], ["schedules", "Schedules"], ["history", "History"]];
  const working = state.tasks.filter((t) => t.active).length;
  const unpair = async () => {
    try { await api("POST", "/unpair"); } catch (err) { return toast(message(err)); }
    location.replace("/pair");
  };
  return (
    <>
      <div className="chips seg" role="tablist" aria-label="More">{tabs.map(([id, label]) => <button key={id} className={"chip" + (moreTab === id ? " on" : "")} role="tab" aria-selected={moreTab === id} onClick={() => setMoreTab(id)}>{label}</button>)}</div>
      {moreTab === "day" ? <DayView s={s} /> : moreTab === "plans" ? <PlansView s={s} /> : moreTab === "schedules" ? <SchedulesView s={s} /> : <HistoryView s={s} />}
      {moreTab === "day" ? <PhoneView /> : null}
      {moreTab === "day" || moreTab === "plans" ? <>
        <h2>Controls</h2>
        <div className="btns" style={{ marginTop: 0 }}><button className="b no" disabled={!working} onClick={() => ask("Stop every running and queued task?", "Stop all tasks", () => act("POST", "/stop-all", {}, "Stopping all tasks"))}>{working ? "Stop all " + working + " tasks" : "No tasks to stop"}</button></div>
        <SleepControl />
        <div className="btns"><button className="b" onClick={() => ask("Remove this phone? It has to be paired again from the computer before it can open Switchyard.", "Remove this phone", unpair)}>Remove this phone</button></div>
        <div className="m" style={{ margin: "16px 4px" }}>Settings and cleanup are on the computer.</div>
      </> : null}
    </>
  );
}
