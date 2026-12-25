// Switchyard on the phone. Everything shown here is the live state of the computer it is paired
// with; nothing is kept on the phone, so the two cannot disagree.
// This file holds what the page knows and everything that changes it: reading the computer's
// state, opening pages, asking before something drastic, and the routes the Android app uses.
import { setMarks } from "../lib/format";
import { saved } from "../lib/storage";
import { createStore } from "../lib/store";
import { api, message, screenPicture, type CommitInfo, type Committed, type Digest, type DraftStep, type FolderList, type FoundSession, type PhoneState, type PlanDraftResult, type ReportView, type TaskDetail } from "./api";
import { autoRefresh, phonePrefs, taskDefaults } from "./prefs";
import { seeBack, type SeeOpen } from "./see"; // seeing and deciding

// ---------------- the Android app ----------------
// What the app shows is this page, which comes from the computer and is current by itself. The
// app around it rarely changes; when the computer carries a newer one, a card offers it. The app
// cannot install anything itself (Android's Play Protect treats apps that can as harmful), so the
// browser fetches it.

/** What the Android app puts into the page (mobile/…/MainActivity.java, class Bridge). */
interface Shell {
  version?(): number;
  getUpdate(): void;
  phone?(): string;
  allowNotifications(): void;
  setLive(on: boolean): void;
  batterySettings(): void;
  pinWidget(kind: string): void;
  /** Whether a file field in the page opens the gallery and the camera. Missing in apps that cannot. */
  picksFiles?(): boolean;
  /** This installation's own name, sent when pairing (the pairing page asks for it). Missing in apps before 0.19.1. */
  device?(): string;
  /** True for the app from Google Play, which the store updates: no newer app is offered from the computer. Missing before 0.20.1. */
  store?(): boolean;
}
declare global {
  interface Window {
    SwitchyardApp?: Shell;
    switchyardGo: (route: string) => boolean;
    switchyardBack: () => boolean;
    /** The app calls this after the phone's settings changed, to have them drawn again. */
    render: (force?: boolean) => void;
  }
}
export const shell = window.SwitchyardApp;
export const appCode = shell && shell.version ? shell.version() : 0;
/** The app came from Google Play: the store keeps it current, so the computer's copy is never offered. */
export const storeApp = Boolean(shell && shell.store && shell.store());

// ---------------- what the page knows ----------------

export type Tab = "now" | "map" | "new" | "usage" | "more";
export type MoreTab = "day" | "plans" | "schedules" | "history";
export const TITLES: Record<Tab, string> = { now: "Now", map: "Map", new: "New task", usage: "Usage", more: "More" };

export interface Draft {
  prompt: string; cwd: string; agent: string; kind: string; isolate: boolean; more: boolean; options: Record<string, string>;
  permissions: string; after: string; later: boolean; runAt: string; capture: boolean; screen: boolean; folder: { path: string; name: string } | null;
  /** How often a reviewer may send it back, and the other projects the same task is started in. */
  rounds: number; also: string[];
}
/** A plan being asked for: the goal, then the id of the draft an agent is writing, then what came back. */
export interface PlanDraft { goal: string; cwd: string; id: string; result: PlanDraftResult | null;
  /** Who plans it, and the steps as the user changed them (PlanEdit.tsx). */
  agent?: string; edited?: DraftStep[] }
export interface SchedDraft { name: string; prompt: string; cwd: string; agent: string; every: string; time: string; weekday: number; hours: number; kind?: string; isolate?: boolean }

