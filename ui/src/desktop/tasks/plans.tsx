// Plans: one larger goal broken into steps. Their blocks above the task groups of the tree, and
// the dialog that has an agent draft the steps, lets you edit them and starts the plan.
import { Fragment, useEffect, useReducer, useRef, useState, type ReactNode } from "react";
import { IconButton, StatusIcon } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction, dialogOpen, openDialog, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { agentName, baseName, cap } from "../../lib/format";
import { pressKey } from "../../lib/keys";
import { saved } from "../../lib/storage";
import type { Plan, TaskRow } from "../../lib/types";
import { setView } from "../navigate";
import { app, useApp, type AppState } from "../state";

const PLAN_STATE: Record<string, string> = { running: "Running", blocked: "Needs attention", ready: "Ready to apply", stopped: "Stopped", applied: "Applied", discarded: "Discarded" };

/**
 * Plans shown above the task groups: everything unfinished, and applied ones from the last day.
 * They follow the project and the Active filter, not the tasks the tree shows (a search does not
 * hide a plan), so `tasks` is not read; it is there for the tree, which passes what it lists.
 */
export function visiblePlans(_tasks?: TaskRow[], state: Pick<AppState, "plans" | "project" | "filter"> = app.get()): Plan[] {
  return (state.plans ?? [])
    .filter((plan) => plan.state !== "discarded" && (plan.state !== "applied" || Date.now() - plan.createdAt < 86_400_000))
    .filter((plan) => !state.project || baseName(plan.projectRoot) === state.project)
    .filter((plan) => state.filter !== "active" || plan.state === "running" || plan.state === "blocked")
    .sort((a, b) => b.createdAt - a.createdAt);
}

/** The plans' blocks. `renderRow` is the tree's own row, so a step that has a task is drawn like any other task. */
export function PlanBlocks({ renderRow }: { renderRow: (row: { task: TaskRow; guides: string[] }) => ReactNode }) {
  const plans = useApp((s) => s.plans);
  const project = useApp((s) => s.project);
  const filter = useApp((s) => s.filter);
  const tasks = useApp((s) => s.tasks);
  return (
    <>
      {visiblePlans(tasks, { plans, project, filter }).map((plan) => {
        const merged = plan.steps.filter((s) => s.state === "done").length;
        const act = (action: string, message: string) => attempt(() => bridge.post(`/plans/${plan.id}/${action}`), message);
        const tone = plan.state === "ready" || plan.state === "applied" ? "ok" : plan.state === "blocked" ? "warn" : "idle";
        return (
          <Fragment key={plan.id}>
            <div className="group-head plan-head" title={plan.goal}>
              <Icon name="tasks" />
              <span className="truncate"><b>Plan</b>{` ${plan.goal}`}</span>
              <span className="count flex-none">{`${merged} of ${plan.steps.length} merged`}</span>
              <span className={`status ${tone} font-size-12px`}>{plan.state === "running" ? <span className="spinner" /> : null}{PLAN_STATE[plan.state] ?? plan.state}</span>
              <span className="grow" />
              {plan.state === "running" ? <button className="small" onClick={() => void act("stop", "Plan stopped")}><Icon name="stop" size={14} />Stop</button> : null}
              {["ready", "blocked", "stopped"].includes(plan.state) && merged ? (
                <button className={`small ${plan.state === "ready" ? "primary" : ""}`} title={`Adds the merged steps to ${baseName(plan.projectRoot)} as uncommitted edits`} onClick={() => (plan.state === "ready"
                  ? void act("apply", `Applied to ${baseName(plan.projectRoot)}`)
                  : confirmAction("Apply an unfinished plan?", `${merged} of ${plan.steps.length} steps are merged. Only those are added to ${baseName(plan.projectRoot)}; the rest are dropped.`, "Apply what is merged", () => act("apply", "Applied")))}>
                  {plan.state === "ready" ? "Apply to project" : "Apply what is merged"}
                </button>
              ) : null}
              {plan.state !== "applied" ? <IconButton icon="x" label="Discard this plan" onClick={() => confirmAction("Discard this plan?", "Its copies and everything the steps wrote are deleted. Your project is not touched.", "Discard", () => act("discard", "Plan discarded"))} /> : null}
            </div>
            {plan.steps.map((step, index) => {
              const last = index === plan.steps.length - 1;
              const guides = [last ? "elbow" : "tee"];
              const task = step.taskId ? tasks.find((t) => t.id === step.taskId) : null;
              const stuck = step.state === "failed" || step.state === "conflict";
              const waitingOn = step.dependsOn.map((id) => id.slice(1)).join(", ");
              return (
                <Fragment key={step.id}>
                  {task ? renderRow({ task, guides }) : (
                    <div className="task-row dim cursor-default">
                      <div className="name">
                        <span className="guides"><span className={`guide ${guides[0]}`} /></span>
                        <StatusIcon status="queued" />
                        <span className="title truncate" title={step.prompt}>{step.title}</span>
                        {step.kind ? <span className="kind">{step.kind}</span> : null}
                      </div>
                      <span className="faint step-note">{step.note ?? (waitingOn ? `Waits for step ${waitingOn}` : "Waiting")}</span>
                    </div>
                  )}
                  {stuck ? (
                    <div className="plan-note">
                      <span className="guides"><span className={`guide ${last ? "blank" : "line"}`} /></span>
                      <span className="status warn"><Icon name="alert" size={14} /></span>
                      <span className="grow truncate" title={step.note ?? ""}>{step.state === "conflict" ? "Did not merge with the other steps. " : ""}{step.note ?? "This step failed."}</span>
                      {["running", "blocked", "stopped"].includes(plan.state) ? <button className="small" onClick={() => void attempt(() => bridge.post(`/plans/${plan.id}/retry`, { step: step.id }), "Step started again")}><Icon name="refresh" size={14} />Retry step</button> : null}
                    </div>
                  ) : null}
                </Fragment>
              );
            })}
          </Fragment>
        );
      })}
    </>
  );
}

