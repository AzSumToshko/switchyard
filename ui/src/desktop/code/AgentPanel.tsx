// The agent panel of the Code page, drawn: a conversation with an agent beside the editor, as in
// Zed. Everything the task does shows as it happens: what the agent writes and thinks, each step
// it takes, its plan, the project's check, the review loop, the agents it started, the questions
// it asks and the files it changed. agent.ts holds the state and the calls behind the buttons.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { AgentMark, ElapsedLabel, IconButton, StatusIcon, Ticking } from "../../components/basics";
import { ChangeView } from "../../components/ChangeView";
import { Icon, type IconName } from "../../components/icons";
import { Markdown } from "../../components/Markdown";
import { confirmAction, openMenu, type MenuEntry } from "../../components/overlay";
import { lineDiff } from "../../lib/diff";
import { AGENT_OFF_TEXT } from "../../lib/foldertrust";
import { activityLabel, agentName, formatAgo, formatDuration, isActive, RELAYED, statusMeta, taskModel } from "../../lib/format";
import { pressKey } from "../../lib/keys";
import type { AgentInfo, AnyTask, LogEntry, TaskDetail, TaskRow } from "../../lib/types";
import { navigate } from "../navigate";
import { useApp } from "../state";
import { taskMenu } from "../tasks/actions";
import { openOutput } from "../tasks/banners";
import { fileName, pathKey, relativeTo } from "./api";
import {
  agentPanel, answerAsk, answerPermission, editsByFile, keepEdit, keptKey, newThread, openThread, panelHooks, refreshAsks, refreshThread, sendMessage,
  splitContext, steerThread, taskFolder, threadFamily, threadFolder, threadsHere, toggleAgentPanel, undoEdit, useAgent, type Ask, type EditorContext, type FileEdit,
} from "./agent";
import { keysFor } from "./commands";
import { FileIcon } from "./FileIcon";
import { activeTab, code, inUntrusted, rootFor, useCode, type Problem } from "./state";
import { trustFolder } from "./trust";
import { activeView, openFile } from "./workbench";

const TUNABLE_OPTIONS = ["model", "effort", "reasoning_effort", "mode"];
const KILL_TEXT = "Its agent and every process it started are ended at once, mid-step. Files it was writing may be left half done.";
const FINISHED_STEP = new Set(["completed", "failed"]);

/** Where the user is in the editor: the open file, and the lines selected in it. */
function editorContext(): EditorContext | null {
  const tab = activeTab();
  if (!tab || tab.kind !== "file") return null;
  const view = activeView();
  const range = view?.state.selection.main;
  if (!view || !range || range.empty) return { file: tab.path };
  return { file: tab.path, fromLine: view.state.doc.lineAt(range.from).number, toLine: view.state.doc.lineAt(range.to).number, selection: view.state.sliceDoc(range.from, range.to) };
}

// ---------------- the conversation ----------------

/** One step the agent took. Drawn again only when what it shows changes: the log is read anew every second. */
const Step = memo(function Step({ id, text, status, detail, at, running, open, toggle }: { id: string; text: string; status?: string; detail?: string; at: number; running: boolean; open: boolean; toggle: (id: string) => void }) {
  const more = detail && detail.trim() !== text.trim() ? detail : null;
  const flip = () => toggle(id);
  const mark = status === "completed" ? <span className="status ok landed"><Icon name="check" size={14} /></span>
    : status === "failed" ? <span className="status bad landed"><Icon name="x" size={14} /></span>
    : running ? <span className="spinner" /> : <span className="status idle"><Icon name="slashCircle" size={14} /></span>;
  return (
    <div className={`chat-step ${running ? "running" : ""}`}>
      <div className="line" title={text} {...(more ? { role: "button", tabIndex: 0, "aria-expanded": open, onClick: flip, onKeyDown: pressKey(flip) } : {})}>
        {mark}<span className="truncate selectable grow">{text.replace(/\s+/g, " ")}</span>
        {running ? <span className="faint num"><Ticking start={at} /></span> : null}
        {more ? <Icon name={open ? "chevronDown" : "chevronRight"} size={14} /> : null}
      </div>
      {more && open ? <pre className="detail selectable">{more}</pre> : null}
    </div>
  );
});

/** Anything else in the log: what was asked, what the agent wrote, what it thought, an error, a note. */
const Message = memo(function Message({ id, type, text, from, open, first, manager, thinking, toggle }: { id: string; type: LogEntry["type"]; text: string; from?: string; open: boolean; first: boolean; manager: string; thinking: boolean; toggle: (id: string) => void }) {
  const flip = () => toggle(id);
  // What Switchyard itself sent the agent (a failed check, a review) is not something the user said.
  if (type === "user" && from) {
    return (
      <div className={`chat-thought relayed ${open ? "open" : ""}`} role="button" tabIndex={0} aria-expanded={open} onClick={flip} onKeyDown={pressKey(flip)} title={open ? "Collapse" : "Show what was sent"}>
        <Icon name={open ? "chevronDown" : "chevronRight"} size={14} /><span className="label">{RELAYED[from] ?? "Sent by Switchyard"}</span>{open ? <span className="text selectable">{text.trim()}</span> : null}
      </div>
    );
  }
  if (type === "user") {
    const { message, file, lines } = splitContext(text);
    const long = message.length > 600 || message.split("\n").length > 10;
    return (
      <div className={`chat-user ${open ? "open" : ""}`}>
        {first && manager !== "you" ? <div className="who">{`Task from ${agentName(manager)}`}</div> : null}
        <div className="bubble selectable">{message.trim()}</div>
        {long ? <span className="more" role="button" tabIndex={0} onClick={flip} onKeyDown={pressKey(flip)}>{open ? "Show less" : "Show all"}</span> : null}
        {file ? <div className="with" title="Sent along from the editor"><FileIcon path={file} /><span className="truncate">{`${fileName(file)}${lines ? `:${lines}` : ""}`}</span></div> : null}
      </div>
    );
  }
  if (type === "text") return <div className="chat-text selectable"><Markdown source={text.trim()} /></div>;
  if (type === "thought") {
    return (
      <div className={`chat-thought ${open ? "open" : ""} ${thinking ? "thinking" : ""}`} role="button" tabIndex={0} aria-expanded={open} onClick={flip} onKeyDown={pressKey(flip)} title={open ? "Collapse" : "Show the agent's reasoning"}>
        <Icon name={open ? "chevronDown" : "chevronRight"} size={14} /><span className="label">{thinking ? "Thinking" : "Thought"}</span><span className="text selectable">{text.trim().replace(/\*\*/g, "")}</span>
      </div>
    );
  }
  if (type === "error") return <div className="chat-error selectable">{text}</div>;
  return <div className="chat-note">{text}</div>;
});