export type OpenTask = { kind: "task"; id: string; loading: true } | { kind: "task"; id: string; loading?: false; task: TaskDetail };
export interface OpenCommit { kind: "commit"; id: string; title: string; info: CommitInfo | null; message: string; branch: boolean; name: string; push: boolean; pr: boolean; writing: boolean }
export interface OpenScreen { kind: "screen"; id: "screen"; url: string; error: string; at: number; loading: boolean; token: number }
export type OpenSession = { kind: "session" } & FoundSession;
/** The page whose details are showing over the tabs. */
export type Open =
  | OpenTask
  | { kind: "report"; id: string; report: ReportView | null | "loading" }
  | { kind: "live" | "plan" | "coord"; id: string }
  | OpenSession
  | { kind: "planform" | "schedform"; id: "new" }
  | { kind: "voice"; id: "voice" }
  | { kind: "prompts"; id: "prompts" }
  | { kind: "planstep" | "schedule" | "schededit"; id: string }
  | OpenCommit
  | OpenScreen
  | { kind: "folders"; id: "folders"; path: string; data: FolderList | null }
  | SeeOpen // seeing and deciding
  /** Settings: the list of its pages ("all"), or one of them. */
  | { kind: "settings"; id: string };

export interface MenuItem { label: string; tone?: string; off?: boolean; run: () => unknown }
/** What lies over the page: a question, a list of things to do, the app's update offer, a picture. In the order they were put there. */
export type Layer = { key: number } & (
  | { type: "ask"; text: string; label: string; run: () => unknown; tone?: string }
  | { type: "menu"; title: string; items: MenuItem[] }
  | { type: "update"; offered: { version: string; code: number } }
  | { type: "viewer"; src: string; caption: string }
);

export interface Ui {
  state: PhoneState | null;
  tab: Tab;
  open: Open | null;
  draft: Draft;
  /** What is being written to a task or a conversation, kept while the page redraws around it. */
  compose: Record<string, string>;
  digest: Digest | null;
  digestDate: string;
  expanded: Record<string, boolean>;
  offline: boolean;
  moreTab: MoreTab;
  query: string;
  /** History search results; null until the first search has come back. */
  found: FoundSession[] | null;
  planDraft: PlanDraft;
  schedDraft: SchedDraft;
  mapOnly: string;
  mapRange: string;
  mapShut: Record<string, number>;
  mapDigest: Digest | null;
  /** The pill in the header: how many are working, or that the computer is not reached. */
  pill: { text: string; off: boolean };
  layers: Layer[];
  toast: { key: number; text: string } | null;
  /** Counts the times the page was asked to draw itself again with nothing changed (the app's settings are read while drawing). */
  beat: number;
}

export const ui = createStore<Ui>({
  state: null,
  tab: phonePrefs.get().start,
  open: null,
  draft: { prompt: "", cwd: "", agent: "auto", kind: "", isolate: false, more: false, options: {}, permissions: "", after: "", later: false, runAt: "", capture: false, screen: false, folder: null, rounds: 2, also: [] },
  compose: {},
  digest: null,
  digestDate: "",
  expanded: {},
  offline: false,
  moreTab: "day",
  query: "",
  found: null,
  planDraft: { goal: "", cwd: "", id: "", result: null },
  schedDraft: { name: "", prompt: "", cwd: "", agent: "auto", every: "day", time: "09:00", weekday: 1, hours: 6 },
  mapOnly: "",
  mapRange: saved.get("mapRange", "now"),
  mapShut: saved.get<Record<string, number>>("mapShut", {}),
  mapDigest: null,
  pill: { text: "Connecting…", off: false },
  layers: [],
  toast: null,
  beat: 0,
});

/** Pages that are being typed in: the app's update offer must not cover them. */
const FORMS = new Set(["task", "planform", "schedform", "commit", "screen", "folders", "voice", "prompts", "review", "planstep", "schededit"]);

/**
 * Which kind of page is open. (The old page let a task's own kind of work, "backend" or "review",
 * stand in for this, so such a task was not read again while open and a request already answered
 * could be answered twice. That is fixed here.)
 */
export const seenKind = (open: Open): string => open.kind;
const taskOpen = (open: Open | null, id: string): boolean => Boolean(open && seenKind(open) === "task" && open.id === id);

