// Usage: how much of each agent's limits is used and whether it will last, where the tokens went,
// how each agent did with each kind of work, and the versions of the agents' software.
import { cap, level, pace } from "../lib/format";
import type { PhoneState, Usage } from "./api";
import { join, Who } from "./parts";
import { act } from "./state";
import { money, useRead, type Tokens, type Where } from "./see";
import { ago, count, lasted, span, tokens } from "./words";

const WORD: Record<string, string> = { "up-to-date": "Up to date", "update-available": "Update available", updating: "Updating…", waiting: "Waiting", failed: "Update failed", unknown: "Installed" };
const READING: Record<string, string> = { estimated: "estimated", stale: "last known", needsAuth: "sign in needed", error: "could not be read", off: "not read" };

// ---- versions (toolchain): the agents' software, read only; looking for newer ones and updating all are the two actions ----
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
      <div className="btns"><button className="b" onClick={() => void act("POST", "/toolchain/check", {}, "Looked for newer versions")}>Check now</button>
        {behind ? <button className="b go" onClick={() => void act("POST", "/toolchain/update", {}, "Updating")}>{"Update all (" + behind + ")"}</button> : null}</div>
    </div></>
  );
}

function Limits({ u }: { u: Usage }) {
  return (
    <div className="card" style={{ padding: "16px" }}>
      <div className="row"><Who id={u.provider} /><div className="grow"><div className="t">{cap(u.provider)}</div>{u.plan ? <div className="m">{cap(u.plan)}</div> : null}</div>{READING[u.status] ? <span className="tag">{READING[u.status]}</span> : null}</div>
      {!u.windows.length ? <div className="m" style={{ marginTop: "8px" }}>{u.note || "No reading yet."}</div> : null}
      {u.windows.map((w, index) => {
        const pct = Math.round(w.used * 100);
        const speed = pace(w);
        return (
          <div key={index} style={{ marginTop: "16px" }}>
            <div className="row"><span className="grow m">{w.label}</span><b>{pct + "%"}</b></div>
            {/* The small mark is how much of the time has passed: a bar beyond it is ahead of its pace. */}
            <div className={"bar paced " + level(w.used)}><i style={{ width: Math.min(100, pct) + "%" }} />{speed ? <u style={{ left: speed.elapsed * 100 + "%" }} /> : null}</div>
            <div className="m" style={{ marginTop: "4px" }}>{w.resetsAt ? "Resets in " + span(w.resetsAt - Date.now()) : ""}</div>
            {w.exhaustsAt ? <div className="m warn">{"At this pace it is used up in " + span(w.exhaustsAt - Date.now())}</div> : speed?.text ? <div className={"m " + (speed.tone ? "warn" : "")}>{speed.text}</div> : null}</div>
        );
      })}
      {u.fetchedAt && u.status !== "ok" && u.windows.length ? <div className="m" style={{ marginTop: "8px" }}>{"Read " + ago(u.fetchedAt)}</div> : null}</div>
  );
}

const sum = (x: { claude: Tokens; codex: Tokens }): number => x.claude.fresh + x.codex.fresh;
const short = (n: number): string => tokens(n).replace(" tokens", "") || "0";
const dayName = (date: string): string => { const [y = 0, m = 1, d = 1] = date.split("-").map(Number); const day = new Date(y, m - 1, d); return day.toDateString() === new Date().toDateString() ? "Today" : day.toLocaleDateString([], { weekday: "short", day: "numeric" }); };

/** A line of a short list, with a bar as long as its share of the largest. The number says it; the bar only helps to compare. */
function Share({ label, value, most, sub }: { label: string; value: number; most: number; sub?: string }) {
  return <div className="share"><div className="row"><span className="grow one">{label}</span><b>{short(value)}</b></div><div className="bar"><i style={{ width: (most ? Math.max(1, (value / most) * 100) : 0) + "%" }} /></div>{sub ? <div className="m">{sub}</div> : null}</div>;
}

function WhereItWent() {
  const { data, error, again } = useRead<Where>("/insights", 60_000);
  if (!data) return error ? <><h2>Where the tokens went</h2><div className="card"><div className="m">{"Could not be read. " + error}</div><div className="btns"><button className="b" onClick={again}>Try again</button></div></div></> : null;
  const days = data.days.slice(-7).reverse(), projects = [...data.projects].sort((a, b) => sum(b) - sum(a)).slice(0, 6).filter((p) => sum(p) > 0);
  const cells = [...(data.stats?.cells ?? [])].filter((cell) => cell.tasks >= 2).sort((a, b) => b.tasks - a.tasks).slice(0, 8);
  const split = (x: { claude: Tokens; codex: Tokens }) => join([x.claude.fresh ? "Claude " + short(x.claude.fresh) : "", x.codex.fresh ? "Codex " + short(x.codex.fresh) : ""]);
  return (
    <>
      <h2>Tokens, last 7 days</h2>
      <div className="card">{days.length ? days.map((day) => <Share key={day.date} label={dayName(day.date)} value={sum(day)} most={Math.max(...days.map(sum))} sub={split(day)} />) : <div className="m">{data.scanning ? "Reading the agents' own records…" : "Nothing was counted yet."}</div>}</div>
      {projects.length ? <><h2>By project, last 30 days</h2><div className="card">{projects.map((p, index) => <Share key={index} label={p.name} value={sum(p)} most={sum(projects[0]!)} sub={split(p)} />)}</div></> : null}
      {data.delegated.length ? <><h2>Tasks Switchyard ran, last 7 days</h2><div className="card">{data.delegated.map((d) => <div key={d.agent} className="fact"><span>{cap(d.agent)}</span><span>{join([count(d.tasks, "task"), tokens(d.tokens), money(d.cost)])}</span></div>)}</div></> : null}
      {cells.length ? <><h2>How the agents did</h2><div className="card">{cells.map((cell, index) => <div key={index} className="fact did"><span>{cap(cell.agent) + (cell.kind && cell.kind !== "unspecified" ? ", " + cell.kind : "")}</span><span>{Math.round((cell.clean / cell.tasks) * 100) + "% right the first time"}<small>{join([count(cell.tasks, "task"), cell.failed ? cell.failed + " failed" : "", cell.medianMs ? "usually " + lasted(cell.medianMs) : ""])}</small></span></div>)}</div></> : null}
      {data.scannedAt ? <div className="m cap">{"Counted " + ago(data.scannedAt) + ". What was read from the cache is left out."}</div> : null}
    </>
  );
}

export function UsageView({ state }: { state: PhoneState }) {
  // An agent that is not installed, or whose limits the user chose not to read, has nothing to show.
  const list = state.usage.filter((u) => u.windows.length || u.status === "needsAuth" || u.status === "error");
  return (
    <>
      {list.length ? list.map((u) => <Limits key={u.provider} u={u} />) : <div className="empty">No usage readings yet.</div>}
      {state.usage.length ? <div className="btns" style={{ marginTop: 0 }}><button className="b" onClick={() => void act("POST", "/usage/refresh", {}, "Limits read again")}>Read the limits again</button></div> : null}
      <WhereItWent />
      <Versions state={state} />
    </>
  );
}