/** What Switchyard itself noted along the way (the servers it gave the agent, a check that passed): one quiet line with the latest, the rest behind it. */
const Notes = memo(function Notes({ id, texts, open, toggle }: { id: string; texts: string[]; open: boolean; toggle: (id: string) => void }) {
  if (texts.length === 1 && texts[0]!.length <= 96) return <div className="chat-note">{texts[0]}</div>;
  const flip = () => toggle(id);
  return (
    <div className={`chat-thought notes ${open ? "open" : ""}`} role="button" tabIndex={0} aria-expanded={open} onClick={flip} onKeyDown={pressKey(flip)} title={open ? "Collapse" : "Show the notes"}>
      <Icon name={open ? "chevronDown" : "chevronRight"} size={14} /><span className="label">{texts.length === 1 ? "Note" : `${texts.length} notes`}</span>
      {open ? <span className="text selectable">{texts.join("\n")}</span> : <span className="text">{texts[texts.length - 1]}</span>}
    </div>
  );
});

/** The log as a conversation. Steps that follow one another are listed together, the older ones folded away; so are Switchyard's own notes. */
function Timeline({ task, opened, toggle }: { task: TaskDetail; opened: ReadonlySet<string>; toggle: (id: string) => void }) {
  const active = isActive(task);
  const nodes: ReactNode[] = [];
  let steps: { index: number; entry: LogEntry }[] = [];
  let notes: { index: number; text: string }[] = [];
  const flushNotes = () => {
    if (!notes.length) return;
    const id = `n:${notes[0]!.index}`;
    nodes.push(<Notes key={id} id={id} texts={notes.map((note) => note.text)} open={opened.has(id)} toggle={toggle} />);
    notes = [];
  };
  const flush = (last: boolean) => {
    if (!steps.length) return;
    const id = `g:${steps[0]!.index}`;
    const all = steps.length <= 6 || opened.has(id);
    const shown = all ? steps : steps.slice(-4);
    nodes.push(
      <div className="chat-steps" key={id}>
        {steps.length > 6 ? <button className="quiet small fold" aria-expanded={all} onClick={() => toggle(id)}><Icon name={all ? "chevronDown" : "chevronRight"} size={14} />{all ? "Show fewer steps" : `${steps.length - 4} earlier steps`}</button> : null}
        {shown.map(({ index, entry }) => (
          <Step key={index} id={`e:${index}`} text={entry.text} status={entry.status} detail={entry.detail} at={entry.t} open={opened.has(`e:${index}`)} toggle={toggle}
            running={active && last && !FINISHED_STEP.has(entry.status ?? "")} />
        ))}
      </div>,
    );
    steps = [];
  };
  const lastIndex = task.log.length - 1;
  task.log.forEach((entry, index) => {
    if (entry.type === "tool") { flushNotes(); steps.push({ index, entry }); return; }
    flush(false);
    if (entry.type === "info") { notes.push({ index, text: entry.text }); return; }
    flushNotes();
    nodes.push(<Message key={index} id={`e:${index}`} type={entry.type} text={entry.text} from={entry.from} open={opened.has(`e:${index}`)} first={index === 0} manager={task.manager}
      thinking={active && index === lastIndex && entry.type === "thought"} toggle={toggle} />);
  });
  flush(true);
  flushNotes();
  return <div className="chat-log">{nodes}</div>;
}

// ---------------- what is going on around it ----------------

