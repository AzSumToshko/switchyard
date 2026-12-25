// What the inspector's tabs show, apart from the pictures and the report: the activity log, the
// file changes, the task's details and its prompt.
import { memo, useCallback, useEffect, type ReactNode } from "react";
import { AgentLabel, Meter } from "../../components/basics";
import { ChangeView } from "../../components/ChangeView";
import { Icon } from "../../components/icons";
import { ToolCall } from "../../components/kit/ToolCall";
import { Markdown } from "../../components/Markdown";
import { copyText } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { agentName, cap, formatTokens, isActive, RELAYED, statusMeta, taskElapsed, taskModel } from "../../lib/format";
import { pressKey } from "../../lib/keys";
import { createStore, useStore } from "../../lib/store";
import type { AnyTask, LogEntry, TaskDetail } from "../../lib/types";
import { openTaskInEditor } from "../code/later";
import { openFolder, select, useApp } from "../state";
import { effortName, settingName } from "./actions";

// ---------------- activity ----------------

/** Anything else in the log: what was asked, what the agent wrote, what it thought, an error, a note. */
const Entry = memo(function Entry({ type, text, from, index, open, manager, toggle }: { type: LogEntry["type"]; text: string; from?: string; index: number; open: boolean; manager: string; toggle: (index: number) => void }) {
  const flip = () => toggle(index);
  if (type === "user") {
    const long = text.length > 420 || text.split("\n").length > 6;
    return (
      <div className={`entry-user ${open ? "open" : ""}`}>
        <div className="who">{from ? RELAYED[from] ?? "Sent by Switchyard" : index === 0 ? `Task from ${agentName(manager)}` : "Follow-up"}</div>
        <div className="text selectable">{text.trim()}</div>
        {long ? <span className="more" role="button" tabIndex={0} onClick={flip} onKeyDown={pressKey(flip)}>{open ? "Show less" : "Show all"}</span> : null}
      </div>
    );
  }
  if (type === "text") return <div className="selectable"><Markdown source={text.trim()} /></div>;
  if (type === "thought") {
    return (
      <div className={`thought ${open ? "open" : ""}`} role="button" tabIndex={0} aria-expanded={open} onClick={flip} onKeyDown={pressKey(flip)} title={open ? "Collapse" : "Show the agent's reasoning"}>
        <Icon name={open ? "chevronDown" : "chevronRight"} size={14} /><span className="text selectable">{text.trim().replace(/\*\*/g, "")}</span>
      </div>
    );
  }
  if (type === "error") return <div className="entry-error selectable">{text}</div>;
  return <div className="note">{text}</div>;
});

/** The log as a timeline. Tool calls that follow one another are listed together. */
export function Activity({ task, opened, toggle }: { task: TaskDetail; opened: ReadonlySet<number>; toggle: (index: number) => void }) {
  const active = isActive(task);
  const flip = useCallback((id: string) => toggle(Number(id)), [toggle]);
  // Only the steps after the agent last wrote or thought can still be going on; an older one that never said it ended did not.
  const lastWord = task.log.findLastIndex((entry) => entry.type !== "tool");
  const nodes: ReactNode[] = [];
  let tools: ReactNode[] | null = null;
  let toolsAt = 0;
  const flush = () => {
    if (tools) nodes.push(<div className="tools" key={`tools:${toolsAt}`}>{tools}</div>);
    tools = null;
  };
  task.log.forEach((entry, index) => {
    if (entry.type === "tool") {
      if (!tools) { tools = []; toolsAt = index; }
      tools.push(<ToolCall key={index} id={String(index)} text={entry.text} status={entry.status} detail={entry.detail} kind={entry.kind} args={entry.args} result={entry.result} at={entry.t} endedAt={entry.endedAt}
        open={opened.has(index)} toggle={flip} running={active && index > lastWord && entry.status !== "completed" && entry.status !== "failed"} />);
      return;
    }
    flush();
    nodes.push(<Entry key={index} type={entry.type} text={entry.text} from={entry.from} index={index} open={opened.has(index)} manager={task.manager} toggle={toggle} />);
  });
  flush();
  return <div className="timeline">{nodes}</div>;
}

// ---------------- details ----------------

