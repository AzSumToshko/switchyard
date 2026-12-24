// The way to the page that answers an agent's question. Now lists the questions; the page that
// answers them registers itself here, so neither needs to know the other.
import { openTask, toast } from "./state";

let opener: ((id: string) => void) | null = null;
/** The page that answers questions calls this once, when it is loaded. */
export const onOpenAsk = (open: (id: string) => void): void => { opener = open; };

/** Opens the question with this id. Without a page for it, its task; without a task, says where it is answered. */
export function openAsk(ask: { id: string; taskId?: string }): void {
  if (opener) opener(ask.id);
  else if (ask.taskId) void openTask(ask.taskId);
  else toast("Answer this one on the computer.");
}
