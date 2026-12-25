// The smaller parts of the Code page: the outline of the open file, the list of problems the
// language servers found, and the bar along the bottom.
import { useEffect, useMemo, useState } from "react";
import { ListState } from "../../components/basics";
import { Icon } from "../../components/icons";
import { openMenu } from "../../components/overlay";
import { GIT_OFF_TEXT, untrustedOf } from "../../lib/foldertrust";
import { agentName, isActive } from "../../lib/format";
import { SYMBOL_MARKS, symbolKind } from "../../lib/symbolkind";
import { openThread, toggleAgentPanel, useAgent } from "./agent";
import { useApp } from "../state";
import { fileName, pathKey, relativeTo } from "./api";
import { askToFix } from "./asks";
import { bufferFor } from "./buffers";
import { keysFor, runCommand, ui } from "./commands";
import { FileIcon } from "./FileIcon";
import { outlineOf, type OutlineItem } from "./highlight";
import { code, rootFor, useCode, type Problem } from "./state";
import { trustFolder } from "./trust";
import { activeView, goTo, openFile } from "./workbench";

const activePath = (s: ReturnType<typeof code.get>): string | null => {
  const pane = s.panes.find((candidate) => candidate.id === s.activePane);
  const tab = pane?.tabs.find((candidate) => candidate.id === pane.active);
  return tab?.kind === "file" ? tab.path : null;
};

// The outline is of a file's text, whichever way the file is shown in the active tab: as text, as its changes or as it reads.
const shownPath = (s: ReturnType<typeof code.get>): string | null => {
  const pane = s.panes.find((candidate) => candidate.id === s.activePane);
  return pane?.tabs.find((candidate) => candidate.id === pane.active)?.path ?? null;
};

export function OutlinePanel() {
  const path = useCode(shownPath);
  const asText = useCode(activePath) !== null;
  const version = useCode((s) => s.outlineVersion);
  const line = useCode((s) => s.cursor?.line ?? 0);
  const [filter, setFilter] = useState("");
  // The symbols folded shut, by where they start: they open again when another file is shown.
  const [folded, setFolded] = useState<ReadonlySet<number>>(new Set());
  useEffect(() => setFolded(new Set()), [path]);
  const items = useMemo<OutlineItem[]>(() => {
    const view = path ? bufferFor(path)?.view : null;
    return view ? outlineOf(view) : [];
  }, [path, version]);

  // The symbol the cursor is in: the last one that starts at or above it.
  const current = useMemo(() => {
    let found = -1;
    items.forEach((item, index) => { if (item.line <= line) found = index; });
    return found;
  }, [items, line]);
  useEffect(() => { document.querySelector(".outline-row.current")?.scrollIntoView({ block: "nearest" }); }, [current]);

  if (!path) return <div className="side-body"><ListState kind="empty" title="No file is open" /></div>;
  const searching = Boolean(filter.trim());
  // Under a folded symbol everything deeper is left out, up to the next symbol at its depth or above.
  let hiddenBelow = Infinity;
  const shown = searching ? items.filter((item) => item.text.toLowerCase().includes(filter.trim().toLowerCase())) : items.filter((item) => {
    if (item.depth > hiddenBelow) return false;
    hiddenBelow = folded.has(item.from) ? item.depth : Infinity;
    return true;
  });
  const fold = (item: OutlineItem) => setFolded((before) => { const next = new Set(before); if (!next.delete(item.from)) next.add(item.from); return next; });
  const go = (item: OutlineItem) => {
    // A file shown as its changes or as it reads is opened as text first: that is where a line can be gone to.
    void (asText ? Promise.resolve(activeView()) : openFile(path)).then((view) => { if (view) { goTo(view, item.line); view.focus(); } });
  };
  return (
    <>
      <div className="search-form"><input value={filter} placeholder="Filter symbols" spellCheck={false} aria-label="Filter symbols" onChange={(event) => setFilter(event.target.value)} /></div>
      <div className="side-body outline">
        {!items.length ? <div className="side-hint muted">{bufferFor(path)?.view ? `${fileName(path)} has no outline. It appears for languages whose grammar is installed.` : `Open ${fileName(path)} as text to see its outline.`}</div> : null}
        {shown.map((item) => {
          const mark = SYMBOL_MARKS[symbolKind(item.kind)];
          const parent = !searching && items[items.indexOf(item) + 1]?.depth! > item.depth;
          const split = item.text.lastIndexOf(item.name);
          return (
            // One control per row: the arrow folds with a click, and from the keyboard Left folds and
            // Right unfolds, as in a tree. A button inside the row's button would reach nobody's keyboard.
            <button key={`${item.from}:${item.text}`} className={`outline-row quiet ${items[current] === item ? "current" : ""}`} style={{ paddingLeft: 6 + (searching ? 0 : item.depth) * 12 }} title={`${mark.word}, line ${item.line}`} onClick={() => go(item)}
              aria-expanded={parent ? !folded.has(item.from) : undefined}
              onKeyDown={(event) => { if (parent && ((event.key === "ArrowLeft" && !folded.has(item.from)) || (event.key === "ArrowRight" && folded.has(item.from)))) { event.preventDefault(); fold(item); } }}>
              {parent
                ? <span className="twist" aria-hidden="true" title={folded.has(item.from) ? "Unfold" : "Fold"} onClick={(event) => { event.stopPropagation(); fold(item); }}><Icon name={folded.has(item.from) ? "chevronRight" : "chevronDown"} size={12} /></span>
                : <span className="twist" />}
              <span className={`sym hl-${mark.syntax}`} aria-hidden="true">{mark.letter}</span>
              <span className="truncate">{split > 0 ? <span className="context">{item.text.slice(0, split)}</span> : null}{split >= 0 ? item.text.slice(split) : item.text}</span>
            </button>
          );
        })}
      </div>
    </>
  );
}

