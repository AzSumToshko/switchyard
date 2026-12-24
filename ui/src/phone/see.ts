// What the pages for seeing work and deciding on it share: which of them can be open, the shapes
// the computer answers them with (src/remote.ts, "seeing and deciding"), reading with a repeat, and
// a few words. Kept apart from state.ts, which every page shares.
import { useCallback, useEffect, useState } from "react";
import { createStore } from "../lib/store";
import { api, message, type AskOption, type PhoneTask } from "./api";
import { openTask, setOpen, toast, ui, type Open } from "./state";

/** The pages of this part that open over the tabs. Each has an id, as every open page does; for the ones about a task it is the task's. */
export type SeeOpen =
  | { kind: "changes"; id: string; title: string; /** The place of the file being read in the list, or null for the list. */ file: number | null; /** A file to open as soon as the list is there. */ path?: string }
  | { kind: "output"; id: string; title: string }
  | { kind: "review"; id: string; title: string }
  | { kind: "rivals"; id: string; title: string }
  | { kind: "computer"; id: "computer" }
  | { kind: "past"; id: string; provider: string; title: string }
  | { kind: "agent"; id: string };

export const openChanges = (t: { id: string; title: string }, path?: string): void => setOpen({ kind: "changes", id: t.id, title: t.title, file: null, path });
export const openOutput = (t: { id: string; title: string }): void => setOpen({ kind: "output", id: t.id, title: t.title });

/** One step back from a page of this part: from a file to the list, from a page about a task to the task. False when the page is not one of these. */
export function seeBack(open: Open): boolean {
  if (open.kind === "changes" && open.file !== null) { setOpen({ ...open, file: null, path: undefined }); return true; }
  if (open.kind === "changes" || open.kind === "output" || open.kind === "review" || open.kind === "rivals") { void openTask(open.id); return true; }
  return false;
}

// ---------------- what this part remembers while pages open and close ----------------

export interface TaskFilter { q: string; state: string; project: string; agent: string }
export const see = createStore<{
  filter: TaskFilter;
  /** Which half of History is showing. */
  history: "tasks" | "talks";
  /** The project the map is narrowed to; empty for all. */
  mapProject: string;
  /** The answer the list of tasks gave last, so coming back to it shows it at once. */
  tasks: TaskPage | null;
}>({ filter: { q: "", state: "", project: "", agent: "" }, history: "tasks", mapProject: "", tasks: null });

// ---------------- reading ----------------

/**
 * Reads one address, again every `every` ms while the page is looked at, and again when `mark`
 * changes. While a new address is read the last answer stays (`data`), so a page does not blink;
 * `fresh` says whether it is the answer to what was asked last.
 */
export function useRead<T>(path: string | null, every = 0, mark: unknown = ""): { data: T | undefined; fresh: boolean; error: string; again: () => void } {
  const [got, setGot] = useState<{ path: string; data?: T; error: string }>({ path: "", error: "" });
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    if (!path) return;
    let gone = false;
    const read = () => api<T>("GET", path).then(
      (data) => { if (!gone) setGot({ path, data, error: "" }); },
      // While something is followed, one reading that did not arrive is not worth a word: the pill says so.
      (err) => { if (!gone) setGot((before) => (before.path === path && before.data !== undefined ? before : { path, error: message(err) })); });
    void read();
    const timer = every ? setInterval(() => { if (!document.hidden) void read(); }, every) : undefined;
    return () => { gone = true; clearInterval(timer); };
  }, [path, every, turn, mark]);
  return { data: got.data, fresh: got.path === path, error: got.path === path ? got.error : "", again: useCallback(() => setTurn((n) => n + 1), []) };
}

// ---------------- the shapes ----------------

export type DiffLine = [kind: "add" | "del" | "" | "hunk" | "note", text: string];
export interface FileFacts { path: string; from?: string; change: "added" | "removed" | "changed" | "renamed"; added: number; removed: number; binary?: boolean; truncated?: boolean }
export interface ChangeList { source: "copy" | "report" | "edits" | "none"; stamp: string; cut?: boolean; total: number; files: (FileFacts & { lines: number })[] }
export interface FilePart extends FileFacts { start: number; stamp: string; total: number; cap: number; lines: DiffLine[] }