export const redraw = (): void => ui.set((s) => ({ beat: s.beat + 1 }));
export const setOpen = (open: Open | null): void => ui.set({ open });
export const setDraft = (change: Partial<Draft>): void => ui.set((s) => ({ draft: { ...s.draft, ...change } }));
export const setCompose = (key: string, text: string): void => ui.set((s) => ({ compose: { ...s.compose, [key]: text } }));
export const flipExpanded = (key: string): void => ui.set((s) => ({ expanded: { ...s.expanded, [key]: !s.expanded[key] } }));
const scrollTop = (): void => { const main = document.getElementById("main"); if (main) main.scrollTop = 0; };

// ---------------- saying and asking ----------------

let nextKey = 1;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function toast(text: string): void {
  ui.set({ toast: { key: nextKey++, text } });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ui.set({ toast: null }), 3500);
}

/** Takes away whatever was put over the page first. */
const dropLayer = (): void => ui.set((s) => ({ layers: s.layers.slice(1) }));
export const closeLayer = (key: number): void => ui.set((s) => ({ layers: s.layers.filter((layer) => layer.key !== key) }));

/**
 * Asks before something that cannot be taken back. Drawn by the page: inside the Android app the
 * browser's own confirm() shows nothing and answers no.
 */
export function ask(text: string, label: string, run: () => unknown, tone?: string): void {
  ui.set((s) => ({ layers: [...s.layers.slice(1), { key: nextKey++, type: "ask", text, label, run, tone }] }));
}

/** A list of things to do, sliding up from the bottom. Used for what a long press on a card offers. */
export function menu(title: string, items: (MenuItem | null | false | undefined)[]): void {
  ui.set((s) => ({ layers: [...s.layers.slice(1), { key: nextKey++, type: "menu", title, items: items.filter((item): item is MenuItem => Boolean(item)) }] }));
}

/** A picture, full screen. Tapping it switches between fitting the screen and its real size, to read small text. */
export function showPicture(src: string, caption: string): void {
  ui.set((s) => {
    const at = s.layers.findIndex((layer) => layer.type === "viewer");
    return { layers: [...s.layers.filter((_, index) => index !== at), { key: nextKey++, type: "viewer", src, caption }] };
  });
}

export function written(key: string): string {
  const text = (ui.get().compose[key] || "").trim();
  if (!text) toast("Write the message first.");
  return text;
}

// ---------------- doing ----------------

let busy = false;
/** Does one thing on the computer, says how it went, and reads the state again. Gives back the answer, or nothing when it failed (or another one was still going). */
export async function act<T = unknown>(method: "GET" | "POST", path: string, body?: unknown, done?: string): Promise<T | undefined> {
  if (busy) return undefined;
  busy = true;
  try { const result = await api<T>(method, path, body); if (done) toast(done); await load(); return result; }
  catch (err) { toast(message(err)); return undefined; }
  finally { busy = false; }
}

let reported = false;
function appCheck(): void {
  // Tell the computer once that this phone uses the app, so its notifications open the app.
  if (!shell || !appCode || reported) return;
  reported = true;
  api("POST", "/client", { app: appCode, store: storeApp }).catch(() => { reported = false; });
}

/** Whether something is being written or chosen right now. Taking the focus from a field closes the phone's keyboard. */
export const typing = (at: EventTarget | null = document.activeElement): boolean =>
  at instanceof HTMLElement && Boolean(at.closest("textarea, select, input:not([type=file]), [contenteditable=true]"));

/** Asks once on opening the app, and again a day after "Later"; the card on Now stays either way. */
function updatePrompt(): void {
  const { state, open, layers } = ui.get();
  const offered = state?.app;
  if (!shell || storeApp || !offered || offered.code <= appCode || document.hidden || layers.some((layer) => layer.type !== "viewer")) return;
  // Never over a field: its button would take the focus. It is tried again with the next reading.
  if (typing() || (open && FORMS.has(seenKind(open)))) return;
  const later = saved.get<{ code: number; at: number } | null>("appLater", null);
  if (later && later.code === offered.code && Date.now() - later.at < 86400000) return;
  ui.set((s) => ({ layers: [...s.layers, { key: nextKey++, type: "update", offered }] }));
}
export function closeUpdatePrompt(layer: Layer & { type: "update" }): void {
  saved.set("appLater", { code: layer.offered.code, at: Date.now() });
  closeLayer(layer.key);
}