/** A bar that fills as work is done, or flows from side to side while nobody can say how much is left. */
function Progress({ done, flowing = false, tone = "" }: { done?: number; flowing?: boolean; tone?: string }) {
  return <div className={`chat-bar ${flowing ? "flowing" : ""} ${tone}`}><i style={flowing ? undefined : { width: `${Math.round(Math.min(1, Math.max(0, done ?? 0)) * 100)}%` }} /></div>;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** An agent this conversation started, or the reviewer of its work: who, doing what, how far along. */
function SubAgent({ task }: { task: TaskRow }) {
  const active = isActive(task);
  const meta = statusMeta(task.status);
  const plan = task.plan ?? [];
  const done = plan.filter((item) => item.status === "completed").length;
  const open = () => openThread(task.id);
  const facts = [active ? activityLabel(task) : meta.label, count(task.toolCalls, "step", "steps"), task.filesChanged.length ? count(task.filesChanged.length, "file", "files") : ""].filter(Boolean).join(" · ");
  return (
    <div className={`chat-sub ${active ? "working" : ""}`} role="button" tabIndex={0} title="Open its conversation" onClick={open} onKeyDown={pressKey(open)}>
      <span className="who"><AgentMark id={task.agent} size={16} /></span>
      <div className="grow about">
        <div className="name truncate">{task.reviewOf ? `Review by ${agentName(task.agent)}` : task.title}</div>
        <div className="facts truncate">{facts}</div>
        {active ? <Progress done={plan.length ? done / plan.length : 0} flowing={!plan.length} /> : null}
      </div>
      <span className="faint num"><ElapsedLabel task={task} /></span>
      <StatusIcon status={task.status} />
    </div>
  );
}

function SubAgents({ family }: { family: TaskRow[] }) {
  if (!family.length) return null;
  const working = family.filter(isActive).length;
  return (
    <section className="chat-card">
      <div className="card-head"><Icon name="graph" size={14} /><span className="grow">{working ? `${working} of ${count(family.length, "agent", "agents")} working` : `${count(family.length, "agent", "agents")} finished`}</span></div>
      {family.map((task) => <SubAgent key={task.id} task={task} />)}
    </section>
  );
}

function CheckCard({ task }: { task: AnyTask }) {
  const check = task.check;
  if (!check) return null;
  const running = check.status === "running";
  const output = check.output;
  return (
    <section className={`chat-card ${check.status === "failed" ? "bad" : ""}`}>
      <div className="card-head">
        <span className={`status ${check.status === "passed" ? "ok" : check.status === "failed" ? "bad" : ""}`}>{running ? <span className="spinner" /> : <Icon name={check.status === "passed" ? "checkCircle" : "xCircle"} />}</span>
        <span className="grow">{running ? "Running the project's check" : check.status === "passed" ? "Check passed" : "Check failed"}</span>
        {check.durationMs ? <span className="faint num">{formatDuration(check.durationMs)}</span> : null}
        {output ? <button className="small quiet" onClick={() => openOutput(`Check ${check.status}`, check.command, output)}>Output</button> : null}
      </div>
      <div className="command mono truncate" title={check.command}>{check.command}</div>
      {running ? <Progress flowing /> : null}
    </section>
  );
}

const LOOP_STEPS = ["Build", "Check", "Review", "Fix"];

/** The review loop as the steps it goes through, with the one it is on marked. */
function LoopCard({ task }: { task: AnyTask }) {
  const loop = task.pipeline;
  if (!loop) return null;
  // A turn of a conversation that changed nothing was not reviewed: there is nothing to show for it.
  if (loop.everyTurn && loop.state === "ready" && !loop.edits) return null;
  const running = loop.state === "building" || loop.state === "reviewing" || loop.state === "fixing";
  const at = loop.state === "building" ? (task.phase === "checking" || task.check?.status === "running" ? 1 : 0) : loop.state === "reviewing" ? 2 : loop.state === "fixing" ? 3 : LOOP_STEPS.length;
  const ended = loop.state === "ready" ? "Reviewed and ready" : loop.state === "exhausted" ? "Out of rounds, findings remain" : loop.state === "stopped" ? "Review loop stopped" : null;
  const reviewId = loop.reviewId;
  return (
    <section className={`chat-card ${loop.state === "exhausted" ? "warn" : ""}`}>
      <div className="card-head">
        <span className={`status ${loop.state === "ready" ? "ok" : loop.state === "exhausted" ? "warn" : loop.state === "stopped" ? "idle" : ""}`}>{running ? <span className="spinner" /> : <Icon name={loop.state === "ready" ? "checkCircle" : loop.state === "exhausted" ? "alert" : "slashCircle"} />}</span>
        <span className="grow truncate">{ended ?? `Review by ${agentName(loop.reviewer)}`}</span>
        {loop.round ? <span className="faint num">{`Round ${loop.round} of ${loop.maxRounds}`}</span> : null}
        {reviewId ? <button className="small quiet" onClick={() => openThread(reviewId)}>Open review</button> : null}
        {running ? <button className="small quiet" onClick={() => void steerThread(task.id, "stop-loop", "Loop stopped")}>Stop</button> : null}
      </div>
      {loop.state !== "stopped" ? (
        <ol className="chat-stages" aria-label="Stages of the review loop">
          {LOOP_STEPS.map((name, index) => <li key={name} className={index < at ? "done" : index === at && running ? "now" : ""} aria-current={index === at && running ? "step" : undefined}><i />{name}</li>)}
        </ol>
      ) : null}
      {loop.note ? <p className="card-note">{loop.note}</p> : null}
    </section>
  );
}

/** The agent waits for a yes or a no before it does something. */
function ApprovalCard({ task }: { task: AnyTask }) {
  const pending = task.pendingPermission;
  if (!pending) return null;
  return (
    <section className="chat-card ask warn" role="alert">
      <div className="card-head"><span className="status warn"><Icon name="alert" /></span><span className="grow">{`${agentName(task.agent)} asks for permission`}</span></div>
      <div className="question selectable">{pending.title}</div>
      {pending.detail && pending.detail !== pending.title ? <pre className="detail selectable">{pending.detail}</pre> : null}
      <div className="answers">
        {pending.options.map((option) => (
          <button key={option.optionId} className={`small ${option.kind === "allow_once" ? "primary" : option.kind.startsWith("allow") ? "" : "danger"}`} onClick={() => void answerPermission(task.id, option.optionId, pending.id)}>{option.name}</button>
        ))}
      </div>
    </section>
  );
}

/** A question an agent put to the user, with its answers to pick from. */
function AskCard({ ask }: { ask: Ask }) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const send = (answer: string) => {
    if (!answer || busy) return;
    setBusy(true);
    void answerAsk(ask, answer).finally(() => setBusy(false));
  };
  const free = ask.freeText || !ask.options.length;
  // The question carries its task's title; in the conversation it reads better with the agent's name.
  const asker = useApp((s) => s.tasks.find((task) => task.id === ask.taskId)?.agent);
  return (
    <section className="chat-card ask" role="alert">
      <div className="card-head"><span className="status"><Icon name="spark" /></span><span className="grow truncate">{`${asker ? agentName(asker) : ask.from} asks`}</span><span className="faint num"><Ticking start={ask.at} /></span></div>
      <div className="question selectable">{ask.question}</div>
      {ask.detail ? <div className="ask-detail selectable">{ask.detail}</div> : null}
      {ask.options.length ? (
        <div className="choices">
          {ask.options.map((option, index) => <button key={index} className="answer" disabled={busy} onClick={() => send(option)}><kbd>{index + 1}</kbd><span>{option}</span></button>)}
        </div>
      ) : null}
      {free ? (
        <div className="typed">
          <input placeholder={ask.options.length ? "Or type an answer" : "Type an answer"} aria-label="Your answer" spellCheck={false} value={typed} onChange={(event) => setTyped(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); send(typed.trim()); } }} />
          <IconButton icon="arrowUp" label="Send the answer (Enter)" className="primary" disabled={busy || !typed.trim()} onClick={() => send(typed.trim())} />
        </div>
      ) : null}
    </section>
  );
}

