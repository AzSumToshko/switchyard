// Tasks started together to compare agents, side by side: what each did, and a button that keeps
// one version and discards the others.
import { useCallback, useEffect, useState } from "react";
import { AgentLabel, IconButton, StatusIcon } from "../../components/basics";
import { ChangeView } from "../../components/ChangeView";
import { Markdown } from "../../components/Markdown";
import { attempt, confirmAction, openDialog, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { activityLabel, agentName, baseName, formatTokens, isActive, taskElapsed, taskModel } from "../../lib/format";
import type { AnyTask, TaskDetail, TaskRow } from "../../lib/types";
import { app, select } from "../state";

function CompareDialog({ rivals, close }: { rivals: TaskRow[]; close: () => void }) {
  /** Each rival in full, in the rivals' order; null for one that could not be read, and for all of them until the first reading. */
  const [full, setFull] = useState<(TaskDetail | null)[] | null>(null);
  const load = useCallback(async () => {
    setFull(await Promise.all(rivals.map((t) => bridge.get<TaskDetail>(`/tasks/${t.id}`).catch(() => null))));
  }, [rivals]);
  useEffect(() => { void load(); }, [load]);

  const column = (t: TaskDetail, all: (TaskDetail | null)[]) => {
    const copy = t.worktree;
    const others = all.filter((o): o is TaskDetail => Boolean(o && o.id !== t.id && o.worktree?.state === "active"));
    return (
      <div className="compare-col" key={t.id}>
        <div className="row"><AgentLabel id={t.agent} size={18} /><span className="mono muted truncate grow">{taskModel(t) ?? ""}</span><StatusIcon status={t.status} /></div>
        <div className="insp-stats padding-0">
          <div><b className="num">{taskElapsed(t)}</b>Time</div>
          <div><b className="num">{copy?.filesChanged ?? t.filesChanged.length}</b>Files</div>
          <div><b className="num">{t.usage?.totalTokens ? formatTokens(t.usage.totalTokens) : "–"}</b>Tokens</div>
          {t.check ? <div><b className={t.check.status === "passed" ? "status ok" : "status bad"}>{t.check.status === "passed" ? "Passed" : t.check.status === "failed" ? "Failed" : "…"}</b>Check</div> : null}
        </div>
        <div className="muted">{copy?.summary ?? ""}</div>
        {t.error ? <div className="note error-text">{t.error}</div> : null}
        {isActive(t) ? <div className="note">{activityLabel(t)}</div>
          : copy?.state === "active" ? (
            <div className="row">
              <button className="primary" disabled={copy.filesChanged === 0} onClick={() => confirmAction(`Use ${agentName(t.agent)}'s version?`, `Its changes are applied to ${baseName(copy.repo)} as uncommitted edits, and the other ${others.length === 1 ? "version is" : "versions are"} discarded.`, "Apply this one", async () => {
                if (!(await attempt(() => bridge.post(`/tasks/${t.id}/apply`), `Applied ${agentName(t.agent)}'s version`))) return;
                for (const other of others) await attempt(() => bridge.post(`/tasks/${other.id}/discard`));
                close();
                select(t.id);
              })}>Apply this one</button>
              <button className="quiet" onClick={() => { close(); select(t.id); }}>Open task</button>
            </div>
          ) : <div className="note">{copy ? `This version was ${copy.state}.` : ""}</div>}
        <div className="compare-body">
          {t.changes?.length ? t.changes.map((change, index) => <ChangeView key={`${index}:${change.path}`} change={change} basePath={t.cwd} open={false} />) : <div className="note">No file edits reported.</div>}
          {t.output ? <><div className="section-title">Report</div><div className="selectable"><Markdown source={t.output} /></div></> : null}
        </div>
      </div>
    );
  };

  return (
    <>
      <div className="dialog-head"><h1 className="grow" id="dialog-title">Compare agents</h1><IconButton icon="refresh" label="Refresh" onClick={() => void load()} /><IconButton icon="x" label="Close (Esc)" onClick={close} /></div>
      <div className="dialog-body"><p className="muted selectable">{rivals[0]?.title}</p>
        <div className="compare">
          {!full ? <div className="note">Loading…</div> : full.map((t, index) => {
            if (t) return column(t, full);
            // A column that could not be read says so, instead of the comparison quietly showing one side.
            const missing = rivals[index]!;
            return <div className="compare-col" key={missing.id}><div className="row"><AgentLabel id={missing.agent} size={18} /><span className="grow" /><StatusIcon status={missing.status} /></div><div className="note">This version could not be read. Close and open the comparison again.</div></div>;
          })}
        </div>
      </div>
    </>
  );
}

export function openCompare(task: AnyTask): void {
  const rivals = app.get().tasks.filter((t) => t.compareId && t.compareId === task.compareId).sort((a, b) => a.createdAt - b.createdAt);
  if (rivals.length < 2) return toast("The other task of this comparison is no longer in the list.", "error");
  openDialog((close) => <CompareDialog rivals={rivals} close={close} />, "wide");
}