export async function load(): Promise<void> {
  try {
    const state = await api<PhoneState>("GET", "/state");
    setMarks(state.marks);
    // A new task starts as chosen in Settings; once the form was drawn, what is on it is the user's.
    if (!ui.get().state) setDraft(taskDefaults(state));
    const working = state.tasks.filter((t) => t.active).length + state.live.filter((a) => a.state === "working").length;
    ui.set({ state, pill: { text: working ? working + " working" : "Idle", off: false }, offline: false });
    appCheck();
    updatePrompt();
    if (pendingRoute) { const route = pendingRoute; pendingRoute = ""; window.switchyardGo(route); }
    void pollDraft();
    void followTask();
  } catch {
    ui.set({ pill: { text: "Not connected", off: true }, offline: true });
  }
}

export function go(next: Tab): void {
  ui.set({ tab: next, open: null });
  scrollTop();
}
export function setMoreTab(id: MoreTab): void {
  ui.set({ moreTab: id });
  scrollTop();
}

// ---------------- one task ----------------

/** The report of a session started outside Switchyard (src/turnlog.ts), opened from its notification or the session's page. */
async function openSessionReport(id: string, quiet?: boolean): Promise<void> {
  const before = ui.get().open;
  const showing = () => { const now = ui.get().open; return now && now.kind === "report" && now.id === id ? now : null; };
  if (!quiet || !before || before.id !== id) setOpen({ kind: "report", id, report: "loading" });
  try {
    const { report } = await api<{ report: ReportView | null }>("GET", "/tasks/" + id + "/report");
    if (showing()) setOpen({ kind: "report", id, report });
  } catch (err) {
    // While it is only followed, the connection pill says so.
    if (!quiet) toast(message(err));
    if (showing()?.report === "loading") setOpen(null);
  }
}

export async function openTask(id: string, quiet?: boolean): Promise<void> {
  // A report of an outside session has no task: its report is the page.
  if (id.startsWith("out-")) return openSessionReport(id, quiet);
  const before = ui.get().open;
  if (!quiet || !before || before.id !== id) setOpen({ kind: "task", id, loading: true });
  try {
    const task = await api<TaskDetail>("GET", "/tasks/" + id);
    // Only the page that asked is redrawn: the user may have moved on while it was fetched.
    if (taskOpen(ui.get().open, id)) setOpen({ kind: "task", id, task });
  } catch (err) {
    toast(message(err));
    const now = ui.get().open;
    if (now && now.id === id && now.kind === "task" && now.loading) setOpen(null);
  }
}

/** The open task, read again with every refresh, so the page follows it without being touched. */
async function followTask(): Promise<void> {
  const open = ui.get().open;
  // A session's report is read again only while it is being made.
  if (open?.kind === "report" && open.report && open.report !== "loading" && (open.report.state === "pending" || open.report.state === "building")) return openSessionReport(open.id, true);
  if (!open || open.kind !== "task" || open.loading || seenKind(open) !== "task") return;
  const id = open.id;
  try {
    const task = await api<TaskDetail>("GET", "/tasks/" + id);
    const now = ui.get().open;
    if (!now || now.kind !== "task" || now.loading || now.id !== id) return;
    if (JSON.stringify(task) !== JSON.stringify(now.task)) setOpen({ kind: "task", id, task });
  } catch { /* the connection pill says so */ }
}

/** After something was done to the open task: read it again when it is still the page showing. */
export const reopenTask = (id: string): void => { if (taskOpen(ui.get().open, id)) void openTask(id, true); };

// ---------------- committing a task's work ----------------

