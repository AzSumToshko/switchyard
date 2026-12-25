// The head of an open stack: what it is, where its file is, what can be done with it in the state
// it is in, and, while something is being done, how far that is.
import { useEffect, useState } from "react";
import { IconButton } from "../../../components/basics";
import { Icon, type IconName } from "../../../components/icons";
import { openMenu } from "../../../components/overlay";
import { inApp } from "../../../lib/bridge";
import { formatAgo } from "../../../lib/format";
import { useNow } from "../../../lib/store";
import { askAgent, send } from "../actions";
import { type JobRow, type StackAction, type StackRow } from "../data";
import { plural, span } from "../format";
import { JobBar, JobOutputView } from "../Jobs";
import { Copy } from "../parts";
import { openFolder, openInEditor, stackDo, stackMenu } from "./deeds";
import { countWords, stacksUi, STATE_WORDS, useStacks } from "./model";
import { StackGlyph } from "./StackList";

/** A job that ended well is still seen for this long. */
const HOLD_MS = 6000;

function Act({ stack, action, label, icon, title, primary }: { stack: StackRow; action: StackAction; label: string; icon: IconName; title: string; primary?: boolean }) {
  return <button className={primary ? "primary" : ""} disabled={Boolean(stack.job)} title={title} aria-label={label} onClick={() => void stackDo(stack.name, action)}><Icon name={icon} /><span className="words">{label}</span></button>;
}

function Actions({ stack }: { stack: StackRow }) {
  const { state, fileMissing } = stack;
  const up = <Act key="up" stack={stack} action="up" label="Up" icon="playCircle" title="Bring it up as its file says now: what is missing is made, what changed is made anew" primary />;
  const start = <Act key="start" stack={stack} action="start" label="Start" icon="play" title="Start the containers that are there, as they are" primary={fileMissing} />;
  const stop = <Act key="stop" stack={stack} action="stop" label="Stop" icon="stop" title="Stop its containers; they stay, and so does what is in them" />;
  const restart = <Act key="restart" stack={stack} action="restart" label="Restart" icon="refresh" title="Stop and start its containers" />;
  return (
    <div className="dk-st-acts" role="toolbar" aria-label={`With ${stack.name}`}>
      {state === "running" ? [restart, stop] : state === "down" ? (fileMissing ? null : up) : state === "partial" ? [fileMissing ? start : up, restart, stop] : [fileMissing ? null : up, start]}
      <IconButton icon="more" label={`More for ${stack.name}`} className="" aria-haspopup="menu" onClick={(event) => openMenu(event.currentTarget, stackMenu(stack, true))} />
    </div>
  );
}

/** What is being done, or how it ended: its last line, and everything it said one click away. */
function JobLine({ job, stack }: { job: JobRow; stack: string }) {
  const [open, setOpen] = useState(false);
  const now = useNow();
  const running = job.state === "running";
  // One that was put away while it is still in the corner's list does not come back here.
  const away = () => stacksUi.set((state) => ({ seen: [...state.seen, job.id].slice(-50) }));
  const words = running ? job.line || "Starting" : job.state === "failed" ? job.error : job.state === "cancelled" ? "Stopped before it was finished" : job.result || "Done";
  return (
    <section className={`dk-st-job ${job.state}`} aria-label={job.title}>
      <div className="line">
        {running ? <span className="spinner" /> : <Icon name={job.state === "done" ? "checkCircle" : job.state === "failed" ? "alert" : "slashCircle"} />}
        <strong>{job.title}</strong>
        <span className="truncate said selectable" title={words}>{words}</span>
        <span className="faint num">{running ? span(now - job.startedAt) : formatAgo(job.endedAt, now)}</span>
        <button className="quiet small" aria-expanded={open} onClick={() => setOpen(!open)}><Icon name="chevronDown" size={14} />Output</button>
        {job.state === "failed" ? <button className="small" onClick={() => void askAgent({ stack })}><Icon name="spark" size={14} />Ask an agent why</button> : null}
        {running ? <button className="small" onClick={() => void send("/jobs/cancel", { id: job.id })}><Icon name="stop" size={14} />Stop</button> : <IconButton icon="x" label="Put it away" className="quiet small" onClick={away} />}
      </div>
      {running ? <JobBar job={job} /> : null}
      {open ? <JobOutputView id={job.id} state={job.state} /> : null}
    </section>
  );
}

export function StackHead({ stack, job }: { stack: StackRow; job: JobRow | undefined }) {
  const seen = useStacks((state) => state.seen);
  const [, setLate] = useState(0);
  const [file] = stack.files;
  const ended = job && job.state !== "running" ? job.endedAt ?? 0 : null;
  // How it ended well goes away by itself; what failed stays until it was read.
  const fresh = job && !seen.includes(job.id) && (job.state === "running" || job.state === "failed" || Date.now() - (ended ?? 0) < HOLD_MS);
  useEffect(() => { if (ended === null || job?.state === "failed") return; const timer = setTimeout(() => setLate((turn) => turn + 1), Math.max(0, HOLD_MS - (Date.now() - ended)) + 50); return () => clearTimeout(timer); }, [ended, job?.state]);
  return (
    <>
      <header className="dk-st-head">
        <div className="who">
          <h2><StackGlyph stack={stack} /><span className="truncate" title={stack.name}>{stack.name}</span></h2>
          <div className="sub">
            <span className="num">{stack.state === "running" || stack.state === "partial" ? countWords(stack) : `${STATE_WORDS[stack.state]}${stack.total ? `, ${plural(stack.total, "container")}` : ""}`}</span>
            {stack.problems ? <span className="dk-problem"><Icon name="alert" size={14} />{plural(stack.problems, "problem")}</span> : null}
            {file ? <span className="path"><Copy text={file} what="Path copied" />{stack.files.length > 1 ? <span className="faint" title={stack.files.slice(1).join("\n")}>+{stack.files.length - 1}</span> : null}</span> : <span className="faint">No compose file is known</span>}
            {stack.folder && inApp ? <IconButton icon="folder" label="Open its folder" className="quiet small" onClick={() => openFolder(stack.folder)} /> : null}
            {file && !stack.fileMissing ? <IconButton icon="braces" label="Open the file in the Code page" className="quiet small" onClick={() => openInEditor(stack, file)} /> : null}
          </div>
        </div>
        <Actions stack={stack} />
      </header>
      {stack.fileMissing ? <p className="dk-st-gone"><Icon name="alert" size={14} /><span>{file ? "Its compose file is not where it was. " : ""}{stack.state === "down" ? "It cannot be brought up without it. Put the file back, or forget the stack." : "It can still be started, stopped and taken down, but not brought up anew, built or changed."}</span></p> : null}
      {fresh ? <JobLine key={job.id} job={job} stack={stack.name} /> : null}
    </>
  );
}
