// Steering a task beyond writing to it: asking for a review of it with a word on what matters,
// handing a review's findings back to the task it was about, and starting again with other words.
import { useState } from "react";
import { cap } from "../lib/format";
import type { Made, TaskDetail } from "./api";
import { Composer, Sheet } from "./parts";
import { Chip } from "./sheets";
import { act, go, openTask, setCompose, toast, ui, type Ui } from "./state";
import { usePrompt } from "./prompts";

/** Who reviews a finished task, and what they should look at. It only reads, unless it is asked to do more later. */
export function ReviewSheet({ s, id, title }: { s: Ui; id: string; title: string }) {
  const [agent, setAgent] = useState("auto");
  const agents: [string, string][] = [["auto", "Automatic"], ...s.state!.agents.filter((a) => a.available).map((a): [string, string] => [a.id, a.label])];
  const key = "review:" + id;
  const start = async () => {
    const made = await act<Made>("POST", `/tasks/${id}/review`, { agent, note: (s.compose[key] || "").trim() || undefined }, "Review started");
    if (made?.id) { setCompose(key, ""); void openTask(made.id); }
  };
  return (
    <Sheet title="Have it reviewed" back={() => void openTask(id)} actions={<button className="b go" onClick={() => void start()}>Start the review</button>}>
      <div className="card"><div className="t">{title}</div><div className="m">The reviewer reads what was asked, the report and the changed files, and tells you what it finds. It does not edit anything.</div></div>
      <label>Reviewer</label><div className="chips">{agents.map(([one, label]) => <Chip key={one} label={label} on={agent === one} click={() => setAgent(one)} mark={one} />)}</div>
      <label>What should it look at? (optional)</label><Composer s={s} name={key} placeholder="For example: is the migration safe to run twice?" />
    </Sheet>
  );
}

/** What a finished review found, sent to the task it was about, which goes on with it in the same session. */
export async function sendFindings(review: TaskDetail): Promise<void> {
  const original = review.reviewOf;
  if (!original || !review.output) return;
  const reviewer = ui.get().state?.agents.find((a) => a.id === review.agent)?.label ?? cap(review.agent);
  const text = `${reviewer} reviewed your work on this task. Address its findings, then report what you changed and anything you disagree with.\n\nReview:\n${review.output}`;
  if ((await act("POST", `/tasks/${original}/message`, { text }, "Findings sent")) !== undefined) void openTask(original);
}

/** The phone is given at most this much of a prompt (src/remote.ts); a longer one would lose its end. */
const WHOLE_PROMPT = 8000;
/** Puts a task's words, agent, kind and project into the new task, to be changed before it is started. */
export function changeAndRun(t: TaskDetail): void {
  if (t.prompt.length >= WHOLE_PROMPT) return toast("This task is too long to change on the phone. Run it again as it is, or change it at the computer.");
  const state = ui.get().state!;
  go("new");
  const cwd = state.projects.find((p) => p.name === t.project)?.path;
  usePrompt(t.prompt, { agent: state.agents.some((a) => a.id === t.agent && a.available) ? t.agent : "auto", kind: t.kind && state.kinds.includes(t.kind) ? t.kind : "", ...(cwd ? { cwd } : {}) });
}
