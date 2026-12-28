// The main window: the sidebar, the page that is open, and the wiring to the daemon.
import { lazy, Suspense, useEffect, useState, type ComponentType } from "react";
import { ListState } from "../components/basics";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { Icon } from "../components/icons";
import { closeDialogs, dialogOpen, OverlayHost, toast } from "../components/overlay";
import { bridge } from "../lib/bridge";
import { formatClock } from "../lib/format";
import type { Config, DaemonState } from "../lib/types";
import { useShown } from "../lib/voice-show";
import { applyEditorSettings } from "./code/later";
import { useCode } from "./code/state";
import { MapPage } from "./map/MapPage";
import { navigate, setView } from "./navigate";
import { CleanupPage } from "./pages/CleanupPage";
import { ComputerPage } from "./pages/ComputerPage";
import { CoordPage } from "./pages/CoordPage";
import { HistoryPage } from "./pages/HistoryPage";
import { SchedulesPage } from "./pages/SchedulesPage";
import { TodayPage } from "./pages/TodayPage";
import { VersionsPage } from "./pages/VersionsPage";
import { openSetup } from "./settings/setup";
import { watchAsks } from "./settings/tools";
import { Sidebar } from "./Sidebar";
import { app, applyOffline, applyState, refreshDetail, useApp, type ViewId } from "./state";
import { openNewTask } from "./tasks/NewTask";
import { TasksPage } from "./tasks/TasksPage";
import { offerUpdate } from "./update-offer";
import { UsagePage } from "./usage/UsagePage";

type Draft = NonNullable<DaemonState["draft"]>;
/** The last draft sent from an editor that was opened as a new task, so it is not opened twice. */
let lastDraft: string | null = null;
/** A draft a program sent while a dialog was open, and the timer that opens it once none is. */
let waitingDraft: Draft | null = null;
let draftTimer: ReturnType<typeof setInterval> | undefined;

function openDraft(draft: Draft): void {
  void bridge.post("/draft/clear");
  setView("tasks");
  openNewTask({ prompt: draft.prompt, cwd: draft.cwd, byProgram: draft.byProgram });
}

function onState(next: DaemonState): void {
  applyState(next);
  if (next.setup) void openSetup();
  if (next.draft && next.draft.id !== lastDraft) {
    lastDraft = next.draft.id;
    if (!next.draft.byProgram) {
      // Sent from the user's own editor: whatever dialog is open gives way to the new task.
      closeDialogs();
      openDraft(next.draft);
    } else if (!dialogOpen()) {
      openDraft(next.draft);
    } else {
      // Any program holding the token may send one, at any moment: it must not close what the
      // user is in the middle of, so it waits until the dialogs are closed.
      waitingDraft = next.draft;
      toast("A program filled in a new task. It opens when you close this.");
      clearInterval(draftTimer);
      draftTimer = setInterval(() => {
        if (dialogOpen() || !waitingDraft) return;
        clearInterval(draftTimer);
        const ready = waitingDraft;
        waitingDraft = null;
        openDraft(ready);
      }, 400);
    }
  }
}

/** Above every page: the daemon is not answering, or it has something to say about its settings. */
function Banner() {
  const offline = useApp((s) => s.offlineMessage);
  const readAt = useApp((s) => s.readAt);
  const notice = useApp((s) => s.notice);
  const text = offline ? `The background service is not responding${readAt ? `, so this is what was read at ${formatClock(readAt)}` : ""}. ${offline}` : notice;
  if (!text) return <div className="banner" id="offline" role="status" hidden />;
  return (
    <div className={`banner ${offline ? "" : "info"}`} id="offline" role="status">
      <Icon name="alert" /><span className="grow">{text}</span>
      {!offline ? <button className="small" onClick={() => setView("settings")}>Open settings</button> : null}
    </div>
  );
}

// The editor, the memory's map (three.js) and the Docker page (terminals, an editor) are most of the
// window's script, and many people open none: each is fetched the first time its page is shown, not
// before the window can draw.
const CodePage = lazy(() => import("./code/CodePage").then((module) => ({ default: module.CodePage })));
const MemoryPage = lazy(() => import("./memory/MemoryPage").then((module) => ({ default: module.MemoryPage })));
const DockerPage = lazy(() => import("./docker/DockerPage").then((module) => ({ default: module.DockerPage })));
// Settings carries the editor's own settings (its themes, its commands and their keys), so it is fetched with its page too.
const SettingsPage = lazy(() => import("./settings/SettingsPage").then((module) => ({ default: module.SettingsPage })));