// ---------------- planning a larger change ----------------

/** A step as the planner drafted it and the dialog edits it. `open` shows its instructions in full; it is not sent. */
interface DraftStep { title: string; prompt: string; kind: string; agent: string; dependsOn: string[]; open?: boolean }

function PlanDialog({ close }: { close: () => void }) {
  const agents = useApp((s) => s.agents);
  const usable = agents.filter((a) => a.enabled && a.available);
  const [goal, setGoal] = useState("");
  const [cwd, setCwd] = useState(() => saved.get("lastCwd", ""));
  const [planner, setPlanner] = useState(() => { const all = app.get().agents; return all.find((a) => a.enabled && a.available && a.kinds.includes("planning"))?.id ?? all.find((a) => a.enabled && a.available)?.id ?? ""; });
  const [steps, setSteps] = useState<DraftStep[] | null>(null);
  const [kinds] = useState(() => [...new Set(app.get().agents.filter((a) => a.enabled).flatMap((a) => a.kinds))].sort());
  // Whether a draft or a start is on its way. As in the old dialog, starting the plan sets it without
  // redrawing, so "Run" only shows as disabled once something else redraws the dialog.
  const busy = useRef(false);
  const [drawn, draw] = useReducer((count: number) => count + 1, 0);
  const goalField = useRef<HTMLTextAreaElement>(null);
  const drafting = steps === null;

  // The goal has the focus whenever the first page is shown and nothing is being drafted.
  useEffect(() => {
    if (drafting && !busy.current) goalField.current?.focus();
  }, [drafting, drawn]);

  const change = (index: number, fields: Partial<DraftStep>) => setSteps((list) => list && list.map((step, at) => (at === index ? { ...step, ...fields } : step)));

  if (!steps) {
    const draft = async () => {
      if (!goal.trim()) return goalField.current?.focus();
      if (!cwd.trim()) return toast("Choose the project folder.", "error");
      busy.current = true;
      draw();
      const result = await attempt(() => bridge.post<{ steps?: DraftStep[] }>("/plans/draft", { goal, cwd: cwd.trim(), agent: planner }));
      busy.current = false;
      if (result?.steps) setSteps(result.steps);
      draw();
    };
    return (
      <>
        <div className="dialog-head"><h1 className="grow" id="dialog-title">Plan a larger change</h1><IconButton icon="x" label="Close (Esc)" onClick={close} /></div>
        <div className="dialog-body">
          <textarea ref={goalField} className="prompt" autoFocus value={goal} aria-label="Goal" placeholder="What do you want built? Describe the outcome; an agent reads the project and breaks it into steps for you to check." onChange={(event) => setGoal(event.target.value)} />
          <div className="field">
            <span className="label">Folder</span>
            <div className="folder">
              <input value={cwd} placeholder={"C:\\path\\to\\project"} spellCheck={false} aria-label="Folder" onChange={(event) => setCwd(event.target.value)} />
              <button onClick={async () => { const picked = await bridge.pickFolder(cwd); if (picked) setCwd(picked); }}><Icon name="folder" />Browse</button>
            </div>
            <span className="help">Needs a git repository. The steps work in copies of it, and nothing reaches the project until you apply the finished plan.</span>
          </div>
          <label className="field max-width-280px">
            <span className="label">Planned by</span>
            <select value={planner} onChange={(event) => setPlanner(event.target.value)}>{usable.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}</select>
          </label>
        </div>
        <div className="dialog-foot">
          <span className="help grow">{busy.current ? <><span className="spinner display-inline-block vertical-align-3px margin-right-8px" />{`${agentName(planner)} is reading the project and drafting the steps. This can take a minute or two.`}</> : "You can edit every step before anything runs."}</span>
          <button onClick={close}>Cancel</button>
          <button className="primary" disabled={busy.current} onClick={() => void draft()}>Draft the plan</button>
        </div>
      </>
    );
  }

  const run = async () => {
    busy.current = true;
    const plan = await attempt(() => bridge.post<Plan>("/plans", { goal, cwd: cwd.trim(), steps: steps.map(({ open: _open, ...step }) => step) }), "Plan started");
    busy.current = false;
    if (!plan?.id) return;
    saved.set("lastCwd", cwd.trim());
    close();
    setView("tasks");
  };
  return (
    <>
      <div className="dialog-head"><h1 className="grow" id="dialog-title">Plan a larger change</h1><IconButton icon="x" label="Close (Esc)" onClick={close} /></div>
      <div className="dialog-body">
        <p className="muted">Check the steps. Steps without a dependency run at the same time; two steps that touch the same files should depend on one another.</p>
        {steps.map((step, index) => {
          const open = step.open === true;
          return (
            <div className="plan-step" key={index}>
              <div className="row">
                <span className="plan-number num">{index + 1}</span>
                <input value={step.title} aria-label={`Title of step ${index + 1}`} onChange={(event) => change(index, { title: event.target.value })} />
                <select className="width-132px flex-none" aria-label="Kind" value={step.kind} onChange={(event) => change(index, { kind: event.target.value })}>
                  <option value="">Any kind</option>
                  {kinds.map((k) => <option key={k} value={k}>{cap(k)}</option>)}
                </select>
                <select className="width-132px flex-none" aria-label="Agent" value={step.agent} onChange={(event) => change(index, { agent: event.target.value })}>
                  <option value="auto">Automatic</option>
                  {usable.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
                </select>
                <IconButton icon={open ? "chevronDown" : "chevronRight"} label={open ? "Hide the instructions" : "Show the instructions"} onClick={() => change(index, { open: !open })} />
                <IconButton icon="x" label="Remove this step" onClick={() => {
                  // Later steps shift down by one, so their numbers in other steps' dependencies do too.
                  setSteps(steps.filter((_, at) => at !== index).map((other) => ({ ...other, dependsOn: other.dependsOn.map((id) => Number(id.slice(1))).filter((n) => n !== index + 1).map((n) => `s${n > index + 1 ? n - 1 : n}`) })));
                }} />
              </div>
              {index > 0 ? (
                <div className="row plan-deps">
                  <span className="muted">Starts after</span>
                  {steps.slice(0, index).map((earlierStep, earlier) => {
                    const id = `s${earlier + 1}`;
                    const on = step.dependsOn.includes(id);
                    return <button key={id} className={`template ${on ? "on" : ""}`} aria-pressed={on} title={earlierStep.title} onClick={() => change(index, { dependsOn: on ? step.dependsOn.filter((d) => d !== id) : [...step.dependsOn, id] })}>{`Step ${earlier + 1}`}</button>;
                  })}
                  {step.dependsOn.length ? null : <span className="faint">nothing; it starts right away</span>}
                </div>
              ) : null}
              {open
                ? <textarea rows={6} value={step.prompt} aria-label={`Instructions for step ${index + 1}`} onChange={(event) => change(index, { prompt: event.target.value })} />
                : <div className="plan-preview" role="button" tabIndex={0} title="Edit the instructions" onClick={() => change(index, { open: true })} onKeyDown={pressKey(() => change(index, { open: true }))}>{step.prompt}</div>}
            </div>
          );
        })}
        <div><button className="small" onClick={() => setSteps([...steps, { title: "", prompt: "", kind: "", agent: "auto", dependsOn: [], open: true }])}><Icon name="plus" size={14} />Add a step</button></div>
      </div>
      <div className="dialog-foot">
        <button className="quiet" onClick={() => setSteps(null)}>Back</button>
        <span className="grow" />
        <button onClick={close}>Cancel</button>
        <button className="primary" disabled={busy.current || !steps.length} onClick={() => void run()}>{`Run ${steps.length} ${steps.length === 1 ? "step" : "steps"}`}</button>
      </div>
    </>
  );
}

export function openPlan(): void {
  if (dialogOpen()) return;
  openDialog((close) => <PlanDialog close={close} />, "planner");
}
