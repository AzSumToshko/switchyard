// What the daemon sends, as the interface sees it. The types are the daemon's own (../../../src),
// imported as types only, so a field renamed there fails the interface's typecheck instead of
// breaking a window at run time.
import type { AgentInfo, FileChange, LogEntry, OptionChoice, PendingPermission, Pipeline, Task, TaskImage, TaskStatus, TaskSummary, CreateTaskRequest } from "../../../src/types";
import type { Alert, Collision } from "../../../src/alerts";
import type { Config } from "../../../src/config";
import type { Coordination } from "../../../src/coord";
import type { desktopRules } from "../../../src/notify-rules";
import type { LiveAgent } from "../../../src/live";
import type { Plan, PlanStep } from "../../../src/plans";
import type { Setting, SettingsView, SettingValue, SettingView } from "../../../src/settings";
import type { SettingsEntry } from "../../../src/settings-history";
import type { StorageView } from "../../../src/storage";
import type { Report, ReportBrief, SessionReportBrief } from "../../../src/report";
import type { LimitWindow, UsageSnapshot } from "../../../src/usage";
import type { Wait } from "../../../src/waits";
import type { Worktree } from "../../../src/worktree";

/** Claims and clashes between agents, as GET /state carries them for the map (src/coord.ts). */
export type CoordOverview = ReturnType<Coordination["overview"]>;
/** GET /coord: everything about each project with someone in it, for the Coordination page. */
export type CoordView = ReturnType<Coordination["view"]>;

export type { AgentInfo, Alert, Collision, Config, CreateTaskRequest, FileChange, LimitWindow, LiveAgent, LogEntry, OptionChoice, PendingPermission, Pipeline, Plan, PlanStep, Report, ReportBrief, SessionReportBrief, Setting, SettingsEntry, SettingsView, SettingValue, SettingView, StorageView, Task, TaskImage, TaskStatus, TaskSummary, UsageSnapshot, Wait, Worktree };

/** A task as lists carry it (GET /state): the summary, plus what the daemon works out for showing it. */
export type TaskRow = TaskSummary & {
  projectName?: string;
  /** When it last did anything. */
  lastAt: number;
  waits?: Wait[];
  report?: ReportBrief;
};

/** A task as GET /tasks/:id returns it. */
export type TaskDetail = Task & Partial<Pick<TaskRow, "projectName" | "lastAt" | "waits" | "report">>;

/** Either of the two: what most of the interface draws from. */
export type AnyTask = TaskRow | TaskDetail;

/** GET /state: everything the windows redraw from. */
export interface DaemonState {
  agents: AgentInfo[];
  tasks: TaskRow[];
  usage: UsageSnapshot[];
  notice: string | null;
  draft: { id: string; prompt: string; cwd: string } | null;
  budget: boolean;
  setup: boolean;
  live: LiveAgent[];
  alerts: Alert[];
  collisions: Collision[];
  watches: string[];
  plans: Plan[];
  coord?: CoordOverview | null;
  /** What may be shown as a notification right now, and where the usage bars turn (src/notify-rules.ts). */
  notify?: ReturnType<typeof desktopRules>;
  /** What a new task starts with (Settings, New tasks). */
  defaults?: Config["tasks"];
}
