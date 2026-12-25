// The middle of the Code page: one or two panes, each with its tabs and the file that is open in
// it — an editor for text, a picture for a picture, and a side-by-side comparison for a diff.
// Tabs out of git's past (a file's history, a commit, a file as it was) are drawn by history.tsx,
// and the tabs of the user's own keymap and snippets by userfiles.tsx.
import { MergeView } from "@codemirror/merge";
import { EditorState } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { useEffect, useRef, useState, type DragEvent } from "react";
import { IconButton, ListState } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, copyText, openMenu } from "../../components/overlay";
import { fileName, ide, pathKey, relativeTo } from "./api";
import { bufferFor, ensureBuffer, reloadBuffer, saveBuffer, type Buffer } from "./buffers";
import { isMarkdown, keysFor } from "./commands";
import { FileIcon } from "./FileIcon";
import { GitOff } from "./GitOff";
import { AgentOn, usePresence } from "./presence";
import { highlighting } from "./highlight";
import { languageForPath } from "./languages";
import { isDark } from "../../lib/themed";
import { code, inUntrusted, rootFor, useCode, type Pane, type Tab } from "./state";
import { loadLanguage } from "./treesitter";
import { activateTab, addFolders, closeTab, closeTabs, diskCompare, keepTab, moveTab, openDiff, openFile, openHistory, openPreview, pickFolder, refreshGit, splitRight } from "./workbench";
import { CommitView, FileHistoryView, VersionView } from "./history";
import { MarkdownPreview } from "./MarkdownPreview";
import { revealInTree } from "./Explorer";
import { UserFileView } from "./userfiles";

const DRAG = "application/x-switchyard-tab";

