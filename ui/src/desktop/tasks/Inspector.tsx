// The panel beside the task list that shows one task: what it is doing, a permission it asks for,
// its isolated copy, its tabs, and the box that replies to its agent.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AgentLabel, ElapsedLabel, IconButton, Skeleton, StatusIcon, Tabs, type TabItem } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { activityLabel, agentName, baseName, formatAgo, formatTokens, isActive, statusMeta, taskElapsed, taskModel } from "../../lib/format";
import { useNow } from "../../lib/store";
import type { AnyTask } from "../../lib/types";
import { openTaskInEditor } from "../code/reveal";
import { app, closeInspector, openFolder, refreshDetail, selectedTask, useApp, type InspectorTab } from "../state";
import { TerminalButton } from "../terminal-open";
import { effortName, openReview, taskMenu } from "./actions";
import { TaskBanners } from "./banners";
import { openCompare } from "./compare";
import { Activity, Changes, Details, forgetGitDiff, Prompt } from "./inspector-body";
import { Pictures } from "./pictures";
import { Report } from "./Report";
import { inAnswerOrder } from "../../lib/answers";

export function Inspector() {
  const selectedId = useApp((s) => s.selectedId);
  const task = useApp(selectedTask);
  // The frame is made once per task, so the reply box keeps its text between refreshes and is empty for another task.
  return <aside className="inspector" id="inspector" aria-label="Task details" hidden={!selectedId}>{task ? <Frame key={task.id} task={task} /> : null}</aside>;
}

const KILL_TEXT = "Its agent and every process it started are ended at once, mid-step. Files it was writing may be left half done.";

function Frame({ task }: { task: AnyTask }) {
  const stored = useApp((s) => s.tab);
  // The names of the model's settings come from the agents' own lists.
  useApp((s) => s.agents);
  // Which long entries of the log are open. Another task starts with all of them closed.
  const [opened, setOpened] = useState<ReadonlySet<number>>(() => new Set());
  const toggle = useCallback((index: number) => setOpened((before) => {
    const next = new Set(before);
    if (!next.delete(index)) next.add(index);
    return next;
  }), []);

  const detail = "log" in task ? task : null;
  const active = isActive(task);
  const pictures = Boolean(task.shots) || Boolean(task.images?.length);
  // A tab that this task does not have falls back to the activity. A finished task has a report (Report.tsx).
  const tab: InspectorTab = (stored === "preview" && !pictures) || (stored === "report" && active) ? "activity" : stored;
  useEffect(() => { if (tab !== stored) app.set({ tab }); }, [tab, stored]);
  // A task that is watched while it finishes turns to its report.
  const wasActive = useRef(active);
  useEffect(() => {
    if (wasActive.current && !active && app.get().tab === "activity") app.set({ tab: "report" });
    wasActive.current = active;
  }, [active]);

  // The activity log stays at its end while the user is at its end (within 80px), and is left
  // where it is otherwise. A tab starts at the top when it is first shown, the activity at its end.
  const body = useRef<HTMLDivElement>(null);
  const before = useRef<{ tab: InspectorTab | null; height: number }>({ tab: null, height: 0 });
  // Whether the user was at the end of the log when it was last measured. Kept from the last scroll,
  // because by the time new entries are drawn the banners above may have changed the height too.
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    const el = body.current;
    // Nothing can be measured while another page is shown.
    if (!el || !el.clientHeight) return;
    if (before.current.tab !== tab) {
      el.scrollTop = tab === "activity" ? el.scrollHeight : 0;
      atEnd.current = true;
    } else if (tab === "activity" && el.scrollHeight !== before.current.height && atEnd.current) el.scrollTop = el.scrollHeight;
    before.current = { tab, height: el.scrollHeight };
  });
  const onScroll = () => {
    const el = body.current;
    if (el?.clientHeight) atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  const changeCount = detail?.changes?.length ?? task.filesChanged.length;
  const tabs: TabItem<InspectorTab>[] = [
    ...(active ? [] : [{ id: "report" as const, label: "Report" }]), { id: "activity", label: "Activity" }, { id: "changes", label: "Changes", count: changeCount },
    ...(pictures ? [{ id: "preview" as const, label: "Pictures", count: task.images?.length }] : []), { id: "details", label: "Details" }, { id: "prompt", label: "Prompt" },
  ];

  return (
    <>
      <Head task={task} />
      <Stats task={task} />
      <div id="insp-approval"><Approval task={task} /></div>
      <div className="notices"><div id="insp-isolated"><Isolated task={task} /></div><div id="insp-banners"><TaskBanners task={task} /></div></div>
      <div className="insp-tabs"><Tabs variant="navigation" id="insp-tabs" label="Parts of this task" items={tabs} value={tab} onChange={(next) => app.set({ tab: next })} /></div>
      <div className="insp-body" id="insp-body" role="tabpanel" ref={body} onScroll={onScroll}>
        {tab === "activity" ? (detail ? <Activity task={detail} opened={opened} toggle={toggle} /> : <Skeleton widths={[70, 90, 55]} className="padding-0" />)
          : tab === "details" ? <Details task={task} />
          : tab === "changes" ? (detail?.changes ? <Changes task={detail} /> : <div className="note">Loading…</div>)
          : tab === "preview" ? <Pictures task={task} />
          : tab === "report" ? <Report key={`${task.id}:${task.status}:${task.endedAt}`} task={task} />
          : <Prompt task={task} />}
      </div>
      <Composer task={task} />
    </>
  );
}

