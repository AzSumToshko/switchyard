// Moving between the pages of the main window.
import { openNewTask } from "./tasks/NewTask";
import { openSettings } from "./settings/place";
import { app, isView, select, type ViewId } from "./state";

export function setView(view: ViewId): void {
  app.set({ view });
}

/**
 * Goes where a notification, the tray or another window asked: a page by its id, "new" for the
 * new-task dialog, "task:<id>" for one task, or "settings:<section>" for one section of Settings.
 */
export function navigate(target: string | null | undefined): void {
  if (!target) return;
  if (target === "new") {
    setView("tasks");
    openNewTask();
  } else if (isView(target)) setView(target);
  else if (target.startsWith("settings:")) openSettings(target.slice(9));
  else if (target.startsWith("task:")) {
    app.set({ view: "tasks", project: "", filter: "all" });
    select(target.slice(5));
  }
}
