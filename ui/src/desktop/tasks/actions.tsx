// What can be done with one task from its menu and its header: pause, kill, photograph, run again,
// ask another agent for a review and send the findings back, copy, commit.
import { useState } from "react";
import { AgentMark, IconButton } from "../../components/basics";
import { attempt, confirmAction, copyText, openDialog, openMenu, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { agentName, isActive } from "../../lib/format";
import type { AgentInfo, AnyTask, TaskDetail } from "../../lib/types";
import { openTaskInEditor } from "../code/reveal";
import { app, openFolder, refreshDetail, select } from "../state";
import { terminalAction } from "../terminal-open";
import { openCommit } from "./commit";
import { saveTemplate } from "./NewTask";

/** The agent's own display name for a setting value ("Full access" for "agent-full-access"). */
export function settingName(task: AnyTask, id: string): string | null {
  const value = task.settings?.[id];
  if (value == null) return null;
  const choice = app.get().agents.find((a) => a.id === task.agent)?.choices.find((c) => c.id === id);
  return choice?.values.find((v) => v.value === value)?.name ?? value;
}

export const effortName = (task: AnyTask): string | null => settingName(task, "effort") ?? settingName(task, "reasoning_effort");

/** The agent's report, which only a task read in full carries. */
const outputOf = (task: AnyTask): string => ("output" in task ? task.output : "");

export function taskMenu(task: AnyTask, anchor: HTMLElement): void {
  const state = app.get();
  const finished = !isActive(task);
  const original = task.reviewOf ? state.tasks.find((t) => t.id === task.reviewOf) : null;
  const steer = (path: string, body?: unknown, done?: string) => attempt(() => bridge.post(`/tasks/${task.id}/${path}`, body ?? {}), done).then((ok) => { if (ok) void refreshDetail(); return ok; });
  const asks = (task.permissions ?? state.agents.find((a) => a.id === task.agent)?.permissions) === "ask";
  const busy = task.status === "running" || task.status === "needs_approval";
  const output = outputOf(task);
  const showPictures = (ok: unknown) => { if (ok) app.set({ tab: "preview" }); };
  openMenu(anchor, [
    task.status === "paused" ? { label: "Resume", icon: "play", run: () => void steer("unpause", {}, "Resumed") }
      : isActive(task) ? { label: "Pause", icon: "pause", hint: "Stops after the step it is on and keeps its session, to resume later", run: () => void steer("pause", {}, "Paused") } : null,
    busy || task.status === "paused" ? { label: "Kill now", icon: "bolt", hint: "Ends the agent and everything it started at once, for when Stop does not work", run: () => confirmAction("Kill this task now?", "Its agent and every process it started are ended at once, mid-step. Files it was writing may be left half done.", "Kill", () => steer("kill", {}, "Killed")) } : null,
    isActive(task) || task.sessionId ? { label: asks ? "Stop asking before it acts" : "Ask me before it acts", icon: "alert", hint: asks ? "It will run commands and edit files without asking" : "It waits for your answer before commands and edits", run: () => void steer("permissions", { mode: asks ? "allow" : "ask" }, asks ? "It will not ask" : "It will ask you first") } : null,
    { label: "Photograph the page", icon: "camera", hint: "A picture of the app it works on, kept with the task", run: () => void steer("capture", { kind: "page" }, "Picture taken").then(showPictures) },
    state.screenShare ? { label: "Photograph the screen", icon: "camera", run: () => void steer("capture", { kind: "screen" }, "Picture taken").then(showPictures) } : null,
    "-",
    { label: "Run again as a new task", icon: "refresh", run: () => void runAgain(task) },
    { label: "Ask another agent to review", icon: "review", disabled: !finished, hint: finished ? "" : "Available when the task has finished", run: () => openReview(task) },
    original && task.status === "done" && output
      ? { label: `Send findings to ${agentName(original.agent)}`, icon: "arrowRight", disabled: Boolean(isActive(original) || !original.sessionId || (original.worktree && original.worktree.state !== "active")), hint: original.worktree && original.worktree.state !== "active" ? "The reviewed task's isolated copy is closed, so it cannot continue" : "Continues the reviewed task with these findings", run: () => void sendFindings(task, output, original) }
      : null,
    { label: "Commit this work…", icon: "commit", disabled: !finished || task.worktree?.state === "active" || task.worktree?.state === "discarded", hint: task.worktree?.state === "active" ? "Apply the isolated copy first" : "", run: () => void openCommit(task) },
    "-",
    { label: "Copy the agent's report", icon: "copy", disabled: !output, run: () => void copyText(output, "Report copied") },
    { label: "Copy the prompt", icon: "copy", run: () => void copyText(task.prompt, "Prompt copied") },
    { label: "Save prompt as a template", icon: "plus", run: () => saveTemplate(task.prompt, task.kind) },
    { label: "Open in the editor", icon: "braces", hint: "Its folder, its conversation and the files it changed, on the Code page", run: () => void openTaskInEditor(task) },
    { label: "Open the folder", icon: "folder", run: () => void openFolder(task.cwd) },
    terminalAction(task), // terminal-open.tsx
  ]);
}

/** Starts the same task again. The list only carries a shortened prompt, so the full task is read first. */
export async function runAgain(task: AnyTask): Promise<void> {
  const full = await attempt(() => bridge.get<TaskDetail>(`/tasks/${task.id}`));
  if (!full?.id) return;
  const created = await attempt(() => bridge.post<{ id?: string }>("/tasks", {
    prompt: full.prompt, cwd: full.worktree?.repo ?? full.cwd, manager: "you", agent: full.agent, kind: full.kind, options: full.options, isolate: Boolean(full.worktree),
  }), "Started again as a new task");
  if (created?.id) select(created.id);
}

// ---------------- reviews ----------------

export function reviewPrompt(task: TaskDetail, note: string): string {
  // Paths are given relative to the task's folder: an isolated copy's own path stops existing once it is applied.
  const relative = (file: string) => (file.startsWith(task.cwd) ? file.slice(task.cwd.length).replace(/^[\\/]/, "") : file);
  const files = task.filesChanged.length ? task.filesChanged.map((file) => `- ${relative(file)}`).join("\n") : "(none reported)";
  return [
    `Review the work another agent (${agentName(task.agent)}) has just done in this folder. Do not rewrite it and do not change any files: report what you find.`,
    `The task it was given:\n${task.prompt}`,
    `Its own report:\n${task.output || "(it wrote no report)"}`,
    `Files it changed:\n${files}`,
    "Check that the work does what the task asked. Look for bugs, regressions, missed requirements and anything left unfinished, and run the project's tests or build if it has them.",
    "Reply with a verdict first (ready, or needs changes), then your findings ordered by severity with file and line, then anything you could not verify.",
    note ? `Pay particular attention to: ${note}` : "",
  ].filter(Boolean).join("\n\n");
}

function ReviewDialog({ task, candidates, first, close }: { task: AnyTask; candidates: AgentInfo[]; first: string; close: () => void }) {
  const [chosen, setChosen] = useState(first);
  const [note, setNote] = useState("");
  const start = async () => {
    const full = await attempt(() => bridge.get<TaskDetail>(`/tasks/${task.id}`));
    if (!full?.id) return;
    const created = await attempt(() => bridge.post<{ id?: string }>("/tasks", {
      prompt: reviewPrompt(full, note.trim()), title: `Review: ${full.title}`, reviewOf: full.id, cwd: full.cwd, manager: "you", agent: chosen, kind: "review",
    }), "Review started");
    if (!created?.id) return;
    close();
    select(created.id);
  };
  return (
    <>
      <div className="dialog-head"><h1 className="grow" id="dialog-title">Ask for a review</h1><IconButton icon="x" label="Close (Esc)" onClick={close} /></div>
      <div className="dialog-body">
        <p className="muted">{`The reviewer reads what ${agentName(task.agent)} was asked, its report and the files it changed, then reports findings without editing anything.`}</p>
        <div className="field"><span className="label">Reviewer</span>
          <div className="choice">
            {candidates.map((a) => (
              <button key={a.id} className={a.id === chosen ? "on" : ""} aria-pressed={a.id === chosen} onClick={() => setChosen(a.id)}>
                <AgentMark id={a.id} />{a.label}{a.id === task.agent ? <span className="faint">(did the work)</span> : null}
              </button>
            ))}
          </div>
        </div>
        <div className="field"><span className="label">Focus</span>
          <textarea rows={2} placeholder="Optional: what should the reviewer look at most closely?" aria-label="Focus of the review" autoFocus value={note} onChange={(event) => setNote(event.target.value)} />
        </div>
      </div>
      <div className="dialog-foot"><span className="grow" /><button onClick={close}>Cancel</button><button className="primary" onClick={() => void start()}>Start review</button></div>
    </>
  );
}

export function openReview(task: AnyTask): void {
  const candidates = app.get().agents.filter((a) => a.enabled && a.available);
  const first = (candidates.find((a) => a.id !== task.agent && a.kinds.includes("review")) ?? candidates.find((a) => a.id !== task.agent) ?? candidates[0])?.id;
  if (!first) return toast("No agent is available to review.", "error");
  openDialog((close) => <ReviewDialog task={task} candidates={candidates} first={first} close={close} />, "medium");
}

export async function sendFindings(review: AnyTask, output: string, original: AnyTask): Promise<void> {
  const sent = await attempt(() => bridge.post(`/tasks/${original.id}/message`, {
    message: `${agentName(review.agent)} reviewed your work on this task. Address its findings, then report what you changed and anything you disagree with.\n\nReview:\n${output}`,
  }), `Findings sent to ${agentName(original.agent)}`);
  if (sent) select(original.id);
}