export async function openCommit(t: { id: string; title: string }): Promise<void> {
  setOpen({ kind: "commit", id: t.id, title: t.title, info: null, message: "", branch: false, name: "", push: false, pr: false, writing: false });
  try {
    const info = await api<CommitInfo>("GET", "/tasks/" + t.id + "/commit");
    const open = ui.get().open;
    // On the main branch the work has to go on a new one, so that is where the form starts.
    if (open && open.kind === "commit") setOpen({ ...open, info, name: info.suggestedBranch || "", branch: open.branch || Boolean(info.onDefault) });
  } catch (err) { toast(message(err)); void openTask(t.id); }
}
/** Changes the commit being written, when it is still the page showing. */
export function setCommit(id: string, change: Partial<OpenCommit>): void {
  const open = ui.get().open;
  if (open && open.kind === "commit" && open.id === id) setOpen({ ...open, ...change });
}
export async function writeCommitMessage(id: string): Promise<void> {
  setCommit(id, { writing: true });
  try { const got = await api<{ message: string }>("POST", "/tasks/" + id + "/commit-message", {}); setCommit(id, { message: got.message }); } catch (err) { toast(message(err)); }
  setCommit(id, { writing: false });
}
export async function commit(c: OpenCommit): Promise<void> {
  if (!c.message.trim()) return toast("Write the commit message first.");
  if (c.info?.onDefault && !(c.branch && c.name.trim())) return toast("Name a new branch first. From the phone, nothing is committed onto " + c.info.branch + ".");
  const done = await act<Committed>("POST", "/tasks/" + c.id + "/commit", { message: c.message, newBranch: c.branch ? c.name : undefined, push: c.push, pullRequest: c.push && c.pr });
  const made = done?.committed;
  if (made) { toast("Committed " + made.sha.slice(0, 8) + (made.stayedOn ? " on " + made.branch : "") + (made.pushed ? " and pushed" : "")); void openTask(c.id); }
}

// ---------------- the computer's screen ----------------

export async function openScreen(): Promise<void> {
  setOpen({ kind: "screen", id: "screen", url: "", error: "", at: 0, loading: true, token: nextKey++ });
  await grabScreen();
}
export async function grabScreen(): Promise<void> {
  const s = ui.get().open;
  if (!s || s.kind !== "screen") return;
  const change = (fields: Partial<OpenScreen>) => { const now = ui.get().open; if (now && now.kind === "screen" && now.token === s.token) setOpen({ ...now, ...fields }); };
  change({ loading: true });
  try {
    const url = await screenPicture();
    if (s.url) URL.revokeObjectURL(s.url);
    change({ url, error: "", at: Date.now(), loading: false });
  } catch (err) { change({ error: message(err), loading: false }); }
}

// ---------------- choosing a folder for a task ----------------

export async function openFolders(path: string): Promise<void> {
  setOpen({ kind: "folders", id: "folders", path: path || "", data: null });
  try {
    const data = await api<FolderList>("GET", "/folders?path=" + encodeURIComponent(path || ""));
    const open = ui.get().open;
    if (open && open.kind === "folders") setOpen({ ...open, data });
  } catch (err) { toast(message(err)); setOpen(null); }
}

// ---------------- the day, plans, history ----------------

let mapDigestAt = 0;
/** The day's summary gives each project its line; it changes slowly, so it is read now and then. */
export function loadMapDigest(force?: boolean): void {
  if (!force && Date.now() - mapDigestAt < 60000) return;
  mapDigestAt = Date.now();
  api<Digest>("GET", "/digest").then((mapDigest) => ui.set({ mapDigest })).catch(() => {});
}

export const isoDay = (time: number): string => { const d = new Date(time); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };
export async function loadDigest(date: string): Promise<void> {
  ui.set({ digestDate: date, digest: null });
  try { ui.set({ digest: await api<Digest>("GET", "/digest?date=" + date) }); } catch (err) { toast(message(err)); }
}

async function pollDraft(): Promise<void> {
  const draft = ui.get().planDraft;
  if (!draft.id || (draft.result && draft.result.state !== "working")) return;
  const asked = draft.id;
  let result: PlanDraftResult;
  try { result = await api<PlanDraftResult>("GET", "/plans/draft/" + asked); } catch (err) { if (ui.get().offline) return; result = { state: "failed", error: message(err) }; }
  const now = ui.get().planDraft;
  if (now.id !== asked) return;
  const changed = result.state !== now.result?.state;
  ui.set({ planDraft: { ...now, result } });
  if (changed && result.state === "ready") toast("The plan is ready to look at");
}

