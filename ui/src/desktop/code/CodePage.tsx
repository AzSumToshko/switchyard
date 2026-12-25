// The Code page: Switchyard as an editor. Open folders along the top, a panel on the left (files,
// search, git, outline), the editor in the middle, problems below, a status bar at the bottom.
// The editor is CodeMirror; languages, themes, icons and keys are Zed's (ui/zed).
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { ListState } from "../../components/basics";
import { Icon, type IconName } from "../../components/icons";
import { dialogOpen, menuOpen, openMenu } from "../../components/overlay";
import { AgentPanel } from "./AgentPanel";
import { toggleAgentPanel, useAgent } from "./agent";
import { fileName, pathKey } from "./api";
import { applyEditorSettings } from "./buffers";
import { goPlace, handleKey, keysFor, ui, useKeymapVersion } from "./commands";
import { EditorArea } from "./EditorArea";
import { Explorer, newInTree } from "./Explorer";
import { GitPanel } from "./GitPanel";
import { OutlinePanel, ProblemsPanel, StatusBar } from "./panels";
import { openPicker } from "./Picker";
import { SearchPanel } from "./SearchPanel";
import { code, codeFont, useCode, type SidePanel } from "./state";
import { TerminalPanel } from "./TerminalPanel";
import { TrustBar } from "./TrustBar";
import { loadUserFiles } from "./userfiles";
import { addFolders, closeFolder, loadWorkspace, pickFolder, restoreTabs, restoreUnsavedTabs, startEvents } from "./workbench";

const PANELS: [SidePanel, string, IconName, string][] = [["files", "Files", "folder", "project_panel::ToggleFocus"], ["search", "Search", "search", "pane::DeploySearch"], ["git", "Git", "branch", "git_panel::ToggleFocus"], ["outline", "Outline", "list", "outline_panel::ToggleFocus"]];

/**
 * The open folders, and the way to open more: this is where several projects are chosen. It
 * starts with the buttons of the side panels: beside the app's own rail of pages, a second column
 * of icons read as one more rail and took the editor's width.
 */
function ProjectBar({ side, pick }: { side: SidePanel | null; pick: (panel: SidePanel) => void }) {
  const roots = useCode((s) => s.roots);
  const projects = useCode((s) => s.projects);
  const recent = useCode((s) => s.recent);
  const git = useCode((s) => s.git);
  const heads = useCode((s) => s.heads);
  const agentOpen = useAgent((s) => s.open);
  const open = new Set(roots.map((root) => pathKey(root.path)));
  const more = [...projects.map((project) => ({ path: project.path, name: project.name })), ...recent.map((path) => ({ path, name: fileName(path) }))]
    .filter((entry, index, all) => all.findIndex((other) => pathKey(other.path) === pathKey(entry.path)) === index && !open.has(pathKey(entry.path)));
  return (
    <header className="code-bar">
      <nav className="code-panels" aria-label="Panels">
        {PANELS.map(([id, label, icon, command]) => (
          <button key={id} className={`quiet ${side === id ? "on" : ""}`} aria-pressed={side === id} title={`${label}${keysFor(command) ? ` (${keysFor(command)})` : ""}`} aria-label={label} onClick={() => pick(id)}><Icon name={icon} /></button>
        ))}
      </nav>
      <div className="code-roots" role="list" aria-label="Open folders">
        {roots.map((root) => {
          const branch = (git[root.path] ?? heads[root.path])?.branch;
          return (
          <span key={root.path} className="code-root" role="listitem" title={root.path}>
            <Icon name="folder" /><span className="truncate">{root.name}</span>
            {branch ? <span className="muted truncate branch">{branch}</span> : null}
            <button className="tab-close" aria-label={`Close ${root.name}`} title="Close this folder" onClick={() => void closeFolder(root.path)}><Icon name="x" /></button>
          </span>
          );
        })}
        <button className="small quiet" title="Open another project beside these" onClick={(event) => openMenu(event.currentTarget, [
          ...more.slice(0, 12).map((entry) => ({ label: entry.name, hint: entry.path, icon: "folder" as IconName, run: () => void addFolders([entry.path]) })),
          more.length ? "-" : null,
          { label: "Choose a folder…", icon: "plus" as IconName, run: () => void pickFolder() },
        ])}><Icon name="plus" />{roots.length ? "Add project" : "Open project"}</button>
      </div>
      <button className="code-find quiet" title={`Go to file (${keysFor("file_finder::Toggle")})`} onClick={() => openPicker("files")}><Icon name="search" /><span className="grow">Go to file</span><kbd>{keysFor("file_finder::Toggle")}</kbd></button>
      <button className="small quiet" title={`All commands (${keysFor("command_palette::Toggle")})`} onClick={() => openPicker("commands")}><Icon name="more" />Commands</button>
      <button className={`small quiet ${agentOpen ? "on" : ""}`} aria-pressed={agentOpen} title={`Talk to an agent about this project (${keysFor("agent::ToggleFocus")})`} onClick={() => toggleAgentPanel()}><Icon name="spark" />Agent</button>
    </header>
  );
}

