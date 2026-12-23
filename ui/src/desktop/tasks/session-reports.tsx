// Reports of Claude Code and Codex sessions started outside Switchyard (src/turnlog.ts makes
// them): the list the map and Today show, and the dialog a report opens in, since it has no task.
import { IconButton } from "../../components/basics";
import { Icon } from "../../components/icons";
import { openDialog } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { formatAgo } from "../../lib/format";
import { WORK_KIND } from "../../lib/report";
import { createStore } from "../../lib/store";
import type { SessionReportBrief } from "../../lib/types";
import { Report } from "./Report";

/** The newest reports first, as the map shows them. */
export const sessionReports = createStore<{ list: SessionReportBrief[] }>({ list: [] });
const EVERY_MS = 10_000;
let readAt = 0;

/** GET /reports/sessions. A service older than this window has none. */
export async function readSessionReports(query = ""): Promise<SessionReportBrief[]> {
  const data = await bridge.get<{ reports?: SessionReportBrief[] }>(`/reports/sessions${query}`);
  return Array.isArray(data?.reports) ? data.reports : [];
}

/** Reads the list again when the last reading is old enough. One is made shortly after a session's turn ends. */
export function loadSessionReports(force = false): void {
  if (!force && Date.now() - readAt < EVERY_MS) return;
  readAt = Date.now();
  readSessionReports().then((list) => sessionReports.set({ list })).catch(() => {});
}

/** A session's report, over everything. */
export function openSessionReport(brief: Pick<SessionReportBrief, "id" | "title">): void {
  openDialog((close) => (
    <>
      <div className="dialog-head"><h1 className="grow truncate" id="dialog-title">{brief.title || "Report"}</h1><IconButton icon="x" label="Close (Esc)" onClick={close} /></div>
      <div className="dialog-body"><Report task={{ id: brief.id }} /></div>
    </>
  ), "report-dialog");
}

/** A line per report, each opening it. */
export function SessionReportRows({ list }: { list: SessionReportBrief[] }) {
  return (
    <div className="report-list">
      {list.map((brief) => {
        const live = brief.links?.find((link) => link.kind === "live");
        return (
          <div className="row report-session-row" key={brief.id}>
            {brief.kind ? <span className="report-kind">{WORK_KIND[brief.kind]}</span> : null}
            <button className="link truncate grow" title={brief.headline} onClick={() => openSessionReport(brief)}>{brief.headline || brief.title}</button>
            {brief.pictures ? <span className="faint" title={`${brief.pictures} ${brief.pictures === 1 ? "screenshot" : "screenshots"}`}><Icon name="image" size={14} /></span> : null}
            {live ? <span className="status ok" title={live.url}>Live</span> : null}
            <span className="faint num">{formatAgo(brief.at)}</span>
          </div>
        );
      })}
    </div>
  );
}