/** Shown for the moment a page that is fetched on first use takes to arrive. */
const pageLoading = <ListState full kind="loading" title="Opening…" />;

const PAGES: Record<Exclude<ViewId, "tasks" | "code">, ComponentType> = {
  map: MapPage, coord: CoordPage, memory: MemoryPage, docker: DockerPage, computer: ComputerPage, today: TodayPage, history: HistoryPage, schedules: SchedulesPage, usage: UsagePage, versions: VersionsPage, cleanup: CleanupPage, settings: SettingsPage,
};

/** In place of a page that threw while drawing: the rest of the window stays usable. */
const pageFailed = (retry: () => void) => <ListState full kind="error" title="This page could not be shown" text="Something it was given was not what it expected. The rest of Switchyard still works." action={{ label: "Try again", icon: "refresh", run: retry }} />;

export function App() {
  const view = useApp((s) => s.view);
  const inspecting = useApp((s) => s.selectedId !== null && s.view === "tasks");
  // "Catalina, show me the map": the page is opened and the window comes to the front.
  useShown((target) => {
    navigate(target);
    void bridge.invoke("open_main", { view: null });
  });

  useEffect(() => {
    const stop = bridge.subscribe(onState, applyOffline);
    const unlisten = bridge.listen<string>("navigate", navigate);
    bridge.get<Config>("/config").then((config) => app.set({ screenShare: config?.remote?.screen === true })).catch(() => {});
    // The tray and notifications open the window on a page by putting it after the #.
    const fromHash = location.hash.length > 1 ? setTimeout(() => navigate(decodeURIComponent(location.hash.slice(1))), 400) : undefined;
    const firstOffer = setTimeout(() => void offerUpdate(), 2500);
    const laterOffers = setInterval(() => void offerUpdate(), 4 * 3600_000);
    // A question an agent puts to the user is shown on whatever page is open (settings/tools.tsx).
    const stopAsks = watchAsks();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "n" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        if (!dialogOpen()) openNewTask();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      stop(); unlisten(); clearTimeout(fromHash); clearTimeout(firstOffer); clearInterval(laterOffers); stopAsks();
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  // The open task is read again every second, so its log and its buttons follow what it does.
  useEffect(() => {
    if (!inspecting) return;
    const timer = setInterval(() => void refreshDetail(), 1000);
    return () => clearInterval(timer);
  }, [inspecting]);

  // The theme colours the whole window, and is put on again when the system goes between light
  // and dark while no theme was chosen. The themes are fetched after the window has drawn: until
  // then it wears the colours remembered from the last run (main.tsx).
  const theme = useCode((s) => s.settings.theme);
  useEffect(() => {
    let live = true;
    const put = () => void import("./code/theme").then(({ applyTheme, pickTheme }) => { if (live) { applyTheme(pickTheme(theme), true); applyEditorSettings(); } });
    put();
    if (theme) return () => { live = false; };
    const media = matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", put);
    return () => { live = false; media.removeEventListener("change", put); };
  }, [theme]);

  // The editor is drawn the first time it is asked for, and then stays: open files keep their place.
  const [codeSeen, setCodeSeen] = useState(view === "code");
  useEffect(() => { if (view === "code") setCodeSeen(true); }, [view]);

  const Page = view === "tasks" || view === "code" ? null : PAGES[view];
  return (
    <div className={`app ${view === "code" ? "code-open" : ""}`}>
      <Sidebar />
      <div className="main">
        <Banner />
        {/* The task list stays in the page while another one is open, so a half-written reply is still there on the way back. */}
        <section className={`page ${view === "tasks" ? "on" : ""}`} id="page-tasks"><ErrorBoundary fallback={pageFailed}><TasksPage /></ErrorBoundary></section>
        <section className={`page ${view === "code" ? "on" : ""}`} id="page-code">{codeSeen || view === "code" ? <ErrorBoundary fallback={pageFailed}><Suspense fallback={pageLoading}><CodePage /></Suspense></ErrorBoundary> : null}</section>
        {Page ? <section className="page on" id={`page-${view}`} key={view}><ErrorBoundary fallback={pageFailed}><Suspense fallback={pageLoading}><Page /></Suspense></ErrorBoundary></section> : null}
      </div>
      <OverlayHost />
    </div>
  );
}