function Side({ panel, focusKey }: { panel: SidePanel; focusKey: number }) {
  const showIgnored = useCode((s) => s.settings.showIgnored);
  return (
    <aside className="code-side" aria-label={PANELS.find(([id]) => id === panel)?.[1]}>
      <div className="side-head">
        <strong>{PANELS.find(([id]) => id === panel)?.[1]}</strong><span className="grow" />
        {panel === "files" ? (
          <>
            <button className="small quiet icon-button" title="New file" aria-label="New file" onClick={() => newInTree("file")}><Icon name="filePlus" /></button>
            <button className="small quiet icon-button" title="New folder" aria-label="New folder" onClick={() => newInTree("dir")}><Icon name="folderPlus" /></button>
            <button className={`small quiet icon-button ${showIgnored ? "" : "on"}`} title={showIgnored ? "Hide files git ignores" : "Show files git ignores"} aria-label="Files git ignores" aria-pressed={!showIgnored} onClick={() => code.set((s) => ({ settings: { ...s.settings, showIgnored: !s.settings.showIgnored } }))}><Icon name="slashCircle" /></button>
          </>
        ) : null}
      </div>
      {panel === "files" ? <Explorer /> : panel === "search" ? <SearchPanel focusKey={focusKey} /> : panel === "git" ? <GitPanel /> : <OutlinePanel />}
    </aside>
  );
}