function Head({ task }: { task: AnyTask }) {
  // "5m ago" goes stale without a redraw every minute.
  useNow(60_000);
  const meta = statusMeta(task.status);
  const active = isActive(task);
  const model = taskModel(task);
  const effort = effortName(task);
  return (
    <div className="insp-head" id="insp-head">
      <div className="row">
        <span className={`status ${meta.tone}`}><StatusIcon status={task.status} />{meta.label}</span>
        <span className="faint num">{active ? <ElapsedLabel task={task} /> : `${taskElapsed(task)} · ${formatAgo(task.endedAt ?? task.createdAt)}`}</span>
        <span className="grow" />
        {task.compareId ? <button className="small" onClick={() => openCompare(task)}><Icon name="columns" size={14} />Compare</button> : null}
        {!active && task.status === "done" ? <button className="small" onClick={() => openReview(task)}><Icon name="review" size={14} />Review</button> : null}
        <IconButton icon="braces" label="Open in the editor: its folder, its conversation and the files it changed" onClick={() => void openTaskInEditor(task)} />
        <TerminalButton task={task} />
        <IconButton icon="more" label="More actions" onClick={(event) => taskMenu(task, event.currentTarget)} />
        <IconButton icon="x" label="Close (Esc)" onClick={closeInspector} />
      </div>
      <div className="title selectable" title={task.title}>{task.title}</div>
      <div className="insp-route">
        <AgentLabel id={task.manager} /><span className="sep"><Icon name="arrowRight" size={14} /></span><AgentLabel id={task.agent} />
        {model ? <><span className="sep">·</span><span className="mono">{model}</span></> : null}
        {effort ? <><span className="sep">·</span><span>{`${effort} effort`}</span></> : null}
      </div>
    </div>
  );
}

function Stats({ task }: { task: AnyTask }) {
  const usage = task.usage ?? {};
  const stat = (label: string, value: string | null) => (value == null ? null : <div><b className="num">{value}</b>{label}</div>);
  return (
    <div className="insp-stats" id="insp-stats">
      {stat("Tool calls", String(task.toolCalls))}
      {stat("Files changed", String(task.filesChanged.length))}
      {stat("Context", usage.used && usage.size ? `${Math.round((usage.used / usage.size) * 100)}%` : null)}
      {stat("Tokens", usage.totalTokens ? formatTokens(usage.totalTokens) : null)}
      {stat("Cost", usage.cost ? `$${usage.cost.toFixed(2)}` : null)}
    </div>
  );
}

/** The agent waits for a yes or a no before it does something. */
function Approval({ task }: { task: AnyTask }) {
  const pending = task.pendingPermission;
  if (!pending) return null;
  return (
    <div className="approval" role="alert">
      <div>
        <div className="what">{`${agentName(task.agent)} is asking for permission`}</div>
        <div className="selectable">{pending.title}</div>
        {pending.detail && pending.detail !== pending.title ? <pre className="approval-detail selectable">{pending.detail}</pre> : null}
      </div>
      <div className="row">
        {inAnswerOrder(pending.options).map((option) => (
          <button key={option.optionId} className={option.kind === "allow_once" ? "primary" : option.kind.startsWith("allow") ? "" : "danger"} onClick={() => void attempt(() => bridge.post(`/tasks/${task.id}/permission`, { optionId: option.optionId, askId: pending.id }))}>{option.name}</button>
        ))}
      </div>
    </div>
  );
}

async function settleCopy(task: AnyTask, action: "apply" | "discard"): Promise<void> {
  const done = await attempt(() => bridge.post(`/tasks/${task.id}/${action}`), action === "apply" ? `Applied to ${baseName(task.worktree?.repo ?? "")}` : "Changes discarded");
  if (done) {
    forgetGitDiff(task.id);
    void refreshDetail();
  }
}