let searchTimer: ReturnType<typeof setTimeout> | undefined;
export async function search(): Promise<void> {
  try { ui.set({ found: (await api<{ sessions: FoundSession[] }>("GET", "/sessions?q=" + encodeURIComponent(ui.get().query))).sessions }); }
  catch (err) { ui.set({ found: [] }); toast(message(err)); }
}
export function setQuery(query: string): void {
  ui.set({ query });
  clearTimeout(searchTimer);
  searchTimer = setTimeout(search, 300);
}

export const openSettings = (id = "all"): void => setOpen({ kind: "settings", id });
export const openForm = (kind: "planform" | "schedform"): void => setOpen({ kind, id: "new" });

// ---------------- the routes the Android app uses ----------------

// A route given in the address when the page opens, then taken out of it.
let pendingRoute = location.hash.length > 1 ? location.hash.slice(1) : "";

/** Starts the page: the first reading, the reading every four seconds, and what the Android app calls. */
export function start(): void {
  // Widgets and notifications open a page of their own: "task/<id>" (or an outside session's report, "task/out-…"), "plan/<id>", "live/<id>", "new", "plan", "schedule", "settings", "settings/<page>", a tab, or "more/<part>".
  window.switchyardGo = (route) => {
    const [where = "", ...rest] = String(route || "").replace(/^#/, "").split("/");
    const id = decodeURIComponent(rest.join("/"));
    dropLayer();
    const { tab, state } = ui.get();
    if (where === "task" && id) { if (tab === "new") ui.set({ tab: "now" }); void openTask(id); return true; }
    if ((where === "live" || where === "plan") && id) { setOpen({ kind: where, id }); return true; }
    if (where === "plan" || where === "schedule") { if (state) openForm(where === "plan" ? "planform" : "schedform"); else pendingRoute = route; return true; }
    // The assistant, whatever name she goes by.
    if (where === "catalina") { setOpen({ kind: "voice", id: "voice" }); return true; }
    if (where === "more") { ui.set({ moreTab: (["day", "plans", "schedules", "history"] as string[]).includes(id) ? (id as MoreTab) : "day" }); go("more"); return true; }
    if (where === "settings") { openSettings(id || "all"); return true; }
    if (where in TITLES) { go(where as Tab); return true; }
    return false;
  };
  // The Android app's back button closes an open task before it leaves the app.
  window.switchyardBack = () => {
    const { layers, open, tab } = ui.get();
    if (layers.length) { dropLayer(); return true; }
    if (open && open.kind === "commit") { void openTask(open.id); return true; }
    if (open?.kind === "planstep") { openForm("planform"); return true; }
    if (open?.kind === "schededit") { setOpen({ kind: "schedule", id: open.id }); return true; }
    if (open && seeBack(open)) return true; // seeing and deciding
    if (open && open.kind === "settings" && open.id !== "all") { openSettings(); return true; }
    if (open) { setOpen(null); return true; }
    if (tab !== "now") { go("now"); return true; }
    return false;
  };
  window.render = redraw;

  if (pendingRoute) history.replaceState(null, "", location.pathname);
  addEventListener("hashchange", () => { if (location.hash.length > 1) { const route = location.hash.slice(1); history.replaceState(null, "", location.pathname); window.switchyardGo(route); } });

  void load();
  // Again as often as chosen in Settings, read anew each time so a change counts at once. "auto" looks
  // at the app's live connection each time: while it is up, news reaches the phone without asking.
  const seconds = () => {
    const chosen = phonePrefs.get().refresh;
    if (chosen !== "auto") return chosen;
    let connected = false;
    try { connected = Boolean(shell?.phone && (JSON.parse(shell.phone()) as { connected?: boolean }).connected); } catch { /* an app without it */ }
    return autoRefresh(connected);
  };
  const again = () => setTimeout(() => { if (!document.hidden) void load(); again(); }, seconds() * 1000);
  again();
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void load(); });
}