function TabBar({ pane, lone }: { pane: Pane; lone: boolean }) {
  const marks = useCode((s) => s.marks);
  const presence = usePresence();
  const [over, setOver] = useState<string | null>(null);
  const strip = useRef<HTMLDivElement>(null);
  // Which way tabs are hidden: the strip scrolls sideways without a scrollbar, so it has to say so itself.
  const [more, setMore] = useState({ left: false, right: false });
  const measure = () => {
    const el = strip.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setMore((was) => (was.left === left && was.right === right ? was : { left, right }));
  };
  useEffect(() => { strip.current?.querySelector(".code-tab.on")?.scrollIntoView({ block: "nearest", inline: "nearest" }); measure(); }, [pane.active, pane.tabs]);
  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  const page = (direction: -1 | 1) => strip.current?.scrollBy({ left: direction * Math.max(120, strip.current.clientWidth * 0.7), behavior: "smooth" });

  const drop = (event: DragEvent, before?: string) => {
    const data = event.dataTransfer.getData(DRAG);
    setOver(null);
    if (!data) return;
    event.preventDefault();
    const [from, ...rest] = data.split("|");
    moveTab(Number(from), rest.join("|"), pane.id, before);
  };
  const menu = (tab: Tab, anchor: HTMLElement) => openMenu(anchor, [
    { label: "Close", hint: keysFor("pane::CloseActiveItem"), run: () => void closeTab(pane.id, tab.id) },
    { label: "Close others", run: () => void closeTabs(pane.id, (other) => other.id !== tab.id) },
    { label: "Close all", run: () => void closeTabs(pane.id, () => true) },
    "-",
    { label: "Move to the other side", icon: "columns", run: () => { activateTab(pane.id, tab.id); splitRight(); } },
    // The user's keymap and snippets are in no open folder, and their tab does not know where they are kept: it shows that itself.
    tab.kind === "user" ? null : { label: "Show in the file tree", icon: "folder", run: () => { code.set({ side: "files" }); revealInTree(tab.path); } },
    tab.kind === "user" ? null : { label: "Copy path", icon: "copy", run: () => void copyText(tab.path, "Path copied") },
    tab.kind === "file" && rootFor(tab.path)?.git ? { label: "Show changes", icon: "branch", run: () => openDiff(tab.path) } : null,
    (tab.kind === "file" || tab.kind === "diff" || tab.kind === "preview") && rootFor(tab.path)?.git ? { label: "File history", icon: "clock", hint: keysFor("git::FileHistory"), run: () => openHistory(tab.path) } : null,
    tab.kind === "file" && isMarkdown(tab.path) ? { label: "Show as it reads", icon: "columns", hint: keysFor("markdown::OpenPreviewToTheSide"), run: () => { activateTab(pane.id, tab.id); openPreview(tab.path, true); } } : null,
  ]);

  return (
    <div className="code-tabs">
      {more.left ? <IconButton icon="chevronLeft" label="Show the tabs before these" className="quiet small" tabIndex={-1} onClick={() => page(-1)} /> : null}
      <div className={`code-tab-strip ${more.left ? "more-left" : ""} ${more.right ? "more-right" : ""}`} ref={strip} role="tablist" aria-label={lone ? "Open files" : `Open files, pane ${pane.id}`}
        onScroll={measure} onWheel={(event) => { if (!event.deltaX && event.deltaY) event.currentTarget.scrollLeft += event.deltaY; }}
        onDragOver={(event) => { if (event.dataTransfer.types.includes(DRAG)) event.preventDefault(); }} onDrop={(event) => drop(event)}>
      {pane.tabs.map((tab) => {
        const mark = tab.kind === "file" || tab.kind === "user" ? marks[pathKey(tab.path)] : undefined;
        const name = fileName(tab.path);
        // What the tab is called. A commit's first line is git's text: it goes in as text, like the rest.
        const label = tab.kind === "diff" ? `${name} (${tab.staged ? "staged" : "changes"})` : tab.kind === "preview" ? `${name} (preview)` : tab.kind === "history" ? `History of ${name}`
          : tab.kind === "commit" ? `${(tab.rev ?? "").slice(0, 7)} ${tab.title ?? ""}` : tab.kind === "version" ? `${name} @ ${(tab.rev ?? "").slice(0, 7)}` : name;
        return (
          <div key={tab.id} role="tab" tabIndex={0} aria-selected={pane.active === tab.id} title={tab.kind === "commit" ? label : tab.kind === "user" ? `Your own ${tab.path === "keymap.json" ? "keys" : "snippets"} for the editor` : tab.path}
            className={["code-tab", pane.active === tab.id ? "on" : "", tab.preview ? "preview" : "", mark?.dirty ? "dirty" : "", mark?.conflict ? "conflict" : "", mark?.missing ? "missing" : "", over === tab.id ? "drop" : ""].filter(Boolean).join(" ")}
            draggable onDragStart={(event) => { event.dataTransfer.setData(DRAG, `${pane.id}|${tab.id}`); event.dataTransfer.effectAllowed = "move"; }}
            onDragOver={(event) => { if (event.dataTransfer.types.includes(DRAG)) { event.preventDefault(); setOver(tab.id); } }} onDragLeave={() => setOver(null)} onDrop={(event) => { event.stopPropagation(); drop(event, tab.id); }}
            onClick={() => activateTab(pane.id, tab.id)} onDoubleClick={() => keepTab(pane.id, tab.id)}
            onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); activateTab(pane.id, tab.id); } }}
            onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); void closeTab(pane.id, tab.id); } }}
            onContextMenu={(event) => { event.preventDefault(); menu(tab, event.currentTarget); }}>
            {tab.kind === "diff" ? <Icon name="branch" /> : tab.kind === "history" ? <Icon name="clock" /> : tab.kind === "commit" ? <Icon name="commit" /> : <FileIcon path={tab.path} />}
            <span className="truncate">{label}</span>
            {tab.kind === "file" && presence.files.get(pathKey(tab.path)) ? <AgentOn here={presence.files.get(pathKey(tab.path))!} /> : null}
            <button className="tab-close" tabIndex={-1} aria-label={`Close ${label}`} title={mark?.dirty ? "Not saved. Close" : "Close"} onClick={(event) => { event.stopPropagation(); void closeTab(pane.id, tab.id); }}>
              {mark?.dirty ? <span className="unsaved" /> : null}<Icon name="x" />
            </button>
          </div>
        );
      })}
      <span className="grow" />
      </div>
      {more.right ? <IconButton icon="chevronRight" label="Show the tabs after these" className="quiet small" tabIndex={-1} onClick={() => page(1)} /> : null}
      {pane.tabs.length > 1 || !lone ? <IconButton icon="columns" label="Move this tab to the other side" className="quiet small" onClick={() => { code.set({ activePane: pane.id }); splitRight(); }} /> : null}
    </div>
  );
}

