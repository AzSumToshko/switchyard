// Changing a drafted plan before it is started: one step on a page of its own, with its title,
// its instructions, who does it, and which earlier steps it waits for. And the steps of a plan
// that runs: how far each is, what it was told, and trying a failed one again.
import { useEffect, useState } from "react";
import { cap } from "../lib/format";
import { api, message, type DraftStep, type Plan } from "./api";
import { join, Sheet } from "./parts";
import { Chip } from "./sheets";
import { act, ask, flipExpanded, openTask, setOpen, toast, ui, type Ui } from "./state";
import { STEP, stepTone } from "./words";

export const MOST_STEPS = 12;
/** The drafted steps as they stand: the planner's, until one was changed. */
export const draftSteps = (): DraftStep[] => { const { edited, result } = ui.get().planDraft; return edited ?? result?.steps ?? []; };
const setSteps = (edited: DraftStep[]) => ui.set((s) => ({ planDraft: { ...s.planDraft, edited } }));
const change = (index: number, fields: Partial<DraftStep>) => setSteps(draftSteps().map((step, at) => (at === index ? { ...step, ...fields } : step)));
export const openStep = (index: number): void => setOpen({ kind: "planstep", id: String(index) });

export function addStep(): void {
  const steps = draftSteps();
  if (steps.length >= MOST_STEPS) return toast(`A plan has at most ${MOST_STEPS} steps.`);
  // It waits for the last one: two steps that touch the same files must not run at once.
  setSteps([...steps, { title: "", prompt: "", kind: "", agent: "auto", after: steps.length ? [steps.length - 1] : [] }]);
  openStep(steps.length);
}
/** Later steps move up by one, and so do their numbers where others wait for them. */
function removeStep(index: number): void {
  setSteps(draftSteps().filter((_, at) => at !== index).map((step) => ({ ...step, after: (step.after ?? []).filter((n) => n !== index).map((n) => (n > index ? n - 1 : n)) })));
}
const back = () => setOpen({ kind: "planform", id: "new" });

/** Agent, kind and what it waits for, in one line. */
export const stepFacts = (s: Ui, step: { agent?: string; kind?: string; after?: number[] }): string => join([
  step.agent && step.agent !== "auto" ? s.state!.agents.find((a) => a.id === step.agent)?.label || cap(step.agent) : "Automatic", step.kind ? cap(step.kind) : "",
  step.after?.length ? "after step " + step.after.map((n) => n + 1).join(" and ") : ""]);

export function PlanStepSheet({ s, index }: { s: Ui; index: number }) {
  const steps = draftSteps();
  const step = steps[index];
  useEffect(() => { if (!step) back(); }, [!step]);
  if (!step) return null;
  const after = step.after ?? [];
  const agents: [string, string][] = [["auto", "Automatic"], ...s.state!.agents.filter((a) => a.available).map((a): [string, string] => [a.id, a.label])];
  const remove = () => ask("Remove this step? Steps that waited for it no longer do.", "Remove step", () => { back(); removeStep(index); });
  return (
    <Sheet title={"Step " + (index + 1) + " of " + steps.length} back={back} actions={<>{steps.length > 1 ? <button className="b no" onClick={remove}>Remove</button> : null}<button className="b go" onClick={back}>Done</button></>}>
      <label style={{ marginTop: "4px" }}>Title</label><input type="text" value={step.title} maxLength={90} placeholder="What this step is" aria-label="Title" onChange={(event) => change(index, { title: event.target.value })} />
      <label>Instructions</label><textarea className="tall" value={step.prompt} placeholder="The agent for this step knows only what is written here and what is in the project. Say what to build, in which files, and what done looks like." aria-label="Instructions" onChange={(event) => change(index, { prompt: event.target.value })} />
      <label>Agent</label><div className="chips">{agents.map(([id, label]) => <Chip key={id} label={label} on={(step.agent || "auto") === id} click={() => change(index, { agent: id })} mark={id} />)}</div>
      <label>Kind of work (picks the agent when it is automatic)</label><div className="chips">{["", ...s.state!.kinds].map((kind) => <Chip key={kind} label={kind ? cap(kind) : "Not set"} on={(step.kind || "") === kind} click={() => change(index, { kind })} />)}</div>
      {index ? <><label>Starts after</label><div className="chips">{steps.slice(0, index).map((earlier, at) => <Chip key={at} label={at + 1 + ". " + (earlier.title || "Step " + (at + 1))} on={after.includes(at)} click={() => change(index, { after: after.includes(at) ? after.filter((n) => n !== at) : [...after, at].sort((a, b) => a - b) })} />)}</div>
        <div className="m" style={{ margin: "8px 4px 0" }}>{after.length ? "Steps that change the same files should wait for one another." : "It starts right away, at the same time as the others that wait for nothing."}</div></> : null}
    </Sheet>
  );
}

/** The steps of a plan that was started. */
export function PlanSteps({ s, p }: { s: Ui; p: Plan }) {
  const [full, setFull] = useState<DraftStep[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { api<{ steps: DraftStep[] }>("GET", "/plans/" + p.id).then((plan) => setFull(plan.steps), (err) => setError(message(err))); }, [p.id]);
  const again = (index: number) => void act("POST", `/plans/${p.id}/retry`, { step: index }, "Step started again");
  return (
    <div className="card">{p.steps.map((step, index) => {
      const taskId = step.taskId, key = "step" + p.id + index, open = Boolean(s.expanded[key]);
      const stuck = (step.state === "failed" || step.state === "conflict") && ["running", "blocked", "stopped"].includes(p.state);
      return (
        <div key={index} className="step top">
          <span className={"dot " + stepTone[step.state]} style={{ marginTop: "6px" }} />
          <div className="grow"><div className="t">{(index + 1) + ". " + step.title}</div>
            <div className="m">{join([step.note || STEP[step.state] || step.state, stepFacts(s, { ...full?.[index], after: step.state === "waiting" ? step.after : [] })])}</div>
            {open ? <pre className="detail">{full?.[index]?.prompt ?? (error || "Loading…")}</pre> : null}
            <div className="links-row">{taskId ? <button className="more" onClick={() => void openTask(taskId)}>Open its task</button> : null}<button className="more" onClick={() => flipExpanded(key)}>{open ? "Hide instructions" : "Instructions"}</button></div>
            {stuck ? <div className="btns" style={{ marginTop: "4px" }}><button className="b go" onClick={() => again(index)}>Try this step again</button></div> : null}
          </div></div>);
    })}</div>
  );
}
