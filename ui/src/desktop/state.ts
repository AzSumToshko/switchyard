// The main window's state: what the daemon last sent, and what the user has open. Every page
// reads from here with useApp, and changes go through the functions below.
import { attempt } from "../components/overlay";
import { bridge } from "../lib/bridge";
import { baseName, isActive } from "../lib/format";
import { createStore, useStore } from "../lib/store";
import type { AgentInfo, Alert, AnyTask, Collision, CoordOverview, DaemonState, LiveAgent, Plan, TaskDetail, TaskRow, UsageSnapshot } from "../lib/types";

export type ViewId = "tasks" | "code" | "map" | "coord" | "memory" | "docker" | "computer" | "today" | "history" | "schedules" | "usage" | "versions" | "cleanup" | "settings";
export type TaskFilter = "active" | "recent" | "all";
export type InspectorTab = "activity" | "changes" | "preview" | "report" | "details" | "prompt";

export interface AppState {
  /** False until the daemon has answered once. */
  loaded: boolean;
  online: boolean;
  /** Why the daemon could not be read, while it cannot. */
  offlineMessage: string | null;
  /** When the state on screen was read. */
  readAt: number | null;
  notice: string | null;
  agents: AgentInfo[];
  tasks: TaskRow[];
  usage: UsageSnapshot[];
  plans: Plan[];
  live: LiveAgent[];
  alerts: Alert[];
  collisions: Collision[];
  /** Claims and clashes between agents, drawn on the map. */
  coord: CoordOverview | null;
  watches: string[];
  budget: boolean;
  /** Whether the screen may be photographed (Settings, Phone): offered in the task menu and the new-task dialog. */
  screenShare: boolean;
  /** What a new task starts with (Settings, New tasks). Null from a service that does not say. */
  defaults: DaemonState["defaults"] | null;

  view: ViewId;
  filter: TaskFilter;
  /** The project the task list is narrowed to; empty for all. */
  project: string;
  query: string;
  selectedId: string | null;
  /** The selected task in full (GET /tasks/:id), once it has been read. */
  detail: TaskDetail | null;
  tab: InspectorTab;
}

export const app = createStore<AppState>({
  loaded: false, online: true, offlineMessage: null, readAt: null, notice: null,
  agents: [], tasks: [], usage: [], plans: [], live: [], alerts: [], collisions: [], coord: null, watches: [],
  budget: false, screenShare: false, defaults: null,
  view: "tasks", filter: "recent", project: "", query: "",
  selectedId: null, detail: null, tab: "activity",
});

/** Reads part of the state and redraws when it changes: const tasks = useApp((s) => s.tasks). */
export const useApp = <R,>(select: (state: AppState) => R): R => useStore(app, select);

export const VIEWS: [ViewId, string, string][] = [["tasks", "Tasks", "tasks"], ["code", "Code", "braces"], ["map", "Map", "graph"], ["coord", "Coordination", "coord"], ["memory", "Memory", "memory"], ["docker", "Docker", "box"], ["computer", "Computer", "screen"], ["today", "Today", "calendar"], ["history", "History", "clock"], ["schedules", "Schedules", "loop"], ["usage", "Usage", "gauge"], ["versions", "Versions", "versions"], ["cleanup", "Cleanup", "trash"], ["settings", "Settings", "sliders"]];
export const isView = (id: string): id is ViewId => VIEWS.some(([view]) => view === id);

// ---------------- what the daemon sent ----------------

/** Takes a fresh reading of the daemon's state. */
export function applyState(next: DaemonState): void {
  const selectedId = app.get().selectedId;
  const gone = selectedId != null && !next.tasks.some((task) => task.id === selectedId);
  app.set({
    loaded: true, online: true, offlineMessage: null, readAt: Date.now(),
    agents: next.agents, tasks: next.tasks, usage: next.usage, notice: next.notice ?? null, budget: Boolean(next.budget), defaults: next.defaults ?? null,
    plans: next.plans ?? [], live: next.live ?? [], alerts: next.alerts ?? [], collisions: next.collisions ?? [], coord: next.coord ?? null, watches: next.watches ?? [],
    ...(gone ? { selectedId: null, detail: null } : {}),
  });
}

export function applyOffline(message: string): void {
  app.set({ online: false, offlineMessage: message });
}

// ---------------- the selected task ----------------

export function select(id: string): void {
  const { selectedId, tasks, tab } = app.get();
  if (selectedId !== id) {
    // A finished task opens on its report: what was done is what is looked for first.
    const task = tasks.find((one) => one.id === id);
    app.set({ selectedId: id, detail: null, tab: task && !isActive(task) ? "report" : tab === "report" ? "activity" : tab });
  }
  void refreshDetail();
}

export function closeInspector(): void {
  app.set({ selectedId: null, detail: null });
}

/** Reads the selected task in full. Called once a second while one is open, and after anything that changes it. */
export async function refreshDetail(): Promise<void> {
  const id = app.get().selectedId;
  if (!id) return;
  try {
    const task = await bridge.get<TaskDetail>(`/tasks/${id}`);
    if (app.get().selectedId === id) app.set({ detail: task });
  } catch {
    if (app.get().selectedId === id && !app.get().tasks.some((task) => task.id === id)) closeInspector();
  }
}

/** The selected task: in full once it has been read, as the list has it until then. */
export const selectedTask = (state: AppState): AnyTask | null =>
  state.selectedId == null ? null : state.detail?.id === state.selectedId ? state.detail : state.tasks.find((task) => task.id === state.selectedId) ?? null;

// ---------------- reading the state ----------------

/** The project a task belongs to: its repository when it runs in an isolated copy, else its folder. */
export function projectOf(task: AnyTask, tasks: TaskRow[] = app.get().tasks): string {
  // A review runs in the reviewed task's folder, which may be an isolated copy; it belongs to that task's project.
  const reviewed = task.reviewOf ? tasks.find((other) => other.id === task.reviewOf) : null;
  return task.projectName ?? baseName(task.projectRoot ?? task.worktree?.repo ?? reviewed?.projectRoot ?? reviewed?.worktree?.repo ?? task.cwd);
}

/** Agents that are alive but were not started by Switchyard. */
export const outsideAgents = (live: LiveAgent[] = app.get().live): LiveAgent[] => live.filter((agent) => !agent.taskId);

// ---------------- the computer ----------------

export const openFolder = (path: string) => attempt(() => bridge.invoke("open_folder", { path }));
