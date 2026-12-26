// What the Memory page shows and has chosen: the notes as the daemon last sent them, the filters,
// the note that is open and what is being written. Kept outside the page, which is taken out of
// the document when another one is opened, so coming back finds it as it was.
import { attempt, confirmAction, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { saved } from "../../lib/storage";
import { createStore, useStore } from "../../lib/store";
import type { MemoryAnswer, MemoryFound, MemoryNote, MemoryRow, NoteType } from "../../lib/types";
import { app } from "../state";

export type Show = "all" | "pinned" | "loose" | "unread" | "outdated";
export const SHOWS: [Show, string][] = [["all", "All notes"], ["pinned", "Pinned"], ["loose", "Not linked"], ["unread", "Never read by an agent"], ["outdated", "Outdated"]];
export type Sort = "updated" | "title" | "links" | "reads";

/** A note being written: an existing one by its id, or a new one ("" as id). `base` is when the note had last changed as it was opened. */
export interface NoteDraft { id: string; title: string; type: NoteType; project: string; summary: string; body: string; tags: string[]; files: string; base?: number }

export type MemoryTab = "graph" | "universe" | "list";
const TABS: MemoryTab[] = ["graph", "universe", "list"];

export interface MemoryState {
  data: MemoryAnswer | null;
  error: string | null;
  tab: MemoryTab;
  /** The project shown: its folder, "" for the notes that hold everywhere, null for all. */
  project: string | null;
  /** Types that are hidden. */
  hidden: NoteType[];
  tag: string | null;
  show: Show;
  query: string;
  /** What the search found, best first; null while nothing is searched for. */
  found: MemoryFound[] | null;
  sort: Sort;
  selected: string | null;
  /** The open note in full. */
  note: MemoryNote | null;
  /** Only this note and what it is linked with are drawn. */
  focus: string | null;
  /** The note pointed at, in the universe or in the column beside it: it is lit up. */
  pointed: string | null;
  /** Whether the column with the search and the filters is shown. */
  rail: boolean;
  /** Whether space moves by itself. */
  drift: boolean;
  draft: NoteDraft | null;
}

export const memory = createStore<MemoryState>({
  data: null, error: null, tab: TABS.find((tab) => tab === saved.get<string>("memoryTab", "graph")) ?? "graph",
  project: null, hidden: [], tag: null, show: "all", query: "", found: null, sort: "updated",
  selected: null, note: null, focus: null, pointed: null, draft: null,
  rail: saved.get("memoryRail", true), drift: saved.get("memoryDrift", true),
});
export const useMemory = <R,>(select: (state: MemoryState) => R): R => useStore(memory, select);

let timer: ReturnType<typeof setTimeout> | undefined;

/** Reads the notes, and again every few seconds while the page is open: agents write while it is looked at. */
export function loadMemory(): void {
  clearTimeout(timer);
  const version = memory.get().data?.version;
  bridge.get<MemoryAnswer | { version: number; on: boolean }>(`/memory${version === undefined ? "" : `?version=${version}`}`).then((answer) => {
    if ("notes" in answer) {
      memory.set({ data: answer, error: null });
      const { selected } = memory.get();
      if (selected && !answer.notes.some((note) => note.id === selected)) closeNote();
      else if (selected) void readNote(selected);
      search(memory.get().query, 0);
    } else memory.set((state) => ({ error: null, data: state.data ? { ...state.data, on: answer.on } : null }));
  }).catch((err) => memory.set({ error: String((err as Error)?.message ?? err) })).finally(() => {
    clearTimeout(timer);
    if (app.get().view === "memory") timer = setTimeout(loadMemory, 3000);
  });
}

async function readNote(id: string): Promise<void> {
  try {
    const note = await bridge.get<MemoryNote>(`/memory/note?id=${encodeURIComponent(id)}`);
    if (memory.get().selected === id && note.id === id) memory.set({ note });
  } catch {
    // the list says when the daemon does not answer
  }
}

export function openNote(id: string): void {
  leaving(() => {
    memory.set((state) => ({ selected: id, draft: null, ...(state.selected === id ? {} : { note: null }) }));
    void readNote(id);
  });
}

export const closeNote = (): void => memory.set({ selected: null, note: null, pointed: null });

export function setTab(tab: MemoryTab): void {
  saved.set("memoryTab", tab);
  memory.set({ tab, pointed: null });
}
export function setRail(rail: boolean): void {
  saved.set("memoryRail", rail);
  memory.set({ rail });
}
export function setDrift(drift: boolean): void {
  saved.set("memoryDrift", drift);
  memory.set({ drift });
}

/** Lights a note up. Told on every move of the pointer, so it only counts when it is another one. */
export function point(id: string | null): void {
  if (memory.get().pointed !== id) memory.set({ pointed: id });
}

export const setProject = (project: string | null): void => memory.set({ project: project === null ? null : project.toLowerCase(), focus: null, tag: null });

/** Takes every filter off; the search stays. */
export const unfilter = (): void => memory.set({ project: null, hidden: [], tag: null, show: "all", focus: null });

/** Everything is shown again. */
export function showAll(): void {
  unfilter();
  search("", 0);
}

let searchTimer: ReturnType<typeof setTimeout> | undefined;
/** Searches as agents do: by the daemon's own ranking. */
export function search(query: string, wait = 140): void {
  clearTimeout(searchTimer);
  memory.set({ query });
  if (!query.trim()) return memory.set({ found: null });
  searchTimer = setTimeout(() => {
    bridge.get<MemoryFound[]>(`/memory/search?limit=200&q=${encodeURIComponent(query.trim())}`).then((found) => {
      if (memory.get().query === query) memory.set({ found });
    }).catch(() => {});
  }, wait);
}

/** The notes the filters leave, search aside. */
export function filtered(state: MemoryState): MemoryRow[] {
  const { data, project, hidden, tag, show, focus } = state;
  if (!data) return [];
  if (focus) {
    const near = new Set([focus, ...data.edges.flatMap((edge) => (edge.from === focus ? [edge.to] : edge.to === focus ? [edge.from] : [])), ...data.related.flatMap((edge) => (edge.from === focus ? [edge.to] : edge.to === focus ? [edge.from] : []))]);
    return data.notes.filter((note) => near.has(note.id));
  }
  const linked = show === "loose" ? new Set(data.edges.flatMap((edge) => [edge.from, edge.to])) : null;
  return data.notes.filter((note) => (project === null || note.project.toLowerCase() === project.toLowerCase()) && !hidden.includes(note.type) && (!tag || note.tags.includes(tag))
    && (show === "all" || (show === "pinned" ? note.pinned : show === "outdated" ? note.outdated : show === "unread" ? !note.reads && note.type !== "journal" : !linked!.has(note.id))));
}

export const count = (many: number, what: string, plural = `${what}s`): string => `${many} ${many === 1 ? what : plural}`;

/** What is linked with each note, both ways. */
export function neighbours(data: MemoryAnswer): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const join = (a: string, b: string) => { const all = out.get(a) ?? new Set<string>(); all.add(b); out.set(a, all); };
  for (const { from, to } of data.edges) { join(from, to); join(to, from); }
  return out;
}