/** A task its agent's usage limit stopped: say so, and offer to continue it. */
function LimitCard({ task }: { task: AnyTask }) {
  if (!task.limitHit || isActive(task)) return null;
  return (
    <section className="chat-card warn">
      <div className="card-head"><span className="status warn"><Icon name="alert" /></span><span className="grow">{`${agentName(task.agent)} ran out of quota before it finished`}</span>
        <button className="small primary" onClick={() => void steerThread(task.id, "resume", "Continuing")}><Icon name="play" size={14} />Continue</button></div>
      <p className="card-note">It continues in the same session. If the limit has not reset yet, it waits and continues by itself.</p>
    </section>
  );
}

/** One file the conversation changed: open it, look at the change, keep it or put the file back. */
function EditRow({ taskId, edit, folder, settled }: { taskId: string; edit: FileEdit; folder: string; settled: boolean }) {
  const [open, setOpen] = useState(false);
  const counts = useMemo(() => {
    if (edit.truncated) return null;
    const rows = lineDiff(edit.oldText ?? "", edit.newText);
    return { added: rows.filter((row) => row.type === "+").length, removed: rows.filter((row) => row.type === "-").length };
  }, [edit.truncated, edit.oldText, edit.newText]);
  const name = relativeTo(folder, edit.path) ?? edit.path;
  const show = () => void openFile(edit.path, { preview: true });
  return (
    <div className={`chat-edit ${settled ? "settled" : ""}`}>
      <div className="line">
        <button className="quiet tiny" aria-expanded={open} aria-label={open ? "Hide the change" : "Show the change"} title={open ? "Hide the change" : "Show the change"} onClick={() => setOpen(!open)}><Icon name={open ? "chevronDown" : "chevronRight"} size={14} /></button>
        <FileIcon path={edit.path} />
        <span className="name truncate grow" role="button" tabIndex={0} title={`Open ${edit.path}`} onClick={show} onKeyDown={pressKey(show)}>{name.split("\\").join("/")}</span>
        <span className="counts num">
          {edit.oldText === null && !edit.truncated && !edit.fragment ? <span className="faint">new</span> : null}
          {counts?.added ? <span className="add">{`+${counts.added}`}</span> : null}
          {counts?.removed ? <span className="del">{`−${counts.removed}`}</span> : null}
        </span>
        {settled ? null : (
          <>
            <button className="small quiet" title="Put the file back as it was before this conversation" onClick={() => void undoEdit(taskId, edit)}>Undo</button>
            <button className="small" title="Keep this change" onClick={() => keepEdit(taskId, edit)}>Keep</button>
          </>
        )}
      </div>
      {open ? <ChangeView key={edit.stamp} change={{ path: edit.path, oldText: edit.oldText, newText: edit.newText, truncated: edit.truncated }} basePath={folder} open /> : null}
    </div>
  );
}

function EditsCard({ task }: { task: TaskDetail }) {
  const kept = useAgent((s) => s.kept);
  const edits = editsByFile(task);
  if (!edits.length) return null;
  const waiting = edits.filter((edit) => !kept[keptKey(task.id, edit)]);
  const undoAll = () => confirmAction("Undo every change of this conversation?", `${count(waiting.length, "file is", "files are")} put back as before it. A file that has changed since is left alone.`, "Undo all", async () => {
    for (const edit of waiting) await undoEdit(task.id, edit);
  });
  return (
    <section className="chat-card">
      <div className="card-head">
        <Icon name="versions" size={14} />
        <span className="grow">{`${count(edits.length, "file", "files")} changed${isActive(task) ? " so far" : ""}`}</span>
        {waiting.length > 1 ? <button className="small quiet" onClick={undoAll}>Undo all</button> : null}
        {waiting.length > 1 ? <button className="small" onClick={() => waiting.forEach((edit) => keepEdit(task.id, edit))}>Keep all</button> : null}
      </div>
      {edits.map((edit) => <EditRow key={edit.key} taskId={task.id} edit={edit} folder={task.worktree?.path ?? task.cwd} settled={Boolean(kept[keptKey(task.id, edit)])} />)}
    </section>
  );
}

