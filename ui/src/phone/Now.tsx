// Now: what needs you, what is working, what just happened.
import { cap } from "../lib/format";
import type { PhoneState, Plan } from "./api";
import { Approval, Glyph, ICONS, join, LiveCard, TaskCard, Who } from "./parts";
import { appCode, go, openScreen, openTask, setMoreTab, setOpen, shell, type Ui } from "./state";
import { ago, PLAN } from "./words";
import { openAsk } from "./asks";
import { StopBanner } from "./Computer";
import { see } from "./see";

/** The card that offers a newer Android app, when the computer carries one. */
function updateCard(state: PhoneState) {
  const offered = state.app;
  if (!shell || !offered || offered.code <= appCode) return null;
  const address = location.origin + "/app.apk";
  // A copy from before the app had a version of its own was signed differently and cannot be installed over.
  if (!appCode) return (
    <div className="card"><div className="t">This app needs replacing once</div>
      <div className="m">{"Remove it from the phone, then open " + address + " in the browser and install version " + offered.version + ". Pair again afterwards. From then on a newer app is one button here."}</div></div>
  );
  return (
    <div className="card"><div className="t">{"Version " + offered.version + " of the app is available"}</div>
      <div className="m">Your browser downloads it. Open the file when it is done and choose Update.</div>
      <div className="btns"><button className="b go" onClick={() => shell?.getUpdate()}>Get the update</button></div></div>
  );
}

export function PlanCard({ p }: { p: Plan }) {
  const needs = p.state === "ready" || p.state === "blocked";
  return (
    <div className={"card tap" + (needs ? " attn" : "")} role="button" tabIndex={0} onClick={() => setOpen({ kind: "plan", id: p.id })}>
      <div className="row"><span className="who line"><Glyph paths={ICONS.plan} /></span>
        <div className="grow"><div className="t one">{p.goal}</div><div className="m one">{[p.project, PLAN[p.state] || p.state, p.merged + " of " + p.steps.length + " merged"].join(" · ")}</div></div>
        <span className={"dot " + (p.state === "running" ? "working" : needs ? "asking" : p.state === "applied" ? "done" : "")} /></div>
    </div>
  );
}

/** Where a tap on something that happened leads: to the page that shows more of it. Nothing for the ones that say it all. */
const LEADS: Record<string, "usage" | "map"> = { forecast: "usage", update: "usage", collision: "map", outside: "map", stuck: "map" };
/** The tasks of the History page, narrowed to one state or to none. */
export function openTasks(state = ""): void {
  see.set({ history: "tasks", filter: { q: "", state, project: "", agent: "" } });
  go("more");
  setMoreTab("history");
}

export function NowView({ s }: { s: Ui }) {
  const state = s.state!;
  const tasks = state.tasks;
  const asking = tasks.filter((t) => t.ask);
  const questions = state.questions ?? [];
  const deciding = tasks.filter((t) => t.pending && !t.planId && !t.limitHit);
  const stopped = [...tasks.filter((t) => t.limitHit && !t.active), ...state.live.filter((a) => a.state === "limited" && a.kind === "session")];
  const working = tasks.filter((t) => t.active && !t.ask && !t.paused);
  const paused = tasks.filter((t) => t.paused);
  const sessions = state.live.filter((a) => a.kind === "session" && a.state !== "limited");
  const recent = tasks.filter((t) => !t.active && !t.limitHit && !deciding.includes(t)).slice(0, 12);
  const plans = state.plans.filter((p) => ["running", "blocked", "ready"].includes(p.state));
  const update = updateCard(state);
  const quiet = !state.screen && !asking.length && !questions.length && !deciding.length && !paused.length && !plans.length && !stopped.length && !working.length && !sessions.length && !state.alerts.length && !recent.length;
  return (
    <>
      {update}
      <StopBanner stop={state.frozen} />
      {state.screen ? <div className="btns" style={{ marginTop: "4px" }}><button className="b" onClick={() => void openScreen()}>See the computer's screen</button></div> : null}
      {asking.length ? <><h2>Needs your answer</h2>{asking.map((t) => <Approval key={t.id} taskId={t.id} p={{ id: t.askId, title: t.ask, detail: t.askDetail, options: t.askOptions }}
        head={<div className="row" role="button" tabIndex={0} onClick={() => void openTask(t.id)}><Who id={t.agent} /><div className="grow"><div className="t one">{t.title}</div><div className="m one">{join([t.project, cap(t.agent) + " asks"])}</div></div></div>} />)}</> : null}
      {/* Answered on the page the other half of the app gives them (asks.ts). */}
      {questions.length ? <><h2>{questions.length === 1 ? "An agent asks you" : "Agents ask you"}</h2>{questions.map((q) => {
        const about = tasks.find((t) => t.id === q.taskId);
        return <button key={q.id} className="card tap attn question" onClick={() => openAsk(q)}><span className="t">{q.question}</span><span className="m">{join([q.from, about?.title, ago(q.at)])}</span></button>;
      })}</> : null}
      {deciding.length ? <><h2>{deciding.length === 1 ? "Waits for your decision" : deciding.length + " wait for your decision"}</h2>{deciding.slice(0, 6).map((t) => <TaskCard key={t.id} t={t} extra={t.project} />)}
        {deciding.length > 6 ? <div className="btns" style={{ marginTop: 0 }}><button className="b" onClick={() => openTasks("waiting")}>{"See all " + deciding.length}</button></div> : null}</> : null}
      {paused.length ? <><h2>Paused</h2>{paused.map((t) => <TaskCard key={t.id} t={t} extra={t.project} />)}</> : null}
      {plans.length ? <><h2>Plans</h2>{plans.map((p) => <PlanCard key={p.id} p={p} />)}</> : null}
      {stopped.length ? <><h2>Stopped by a usage limit</h2>{stopped.map((x) => ("provider" in x ? <LiveCard key={x.id} a={x} extra={x.project} /> : <TaskCard key={x.id} t={x} extra={x.project} />))}</> : null}
      {working.length || sessions.length ? <><h2>Working now</h2>{working.map((t) => <TaskCard key={t.id} t={t} extra={t.project} />)}{sessions.map((a) => {
        const kids = state.live.filter((k) => k.parentId === a.id && k.state === "working").length;
        return <LiveCard key={a.id} a={a} extra={join([a.project, kids ? kids + (kids === 1 ? " sub-agent" : " sub-agents") : ""])} />;
      })}</> : null}
      {state.alerts.length ? <><h2>Latest</h2>{state.alerts.slice(-3).reverse().map((a, index) => { const leads = LEADS[a.kind ?? ""]; const words = <><div className="t">{a.title}</div><div className="m">{a.body.split("\n")[0] + " · " + ago(a.at)}</div></>;
        return leads ? <div key={index} className="card tap" role="button" tabIndex={0} onClick={() => go(leads)}>{words}</div> : <div key={index} className="card">{words}</div>; })}</> : null}
      {recent.length ? <><h2>Recent tasks</h2>{recent.map((t) => <TaskCard key={t.id} t={t} extra={t.project} />)}
        <div className="btns" style={{ marginTop: 0 }}><button className="b" onClick={() => openTasks()}>All tasks</button></div></> : null}
      {quiet ? <div className="empty"><div className="t">All quiet</div><div className="m" style={{ marginTop: "8px" }}>No agent is working and nothing has been delegated yet.</div><div className="btns"><button className="b go" onClick={() => go("new")}>Start a task</button></div></div> : null}
    </>
  );
}
