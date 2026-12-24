// The Usage page: each provider's subscription limits with how fast they are being used, where
// the tokens went, how the agents are doing, and totals for the work delegated here.
import { useEffect, useMemo, type CSSProperties } from "react";
import { AgentLabel, AgentMark, Meter } from "../../components/basics";
import { Icon } from "../../components/icons";
import { Heatmap } from "../../components/kit/Heatmap";
import { attempt, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { agentName, ESTIMATE_NOTE, formatAgo, formatClock, formatDuration, formatSpan, formatTokens, isActive, pace, percent, usageLive } from "../../lib/format";
import { useNow, useStore } from "../../lib/store";
import type { Config, LimitWindow, TaskRow, UsageSnapshot } from "../../lib/types";
import { openDay } from "../pages/TodayPage";
import { app, useApp } from "../state";
import { InsightsSection } from "./insights";
import { loadStats, PerformanceSection, statsStore } from "./performance";

const USAGE_STATUS: Record<string, string> = { ok: "Live", estimated: "Estimated", stale: "Last known reading", needsAuth: "Sign-in needed", error: "Unavailable", absent: "Not set up", off: "Not read" };

function Provider({ snapshot, now }: { snapshot: UsageSnapshot; now: number }) {
  const live = usageLive(snapshot);
  const estimated = snapshot.status === "estimated";
  return (
    <div className="provider">
      <div className="provider-head">
        <AgentMark id={snapshot.provider} size={20} /><h2>{agentName(snapshot.provider)}</h2>
        {snapshot.plan ? <span className="badge">{snapshot.plan}</span> : null}
        {/* How fresh the reading is sits beside the name, in the same place for every agent. */}
        <span className={live ? "muted" : "status warn"}>{!snapshot.windows.length ? USAGE_STATUS[snapshot.status]
          : estimated ? `estimated, last read ${formatAgo(snapshot.fetchedAt, now)}`
          : live ? (snapshot.fetchedAt ? `updated ${formatAgo(snapshot.fetchedAt, now)}` : "live")
          : `${USAGE_STATUS[snapshot.status]}${snapshot.fetchedAt ? `, from ${formatAgo(snapshot.fetchedAt, now)}` : ""}`}</span>
        <span className="grow" />
      </div>
      {snapshot.windows.map((window) => {
        const rate = pace(window, now);
        return (
          <div key={window.id} className={`limit${live ? "" : " is-stale"}`}>
            <div>
              <div className="name">{window.label}</div>
              <div className="sub num">{window.resetsAt ? `Resets in ${formatSpan(window.resetsAt - now)} · ${formatClock(window.resetsAt)}` : ""}</div>
            </div>
            <Meter used={window.used} tick={rate?.elapsed} />
            <div className="pct num" title={window.estimated ? ESTIMATE_NOTE : undefined}>{window.estimated ? "≈" : null}{percent(window.used)}<small>%</small></div>
            {rate?.text ? <div className={`pace ${rate.tone}`}>{rate.text}</div> : null}
          </div>
        );
      })}
      {snapshot.note || !snapshot.windows.length ? <div className="provider-note">{snapshot.note || "No limits reported."}</div> : null}
    </div>
  );
}

const isoDay = (time: number) => { const d = new Date(time); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

/** A year of delegated work, a square a day. A day opens on the Today page. `beat` says when to look for newer figures. */
function CalendarSection({ beat, now }: { beat: string; now: number }) {
  const stats = useStore(statsStore, (s) => s.stats);
  useEffect(() => loadStats(), [beat]);
  const days = useMemo(() => (stats?.days ?? []).map((day) => ({ date: day.date, count: day.tasks, note: day.failed ? `${day.failed} failed` : undefined })), [stats]);
  // An older service answers without the days: then there is no calendar to show.
  if (!stats?.days) return null;
  const total = days.reduce((sum, day) => sum + day.count, 0);
  return (
    <section>
      <div className="section-head">
        <div className="grow"><h2>Tasks per day</h2><p>Every task delegated here in the last year, by the day it started. Pick a day to see what was done on it.</p></div>
        <span className="faint num">{`${total.toLocaleString()} ${total === 1 ? "task" : "tasks"}`}</span>
      </div>
      <Heatmap days={days} today={isoDay(now)} label="Tasks started each day in the last year" unit={["task", "tasks"]} onSelect={openDay} />
    </section>
  );
}

/** Reads the limits again and says what the reading found, so a refresh that changes nothing does not look like one that did not happen. */
async function refreshUsage(): Promise<void> {
  const key = (u: UsageSnapshot, w: LimitWindow) => `${u.provider}:${w.id}`;
  const before = new Map(app.get().usage.flatMap((u) => u.windows.map((w) => [key(u, w), percent(w.used)] as const)));
  const usage = await bridge.post<UsageSnapshot[]>("/usage/refresh");
  app.set({ usage });
  const moved = usage.flatMap((u) => u.windows.filter((w) => before.has(key(u, w)) && before.get(key(u, w)) !== percent(w.used))
    .map((w) => `${agentName(u.provider)} ${w.label.toLowerCase()} ${before.get(key(u, w))}% to ${percent(w.used)}%`));
  const unread = usage.filter((u) => u.status !== "ok" && u.windows.length).map((u) => agentName(u.provider));
  toast(unread.length ? `${unread.join(" and ")} could not be read just now; showing the last reading` : moved.length ? moved.slice(0, 3).join(" · ") : "Read again: nothing has changed");
}

/** Turns on reading the limits, from the note that says they are not being read. */
async function readThem(): Promise<void> {
  const config = await attempt(() => bridge.get<Config>("/config"));
  if (!config) return;
  if (await attempt(() => bridge.post("/config", { ...config, read_usage: true }), "Usage limits will be read")) {
    app.set({ usage: await bridge.post<UsageSnapshot[]>("/usage/refresh").catch(() => app.get().usage) });
  }
}

export function UsagePage() {
  const usage = useApp((s) => s.usage);
  const tasks = useApp((s) => s.tasks);
  const agents = useApp((s) => s.agents);
  // Times here are written relative to now ("updated 3m ago", "Resets in 2h 10m"), a minute at a time:
  // the clock's beat says when to read the time again, and the time is read when the page is drawn.
  const minuteBeat = useNow(60_000);
  const now = useMemo(() => Date.now(), [minuteBeat]);
  // What the old page compared to decide whether to draw itself again. Drawing is React's business
  // now; the sections that read their own figures still look for newer ones on the same beat.
  const minute = (time: number) => Math.floor((time - now) / 60000);
  const beat = JSON.stringify([usage.map((u) => [u.provider, u.status, u.note, minute(u.fetchedAt), u.windows.map((w) => [w.id, percent(w.used), minute(w.resetsAt ?? 0)])]), tasks.length, tasks.filter(isActive).length]);

  const rows = agents.map((agent) => {
    const mine = tasks.filter((t) => t.agent === agent.id);
    if (!mine.length) return null;
    const sum = (read: (task: TaskRow) => number | undefined | null) => mine.reduce((total, t) => total + (read(t) ?? 0), 0);
    const cost = sum((t) => t.usage?.cost);
    return (
      <tr key={agent.id}>
        <td><AgentLabel id={agent.id} /></td>
        <td className="r num">{mine.length}</td>
        <td className="r num">{mine.filter((t) => t.status === "done").length}</td>
        <td className="r num">{mine.filter((t) => t.status === "failed").length}</td>
        <td className="r num">{sum((t) => t.toolCalls)}</td>
        <td className="r num">{formatTokens(sum((t) => t.usage?.totalTokens)) || "–"}</td>
        <td className="r num">{cost ? `$${cost.toFixed(2)}` : "–"}</td>
        <td className="r num">{formatDuration(sum((t) => (t.endedAt ?? now) - (t.startedAt ?? t.createdAt)))}</td>
      </tr>
    );
  }).filter(Boolean);

  return (
    <>
      <header className="page-head"><h1>Usage</h1><span className="grow" />
        <button onClick={() => void attempt(refreshUsage)}><Icon name="refresh" />Refresh</button></header>
      <div className="page-body padded"><div className="narrow wide">
        {usage.length && usage.every((u) => u.status === "off") ? (
          <div className="banner-note">
            <div className="grow"><b>Usage limits are not being read</b>
              <p className="muted">To show them, Switchyard uses the sign-in the agents' own tools saved on this computer and asks each provider for the figures. Nothing else is sent, and the sign-in never leaves this computer.</p></div>
            <button className="primary" onClick={() => void readThem()}>Read them</button>
          </div>
        ) : null}
        <section>
          <div className="section-head">
            <div className="grow"><h2>Subscription limits</h2><p>Read with each tool's own sign-in on this computer. You are notified when a limit passes 80% and 95%.</p></div>
            <div className="legend"><span><i className="tick-sample" />Time passed in the window</span></div>
          </div>
          <div className="stack">{usage.map((snapshot) => <Provider key={snapshot.provider} snapshot={snapshot} now={now} />)}</div>
        </section>
        <CalendarSection beat={beat} now={now} />
        <InsightsSection beat={beat} />
        <PerformanceSection beat={beat} />
        <section>
          <div className="section-head"><div><h2>Delegated work</h2><p>Totals for the tasks in Switchyard's history.</p></div></div>
          {rows.length ? (
            <div className="table-box"><table>
              <thead><tr><th>Agent</th>{["Tasks", "Done", "Failed", "Tool calls", "Tokens", "Cost", "Time working"].map((label) => <th key={label} className="r">{label}</th>)}</tr></thead>
              <tbody>{rows}</tbody>
            </table></div>
          ) : (
            <div className="empty margin-0 max-width-none">
              <div className="art" style={{ "--art": "url('img/empty-usage.svg')" } as CSSProperties} /><p>Totals appear after the first delegated task.</p>
            </div>
          )}
        </section>
      </div></div>
    </>
  );
}