/**
 * What the editor itself still marks after a turn that changed files: in those files, and in
 * the others of the folder, since a change in one file is often what breaks another. The
 * project's check and the review can both pass while a language server underlines a mistake,
 * and "ready" beside a red underline would be a contradiction, so it is said here.
 */
function EditorProblems({ task }: { task: TaskDetail }) {
  const problems = useCode((s) => s.problems);
  if (isActive(task)) return null;
  const edits = editsByFile(task);
  if (!edits.length) return null;
  const changed = new Set(edits.map((edit) => edit.key));
  const folder = task.worktree?.path ?? task.cwd;
  let inChanged = 0, elsewhere = 0, first: Problem | null = null;
  for (const [key, list] of Object.entries(problems)) {
    for (const problem of list) {
      if (problem.severity !== 1) continue;
      if (changed.has(key)) { inChanged++; if (!first || !changed.has(pathKey(first.path))) first = problem; }
      else if (relativeTo(folder, problem.path) !== undefined) { elsewhere++; first ??= problem; }
    }
  }
  if (!inChanged && !elsewhere) return null;
  const found = first as Problem | null;
  const where = inChanged && elsewhere ? `${count(inChanged, "error", "errors")} in the files changed and ${elsewhere} elsewhere in the folder` : inChanged ? `${count(inChanged, "error", "errors")} in the files changed` : `${count(elsewhere, "error", "errors")} in other files of the folder`;
  return (
    <section className="chat-card warn">
      <div className="card-head">
        <span className="status warn"><Icon name="alert" /></span>
        <span className="grow">{`The editor shows ${where}`}</span>
        {found ? <button className="small quiet" onClick={() => void openFile(found.path, { line: found.line, column: found.column })}>Go to it</button> : null}
        <button className="small quiet" onClick={() => code.set({ bottom: "problems" })}>Problems</button>
      </div>
      <p className="card-note">The language server marks them. The project's check does not look for them, and they may have been there before this turn.</p>
    </section>
  );
}

// ---------------- the strip above the box ----------------