export function CodePage() {
  const root = useRef<HTMLDivElement>(null);
  const loaded = useCode((s) => s.loaded);
  const error = useCode((s) => s.error);
  const side = useCode((s) => s.side);
  const sideWidth = useCode((s) => s.sideWidth);
  const bottom = useCode((s) => s.bottom);
  const bottomHeight = useCode((s) => s.bottomHeight);
  const fontSize = useCode((s) => s.settings.fontSize);
  const [focusKey, setFocusKey] = useState(0);
  // The keys written on the page (beside the buttons, in the welcome text) are drawn again when the user's keymap was put in force.
  useKeymapVersion();

  useEffect(() => {
    void loadWorkspace().then(() => { restoreTabs(); startEvents(); void restoreUnsavedTabs(); });
    loadUserFiles();
    ui.openPicker = openPicker;
    ui.newFile = () => newInTree("file");
    ui.focusPanel = (panel) => {
      setFocusKey((key) => key + 1);
      if (panel !== "search") setTimeout(() => document.querySelector<HTMLElement>(".code-side .side-body, .code-side input")?.focus(), 30);
    };
  }, []);


  const [font, lineHeight, ligatures] = useCode((s) => [codeFont(s.settings), s.settings.lineHeight, s.settings.ligatures]) as [string, number, boolean];
  useEffect(() => {
    const style = root.current?.style;
    style?.setProperty("--code-font-size", `${fontSize}px`);
    style?.setProperty("--code-font", font);
    style?.setProperty("--code-line-height", String(lineHeight));
    style?.setProperty("--code-ligatures", ligatures ? "normal" : "none");
    // The editors measure their lines again.
    applyEditorSettings();
  }, [fontSize, font, lineHeight, ligatures]);

  // Zed's keys, wherever on the page the focus is; not while a dialog or a menu is open over it.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (code.get().loaded && !dialogOpen() && !menuOpen() && root.current?.offsetParent && handleKey(event)) { event.preventDefault(); event.stopPropagation(); }
    };
    // The mouse's back and forward buttons go where Alt+Left and Alt+Right go.
    const onMouse = (event: MouseEvent) => {
      if ((event.button !== 3 && event.button !== 4) || !code.get().loaded || dialogOpen() || !root.current?.offsetParent) return;
      event.preventDefault();
      if (event.type === "mouseup") void goPlace(event.button === 3 ? -1 : 1);
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onMouse, true);
    document.addEventListener("mouseup", onMouse, true);
    return () => { document.removeEventListener("keydown", onKey, true); document.removeEventListener("mousedown", onMouse, true); document.removeEventListener("mouseup", onMouse, true); };
  }, []);

  const resize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const startX = event.clientX;
    const startWidth = code.get().sideWidth;
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    handle.classList.add("dragging");
    const move = (moved: PointerEvent) => code.set({ sideWidth: Math.min(640, Math.max(180, startWidth + moved.clientX - startX)) });
    const stop = () => { handle.classList.remove("dragging"); handle.removeEventListener("pointermove", move); handle.removeEventListener("pointerup", stop); };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", stop);
  };

  const resizeBottom = (event: ReactPointerEvent<HTMLDivElement>) => {
    const startY = event.clientY;
    const startHeight = code.get().bottomHeight;
    const handle = event.currentTarget;
    const room = (handle.parentElement?.clientHeight ?? 800) - 120;
    handle.setPointerCapture(event.pointerId);
    handle.classList.add("dragging");
    const move = (moved: PointerEvent) => code.set({ bottomHeight: Math.min(Math.max(120, room), Math.max(120, startHeight - (moved.clientY - startY))) });
    const stop = () => { handle.classList.remove("dragging"); handle.removeEventListener("pointermove", move); handle.removeEventListener("pointerup", stop); };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", stop);
  };

  // The same edges by the keyboard: an arrow key moves one by 24 pixels.
  const resizeKey = (what: "sideWidth" | "bottomHeight", least: number, most: number, more: string, less: string) => (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.key === more ? 24 : event.key === less ? -24 : 0;
    if (!step) return;
    event.preventDefault();
    code.set({ [what]: Math.min(most, Math.max(least, code.get()[what] + step)) });
  };

  return (
    <div className="code" ref={root}>
      {error ? <ListState full kind="error" title="The editor could not reach the background service" text={error} action={{ label: "Try again", icon: "refresh", run: () => void loadWorkspace() }} /> : !loaded ? <ListState full kind="loading" /> : (
        <>
          <ProjectBar side={side} pick={(id) => { code.set({ side: side === id ? null : id }); if (side !== id) setFocusKey((key) => key + 1); }} />
          <div className="code-body">
            {side ? <div className="code-side-wrap" style={{ width: sideWidth }}><Side panel={side} focusKey={focusKey} /><div className="code-resize" role="separator" aria-orientation="vertical" aria-label="Resize the panel" tabIndex={0} aria-valuenow={sideWidth} aria-valuemin={180} aria-valuemax={640} onPointerDown={resize} onKeyDown={resizeKey("sideWidth", 180, 640, "ArrowRight", "ArrowLeft")} /></div> : null}
            <div className="code-center" style={{ "--bottom-h": `${bottomHeight}px` } as CSSProperties}>
              <TrustBar />
              <EditorArea />
              {bottom ? <div className="code-resize row" role="separator" aria-orientation="horizontal" aria-label="Resize the bottom panel" tabIndex={0} aria-valuenow={bottomHeight} aria-valuemin={120} aria-valuemax={720} onPointerDown={resizeBottom} onKeyDown={resizeKey("bottomHeight", 120, 720, "ArrowUp", "ArrowDown")} /> : null}
              {bottom === "problems" ? <ProblemsPanel /> : null}
              <TerminalPanel />
            </div>
            <AgentPanel />
          </div>
          <StatusBar />
        </>
      )}
    </div>
  );
}