const SEVERITY: Record<number, { word: string; icon: "xCircle" | "alert" | "slashCircle" }> = { 1: { word: "Error", icon: "xCircle" }, 2: { word: "Warning", icon: "alert" }, 3: { word: "Note", icon: "slashCircle" }, 4: { word: "Hint", icon: "slashCircle" } };

/** How many errors and warnings there are in all. */
function countProblems(problems: Record<string, Problem[]>): { errors: number; warnings: number } {
  let errors = 0;
  let warnings = 0;
  for (const list of Object.values(problems)) for (const problem of list) { if (problem.severity === 1) errors++; else if (problem.severity === 2) warnings++; }
  return { errors, warnings };
}

export function ProblemsPanel() {
  const problems = useCode((s) => s.problems);
  const servers = useCode((s) => s.servers);
  const files = Object.values(problems).filter((list) => list.length).sort((a, b) => Math.min(...a.map((p) => p.severity)) - Math.min(...b.map((p) => p.severity)) || a[0]!.path.localeCompare(b[0]!.path));
  const { errors, warnings } = countProblems(problems);
  const missing = Object.values(servers).filter((server) => server.state === "missing");
  const untrusted = untrustedOf(useCode((s) => s.roots), useCode((s) => s.trust), pathKey);
  return (
    <section className="code-bottom" aria-label="Problems">
      <div className="bottom-head">
        <strong>Problems</strong><span className="muted num">{`${errors} ${errors === 1 ? "error" : "errors"}, ${warnings} ${warnings === 1 ? "warning" : "warnings"}`}</span><span className="grow" />
        {files.length ? <button className="small quiet" title="Start a conversation with an agent that asks it to fix every problem listed here" onClick={() => askToFix(files.flat())}><Icon name="spark" />Ask an agent to fix all</button> : null}
        <button className="small quiet icon-button" aria-label="Hide problems" title="Hide" onClick={() => code.set({ bottom: null })}><Icon name="x" /></button>
      </div>
      <div className="bottom-body">
        {missing.map((server) => <div key={server.name} className="side-hint muted">{`${server.name} is not installed, so its files are not checked. ${server.hint ?? ""}`}</div>)}
        {untrusted.map((folder) => <div key={folder.path} className="side-hint muted">{`${folder.name} is not trusted yet, so its language servers are off and its files are not checked.`}</div>)}
        {!files.length ? <div className="side-hint muted">{Object.keys(servers).length ? "The language servers found no problems in the files they have looked at." : "Problems are listed here once a file with a language server is open."}</div> : null}
        {files.map((list) => {
          const path = list[0]!.path;
          const root = rootFor(path);
          return (
            <div key={pathKey(path)} className="problem-file">
              <div className="problem-head">
                <FileIcon path={path} /><span className="name">{fileName(path)}</span><span className="muted truncate">{root ? relativeTo(root.path, path) : path}</span><span className="count num">{list.length}</span>
                <button className="small quiet icon-button problem-ask" aria-label={`Ask an agent to fix the problems in ${fileName(path)}`} title="Ask an agent to fix this file's problems" onClick={() => askToFix(list)}><Icon name="spark" /></button>
              </div>
              {[...list].sort((a, b) => a.severity - b.severity || a.line - b.line).slice(0, 200).map((problem, index) => (
                // The row opens the place; the button after it hands the problem to an agent. It shows when the row is pointed at or has the keyboard.
                <div key={index} className="problem-row">
                  <button className={`problem quiet sev-${problem.severity}`} onClick={() => void openFile(problem.path, { line: problem.line, column: problem.column })}>
                    <Icon name={(SEVERITY[problem.severity] ?? SEVERITY[1]!).icon} />
                    <span className="text">{problem.message}</span>
                    <span className="muted num">{`${problem.source ? `${problem.source}  ` : ""}${problem.line}:${problem.column}`}</span>
                  </button>
                  <button className="small quiet icon-button problem-ask" aria-label="Ask an agent to fix this" title="Ask an agent to fix this" onClick={() => askToFix([problem])}><Icon name="spark" /></button>
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function StatusBar() {
  const path = useCode(activePath);
  const cursor = useCode((s) => s.cursor);
  const problems = useCode((s) => s.problems);
  const servers = useCode((s) => s.servers);
  const git = useCode((s) => s.git);
  const heads = useCode((s) => s.heads);
  const autosave = useCode((s) => s.settings.autosave);
  const bottom = useCode((s) => s.bottom);
  // Read again when the outline changes: that is also when the language of a new file is known.
  useCode((s) => s.outlineVersion);
  // For a tab that is not a file (its changes, its history) the folder is still that tab's own.
  const tabPath = useCode((s) => { const pane = s.panes.find((candidate) => candidate.id === s.activePane); return pane?.tabs.find((candidate) => candidate.id === pane.active)?.path; });
  const root = path ? rootFor(path) : (tabPath ? rootFor(tabPath) : undefined) ?? code.get().roots[0];
  const status = root ? git[root.path] : null;
  const buffer = path ? bufferFor(path) : undefined;
  const { errors, warnings } = countProblems(problems);
  const list = Object.values(servers);
  const starting = list.some((server) => server.state === "starting");
  // Folders whose language servers and source control are off until they are trusted. Said here also after the bar over the editors was put away.
  const untrusted = untrustedOf(useCode((s) => s.roots), useCode((s) => s.trust), pathKey);
  // Git is not run in such a folder: in the place of its state stands the branch's name, read from a file, and that the rest is off.
  const gitOff = root?.git && untrusted.some((folder) => folder.path === root.path) ? root : null;
  const offBranch = gitOff ? heads[gitOff.path]?.branch : null;
  // The agents Switchyard has working in this project right now: the editor and the tasks are one program.
  const tasks = useApp((s) => s.tasks);
  const agentOpen = useAgent((s) => s.open);
  const working = root ? tasks.filter((task) => isActive(task) && task.status !== "paused" && relativeTo(root.path, task.cwd) !== undefined) : [];
  return (
    <footer className="code-status">
      {status ? <button className="quiet" title="Switch branch" onClick={() => ui.openPicker("branches")}><Icon name="branch" /><span className="truncate">{status.branch}</span>{status.upstream && (status.ahead || status.behind) ? <span className="num">{`↑${status.ahead} ↓${status.behind}`}</span> : null}</button> : null}
      {gitOff ? (
        <button className="quiet git-off" title={`${GIT_OFF_TEXT}.`} onClick={(event) => openMenu(event.currentTarget, [{ label: `Trust ${gitOff.name}`, hint: "Turns on source control and language servers", icon: "check", run: () => void trustFolder(gitOff.path) }], { start: true })}>
          <Icon name="branch" />{offBranch ? <span className="truncate">{offBranch}</span> : null}<span className="muted">Source control is off</span>
        </button>
      ) : null}
      {status?.files.length ? <button className="quiet num" title="Files changed since the last commit" onClick={() => { code.set({ side: "git" }); }}>{`${status.files.length} changed`}</button> : null}
      <button className={`quiet num ${errors ? "bad" : ""}`} title="Problems found by the language servers" onClick={() => code.set((s) => ({ bottom: s.bottom === "problems" ? null : "problems" }))}><Icon name="xCircle" />{errors}<Icon name="alert" />{warnings}</button>
      {list.length ? <span className="item muted servers" title={list.map((server) => `${server.name}: ${server.state === "running" ? "running" : server.state === "starting" ? "starting" : server.state === "missing" ? "not installed" : "stopped"}`).join("\n")}>{starting ? <span className="spinner" /> : <Icon name="bolt" />}<span className="names">{list.filter((server) => server.state !== "missing").map((server) => server.name).join(", ") || "No language server"}</span></span> : null}
      {untrusted.length ? (
        <button className="quiet servers" title={`Not trusted yet: ${untrusted.map((folder) => folder.name).join(", ")}. Language servers and source control are off there. Click to trust ${untrusted.length === 1 ? "it" : "one"}.`}
          onClick={(event) => openMenu(event.currentTarget, untrusted.slice(0, 12).map((folder) => ({ label: `Trust ${folder.name}`, hint: folder.path, icon: "check" as const, run: () => void trustFolder(folder.path) })), { start: true })}>
          <Icon name="alert" /><span className="names">Not trusted</span>
        </button>
      ) : null}
      <span className="grow" />
      {working.length ? (
        <button className="quiet" title="Agents working in this project. Their changes appear in the editor as they are written." onClick={(event) => openMenu(event.currentTarget, working.slice(0, 12).map((task) => ({ label: `${agentName(task.agent)}: ${task.title.length > 48 ? `${task.title.slice(0, 47)}…` : task.title}`, run: () => openThread(task.id) })))}>
          <span className="spinner" />{`${working.length} ${working.length === 1 ? "agent" : "agents"} working here`}
        </button>
      ) : null}
      <button className={`quiet ${agentOpen ? "on" : ""}`} aria-pressed={agentOpen} title="Talk to an agent about this project, with the open file or the selection sent along" aria-label="Agent" onClick={() => toggleAgentPanel()}><Icon name="spark" /></button>
      <button className={`quiet ${bottom === "terminal" ? "on" : ""}`} aria-pressed={bottom === "terminal"} title={`Terminal (${keysFor("terminal_panel::Toggle")})`} aria-label="Terminal" onClick={() => runCommand("terminal_panel::Toggle")}><Icon name="terminal" /></button>
      {autosave ? <span className="item muted autosave" title="Files are saved a moment after you stop typing">Autosave</span> : null}
      {buffer?.view && cursor ? <button className="quiet num" title="Go to line" onClick={() => ui.openPicker("line")}>{`Ln ${cursor.line}, Col ${cursor.column}${cursor.selected ? ` (${cursor.selected} selected)` : ""}${cursor.cursors > 1 ? ` · ${cursor.cursors} cursors` : ""}`}</button> : null}
      {buffer?.view ? <span className="item muted encoding" title="Line endings and encoding of this file">{`${buffer.eol === "mixed" ? "Mixed line endings" : buffer.eol.toUpperCase()} · ${buffer.encoding === "legacy" ? "Not UTF-8 (read-only)" : buffer.encoding.toUpperCase()}${buffer.bom ? " BOM" : ""}`}</span> : null}
      {buffer?.view ? <span className="item muted" title="Language">{buffer.language?.name ?? "Plain text"}</span> : null}
    </footer>
  );
}