/** Where the open file is: the folder it belongs to and the folders down to it. */
function Crumbs({ tab }: { tab: Tab }) {
  const root = rootFor(tab.path);
  const rel = root ? (relativeTo(root.path, tab.path) ?? "") : tab.path;
  const parts = rel.split(/[\\/]/).filter(Boolean);
  return (
    <div className="code-crumbs" aria-label="Path">
      {root ? <span className="crumb root">{root.name}</span> : null}
      {parts.map((part, index) => <span key={index} className={`crumb ${index === parts.length - 1 ? "last" : ""}`}>{root || index > 0 ? <Icon name="chevronRight" /> : null}{part}</span>)}
    </div>
  );
}

function Notice({ tab }: { tab: Tab }) {
  const mark = useCode((s) => s.marks[pathKey(tab.path)]);
  if (mark?.conflict) {
    return (
      <div className="code-notice warn" role="status">
        <Icon name="alert" /><span className="grow">This file changed on disk while you were editing it.</span>
        <button className="small" onClick={() => { diskCompare.add(pathKey(tab.path)); openDiff(tab.path); }}>Compare</button>
        <button className="small" onClick={() => void reloadBuffer(tab.path, { discard: true })}>Take the file's version</button>
        <button className="small" onClick={() => void attempt(() => saveBuffer(tab.path, { force: true }))}>Save mine</button>
      </div>
    );
  }
  if (mark?.missing) {
    return (
      <div className="code-notice warn" role="status">
        <Icon name="alert" /><span className="grow">This file is no longer on disk.</span>
        <button className="small" onClick={() => void attempt(() => saveBuffer(tab.path, { force: true }))}>Save it again</button>
      </div>
    );
  }
  // `mark` is set when the buffer is made, so this is drawn again once the file is there.
  const buffer = bufferFor(tab.path);
  if (buffer?.readOnly) {
    return (
      <div className="code-notice" role="status">
        <Icon name="open" /><span className="grow">{buffer.note ?? "Read-only. This file cannot be saved from here."}</span>
      </div>
    );
  }
  return null;
}

function FileView({ tab }: { tab: Tab }) {
  const host = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<{ buffer?: Buffer; error?: string }>(() => ({ buffer: bufferFor(tab.path) }));

  useEffect(() => {
    let gone = false;
    setState({ buffer: bufferFor(tab.path) });
    ensureBuffer(tab.path).then((buffer) => { if (!gone) setState({ buffer }); }, (err) => { if (!gone) setState({ error: String((err as Error)?.message ?? err) }); });
    return () => { gone = true; };
  }, [tab.path]);

  // The editor outlives this component: it is put on the page here and only taken off again, never destroyed.
  const view = state.buffer?.view ?? null;
  useEffect(() => {
    const box = host.current;
    if (!box || !view) return;
    box.append(view.dom);
    view.requestMeasure();
    return () => { if (view.dom.parentElement === box) view.dom.remove(); };
  }, [view]);

  if (state.error) return <ListState kind="error" title="This file could not be opened" text={state.error} />;
  const buffer = state.buffer;
  if (!buffer) return <div className="code-loading"><span className="spinner" /></div>;
  if (buffer.kind === "image") return <div className="code-image"><img src={buffer.dataUrl} alt={fileName(tab.path)} /><span className="muted">{`${Math.max(1, Math.round(buffer.size / 1024))} KB`}</span></div>;
  if (buffer.kind === "binary") return <ListState kind="empty" title="This file is not text" text="It cannot be shown in the editor." />;
  if (buffer.kind === "large") return <ListState kind="empty" title="This file is too large to edit here" text={`It is ${(buffer.size / 1048576).toFixed(1)} MB. Files up to 4 MB are opened.`} />;
  return <><Notice tab={tab} /><div className="code-editor" ref={host} /></>;
}

