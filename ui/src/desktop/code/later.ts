// The editor as the rest of the main window reaches it. The editor's code (CodeMirror, the
// languages, the language servers, the terminal) is about a megabyte the window would otherwise
// load before it can draw, and many people never open the Code page. So nothing outside the editor
// imports its modules directly: it goes through here, and they are fetched the first time they are
// used. What only matters once the editor is there (settings put on open files, whether a question
// is already shown in its panel) is told to this module by the editor when it loads, and is
// nothing until then.
import type { AnyTask } from "../../lib/types";
import type { OpenOptions } from "./workbench";
import type { UserFileName } from "./state";

interface Loaded {
  applyEditorSettings: () => void;
  panelShows: (ask: { taskId?: string }) => boolean;
}
const loaded: Partial<Loaded> = {};

/** Called by the editor's modules as they load, with what the rest of the window may call at once. */
export function editorLoaded(parts: Partial<Loaded>): void {
  Object.assign(loaded, parts);
}

/** Puts the settings on the files open in the editor. Before the editor has loaded there are none. */
export function applyEditorSettings(): void {
  loaded.applyEditorSettings?.();
}

/** Whether the editor's agent panel is showing this question now. Never before the editor has loaded. */
export function panelShows(ask: { taskId?: string }): boolean {
  return loaded.panelShows?.(ask) ?? false;
}

export const openTaskInEditor = (task: AnyTask, file?: string): Promise<void> => import("./reveal").then((module) => module.openTaskInEditor(task, file));
export const openFolderInEditor = (folder: string): Promise<void> => import("./reveal").then((module) => module.openFolderInEditor(folder));
export const openFile = (path: string, options?: OpenOptions): Promise<unknown> => import("./workbench").then((module) => module.openFile(path, options));
export const openUserFile = (name: UserFileName, options?: { commands?: boolean }): Promise<void> => import("./workbench").then((module) => module.openUserFile(name, options));
