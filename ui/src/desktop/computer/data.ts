// What the Computer page reads from the daemon, and how: one reading of GET /tools/view shared by
// its parts, a gentle poll that stops while the window is hidden, and the names of who did what.
// An older daemon, or a part of the toolbox that is off, leaves its piece out: that is `null` here,
// and the page shows an empty state for it.
import { useEffect, useRef } from "react";
import { bridge } from "../../lib/bridge";
import { agentName } from "../../lib/format";
import { createStore, useStore } from "../../lib/store";
import type { LiveAgent, TaskRow } from "../../lib/types";
import type { BlenderService } from "../../../../src/blender/service";
import type { OwnView } from "../../../../src/toolbox/desktop/own/service";
import type { CursorView } from "../../../../src/toolbox/desktop/service";
import type { Machine } from "../../../../src/toolbox/extras/machine";
import type { Office } from "../../../../src/toolbox/extras/office";
import type { AgentVoice } from "../../../../src/toolbox/extras/voice";
import type { Toolbox } from "../../../../src/toolbox/service";
import type { TerminalService } from "../../../../src/toolbox/terminal/service";
import type { ToolGroup } from "../../../../src/toolbox/tooldef";
import { useApp } from "../state";

type ToolsView = ReturnType<Toolbox["view"]>;
export type Browser = ToolsView["browsers"][number];
export type BrowserExtras = ToolsView["browserExtras"];
export type Server = ToolsView["servers"][number];
export type TermRow = ReturnType<TerminalService["view"]>[number];
export interface DesktopView { cursors: CursorView[]; borrowing?: string; own: OwnView[] }
export interface ExtrasView { voice?: ReturnType<AgentVoice["view"]>; office?: ReturnType<Office["view"]>; profile?: ReturnType<Machine["view"]> }

export type BlenderView = ReturnType<BlenderService["view"]>;
export type BlenderSession = BlenderView["sessions"][number];
export type BlenderJob = BlenderView["jobs"][number];

export type ComputerTab = "desktops" | "actions" | "permissions" | "terminals" | "browser" | "blender" | "extras";

export interface ComputerState {
  tab: ComputerTab;
  /** False until the daemon has answered once, or failed to. */
  loaded: boolean;
  error: string;
  readAt: number;
  frozen: { since: number; reason: string } | null;
  desktop: DesktopView | null;
  terminals: TermRow[] | null;
  extras: ExtrasView | null;
  blender: BlenderView | null;
  browsers: Browser[];
  browserExtras: BrowserExtras | null;
  servers: Server[];
}

// Kept between visits, so the page shows the last reading at once while it asks again.
export const computer = createStore<ComputerState>({
  tab: "desktops", loaded: false, error: "", readAt: 0, frozen: null,
  desktop: null, terminals: null, extras: null, blender: null, browsers: [], browserExtras: null, servers: [],
});
export const useComputer = <R,>(select: (state: ComputerState) => R): R => useStore(computer, select);

const list = <T,>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);
const record = (value: unknown): Record<string, unknown> | null => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
/** A part of the toolbox that could not tell what it shows answers with only an error. */
const part = (areas: Record<string, unknown> | null, name: ToolGroup): Record<string, unknown> | null => {
  const found = record(areas?.[name]);
  return found && !("error" in found) ? found : null;
};

/** Reads what is going on now. Every piece is checked, so an answer of another shape is an empty page and not a crash. */
export async function readComputer(): Promise<void> {
  try {
    const view = record(await bridge.get<unknown>("/tools/view"));
    const areas = record(view?.areas);
    const desktop = part(areas, "desktop");
    const extras = record(view?.browserExtras);
    const blender = part(areas, "blender");
    computer.set({
      loaded: true, error: "", readAt: Date.now(),
      frozen: (record(view?.frozen) as ComputerState["frozen"]) ?? null,
      desktop: desktop ? { cursors: list(desktop.cursors), borrowing: typeof desktop.borrowing === "string" ? desktop.borrowing : undefined, own: list(desktop.own) } : null,
      terminals: Array.isArray(areas?.terminal) ? list(areas.terminal) : null,
      extras: part(areas, "extras") as ExtrasView | null,
      blender: blender ? { installed: list(blender.installed), sessions: list(blender.sessions), jobs: list(blender.jobs) } : null,
      browsers: list(view?.browsers), servers: list(view?.servers),
      browserExtras: extras ? { connected: list(extras.connected), attached: list(extras.attached), handoffs: list(extras.handoffs), downloads: list(extras.downloads) } : null,
    });
  } catch (err) {
    computer.set({ loaded: true, error: String((err as Error)?.message ?? err) });
  }
}

/**
 * Runs something now and again every `every` ms after it has finished, only while the window can be
 * seen. `key` starts it afresh when what it reads changes; with `on` false nothing runs.
 */
export function usePoll(run: () => Promise<unknown>, every: number, key = "", on = true): void {
  const latest = useRef(run);
  useEffect(() => { latest.current = run; });
  useEffect(() => {
    if (!on) return;
    let here = true;
    let busy = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const go = async () => {
      if (busy || document.hidden) return;
      busy = true;
      clearTimeout(timer);
      await latest.current().catch(() => {});
      busy = false;
      if (here && !document.hidden) timer = setTimeout(() => void go(), every);
    };
    const seen = () => (document.hidden ? clearTimeout(timer) : void go());
    void go();
    document.addEventListener("visibilitychange", seen);
    return () => { here = false; clearTimeout(timer); document.removeEventListener("visibilitychange", seen); };
  }, [every, key, on]);
}

// ---------------- who ----------------

/** Someone who used a tool: what to call them, whose mark to draw, and what of theirs can be opened. */
export interface Who { name: string; agent: string; task?: TaskRow; live?: LiveAgent }

/** A session's id as it is written into a caller's key: everything but letters, digits, - and _ may have been changed. */
const plain = (id: string) => id.replace(/[^\w-]/g, "").toLowerCase();

/**
 * Who is behind a caller key: "task-<id>", "session-<id>" (with "@user" in the user's own browser),
 * an agent's id ("claude:<session>") or "you". `said` is what the caller was called where the key was found.
 */
export function whoIs(key: string, said: string | undefined, tasks: TaskRow[], live: LiveAgent[]): Who {
  const id = key.replace(/@user$/, "");
  if (id === "you") return { name: "You", agent: "you" };
  if (/^task[-:]/.test(id)) {
    const task = tasks.find((candidate) => candidate.id === id.slice(5));
    return { name: task?.title ?? said ?? `Task ${id.slice(5)}`, agent: task?.agent ?? "agent", task };
  }
  const agent = live.find((candidate) => candidate.id === id) ?? (id.startsWith("session-") ? live.find((candidate) => candidate.kind === "session" && plain(candidate.sessionId) === plain(id.slice(8))) : undefined);
  const provider = agent?.provider ?? /^(claude|codex|cursor)\b/i.exec(`${/^session-/.test(id) ? "" : id} ${said ?? ""}`.trim())?.[1]?.toLowerCase();
  return { name: agent?.title ?? said ?? (provider ? `A ${agentName(provider)} session` : "A session"), agent: provider ?? "agent", live: agent };
}

export function useWho(): (key: string, said?: string) => Who {
  const [tasks, live] = useApp((s) => [s.tasks, s.live] as const) as [TaskRow[], LiveAgent[]];
  return (key, said) => whoIs(key, said, tasks, live);
}
