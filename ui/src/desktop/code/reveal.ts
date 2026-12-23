// Going to the editor from somewhere else. A task's folder and the files it changed open on the
// Code page with the task's conversation beside them; a project or an agent started elsewhere
// opens as a folder.
import type { AnyTask } from "../../lib/types";
import { setView } from "../navigate";
import { openThread } from "./agent";
import { pathKey } from "./api";
import { code, rootFor } from "./state";
import { addFolders, openFile } from "./workbench";

const isAbsolute = (path: string) => /^([a-zA-Z]:[\\/]|[\\/])/.test(path);
const inFolder = (folder: string, path: string) => (isAbsolute(path) ? path : `${folder.replace(/[\\/]+$/, "")}\\${path}`);

/** The Code page reads its folders when it is first shown: wait for that, a few seconds at most. */
async function editorReady(): Promise<boolean> {
  for (let tries = 0; tries < 60 && !code.get().loaded; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
  return code.get().loaded && !code.get().error;
}

/** Where a task's files are now: its isolated copy while that exists, else the project itself. */
export const taskFolder = (task: AnyTask): string => (task.worktree ? (task.worktree.state === "active" ? task.worktree.path : task.worktree.repo) : task.cwd);

/** One of a task's files as it can be opened now: once an isolated copy is applied, its files are the project's. */
export function taskFile(task: AnyTask, file: string): string {
  const path = inFolder(task.cwd, file);
  const copy = task.worktree;
  if (!copy || copy.state === "active") return path;
  const key = pathKey(path);
  const base = pathKey(copy.path);
  return key.startsWith(`${base}\\`) ? `${copy.repo.replace(/[\\/]+$/, "")}${path.slice(copy.path.replace(/[\\/]+$/, "").length)}` : path;
}

/**
 * Shows a task in the editor: its folder is opened beside the others, its conversation in the
 * agent panel, and the file named (or the first one it changed) in a tab.
 */
export async function openTaskInEditor(task: AnyTask, file?: string): Promise<void> {
  setView("code");
  if (!(await editorReady())) return;
  const folder = taskFolder(task);
  const first = file ?? task.filesChanged[0];
  const target = first ? taskFile(task, first) : undefined;
  if (!rootFor(folder)) await addFolders([folder]);
  openThread(task.id);
  if (target && rootFor(target)) await openFile(target, { preview: !file });
}

/** Shows a folder in the editor, beside the ones already open: a project of the Map, the folder of an agent started elsewhere. */
export async function openFolderInEditor(folder: string): Promise<void> {
  setView("code");
  if (!(await editorReady())) return;
  if (!rootFor(folder)) await addFolders([folder]);
  code.set({ side: "files" });
}
