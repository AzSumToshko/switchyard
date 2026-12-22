// "Where it went" on the Usage page: the last 7 days of tokens by day and by project, read by
// the daemon from the agents' own session logs.
import { useEffect, useMemo } from "react";
import { bridge } from "../../lib/bridge";
import { formatAgo, formatTokens } from "../../lib/format";
import { createStore, useNow, useStore } from "../../lib/store";

interface Count { fresh: number; cached: number; turns: number }
interface Insights {
  scannedAt: number;
  scanning?: boolean;
  days: { date: string; claude: Count; codex: Count }[];
  projects: { path: string; name: string; claude: Count; codex: Count; lastActive: string }[];
}

// Kept between visits to the page, as the old code kept it in globals.
const held = createStore({ insights: null as Insights | null, error: "" });
let insightsAt = 0;
let insightsTries = 0;

export function loadInsights(force: boolean): void {
  if (!force && Date.now() - insightsAt < 60_000) return;
  insightsAt = Date.now();
  bridge.get<Insights>("/insights").then((result) => {
    held.set({ insights: result, error: "" });
    // A first scan takes a few seconds; look again shortly so the page fills in by itself,
    // but give up after about two minutes rather than asking forever.
    if ((result.scanning || !result.scannedAt) && insightsTries++ < 30) setTimeout(() => loadInsights(true), 4000);
    else insightsTries = 0;
  }).catch((error: unknown) => {
    held.set({ error: (error as Error)?.message || "The daemon did not answer." });
    insightsTries = 0;
  });
}

const total = (count: Count) => count.fresh;

/** `beat` changes whenever the old page would have drawn itself again, which is when it looked for a newer breakdown. */
export function InsightsSection({ beat }: { beat: string }) {
  const insights = useStore(held, (s) => s.insights);
  const error = useStore(held, (s) => s.error);
  const minuteBeat = useNow(60_000);
  const now = useMemo(() => Date.now(), [minuteBeat]);
  useEffect(() => loadInsights(false), [beat]);

  const head = (
    <div className="section-head">
      <div className="grow"><h2>Where it went</h2>
        <p>The last 7 days, read from Claude Code's and Codex's own session logs on this computer. Counts every session, not only tasks started here. Cache reads are left out, since they weigh far less against a limit.</p></div>
      {insights?.scannedAt ? <span className="faint">{insights.scanning ? "Updating…" : `Updated ${formatAgo(insights.scannedAt, now)}`}</span> : null}
    </div>
  );
  if (!insights?.scannedAt && error) {
    return (
      <section>{head}
        <div className="banner-note"><span className="grow">{`The breakdown could not be read: ${error}`}</span>
          <button className="small" onClick={() => { held.set({ error: "" }); loadInsights(true); }}>Try again</button></div>
      </section>
    );
  }
  if (!insights?.scannedAt) return <section>{head}<div className="skeleton padding-0">{[80, 60, 70].map((w) => <i key={w} style={{ width: `${w}%` }} />)}</div></section>;

  const dayMax = Math.max(1, ...insights.days.map((d) => total(d.claude) + total(d.codex)));
  const projects = insights.projects.filter((p) => total(p.claude) + total(p.codex) > 0).slice(0, 12);
  const projectMax = Math.max(1, ...projects.map((p) => total(p.claude) + total(p.codex)));
  const all = insights.projects.reduce((n, p) => n + total(p.claude) + total(p.codex), 0) || 1;
  return (
    <section>{head}
      <div className="table-box padding-16px-16px-12px">
        <div className="legend margin-bottom-10px"><span><i className="sw claude" />Claude</span><span><i className="sw codex" />Codex</span><span className="grow" /><span>Tokens per day</span></div>
        <div className="days">
          {insights.days.map((day) => {
            const date = new Date(`${day.date}T12:00:00`);
            const sum = total(day.claude) + total(day.codex);
            return (
              <div key={day.date} className="day" title={`${date.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" })}\nClaude ${formatTokens(total(day.claude)) || 0} · Codex ${formatTokens(total(day.codex)) || 0}`}>
                <div className="day-bar">
                  <i className="codex" style={{ height: `${(total(day.codex) / dayMax) * 100}%` }} />
                  <i className="claude" style={{ height: `${(total(day.claude) / dayMax) * 100}%` }} />
                </div>
                <div className="num">{sum ? formatTokens(sum) : "–"}</div>
                <div className="faint">{date.toLocaleDateString([], { weekday: "short" })}</div>
              </div>
            );
          })}
        </div>
      </div>
      <div className="table-box margin-top-14px"><table>
        <thead><tr><th>Project</th><th className="width-34pct">Share</th><th className="r">Claude</th><th className="r">Codex</th><th className="r">Turns</th><th className="r">Last active</th></tr></thead>
        <tbody>
          {projects.map((p) => {
            const sum = total(p.claude) + total(p.codex);
            return (
              <tr key={p.path} title={p.path}>
                <td><span className="truncate display-block max-width-220px">{p.name}</span></td>
                <td><div className="row"><div className="share">
                  <i className="claude" style={{ width: `${(total(p.claude) / projectMax) * 100}%` }} />
                  <i className="codex" style={{ width: `${(total(p.codex) / projectMax) * 100}%` }} /></div><span className="num faint width-34px text-align-right">{`${Math.round((sum / all) * 100)}%`}</span></div></td>
                <td className="r num">{formatTokens(total(p.claude)) || "–"}</td>
                <td className="r num">{formatTokens(total(p.codex)) || "–"}</td>
                <td className="r num">{(p.claude.turns + p.codex.turns).toLocaleString()}</td>
                <td className="r num">{new Date(`${p.lastActive}T12:00:00`).toLocaleDateString([], { weekday: "short", day: "numeric" })}</td>
              </tr>
            );
          })}
        </tbody>
      </table></div>
    </section>
  );
}