/** How many links each note has, both ways. */
export function degrees(data: MemoryAnswer): Map<string, number> {
  const out = new Map<string, number>();
  for (const { from, to } of data.edges) for (const id of [from, to]) out.set(id, (out.get(id) ?? 0) + 1);
  return out;
}

export const projectLabel = (data: MemoryAnswer | null, project: string): string => (project ? data?.projects.find((one) => one.path.toLowerCase() === project.toLowerCase())?.label ?? project.split(/[\\/]/).filter(Boolean).at(-1) ?? project : "All projects");

/** A project's folder as it is spelled on disk; the filter holds it in lower case. */
const projectPath = (project: string | null): string => (project ? memory.get().data?.projects.find((one) => one.path.toLowerCase() === project)?.path ?? project : "");

/** The note a [[link]] in a text means, as the daemon resolves it: by id, then by title. */
export function noteFor(data: MemoryAnswer | null, ref: string): MemoryRow | undefined {
  const name = ref.trim().toLowerCase();
  return data?.notes.find((note) => note.id === name) ?? data?.notes.find((note) => note.id === name.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "")) ?? data?.notes.find((note) => note.title.toLowerCase() === name);
}

// ---------------- writing ----------------

/** The draft as it was opened: closing one that has not been changed asks nothing. */
let opened = "";
function leaving(then: () => void): void {
  const { draft } = memory.get();
  if (!draft || JSON.stringify(draft) === opened) return then();
  confirmAction("Discard what you wrote?", draft.id ? "The changes to this note have not been saved." : "This note has not been saved.", "Discard", then);
}
const write = (draft: NoteDraft, more: Partial<MemoryState> = {}): void => leaving(() => {
  opened = JSON.stringify(draft);
  memory.set({ draft, ...more });
});