/** Two texts side by side with what differs marked. */
function DiffView({ tab }: { tab: Tab }) {
  const host = useRef<HTMLDivElement>(null);
  const root = rootFor(tab.path);
  const status = useCode((s) => (root ? s.git[root.path] : null));
  const [state, setState] = useState<{ error?: string; empty?: boolean; labels?: [string, string] }>({});
  const againstDisk = diskCompare.has(pathKey(tab.path)) && !tab.staged;

  // What is on screen. A reading that finds the same two texts leaves the view, and where it is scrolled, alone.
  const shown = useRef<{ merge: MergeView; before: string; after: string } | null>(null);
  // One reading at a time. A change that arrives during one asks for another after it: stopping the reading in
  // flight instead would leave the tab empty for as long as git keeps reporting changes.
  const work = useRef({ running: false, again: false, gone: false });

  useEffect(() => {
    const job = work.current;
    job.gone = false;
    return () => { job.gone = true; shown.current?.merge.destroy(); shown.current = null; };
  }, []);

  useEffect(() => {
    const job = work.current;
    if (job.running) { job.again = true; return; }
    job.running = true;
    // `parts`: whether each changed part gets a button that stages it (or takes it out of what is staged).
    const read = async (): Promise<{ before: string; after: string; labels: [string, string]; parts: boolean }> => {
      const open = bufferFor(tab.path)?.view?.state.doc.toString();
      if (diskCompare.has(pathKey(tab.path)) && !tab.staged) {
        const disk = await ide.read(tab.path);
        return { before: disk.kind === "text" ? disk.text : "", after: open ?? "", labels: ["On disk", "In the editor"], parts: false };
      }
      const versions = await ide.gitVersions(tab.path);
      if (tab.staged) return { before: versions.head ?? "", after: versions.index ?? "", labels: ["Last commit", "Staged"], parts: versions.index !== null };
      let after = open;
      if (after === undefined) { const disk = await ide.read(tab.path).catch(() => null); after = disk?.kind === "text" ? disk.text : ""; }
      return { before: versions.index ?? versions.head ?? "", after, labels: [versions.index !== null ? "Staged or last commit" : "Not in git yet", "Working file"], parts: versions.index !== null };
    };
    // A part's button copies it into the side that shows what is staged (the left of the working
    // file's changes, the right of the staged ones). That side's new text is then sent to git as
    // the staged text of the file; the working file is not touched.
    const staging = EditorView.updateListener.of((update) => {
      if (!update.docChanged || !update.transactions.some((tr) => tr.isUserEvent("revert"))) return;
      const text = update.state.doc.toString();
      // The reading that follows finds these same texts and leaves the view, and where it is scrolled, alone.
      if (shown.current) { if (tab.staged) shown.current.after = text; else shown.current.before = text; }
      void attempt(() => ide.gitStageText(tab.path, text)).then(() => { if (root) void refreshGit(root.path); });
    });
    const partButton = () => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "diff-part";
      button.textContent = tab.staged ? "Unstage" : "Stage";
      button.title = tab.staged ? "Take this part out of what is staged" : "Stage this part only";
      return button;
    };
    void (async () => {
      do {
        job.again = false;
        try {
          const { before, after, labels, parts } = await read();
          const language = languageForPath(tab.path);
          const loaded = language ? await loadLanguage(language).catch(() => null) : null;
          if (job.gone || !host.current) break;
          if (!shown.current || shown.current.before !== before || shown.current.after !== after) {
            shown.current?.merge.destroy();
            const shared = [lineNumbers(), EditorState.readOnly.of(true), EditorView.editable.of(false), EditorView.darkTheme.of(isDark()), loaded ? highlighting(loaded) : []];
            host.current.textContent = "";
            const merge = new MergeView({
              a: { doc: before, extensions: [shared, parts && !tab.staged ? staging : []] }, b: { doc: after, extensions: [shared, parts && tab.staged ? staging : []] },
              parent: host.current, gutter: true, highlightChanges: true, collapseUnchanged: { margin: 3, minSize: 6 },
              ...(parts ? { revertControls: tab.staged ? "a-to-b" as const : "b-to-a" as const, renderRevertControl: partButton } : {}),
            });
            shown.current = { merge, before, after };
          }
          setState({ labels, empty: before === after });
        } catch (err) {
          if (!job.gone) setState({ error: String((err as Error)?.message ?? err) });
        }
      } while (job.again && !job.gone);
      job.running = false;
    })();
  }, [tab.path, tab.staged, status, againstDisk]);

  const rel = root ? (relativeTo(root.path, tab.path) ?? tab.path) : tab.path;
  const repoPath = status ? (relativeTo(status.repo, tab.path) ?? rel) : rel;
  const act = (run: () => Promise<unknown>) => async () => { await attempt(run); if (root) void refreshGit(root.path); };
  return (
    <>
      {/* Each side's name stands over its side, and what is done to the whole file between them, over the buttons that do it to a part. */}
      <div className={`diff-head ${state.labels ? "sides" : ""}`}>
        {state.labels ? <span className="side"><span className="truncate">{state.labels[0]}</span></span> : <span className="truncate grow">{rel}</span>}
        <span className="mid">
          {root && !againstDisk ? (tab.staged
            ? <button className="small" title="Take the whole file out of what is staged" onClick={act(() => ide.gitUnstage(root.path, [repoPath]))}>Unstage</button>
            : <button className="small" title="Stage the whole file" onClick={act(() => ide.gitStage(root.path, [repoPath]))}>Stage</button>) : null}
        </span>
        <span className="side">
          {state.labels ? <span className="truncate grow">{state.labels[1]}</span> : null}
          <button className="small" onClick={() => void openFile(tab.path)}><Icon name="open" />Open file</button>
        </span>
      </div>
      {state.error ? <ListState kind="error" title="The changes could not be read" text={state.error} /> : null}
      {state.empty ? <div className="code-notice" role="status"><Icon name="check" /><span>The two sides are the same.</span></div> : null}
      <div className="code-diff" ref={host} />
    </>
  );
}

