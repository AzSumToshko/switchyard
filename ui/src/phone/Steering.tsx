// Starting a task again with other words. (Reviews and their findings: Deciding.tsx.)
import type { TaskDetail } from "./api";
import { go, toast, ui } from "./state";
import { usePrompt } from "./prompts";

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