export const newDraft = (more: Partial<NoteDraft> = {}): void => write({ id: "", title: "", type: "knowledge", project: projectPath(memory.get().project), summary: "", body: "", tags: [], files: "", ...more }, { selected: null, note: null });

export const editDraft = (note: MemoryNote): void => write({ id: note.id, title: note.title, type: note.type, project: note.project, summary: note.summary, body: note.body, tags: note.tags, files: note.files.map((file) => file.path).join("\n"), base: note.updated });

export const dropDraft = (): void => leaving(() => memory.set({ draft: null }));

/** What the daemon says when the note was changed (by an agent, say) after the draft was opened (src/memory.ts MemoryConflict). */
const CHANGED_MEANWHILE = /was changed meanwhile/;

/**
 * Saves the draft. A note that was changed since it was opened is not written over: the answer is
 * then what the daemon said, for the page to ask which wins. With `over`, it is written over all the same.
 */
export async function saveDraft(over = false): Promise<string> {
  const { draft } = memory.get();
  if (!draft) return "";
  const { id, files, base, ...fields } = draft;
  const body = { ...(id ? { id } : {}), ...(id && base !== undefined && !over ? { base } : {}), ...fields, files: files.split("\n").map((file) => file.trim()).filter(Boolean) };
  let conflict = "";
  const note = await attempt(async () => {
    try {
      return await bridge.post<MemoryNote>("/memory/save", body);
    } catch (err) {
      const message = String((err as Error)?.message ?? err);
      if (!CHANGED_MEANWHILE.test(message)) throw err;
      conflict = message;
      return null;
    }
  });
  if (conflict) return conflict;
  if (note) {
    toast(id ? "Note saved" : "Note added");
    shown(note, { draft: null });
  }
  return "";
}

/** Drops the draft without asking, to see the note as it is now. */
export function discardDraft(): void {
  const { draft } = memory.get();
  opened = "";
  memory.set({ draft: null });
  if (draft?.id) openNote(draft.id);
}

const shown = (note: MemoryNote, more: Partial<MemoryState> = {}): void => {
  memory.set({ selected: note.id, note, ...more });
  loadMemory();
};

export async function changeNote(id: string, fields: { pinned?: boolean; outdated?: boolean }, message: string): Promise<void> {
  // The version shown: a note an agent changed meanwhile is not pinned or marked unseen; it is shown as it is now.
  const open = memory.get().note;
  const base = open?.id === id ? open.updated : undefined;
  const note = await attempt(() => bridge.post<MemoryNote>("/memory/save", { id, ...fields, ...(base !== undefined ? { base } : {}) }), message);
  if (note) shown(note);
  else void readNote(id);
}

export async function revertNote(id: string, version: string): Promise<void> {
  const note = await attempt(() => bridge.post<MemoryNote>("/memory/revert", { id, version }), "The earlier version is back");
  if (note) shown(note);
}

export async function removeNote(id: string): Promise<void> {
  if (!(await attempt(() => bridge.post("/memory/delete", { id }), "Moved to the trash"))) return;
  closeNote();
  loadMemory();
}

/**
 * Vouches again for every note the memory can no longer vouch for (changed outside, or its
 * signatures lost): each keeps who wrote it, and "you" only where it was yours.
 */
export function trustNotes(count: number): void {
  confirmAction(
    count === 1 ? "Trust this note again?" : `Trust these ${count} notes again?`,
    "Do this only if nothing else changed them: they are taken as they are now. Each keeps the writer it names, and you only where Switchyard knows the note was yours.",
    "Trust them",
    async () => {
      const done = await attempt(() => bridge.post<{ trusted: number }>("/memory/trust", {}));
      if (done) toast(done.trusted === 1 ? "1 note is trusted again" : `${done.trusted} notes are trusted again`);
      loadMemory();
    },
  );
}

export async function restoreNote(id: string): Promise<boolean> {
  const note = await attempt(() => bridge.post<MemoryNote>("/memory/restore", { id }), "Note restored");
  if (note) shown(note);
  return Boolean(note);
}
