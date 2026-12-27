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
import type { MemoryStore, Note, NoteType } from "../../../src/memory";
import type { LimitWindow, UsageSnapshot } from "../../../src/usage";
import type { Wait } from "../../../src/waits";
import type { Worktree } from "../../../src/worktree";

/** Claims and clashes between agents, as GET /state carries them for the map (src/coord.ts). */
export type CoordOverview = ReturnType<Coordination["overview"]>;
/** GET /coord: everything about each project with someone in it, for the Coordination page. */
export type CoordView = ReturnType<Coordination["view"]>;

export type { AgentInfo, Alert, Collision, Config, CreateTaskRequest, FileChange, LimitWindow, LiveAgent, LogEntry, NoteType, OptionChoice, PendingPermission, Pipeline, Plan, PlanStep, Report, ReportBrief, SessionReportBrief, Setting, SettingsEntry, SettingsView, SettingValue, SettingView, StorageView, Task, TaskImage, TaskStatus, TaskSummary, UsageSnapshot, Wait, Worktree };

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
  draft: { id: string; prompt: string; cwd: string; byProgram?: boolean } | null;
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

/** A note of the memory bank as GET /memory lists it: everything but its text. */
export type MemoryRow = Omit<Note, "body"> & { length: number; reads: number };
/** GET /memory: every note, and what connects them. */
export interface MemoryAnswer {
  /** Goes up with every change; asked with the one it has, the page is told only that nothing changed. */
  version: number;
  on: boolean;
  /** The folder the notes are kept in, as Markdown files. */
  dir: string;
  notes: MemoryRow[];
  edges: { from: string; to: string }[];
  /** Links to notes nobody has written. */
  missing: { from: string; name: string }[];
  /** Notes that say much the same or share files, without a link between them. */
  related: { from: string; to: string; score: number }[];
  projects: { path: string; label: string; notes: number }[];
}
/** GET /memory/search: a note and the part of it that matched. */
export type MemoryFound = MemoryRow & { snippet: string; score: number };
/** GET /memory/note: one note in full. */
export type MemoryNote = Omit<Note, "files"> & {
  reads: number; lastRead: number; label: string; path?: string;
  files: ReturnType<MemoryStore["fileStates"]>;
  versions: ReturnType<MemoryStore["versions"]>;
  backlinks: { id: string; title: string; type: NoteType }[];
};
export type MemoryTrash = ReturnType<MemoryStore["trash"]>;
