// What takes a while (a pull, a build, bringing a stack up), always in sight in the page's corner:
// one line while it is closed, and each job with its progress and output when it is opened.
import { useEffect, useRef, useState } from "react";
import { IconButton } from "../../components/basics";
import { Icon, type IconName } from "../../components/icons";
import { bridge } from "../../lib/bridge";
import { formatAgo } from "../../lib/format";
import { useNow } from "../../lib/store";
import { send } from "./actions";
import { useDocker, type JobOutput, type JobRow } from "./data";
import { span } from "./format";

const ICONS: Record<JobRow["kind"], IconName> = { pull: "download", push: "upload", build: "hammer", stack: "versions", prune: "trash", save: "download", load: "upload", backup: "download", restore: "undo", clone: "copy", run: "play", copy: "copy", engine: "power", scan: "search" };
/** A job that ended stays this long in the closed corner, so how it ended is seen. */
const HOLD_MS = 5000;

export function JobOutputView({ id, state }: { id: string; state: JobRow["state"] }) {
  const [lines, setLines] = useState<string[]>([]);
  const box = useRef<HTMLPreElement>(null);
  const stuck = useRef(true);
  useEffect(() => {
    let over = false;
    let after = 0;
    void (async () => {
      while (!over) {
        try {
          const read = await bridge.get<JobOutput>(`/docker/jobs/output?id=${id}&after=${after}&wait=1`);
          if (over) return;
          after = read.seq;
          if (read.lines.length) setLines((old) => [...old, ...read.lines].slice(-2000));
          if (read.state !== "running" && !read.lines.length) return;
        } catch { return; }
      }
    })();
    return () => { over = true; };
  }, [id]);
  useEffect(() => { if (stuck.current && box.current) box.current.scrollTop = box.current.scrollHeight; }, [lines]);
  return <pre ref={box} className="dk-output selectable" onScroll={(event) => { const at = event.currentTarget; stuck.current = at.scrollHeight - at.scrollTop - at.clientHeight < 24; }}>{lines.length ? lines.join("\n") : state === "running" ? "Waiting for its first words…" : "It said nothing."}</pre>;
}

export function JobBar({ job }: { job: JobRow }) {
  return <span className={`dk-progress ${job.state} ${job.progress === null && job.state === "running" ? "unknown" : ""}`}><i style={job.progress === null ? undefined : { width: `${Math.round(job.progress * 100)}%` }} /></span>;
}

function JobItem({ job }: { job: JobRow }) {
  const [open, setOpen] = useState(job.state === "failed");
  const now = useNow();
  const words = job.state === "running" ? job.line || "Starting" : job.state === "failed" ? job.error : job.state === "cancelled" ? "Stopped" : job.result || "Done";
  return (
    <li className={`dk-job ${job.state}`}>
      <div className="line">
        <button className="quiet open" aria-expanded={open} onClick={() => setOpen(!open)}>
          {job.state === "running" ? <span className="spinner" /> : <Icon name={job.state === "done" ? "checkCircle" : job.state === "failed" ? "alert" : "slashCircle"} />}
          <span className="text"><strong className="truncate" title={job.title}>{job.title}</strong><span className="truncate" title={words}>{words}</span></span>
          <span className="faint num">{job.state === "running" ? span(now - job.startedAt) : formatAgo(job.endedAt, now)}</span>
        </button>
        {job.state === "running" ? <IconButton icon="x" label="Stop it" className="quiet small" onClick={() => send("/jobs/cancel", { id: job.id })} /> : <IconButton icon="x" label="Take it off the list" className="quiet small" onClick={() => send("/jobs/clear", { id: job.id })} />}
      </div>
      {job.state === "running" ? <JobBar job={job} /> : null}
      {open && job.layers.length && job.state === "running" ? <ul className="dk-layers">{job.layers.map((layer) => <li key={layer.id}><code className="truncate" title={layer.id}>{/^[0-9a-f]{13,}$/.test(layer.id) ? layer.id.slice(0, 12) : layer.id}</code><span className="truncate">{layer.status}</span><span className="dk-progress running"><i style={{ width: `${layer.total ? Math.min(100, (layer.current / layer.total) * 100) : 0}%` }} /></span></li>)}</ul> : null}
      {open && !(job.layers.length && job.state === "running") ? <JobOutputView id={job.id} state={job.state} /> : null}
    </li>
  );
}

export function Jobs() {
  const jobs = useDocker((state) => state.jobs);
  const [open, setOpen] = useState(false);
  const now = useNow();
  const box = useRef<HTMLDivElement>(null);
  const running = jobs.filter((job) => job.state === "running");
  const fresh = jobs.filter((job) => job.state !== "running" && job.endedAt && now - job.endedAt < HOLD_MS);
  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => { if (!box.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [open]);
  if (!jobs.length) return null;
  const first = running[0] ?? fresh[0];
  return (
    <div className="dk-jobs" ref={box} onKeyDown={(event) => { if (event.key === "Escape" && open) { event.stopPropagation(); setOpen(false); } }}>
      {open ? (
        <section className="dk-jobs-list" aria-label="Jobs">
          <header><h3>Jobs</h3><span className="grow" />{jobs.some((job) => job.state !== "running") ? <button className="quiet small" onClick={() => send("/jobs/clear", {})}>Clear ended</button> : null}<IconButton icon="chevronDown" label="Close" className="quiet small" onClick={() => setOpen(false)} /></header>
          <ul>{jobs.map((job) => <JobItem key={job.id} job={job} />)}</ul>
        </section>
      ) : (
        <button className={`dk-jobs-button ${first ? `live ${first.state}` : ""}`} aria-expanded={false} aria-label={running.length ? `${running.length} jobs running` : "Jobs"} onClick={() => setOpen(true)}>
          <Icon name={first ? (first.state === "failed" ? "alert" : first.state === "done" ? "checkCircle" : ICONS[first.kind]) : "list"} />
          {first ? <span className="text"><strong className="truncate">{first.title}</strong><span className="truncate">{first.state === "running" ? (running.length > 1 ? `and ${running.length - 1} more` : first.line || "Starting") : first.state === "failed" ? first.error : first.result || "Done"}</span></span> : <span>Jobs</span>}
          {first?.state === "running" ? <JobBar job={first} /> : null}
        </button>
      )}
    </div>
  );
}