/** A task that works in an isolated copy: what that means, and the buttons that apply or discard the result. */
function Isolated({ task }: { task: AnyTask }) {
  const copy = task.worktree;
  if (!copy) return null;
  const working = isActive(task);
  if (copy.state === "applied") return <div className="isolated"><div className="row"><span className="status ok"><Icon name="checkCircle" /></span><span>{`Applied to ${baseName(copy.repo)} as uncommitted edits.`}</span></div></div>;
  if (copy.state === "discarded") return <div className="isolated"><div className="row"><span className="status idle"><Icon name="slashCircle" /></span><span>These changes were discarded.</span></div></div>;
  return (
    <div className="isolated">
      <div>
        <div className="what">{working ? "Working in an isolated copy" : `Isolated copy: ${copy.summary ?? "changes not recorded"}`}</div>
        <p>{working ? `Nothing reaches ${baseName(copy.repo)} until you apply the result.` : `Applying adds the changes to ${baseName(copy.repo)} as uncommitted edits. It is refused if they no longer fit.`}</p>
      </div>
      {working ? null : (
        <div className="row">
          <button className="primary" disabled={copy.filesChanged === 0} onClick={() => void settleCopy(task, "apply")}>Apply to project</button>
          <button className="danger" onClick={() => confirmAction("Discard these changes?", "The isolated copy and its branch are deleted. This cannot be undone.", "Discard", () => settleCopy(task, "discard"))}>Discard</button>
          <span className="grow" />
          <button className="quiet" onClick={() => void openFolder(copy.path)}><Icon name="folder" />Open copy</button>
        </div>
      )}
    </div>
  );
}

/** What the task is doing, with the buttons that pause and stop it, and the box that replies to its agent. */
function Composer({ task }: { task: AnyTask }) {
  // The box is the page's own, not React's: its text, caret and grown height stay through every refresh.
  const reply = useRef<HTMLTextAreaElement>(null);
  // A scheduled task has its own banner with its own buttons.
  const working = isActive(task) && task.status !== "scheduled";
  const paused = task.status === "paused";
  const busy = task.status === "running" || task.status === "needs_approval";
  const continuable = Boolean(task.sessionId) && (!task.worktree || task.worktree.state === "active");
  const steer = (path: string, done: string) => attempt(() => bridge.post(`/tasks/${task.id}/${path}`), done).then((ok) => { if (ok) void refreshDetail(); });

  const sendReply = async () => {
    const input = reply.current;
    if (!input) return;
    const message = input.value.trim();
    const state = app.get();
    const current = selectedTask(state);
    if (!state.selectedId || (!message && current?.status !== "paused")) return;
    const route = current?.status === "paused" ? "unpause" : current?.status === "running" || current?.status === "needs_approval" ? "interrupt" : "message";
    if (await attempt(() => bridge.post(`/tasks/${state.selectedId}/${route}`, { message: message || undefined }), route === "interrupt" ? "Sent. It reads it now" : route === "unpause" ? "Resumed" : undefined)) {
      input.value = "";
      input.style.height = "auto";
      void refreshDetail();
    }
  };

  return (
    <div className="composer" id="insp-composer" hidden={!working && !continuable}>
      <div className="working" id="insp-working" hidden={!working}>
        {working ? (
          <>
            {paused ? <span className="status warn"><Icon name="pause" /></span> : task.status === "needs_approval" ? <span className="status warn"><Icon name="alert" /></span> : <span className="spinner" />}
            <span className="grow">{paused ? "Paused. Its session is kept." : activityLabel(task)}</span>
            {paused ? <button className="primary small" onClick={() => void steer("unpause", "Resumed")}><Icon name="play" size={14} />Resume</button>
              : <button className="small" title="Stops after the step it is on and keeps the session" onClick={() => void steer("pause", "Paused")}><Icon name="pause" size={14} />Pause</button>}
            <button className="danger small" onClick={() => void attempt(() => bridge.post(`/tasks/${task.id}/cancel`), "Stopping the task")}><Icon name="stop" size={14} />Stop</button>
            {busy || paused ? <button className="danger small" title="Ends it and everything it started at once, mid-step. For when Stop does not work." onClick={() => confirmAction("Kill this task now?", KILL_TEXT, "Kill", () => steer("kill", "Killed"))}><Icon name="xCircle" size={14} />Kill</button> : null}
          </>
        ) : null}
      </div>
      {/* While it works, what is typed interrupts it; while it is paused, it resumes it. */}
      <div className="box" id="insp-box" hidden={!(busy || paused || (!working && continuable))}>
        <textarea id="reply" ref={reply} rows={1} aria-label="Reply to the agent"
          placeholder={busy ? "Tell it something now: it stops, reads this and carries on" : paused ? "Resume with a message (optional)" : "Reply to continue in the same session"}
          onInput={(event) => {
            const el = event.currentTarget;
            el.style.height = "auto";
            el.style.height = `${Math.min(140, el.scrollHeight)}px`;
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void sendReply();
            }
          }} />
        <IconButton icon="arrowUp" label="Send (Enter)" className="primary" onClick={() => void sendReply()} />
      </div>
    </div>
  );
}
