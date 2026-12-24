// Moving between the pages of the main window.
import { prefs } from "../lib/prefs";
import { saved } from "../lib/storage";
import { openNewTask } from "./tasks/NewTask";
import { openSettings } from "./settings/place";
import { app, isView, select, type ViewId } from "./state";

export function setView(view: ViewId): void {
  app.set({ view });
}

/** Shows the page the window opens on (Settings, Appearance), and remembers from here on which one was open last. */
export function openStartPage(): void {
  const wanted = prefs.get().start === "last" ? saved.get("lastView", "tasks") : prefs.get().start;
  if (isView(wanted)) app.set({ view: wanted });
  let view = app.get().view;
  app.subscribe(() => { if (app.get().view !== view) { view = app.get().view; saved.set("lastView", view); } });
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