export interface TalkEntry { t: number; type: "user" | "text" | "thought" | "tool" | "info" | "error"; status?: string; from?: string; kind?: string; endedAt?: number; step?: string; opens?: boolean; text: string; long?: boolean }
export interface Talk { total: number; status: string; phase?: string; startedAt?: number; endedAt?: number; toolCalls: number; usage?: TaskUse; entries: TalkEntry[] }
export interface StepDetail { text: string; status?: string; kind?: string; t: number; endedAt?: number; command?: string; args?: string; result?: string }
export interface TaskUse { used?: number; size?: number; cost?: number; totalTokens?: number }

export interface FoundTask extends PhoneTask { cost?: number; check?: string; review?: boolean; committed?: boolean }
export interface TaskPage { total: number; from: number; cap: number; more: boolean; projects: string[]; agents: string[]; tasks: (Omit<FoundTask, "files"> & { files: number })[] }

export interface Rival { id: string; agent: string; model?: string; status: string; active: boolean; startedAt?: number; endedAt?: number; check?: string; tokens?: number; cost?: number; toolCalls: number; files: number; summary?: string; copy?: string; output?: string; decide: boolean }

export interface CoordPeer { id: string; title: string; tool?: string; state?: string; activity?: string; files?: string[]; isolated?: boolean; lastAt?: number }
export interface Board {
  mode?: string;
  projects: {
    root: string; name: string; peers: CoordPeer[];
    claims: { id: string; agent: string; title: string; shown: string; reason?: string; until: number }[];
    conflicts: { file: string; agents: string[]; titles: string[]; kind: string }[];
    messages: { at: number; from: string; to: string; text: string; system?: boolean }[];
  }[];
}

export interface Stop { since: number; reason: string; byPhone: boolean }
export interface Computer {
  frozen: Stop | null; canFreeze: boolean; defaultAgent: string; helper: string; atOnce: number; waitForReset: boolean; continueAfterLimit: boolean; tellOutside: boolean; push: boolean; screen: boolean; days: number;
  agents: { id: string; label: string; enabled: boolean; available: boolean; unavailable?: string; permissions: string; kinds: string[]; defaults: Record<string, string>; desktop?: string }[];
  projects: { name: string; check?: string; agent?: string; isolate?: boolean; preview?: boolean }[];
  folders: string[];
  open: { browsers: { label: string; lastAction?: string }[]; servers: { name: string; url: string }[] } | null;
}

export interface Tokens { fresh: number; cached: number; turns: number }
export interface Where {
  scanning?: boolean; scannedAt?: number;
  days: { date: string; claude: Tokens; codex: Tokens }[];
  projects: { name: string; claude: Tokens; codex: Tokens; lastActive: string }[];
  delegated: { agent: string; tasks: number; tokens: number; cost?: number }[];
  stats?: { sample: number; cells: { agent: string; kind: string; tasks: number; clean: number; failed: number; medianMs: number; medianTokens: number }[] };
}
export interface PastTalk { id: string; provider: string; project: string; startedAt: number; lastAt: number; tokens: number; delegated: boolean; turns: number; prompts: { t: number; text: string }[] }

/** A question an agent asked that waits for an answer. */
export interface Question { id: string; from: string; taskId?: string; question: string; kind?: string; at: number; options?: AskOption[] }

// ---------------- words ----------------

export const money = (cost: number | undefined): string => (!cost ? "" : cost < 0.01 ? "under $0.01" : "$" + cost.toFixed(2));
/** "+12 −3", or nothing when no line changed. */
export const counts = (file: { added: number; removed: number }): string => (file.added || file.removed ? `+${file.added} −${file.removed}` : "");
/** A long path keeps its beginning and its end, which say where it is and what it is; the middle goes. */
export function middle(path: string, max = 42): string {
  if (path.length <= max) return path;
  const tail = Math.ceil(max * 0.62);
  return path.slice(0, max - tail - 1) + "…" + path.slice(-tail);
}
export const nameOf = (path: string): string => path.split("/").pop() || path;
export const folderOf = (path: string): string => path.split("/").slice(0, -1).join("/");

/** Says plainly that something is only done at the computer. */
export const onComputer = (what: string): void => toast(what + " is done on the computer.");
/** Whether a page is still the one showing, for what comes back after a while. */
export const showing = (kind: string, id: string): boolean => { const open = ui.get().open; return Boolean(open && open.kind === kind && open.id === id); };