/** The agent's plan: the step it is on, how many are done, and the whole list when opened. */
function PlanStrip({ plan }: { plan: NonNullable<AnyTask["plan"]> }) {
  const [open, setOpen] = useState(false);
  const done = plan.filter((item) => item.status === "completed").length;
  const current = plan.find((item) => item.status === "in_progress") ?? plan.find((item) => item.status !== "completed");
  const flip = () => setOpen(!open);
  return (
    <div className="agent-plan">
      <div className="line" role="button" tabIndex={0} aria-expanded={open} title={open ? "Hide the plan" : "Show the plan"} onClick={flip} onKeyDown={pressKey(flip)}>
        <Icon name="listCheck" size={14} /><span className="grow truncate">{current ? current.content : "Plan finished"}</span>
        <span className="faint num">{`${done}/${plan.length}`}</span><Icon name={open ? "chevronDown" : "chevronRight"} size={14} />
      </div>
      <Progress done={plan.length ? done / plan.length : 0} tone="ok" />
      {open ? (
        <div className="steps">
          {plan.map((item, index) => (
            <div className={item.status} key={index}>
              <span className={`status ${item.status === "completed" ? "ok" : "idle"}`}>{item.status === "in_progress" ? <span className="spinner" /> : <Icon name={item.status === "completed" ? "checkCircle" : "clock"} size={14} />}</span>
              <span>{item.content}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** What the agent is doing this moment, in a few words: the step it is on, or that it is thinking. */
function doingNow(task: AnyTask): string {
  if (task.status !== "running" || task.phase) return activityLabel(task);
  const last = "log" in task ? task.log.at(-1) : undefined;
  if (last?.type === "tool" && !FINISHED_STEP.has(last.status ?? "")) return last.text.replace(/\s+/g, " ");
  if (last?.type === "thought") return `${agentName(task.agent)} is thinking`;
  if (last?.type === "text") return `${agentName(task.agent)} is writing`;
  return activityLabel(task);
}

function Working({ task }: { task: AnyTask }) {
  const paused = task.status === "paused";
  const busy = task.status === "running" || task.status === "needs_approval";
  return (
    <div className={`agent-working ${paused || task.status === "needs_approval" ? "held" : ""}`}>
      {paused ? <span className="status warn"><Icon name="pause" /></span> : task.status === "needs_approval" ? <span className="status warn"><Icon name="alert" /></span> : <span className="dots" aria-hidden="true"><i /><i /><i /></span>}
      <span className="grow truncate what">{paused ? "Paused. Its session is kept." : doingNow(task)}</span>
      <span className="faint num"><ElapsedLabel task={task} /></span>
      {paused ? <IconButton icon="play" label="Resume" onClick={() => void steerThread(task.id, "unpause", "Resumed")} />
        : <IconButton icon="pause" label="Pause: stops after the step it is on and keeps the session" onClick={() => void steerThread(task.id, "pause", "Paused")} />}
      <IconButton icon="stop" label="Stop" className="quiet danger" onClick={() => void steerThread(task.id, "cancel", "Stopping")} />
      {busy || paused ? <IconButton icon="bolt" label="Kill now: ends it and everything it started at once" className="quiet danger" onClick={() => confirmAction("Kill this task now?", KILL_TEXT, "Kill", () => steerThread(task.id, "kill", "Killed"))} /> : null}
    </div>
  );
}

// ---------------- the box ----------------

/** Who answers a new conversation, and on which model: Switchyard's choice unless the user makes one. */
function AgentPicker({ agents }: { agents: AgentInfo[] }) {
  const picked = useAgent((s) => s.agent);
  const options = useAgent((s) => s.options);
  const usable = agents.filter((agent) => agent.enabled && agent.available);
  const chosen = usable.find((agent) => agent.id === picked);
  const tunable = chosen ? chosen.choices.filter((choice) => TUNABLE_OPTIONS.includes(choice.id) && choice.values.length) : [];
  const pickAgent = (id: string) => agentPanel.set({ agent: id, options: {} });
  const forget = (id: string) => agentPanel.set((state) => {
    const { [id]: _gone, ...rest } = state.options;
    return { options: rest };
  });
  return (
    <>
      <button className="small quiet pick" title="Who answers. Auto lets Switchyard choose by the kind of work and the quota left." onClick={(event) => openMenu(event.currentTarget, [
        { label: "Auto", icon: "spark", hint: "Switchyard chooses the agent", run: () => pickAgent("auto") },
        "-",
        ...usable.map((agent): MenuEntry => ({ label: agent.label, hint: agent.limit ? `${Math.round(agent.limit.used * 100)}% of its ${agent.limit.label} limit used` : agent.description, run: () => pickAgent(agent.id) })),
      ])}>
        {chosen ? <AgentMark id={chosen.id} size={14} /> : <Icon name="spark" size={14} />}<span className="truncate">{chosen ? chosen.label : "Auto"}</span><Icon name="chevronDown" size={12} />
      </button>
      {tunable.map((choice) => {
        const value = choice.values.find((candidate) => candidate.value === options[choice.id]);
        return (
          <button key={choice.id} className="small quiet pick" title={choice.name} onClick={(event) => openMenu(event.currentTarget, [
            { label: `${choice.name}: the agent's default`, run: () => forget(choice.id) },
            "-",
            ...choice.values.map((candidate): MenuEntry => ({ label: candidate.name, icon: candidate.value === options[choice.id] ? "check" : undefined, run: () => agentPanel.set((state) => ({ options: { ...state.options, [choice.id]: candidate.value } })) })),
          ])}><span className="truncate">{value ? value.name : choice.name}</span><Icon name="chevronDown" size={12} /></button>
        );
      })}
    </>
  );
}

const REVIEW_ON = "After each turn that changes files, the project's check runs and another agent reviews; what it finds goes back to be fixed, and then you see it. Click to turn off.";
const REVIEW_OFF = "Turns are not reviewed. Click to have another agent review each turn that changes files.";

/** In a folder that is not trusted no agent is started: said over the box before anything is typed, with the button that trusts it. */
function TrustNote({ task }: { task: AnyTask | null }) {
  // The folder of a new conversation follows the active tab.
  useCode((s) => s.trust);
  useCode((s) => s.roots);
  useCode((s) => s.panes);
  useCode((s) => s.activePane);
  // An agent that is at work already can still be talked to.
  if (task && (task.status === "running" || task.status === "needs_approval")) return null;
  const folder = task ? taskFolder(task) : threadFolder(activeTab()?.path);
  const root = folder && inUntrusted(folder) ? rootFor(folder) : undefined;
  if (!root) return null;
  return (
    <div className="code-notice trust-bar" role="status">
      <Icon name="alert" /><span className="grow">{AGENT_OFF_TEXT}</span>
      <button className="small" onClick={() => void trustFolder(root.path)}>Trust this folder</button>
    </div>
  );
}

function Composer({ task }: { task: AnyTask | null }) {
  // The box is the page's own, not React's: its text, caret and grown height stay through every refresh.
  const box = useRef<HTMLTextAreaElement>(null);
  const agents = useApp((s) => s.agents);
  const attach = useAgent((s) => s.attach);
  const review = useAgent((s) => s.review);
  const sending = useAgent((s) => s.sending);
  // The chip follows the caret and the active tab.
  useCode((s) => s.cursor);
  useCode((s) => s.panes);
  useCode((s) => s.activePane);
  const context = editorContext();
  const working = task ? isActive(task) : false;
  const busy = task?.status === "running" || task?.status === "needs_approval";
  const paused = task?.status === "paused";
  const continuable = !task || (Boolean(task.sessionId) && (!task.worktree || task.worktree.state === "active"));
  const canType = !task || busy || paused || (!working && continuable);

  const grow = () => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(220, el.scrollHeight)}px`;
  };
  useEffect(() => {
    panelHooks.focus = () => box.current?.focus();
    panelHooks.fill = (text) => {
      const el = box.current;
      if (!el) return;
      el.value = text;
      grow();
      el.focus();
      el.setSelectionRange(text.length, text.length);
    };
    return () => { panelHooks.focus = () => {}; panelHooks.fill = () => {}; };
  }, []);

  const send = async () => {
    const el = box.current;
    if (!el) return;
    if (await sendMessage(el.value, editorContext())) {
      el.value = "";
      grow();
    }
  };
  const lines = context?.fromLine === undefined ? "" : `:${context.fromLine}${context.toLine !== context.fromLine ? `-${context.toLine}` : ""}`;

  return (
    <div className="agent-composer">
      {task && !canType ? <p className="card-note">{working ? "It has not started yet." : "This conversation cannot be continued: its session or its isolated copy is gone. Start a new one."}</p> : (
        <div className="box">
          {context?.file ? (
            <div className="chips">
              <button className={`chip ${attach ? "on" : ""}`} aria-pressed={attach} onClick={() => agentPanel.set({ attach: !attach })}
                title={attach ? "The open file and the selected lines go along with the message. Click to leave them out." : "Not sent along. Click to send the open file and the selected lines with the message."}>
                <FileIcon path={context.file} /><span className="truncate">{`${fileName(context.file)}${lines}`}</span><Icon name={attach ? "check" : "plus"} size={12} />
              </button>
            </div>
          ) : null}
          <textarea ref={box} rows={2} aria-label="Message to the agent" spellCheck={false}
            placeholder={!task ? "Ask about this project, or say what to change" : busy ? "Tell it something now: it stops, reads this and carries on" : paused ? "Resume with a message (optional)" : "Reply to continue the conversation"}
            onInput={grow}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void send();
              }
            }} />
          <div className="bar">
            {task ? (
              <span className="pick fixed" title="A conversation stays with its agent. Start a new one to change it."><AgentMark id={task.agent} size={14} /><span className="truncate">{agentName(task.agent)}</span>{taskModel(task) ? <span className="faint truncate mono">{taskModel(task)}</span> : null}</span>
            ) : <AgentPicker agents={agents} />}
            <span className="grow" />
            {!task ? <button className={`small quiet pick ${review ? "on" : ""}`} aria-pressed={review} title={review ? REVIEW_ON : REVIEW_OFF} onClick={() => agentPanel.set({ review: !review })}><Icon name="review" size={14} />Review</button> : null}
            <IconButton icon="arrowUp" label={busy ? "Send now (Enter): it stops, reads this and carries on" : "Send (Enter)"} className="primary" disabled={sending} onClick={() => void send()} />
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------- the panel ----------------

const STARTERS: [string, string][] = [
  ["Explain this file", "Explain what this file does and how it fits into the project."],
  ["Find bugs here", "Look for bugs in this file. Do not change anything yet: list what you find, most serious first."],
  ["Write tests for it", "Write tests for this file, following the way the project's other tests are written."],
  ["What changed?", "Summarise the uncommitted changes in this project and point out anything risky."],
];

/** Nothing is open yet: what the panel is for, a few ways to begin, and the conversations had before. */
function Welcome({ earlier }: { earlier: TaskRow[] }) {
  const roots = useCode((s) => s.roots);
  useCode((s) => s.panes);
  useCode((s) => s.activePane);
  const folder = threadFolder(activeTab()?.path);
  return (
    <div className="agent-welcome">
      <div className="mark"><Icon name="spark" size={20} /></div>
      <h2>Ask an agent</h2>
      <p>{roots.length ? `It works in ${folder ? fileName(folder) : "the open folder"}, on the files you see. The conversation is also a task: it shows on the Tasks page and the Map, and can be answered or stopped from there.` : "Open a project first: a conversation is about the files of an open folder."}</p>
      {roots.length ? <div className="starters">{STARTERS.map(([label, text]) => <button key={label} className="small" onClick={() => panelHooks.fill(text)}>{label}</button>)}</div> : null}
      {earlier.length ? (
        <div className="earlier">
          <div className="label">Earlier here</div>
          {earlier.slice(0, 6).map((task) => (
            <button key={task.id} className="quiet" onClick={() => openThread(task.id)}>
              <StatusIcon status={task.status} /><span className="grow truncate">{task.title}</span><span className="faint num">{formatAgo(task.lastAt ?? task.createdAt)}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function Head({ task, earlier, tasks }: { task: AnyTask | null; earlier: TaskRow[]; tasks: TaskRow[] }) {
  const parentId = task?.parentId ?? task?.reviewOf;
  const parent = parentId ? tasks.find((other) => other.id === parentId) : undefined;
  const history = (anchor: HTMLElement) => openMenu(anchor, [
    { label: "New conversation", icon: "plus", hint: "Ctrl+N", run: newThread },
    earlier.length ? "-" : null,
    ...earlier.slice(0, 14).map((other): MenuEntry => ({
      label: other.title, hint: `${agentName(other.agent)} · ${statusMeta(other.status).label} · ${formatAgo(other.lastAt ?? other.createdAt)}`,
      icon: (statusMeta(other.status).icon ?? "clock") as IconName, run: () => openThread(other.id),
    })),
  ]);
  const closeKeys = keysFor("agent::ToggleFocus");
  return (
    <header className="agent-head">
      {parent ? <IconButton icon="arrowRight" label={`Back to: ${parent.title}`} className="quiet back" onClick={() => openThread(parent.id)} /> : null}
      <button className="quiet title" title="Conversations about the open folders" onClick={(event) => history(event.currentTarget)}>
        <span className="truncate">{task ? task.title : "New conversation"}</span><Icon name="chevronDown" size={12} />
      </button>
      <span className="grow" />
      {task ? <StatusIcon status={task.status} /> : null}
      {task ? <IconButton icon="plus" label="New conversation (Ctrl+N)" onClick={newThread} /> : null}
      {task ? <IconButton icon="tasks" label="Show this conversation on the Tasks page" onClick={() => navigate(`task:${task.id}`)} /> : null}
      {task ? <IconButton icon="more" label="More actions" onClick={(event) => taskMenu(task, event.currentTarget)} /> : null}
      <IconButton icon="x" label={`Close the panel${closeKeys ? ` (${closeKeys})` : ""}`} onClick={() => toggleAgentPanel(false)} />
    </header>
  );
}

/** The shape of a conversation while it is being read, so the panel does not jump when it arrives. */
const Reading = () => <div className="chat-reading" role="status" aria-label="Reading the conversation"><i /><i /><i /></div>;

function Panel() {
  const width = useAgent((s) => s.width);
  const threadId = useAgent((s) => s.threadId);
  const read = useAgent((s) => s.detail);
  const asks = useAgent((s) => s.asks);
  const tasks = useApp((s) => s.tasks);
  const row = threadId ? tasks.find((other) => other.id === threadId) : undefined;
  const detail = read && read.id === threadId ? read : null;
  const task: AnyTask | null = detail ?? row ?? null;
  const family = useMemo(() => (threadId ? threadFamily(threadId, tasks) : []), [threadId, tasks]);
  const earlier = useMemo(() => threadsHere(tasks), [tasks]);
  const live = task ? isActive(task) : false;
  const anyLive = live || family.some(isActive);

  // The conversation is read every second while its agent works, and whenever the task list shows it has moved.
  const moved = row ? `${row.status}:${row.lastAt}:${row.toolCalls}` : "";
  useEffect(() => { if (threadId) void refreshThread(); }, [threadId, moved]);
  useEffect(() => {
    if (!threadId) return;
    const timer = setInterval(() => { if (!document.hidden) void refreshThread(); }, live ? 1000 : 6000);
    return () => clearInterval(timer);
  }, [threadId, live]);
  // An agent can only be waiting on a question while it works.
  const idsKey = threadId ? [threadId, ...family.map((other) => other.id)].join(" ") : "";
  useEffect(() => {
    if (!idsKey || !anyLive) {
      if (agentPanel.get().asks.length) agentPanel.set({ asks: [] });
      return;
    }
    const look = () => { if (!document.hidden) void refreshAsks(idsKey.split(" ")); };
    look();
    const timer = setInterval(look, 2000);
    return () => clearInterval(timer);
  }, [idsKey, anyLive]);

  // Which long entries are open. Another conversation starts with all of them closed.
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => setOpened(new Set()), [threadId]);
  const toggle = useCallback((id: string) => setOpened((before) => {
    const next = new Set(before);
    if (!next.delete(id)) next.add(id);
    return next;
  }), []);

  // The conversation stays at its end while the user is at its end (within 80px), and is left
  // where it is otherwise. Another conversation starts at its end.
  const scroll = useRef<HTMLDivElement>(null);
  const before = useRef<{ thread: string | null; height: number }>({ thread: null, height: 0 });
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el || !el.clientHeight) return;
    if (before.current.thread !== threadId || (el.scrollHeight !== before.current.height && atEnd.current)) {
      el.scrollTop = el.scrollHeight;
      atEnd.current = true;
    }
    before.current = { thread: threadId, height: el.scrollHeight };
  });
  const onScroll = () => {
    const el = scroll.current;
    if (el?.clientHeight) atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  const resize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const startX = event.clientX;
    const startWidth = agentPanel.get().width;
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    handle.classList.add("dragging");
    const move = (at: PointerEvent) => agentPanel.set({ width: Math.min(900, Math.max(300, startWidth - (at.clientX - startX))) });
    const stop = () => { handle.classList.remove("dragging"); handle.removeEventListener("pointermove", move); handle.removeEventListener("pointerup", stop); };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", stop);
  };

  const asking = [task, ...family].filter((other): other is AnyTask => Boolean(other?.pendingPermission));
  return (
    <aside className="agent-panel" style={{ width }} aria-label="Agent"
      onKeyDown={(event) => {
        // Zed's key for a new thread, while the focus is in the panel.
        if (event.code === "KeyN" && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          event.stopPropagation();
          newThread();
        }
      }}>
      <div className="code-resize left" role="separator" aria-orientation="vertical" aria-label="Resize the agent panel" tabIndex={0} aria-valuenow={width} aria-valuemin={300} aria-valuemax={900} onPointerDown={resize}
        onKeyDown={(event) => { const step = event.key === "ArrowLeft" ? 24 : event.key === "ArrowRight" ? -24 : 0; if (step) { event.preventDefault(); agentPanel.set({ width: Math.min(900, Math.max(300, width + step)) }); } }} />
      <Head task={task} earlier={earlier} tasks={tasks} />
      <div className="agent-scroll" ref={scroll} onScroll={onScroll}>
        {!threadId ? <Welcome earlier={earlier} /> : !task ? <Reading /> : (
          <>
            {detail ? <Timeline task={detail} opened={opened} toggle={toggle} /> : <Reading />}
            <SubAgents family={family} />
            <CheckCard task={task} />
            <LoopCard task={task} />
            {detail ? <EditsCard task={detail} /> : null}
            {detail ? <EditorProblems task={detail} /> : null}
            <LimitCard task={task} />
            {asking.map((other) => <ApprovalCard key={other.id} task={other} />)}
            {asks.map((ask) => <AskCard key={ask.id} ask={ask} />)}
          </>
        )}
      </div>
      {task?.plan?.length && live ? <PlanStrip plan={task.plan} /> : null}
      {task && live && task.status !== "scheduled" ? <Working task={task} /> : null}
      <TrustNote task={task} />
      <Composer key={threadId ?? "new"} task={task} />
    </aside>
  );
}

/** The agent panel, when it is open. */
export function AgentPanel() {
  const open = useAgent((s) => s.open);
  return open ? <Panel /> : null;
}
