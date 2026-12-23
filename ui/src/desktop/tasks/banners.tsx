// What sits between a task's numbers and its tabs: a limit that stopped it, when a scheduled task
// starts, the state of its review loop, and how the project's check went.
import { IconButton } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, copyText, openDialog } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { agentName, formatClock, formatDuration, formatSpan, isActive } from "../../lib/format";
import { useNow } from "../../lib/store";
import type { AnyTask } from "../../lib/types";
import { select } from "../state";

const LOOP_RUNNING = ["building", "reviewing", "fixing"];

function ScheduledNode({ task }: { task: AnyTask }) {
  // The countdown is rewritten every minute.
  useNow(60_000);
  return (
    <div className="isolated">
      <div>
        <div className="what">{task.scheduledReason ?? "Scheduled"}</div>
        <p>{`Starts by itself ${task.runAt ? `around ${formatClock(task.runAt)} (in ${formatSpan(task.runAt - Date.now())})` : "later"}.`}</p>
      </div>
      <div className="row">
        <button className="primary" onClick={() => void attempt(() => bridge.post(`/tasks/${task.id}/start`), "Starting now")}><Icon name="play" size={14} />Start now</button>
        <button className="danger" onClick={() => void attempt(() => bridge.post(`/tasks/${task.id}/cancel`), "Task cancelled")}>Cancel</button>
      </div>
    </div>
  );
}

function LoopNode({ task }: { task: AnyTask }) {
  const loop = task.pipeline;
  if (!loop) return null;
  const running = LOOP_RUNNING.includes(loop.state);
  const title = { building: "building", reviewing: "in review", fixing: "fixing", ready: "ready", exhausted: "out of rounds", stopped: "stopped" }[loop.state];
  const tone = loop.state === "ready" ? "ok" : loop.state === "exhausted" ? "warn" : loop.state === "stopped" ? "idle" : "";
  const reviewId = loop.reviewId;
  return (
    <div className="isolated">
      <div className="row">
        <span className={`status ${tone}`}>{running ? <span className="spinner" /> : <Icon name={loop.state === "ready" ? "checkCircle" : loop.state === "exhausted" ? "alert" : "slashCircle"} />}</span>
        <div className="grow">
          <div className="what">{`Review loop with ${agentName(loop.reviewer)}: ${title}`}</div>
          <p>{`${loop.round ? `Round ${loop.round} of ${loop.maxRounds} of fixes. ` : ""}${loop.note ?? ""}`}</p>
        </div>
        {reviewId ? <button className="small" onClick={() => select(reviewId)}>Open review</button> : null}
        {running ? <button className="small danger" onClick={() => void attempt(() => bridge.post(`/tasks/${task.id}/stop-loop`), "Loop stopped")}>Stop loop</button> : null}
      </div>
    </div>
  );
}

function CheckNode({ task }: { task: AnyTask }) {
  const check = task.check;
  if (!check) return null;
  const tone = check.status === "passed" ? "ok" : check.status === "failed" ? "bad" : "";
  const output = check.output;
  return (
    <div className="check-line">
      <span className={`status ${tone}`}>{check.status === "running" ? <span className="spinner" /> : <Icon name={check.status === "passed" ? "checkCircle" : "xCircle"} />}</span>
      <span className="grow truncate">{check.status === "running" ? "Running the check: " : check.status === "passed" ? "Check passed: " : "Check failed: "}<span className="mono">{check.command}</span></span>
      {check.durationMs ? <span className="faint num">{formatDuration(check.durationMs)}</span> : null}
      {output ? <button className="small quiet" onClick={() => openOutput(`Check ${check.status}`, check.command, output)}>Output</button> : null}
    </div>
  );
}

export function openOutput(title: string, subtitle: string, text: string): void {
  openDialog((close) => (
    <>
      <div className="dialog-head"><h1 className="grow" id="dialog-title">{title}</h1><IconButton icon="x" label="Close (Esc)" onClick={close} /></div>
      <div className="dialog-body">
        <div className="mono muted selectable">{subtitle}</div>
        <pre className="output selectable">{text}</pre>
      </div>
      <div className="dialog-foot"><span className="grow" /><button onClick={() => void copyText(text, "Output copied")}><Icon name="copy" size={14} />Copy</button><button className="primary" onClick={close}>Close</button></div>
    </>
  ));
}

/** A task its agent's usage limit stopped: say so, and offer to continue it. */
function LimitNode({ task }: { task: AnyTask }) {
  return (
    <div className="suggestion"><span className="status warn"><Icon name="alert" /></span>
      <div className="grow"><b>{`${agentName(task.agent)} ran out of quota before it finished`}</b><p>Continue it in the same session. If the limit has not reset yet, it waits and continues by itself.</p></div>
      <button className="small primary" onClick={() => void attempt(() => bridge.post(`/tasks/${task.id}/resume`), "Continuing")}><Icon name="play" size={14} />Continue</button>
    </div>
  );
}

/** Everything that sits between a task's numbers and its tabs. */
export function TaskBanners({ task }: { task: AnyTask }) {
  return (
    <>
      {task.limitHit && !isActive(task) ? <LimitNode task={task} /> : null}
      {task.status === "scheduled" ? <ScheduledNode task={task} /> : null}
      <LoopNode task={task} />
      <CheckNode task={task} />
    </>
  );
}
