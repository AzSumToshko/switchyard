// "How the agents are doing" on the Usage page: which agent handles which kind of work well,
// from the task history, and the routing changes that history would support.
import { useEffect } from "react";
import { AgentLabel } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { agentName, cap, formatDuration, formatTokens } from "../../lib/format";
import { createStore, useStore } from "../../lib/store";

interface Cell { agent: string; kind: string; tasks: number; clean: number; failed: number; medianMs: number; medianTokens: number }
interface Suggestion { kind: string; from: string; to: string; text: string }
interface RoutingStats { cells: Cell[]; suggestions: Suggestion[]; sample: number }

// Kept between visits to the page, as the old code kept it in globals.
const held = createStore({ stats: null as RoutingStats | null });
let routingStatsAt = 0;

function loadStats(): void {
  if (Date.now() - routingStatsAt <= 30_000) return;
  routingStatsAt = Date.now();
  bridge.get<RoutingStats>("/stats").then((result) => {
    // An answer that is not the figures (an older service) leaves the section as it was, as the old page did.
    if (Array.isArray(result?.cells)) held.set({ stats: result });
  }).catch(() => {});
}

/** `beat` changes whenever the old page would have drawn itself again, which is when it looked for newer figures. */
export function PerformanceSection({ beat }: { beat: string }) {
  const stats = useStore(held, (s) => s.stats);
  useEffect(() => loadStats(), [beat]);

  const head = (
    <div className="section-head"><div><h2>How the agents are doing</h2>
      <p>From the tasks in Switchyard's history. A task counts as right first time when it finished with no failed check, no fix round and no follow-up.</p></div></div>
  );
  if (!stats?.cells.length) return <section>{head}<div className="note">{stats ? "No finished tasks yet." : "Loading…"}</div></section>;
  return (
    <section>{head}
      {stats.suggestions.map((suggestion) => (
        <div key={`${suggestion.kind}:${suggestion.to}`} className="suggestion">
          <span className="status warn"><Icon name="spark" /></span>
          <div className="grow"><b>{`Route ${suggestion.kind} work to ${agentName(suggestion.to)}?`}</b><p>{suggestion.text}</p></div>
          <button className="small" onClick={async () => {
            if (await attempt(() => bridge.post("/stats/apply", { kind: suggestion.kind, to: suggestion.to }), `${cap(suggestion.kind)} work now goes to ${agentName(suggestion.to)}`)) { routingStatsAt = 0; loadStats(); }
          }}>Change routing</button>
        </div>
      ))}
      <div className="table-box"><table>
        <thead><tr><th>Kind of work</th><th>Agent</th><th className="width-26pct">Right first time</th><th className="r">Tasks</th><th className="r">Failed</th><th className="r">Typical time</th><th className="r">Typical tokens</th></tr></thead>
        <tbody>
          {stats.cells.map((cell) => (
            <tr key={`${cell.kind}:${cell.agent}`}>
              <td>{cell.kind === "unspecified" ? <span className="faint">Not specified</span> : cap(cell.kind)}</td>
              <td><AgentLabel id={cell.agent} /></td>
              <td><div className="row"><div className="share"><i style={{ width: `${(cell.clean / cell.tasks) * 100}%`, background: "var(--text-2)" }} /></div><span className="num faint width-72px text-align-right">{`${cell.clean} of ${cell.tasks}`}</span></div></td>
              <td className="r num">{cell.tasks}</td>
              <td className="r num">{cell.failed || "–"}</td>
              <td className="r num">{cell.medianMs ? formatDuration(cell.medianMs) : "–"}</td>
              <td className="r num">{formatTokens(cell.medianTokens) || "–"}</td>
            </tr>
          ))}
        </tbody>
      </table></div>
      {stats.sample < 20 ? <div className="note margin-top-8px">{`Based on ${stats.sample} tasks. Suggestions appear once two agents have each done at least four tasks of the same kind.`}</div> : null}
    </section>
  );
}
