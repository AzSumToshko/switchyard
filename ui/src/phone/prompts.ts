// What the phone remembers for writing a task faster: the tasks started from it, and templates.
// Both are kept on this phone only. The built-in templates are the desktop's
// (ui/src/desktop/tasks/NewTask.tsx).
import { saved } from "../lib/storage";
import { setDraft, setOpen, toast } from "./state";

export interface Template { name: string; kind: string; prompt: string }
export interface Recent { prompt: string; cwd: string; agent: string; kind: string; at: number }

export const BUILT_IN: Template[] = [
  { name: "Review my changes", kind: "review", prompt: "Review the uncommitted changes in this repository (the git diff and any untracked files). Report bugs, regressions and unfinished work, ordered by severity, with file and line. Do not change any files." },
  { name: "Polish a screen", kind: "ui", prompt: "Polish the user interface of [the screen or component]. Keep its behaviour as it is. Improve spacing, visual hierarchy and the states it is missing (hover, focus, empty, loading, error), make it work at narrow widths, and use the project's existing design tokens." },
  { name: "Write tests", kind: "", prompt: "Write tests for [the file or feature]. Cover the main paths and the edge cases, follow the style of the project's existing tests, and run them before reporting." },
  { name: "Make an image", kind: "image", prompt: "Create [describe the image] and save it as [path]. Match the project's visual style, and check the file's format and dimensions before reporting." },
];

export const templates = (): Template[] => saved.get<Template[]>("phoneTemplates", []);
export const recents = (): Recent[] => saved.get<Recent[]>("phoneRecents", []);

export function saveTemplate(prompt: string, kind: string): void {
  const text = prompt.trim();
  if (!text) return toast("Write the task first.");
  const line = text.split("\n")[0]!;
  const name = line.slice(0, 40).trim() + (line.length > 40 ? "…" : "");
  saved.set("phoneTemplates", [{ name, prompt: text, kind }, ...templates().filter((one) => one.prompt !== text)].slice(0, 12));
  toast("Saved as a template on this phone");
}
export const dropTemplate = (prompt: string): void => saved.set("phoneTemplates", templates().filter((one) => one.prompt !== prompt));
export const rememberPrompt = (one: Omit<Recent, "at">): void => saved.set("phoneRecents", [{ ...one, at: Date.now() }, ...recents().filter((other) => other.prompt !== one.prompt)].slice(0, 12));

/** Puts a text into the new task and the cursor on its first [placeholder], to be typed over. */
export function usePrompt(prompt: string, fields: { cwd?: string; agent?: string; kind?: string } = {}): void {
  // Another agent has other options; what was chosen for the last one does not carry over.
  setDraft({ prompt, ...fields, ...(fields.agent ? { options: {} } : {}) });
  setOpen(null);
  setTimeout(() => {
    const field = document.querySelector<HTMLTextAreaElement>("#main textarea");
    const hole = /\[[^\]]+\]/.exec(prompt);
    field?.focus();
    if (hole) field?.setSelectionRange(hole.index, hole.index + hole[0].length);
  }, 60);
}