export function Details({ task }: { task: AnyTask }) {
  const tasks = useApp((s) => s.tasks);
  // The names of the model's settings come from the agents' own lists.
  useApp((s) => s.agents);
  const usage = task.usage ?? {};
  const row = (label: string, value: ReactNode) => (value == null || value === "" ? null : <><dt>{label}</dt><dd className="selectable">{value}</dd></>);
  const reviewed = task.reviewOf ? tasks.find((t) => t.id === task.reviewOf) : null;
  const model = taskModel(task);
  const sessionId = task.sessionId;
  const committed = task.committed;
  return (
    <>
      <dl className="props">
        {row("Agent", <AgentLabel id={task.agent} />)}
        {row("Managed by", <AgentLabel id={task.manager} />)}
        {row("Reviews", reviewed ? <span className="link" role="button" tabIndex={0} onClick={() => select(reviewed.id)} onKeyDown={pressKey(() => select(reviewed.id))}>{reviewed.title}</span> : null)}
        {row("Model", model ? <span className="mono">{model}</span> : <span className="faint">Not reported yet</span>)}
        {row("Effort", effortName(task))}
        {row("Mode", settingName(task, "mode"))}
        {row("Routing", cap(task.routeReason))}
        {row("Kind", task.kind)}
        {row("Status", statusMeta(task.status).label + (task.stopReason && task.stopReason !== "end_turn" ? ` (${task.stopReason})` : ""))}
        {row("Started", new Date(task.startedAt ?? task.createdAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }))}
        {row("Duration", taskElapsed(task))}
        {row("Turns", task.turns > 1 ? String(task.turns) : null)}
        {row("Tool calls", String(task.toolCalls))}
        {row("Context", usage.used && usage.size ? <>{`${formatTokens(usage.used)} of ${formatTokens(usage.size)} tokens`}<div className="margin-top-6px max-width-200px"><Meter used={usage.used / usage.size} className="thin" /></div></> : null)}
        {row("Tokens used", usage.totalTokens ? usage.totalTokens.toLocaleString() : null)}
        {row("Cost", usage.cost ? `$${usage.cost.toFixed(3)} (agent's estimate)` : null)}
        {row("Folder", <span className="link mono" role="button" tabIndex={0} title="Open in Explorer" onClick={() => void openFolder(task.cwd)} onKeyDown={pressKey(() => void openFolder(task.cwd))}>{task.cwd}</span>)}
        {row("Branch", task.worktree ? <span className="mono">{task.worktree.branch}</span> : null)}
        {row("Session", sessionId ? <span className="link mono" role="button" tabIndex={0} title="Copy" onClick={() => void copyText(sessionId, "Session id copied")} onKeyDown={pressKey(() => void copyText(sessionId, "Session id copied"))}>{sessionId}</span> : null)}
        {row("Check", task.check && task.check.status !== "running" ? `${cap(task.check.status)}: ${task.check.command}` : null)}
        {row("Commit", committed ? `${committed.sha} on ${committed.branch}${committed.pushed ? ", pushed" : ""}${committed.pullRequest ? ` · ${committed.pullRequest}` : ""}` : null)}
        {row("Error", task.error)}
      </dl>
      {task.plan?.length ? (
        <>
          <div className="section-title">Plan</div>
          <div className="plan">
            {task.plan.map((item, index) => (
              <div className={item.status} key={index}>
                <span className={`status ${item.status === "completed" ? "ok" : "idle"}`}>{item.status === "in_progress" ? <span className="spinner" /> : <Icon name={item.status === "completed" ? "checkCircle" : "clock"} />}</span>
                <span>{item.content}</span>
              </div>
            ))}
          </div>
        </>
      ) : null}
    </>
  );
}

// ---------------- changes ----------------

/**
 * The git diff of an isolated task, read once, for agents that edit through the shell and report
 * no file changes. Null while it is being read.
 */
const gitDiffs = createStore<{ byTask: Record<string, string | null> }>({ byTask: {} });

/** After the copy is applied or discarded its diff is no longer what the task shows. */
export function forgetGitDiff(taskId: string): void {
  gitDiffs.set((state) => {
    const { [taskId]: _gone, ...rest } = state.byTask;
    return { byTask: rest };
  });
}

function useGitDiff(taskId: string, wanted: boolean): string | null | undefined {
  const diff = useStore(gitDiffs, (state) => state.byTask[taskId]);
  const unread = diff === undefined;
  useEffect(() => {
    if (!wanted || !unread || taskId in gitDiffs.get().byTask) return;
    const keep = (text: string | null) => gitDiffs.set((state) => ({ byTask: { ...state.byTask, [taskId]: text } }));
    keep(null);
    bridge.get<{ diff?: string }>(`/tasks/${taskId}/diff`).then((result) => keep(result.diff ?? "")).catch(() => keep(""));
  }, [taskId, wanted, unread]);
  return diff;
}

export function Changes({ task }: { task: TaskDetail }) {
  const changes = task.changes ?? [];
  const active = isActive(task);
  const fromGit = !changes.length && task.worktree?.state === "active" && !active;
  const diff = useGitDiff(task.id, fromGit);
  if (changes.length) return <>{changes.map((change, index) => <ChangeView key={`${index}:${change.path}`} change={change} basePath={task.cwd} open={index < 3} onOpen={(path) => void openTaskInEditor(task, path)} />)}</>;
  if (fromGit && diff == null) return <div className="note">Reading the changes…</div>;
  if (fromGit && diff) return <pre className="md selectable diff-text">{diff}</pre>;
  return <div className="empty padding-30px-10px"><p>{active ? "No file edits yet." : "The agent reported no file edits. Edits made through shell commands are not listed here."}</p></div>;
}

// ---------------- prompt ----------------

export function Prompt({ task }: { task: AnyTask }) {
  return (
    <>
      <div className="row margin-bottom-10px"><span className="muted grow">{`What ${agentName(task.manager)} asked for`}</span><button className="small" onClick={() => void copyText(task.prompt, "Prompt copied")}><Icon name="copy" size={14} />Copy</button></div>
      <div className="prompt-text selectable">{task.prompt}</div>
    </>
  );
}