function Welcome() {
  const roots = useCode((s) => s.roots);
  const projects = useCode((s) => s.projects);
  const recent = useCode((s) => s.recent);
  if (roots.length) {
    return (
      <div className="code-welcome">
        <h2>Nothing is open</h2>
        <p className="muted">Pick a file from the tree, or:</p>
        <dl>
          {[["file_finder::Toggle", "Go to file"], ["command_palette::Toggle", "All commands"], ["pane::DeploySearch", "Search in all files"], ["agent::ToggleFocus", "Ask an agent"]].map(([id, label]) => (
            <div key={id}><dt>{label}</dt><dd><kbd>{keysFor(id!)}</kbd></dd></div>
          ))}
        </dl>
      </div>
    );
  }
  const offered = [...projects.map((project) => project.path), ...recent].filter((path, index, all) => all.findIndex((other) => pathKey(other) === pathKey(path)) === index).slice(0, 8);
  return (
    <div className="code-welcome">
      <h2>Open a project</h2>
      <p className="muted">Its files, search, git and language servers appear here. Several can be open at once.</p>
      <div className="welcome-list">
        {offered.map((path) => <button key={path} className="quiet" onClick={() => void addFolders([path])}><Icon name="folder" /><span className="truncate">{fileName(path)}</span><span className="muted truncate">{path}</span></button>)}
      </div>
      <button className="primary" onClick={() => void pickFolder()}><Icon name="folder" />Open a folder</button>
    </div>
  );
}

/** A tab whose content is git's to say. The comparison with the file on disk is not: it is made of two texts the page has. */
const fromGit = (tab: Tab): boolean => tab.kind === "history" || tab.kind === "commit" || tab.kind === "version" || (tab.kind === "diff" && (tab.staged === true || !diskCompare.has(pathKey(tab.path))));

function PaneView({ pane, lone }: { pane: Pane; lone: boolean }) {
  const active = useCode((s) => s.activePane === pane.id);
  const tab = pane.tabs.find((candidate) => candidate.id === pane.active);
  // Drawn again when a folder is trusted, so such a tab comes to life by itself.
  useCode((s) => s.trust);
  const off = tab && fromGit(tab) && inUntrusted(tab.path) ? rootFor(tab.path)!.path : null;
  return (
    <section className={`code-pane ${active ? "active" : ""}`} aria-label={lone ? "Editor" : `Editor, pane ${pane.id}`} onMouseDownCapture={() => { if (code.get().activePane !== pane.id) code.set({ activePane: pane.id }); }}>
      {pane.tabs.length ? <TabBar pane={pane} lone={lone} /> : null}
      {tab && tab.kind !== "user" ? <Crumbs tab={tab} /> : null}
      <div className="code-pane-body">
        {!tab ? <Welcome /> : off ? <GitOff root={off} /> : tab.kind === "diff" ? <DiffView key={tab.id} tab={tab} /> : tab.kind === "preview" ? <MarkdownPreview key={tab.id} tab={tab} />
          : tab.kind === "history" ? <FileHistoryView key={tab.id} tab={tab} /> : tab.kind === "commit" ? <CommitView key={tab.id} tab={tab} /> : tab.kind === "version" ? <VersionView key={tab.id} tab={tab} /> : tab.kind === "user" ? <UserFileView key={tab.id} tab={tab} /> : <FileView key={tab.id} tab={tab} />}
      </div>
    </section>
  );
}

export function EditorArea() {
  const panes = useCode((s) => s.panes);
  return <div className="code-panes">{panes.map((pane) => <PaneView key={pane.id} pane={pane} lone={panes.length === 1} />)}</div>;
}
