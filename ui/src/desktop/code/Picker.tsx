// The box that opens over the editor to pick one thing from many by typing a few letters of it:
// a file, a command, a line, a symbol, a theme, a branch, a project, a script to run. One
// component for all of them, as Zed has one picker for all of its lists.
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { Icon, type IconName } from "../../components/icons";
import { attempt, openDialog, toast } from "../../components/overlay";
import { GIT_OFF_TEXT } from "../../lib/foldertrust";
import { fileName, ide, joinPath, pathKey, relativeTo } from "./api";
import { COMMANDS, keysFor, offered, runCommand } from "./commands";
import { FileIcon } from "./FileIcon";
import { outlineOf } from "./highlight";
import { recentFirst } from "../../lib/recent";
import { projectSymbols } from "./lsp";
import { forgetFile, noteCommand, recentCommands, recentFiles } from "./recent";
import { findRunnables, lastRun, run } from "./run";
import { code, rootFor, updateSettings } from "./state";
import { applyTheme, pickTheme, THEMES } from "./theme";
import { applyEditorSettings } from "./buffers";
import { untrustedOf } from "../../lib/foldertrust";
import { inTrusted } from "./trust";
import { inUntrusted, trustedFor } from "./trust";
import { activeView, addFolders, currentRoot, goTo, openFile, pickFolder, refreshGit } from "./workbench";

export type PickerMode = "files" | "commands" | "line" | "symbols" | "projectSymbols" | "themes" | "branches" | "projects" | "run";

interface Item {
  key: string;
  label: string;
  detail?: string;
  hint?: string;
  /** Places in the label where the typed letters matched. */
  positions?: number[];
  icon?: ReactNode;
  /** The heading the item stands under; drawn above the first item of each run that shares one. */
  section?: string;
  run(): unknown;
  /** Called while the item is only highlighted (a theme is tried on, a line is scrolled to). */
  preview?(): void;
}

interface Source {
  placeholder: string;
  items(query: string): Item[] | Promise<Item[]>;
  cancel?(): void;
  empty: string;
  /** The sign at the start of the box; a magnifying glass when left out. */
  icon?: IconName;
  /** What the box starts with, selected, so that typing takes its place. */
  initial?: string;
}

/** Whether the letters of `query` appear in `text` in order, and where; null when they do not. */
function subsequence(text: string, query: string): { positions: number[]; score: number } | null {
  const lower = text.toLowerCase();
  const positions: number[] = [];
  let at = 0;
  let score = 0;
  for (const char of query.toLowerCase()) {
    if (char === " ") continue;
    const found = lower.indexOf(char, at);
    if (found < 0) return null;
    // Letters next to each other, and letters at the start of a word, make a better match.
    score += found === at ? 3 : 0;
    if (found === 0 || /[\s:_\-./]/.test(lower[found - 1]!)) score += 2;
    positions.push(found);
    at = found + 1;
  }
  return { positions, score: score - text.length / 100 };
}

function rank<T>(list: T[], query: string, text: (item: T) => string): { item: T; positions: number[] }[] {
  if (!query.trim()) return list.map((item) => ({ item, positions: [] }));
  return list.map((item) => ({ item, match: subsequence(text(item), query) })).filter((entry) => entry.match).sort((a, b) => b.match!.score - a.match!.score).map((entry) => ({ item: entry.item, positions: entry.match!.positions }));
}

const fileSource = (): Source => ({
  placeholder: "Go to file   ( > commands   : line   @ symbols   # project symbols )",
  empty: "No file matches.",
  async items(query) {
    const roots = code.get().roots;
    if (!query.trim()) {
      // Nothing typed yet: the files that are open, the active pane's first, then the ones opened lately that no longer are.
      const seen = new Set<string>();
      const where = (path: string) => {
        const root = roots.find((candidate) => relativeTo(candidate.path, path) !== undefined);
        return root ? `${roots.length > 1 ? `${root.name}/` : ""}${relativeTo(root.path, path)}` : path;
      };
      const open: Item[] = code.get().panes.flatMap((pane) => pane.tabs).filter((tab) => tab.kind === "file" && !seen.has(tab.id) && seen.add(tab.id))
        .map((tab) => ({ key: tab.id, label: fileName(tab.path), detail: where(tab.path), icon: <FileIcon path={tab.path} />, section: "Open", run: () => openFile(tab.path) }));
      const shown = new Set(code.get().panes.flatMap((pane) => pane.tabs).filter((tab) => tab.kind === "file").map((tab) => pathKey(tab.path)));
      // Only files of the folders that are open now: a file of a folder that was closed is not this picker's to offer.
      const lately: Item[] = recentFiles().filter((path) => !shown.has(pathKey(path)) && rootFor(path)).slice(0, 12)
        .map((path) => ({ key: `r:${pathKey(path)}`, label: fileName(path), detail: where(path), icon: <FileIcon path={path} />, section: "Recently opened", run: async () => { if (!(await openFile(path))) forgetFile(path); } }));
      return [...open, ...lately];
    }
    // "name:12" opens the file at that line.
    const lineMatch = /^(.*?):(\d+)(?::(\d+))?$/.exec(query.trim());
    const text = lineMatch ? lineMatch[1]! : query.trim();
    const found = await ide.find(text, 60);
    return found.map((file) => {
      const start = file.path.lastIndexOf("/") + 1;
      const several = roots.length > 1;
      const root = roots.find((candidate) => candidate.path === file.root);
      // With several folders open the found path starts with the folder's name; the file itself is inside the folder.
      const inside = several && root && file.path.startsWith(`${root.name}/`) ? file.path.slice(root.name.length + 1) : file.path;
      return {
        key: `${file.root}|${file.path}`, label: file.path.slice(start), detail: file.path.slice(0, Math.max(0, start - 1)), positions: file.positions.filter((position) => position >= start).map((position) => position - start),
        icon: <FileIcon path={file.path} />,
        run: () => openFile(joinPath(file.root, inside), lineMatch ? { line: Number(lineMatch[2]), column: Number(lineMatch[3] ?? 1) } : {}),
      };
    });
  },
});

const commandSource = (): Source => ({
  placeholder: "Run a command",
  icon: "terminal",
  empty: "No command matches.",
  items(query) {
    const usable = COMMANDS.filter(offered);
    const item = (command: (typeof COMMANDS)[number], positions: number[], section?: string): Item => ({ key: command.id, label: command.title, positions, hint: keysFor(command.id), section, run: () => { noteCommand(command.id); setTimeout(() => runCommand(command.id), 30); } });
    // Nothing typed yet: what was run from here lately comes first, since it is the likeliest to be wanted again.
    if (!query.trim()) {
      const { recent, rest } = recentFirst(usable, recentCommands(), (command) => command.id);
      return [...recent.map((command) => item(command, [], "Recently used")), ...rest.map((command) => item(command, [], recent.length ? "All commands" : undefined))];
    }
    return rank(usable, query, (command) => command.title).map((found) => item(found.item, found.positions));
  },
});

function lineSource(): Source {
  const view = activeView();
  const start = view?.state.selection.main;
  const back = view ? { top: view.scrollDOM.scrollTop } : null;
  return {
    placeholder: view ? `Line (1 to ${view.state.doc.lines}), and a column after a colon` : "Line",
    empty: view && start ? `The cursor is on line ${view.state.doc.lineAt(start.head).number} of ${view.state.doc.lines}. Type a line number.` : "Open a file first.",
    icon: "arrowRight",
    initial: view && start ? String(view.state.doc.lineAt(start.head).number) : "",
    cancel() { if (view && start) { view.dispatch({ selection: start }); if (back) view.scrollDOM.scrollTop = back.top; } },
    items(query) {
      const match = /^\s*(\d+)(?:\s*[:,]\s*(\d+))?\s*$/.exec(query);
      if (!view || !match) return [];
      const line = Number(match[1]);
      const column = Number(match[2] ?? 1);
      const go = () => goTo(view, line, column);
      return [{ key: "line", label: `Go to line ${Math.min(line, view.state.doc.lines)}${match[2] ? `, column ${column}` : ""}`, run: () => { go(); setTimeout(() => view.focus(), 30); }, preview: go }];
    },
  };
}

function symbolSource(): Source {
  const view = activeView();
  const start = view?.state.selection.main;
  const all = view ? outlineOf(view) : [];
  return {
    placeholder: "Go to a symbol in this file",
    icon: "braces",
    empty: view && !all.length ? "This file has no outline." : "No symbol matches.",
    cancel() { if (view && start) view.dispatch({ selection: start, scrollIntoView: true }); },
    items(query) {
      if (!view) return [];
      return rank(all, query, (item) => item.text).map(({ item, positions }) => ({
        key: `${item.from}:${item.text}`, label: `${"  ".repeat(query ? 0 : item.depth)}${item.text}`, positions: positions.map((position) => position + (query ? 0 : item.depth * 2)), hint: `${item.line}`,
        run: () => { goTo(view, item.line); setTimeout(() => view.focus(), 30); }, preview: () => goTo(view, item.line),
      }));
    },
  };
}

/** The symbols of the whole project, as the language servers that are running find them for what is typed. */
function projectSymbolSource(): Source {
  let empty = "No symbol matches.";
  let asked = 0;
  return {
    placeholder: "Go to a symbol in the project",
    icon: "braces",
    get empty() { return empty; },
    async items(query) {
      const text = query.trim();
      const mine = ++asked;
      const { servers, able, symbols } = await projectSymbols(text);
      // An answer to what was typed before is not shown (the list drops it), and does not say why the list is empty either.
      if (mine === asked) empty = !servers ? (untrustedOf(code.get().roots, code.get().trust, pathKey).length ? "No language server is running. A folder that is not trusted yet has none: trust it first." : "No language server is running yet: open a file of the project first.") : !able ? "The language servers that are running cannot list a project's symbols." : text ? "No symbol matches." : "Type a part of a symbol's name.";
      const several = code.get().roots.length > 1;
      // Each server has its own idea of the best match; the answers of several are put in one order here.
      const matched = symbols.map((symbol) => ({ symbol, match: text ? subsequence(symbol.name, text) : null }));
      if (text) matched.sort((a, b) => (b.match?.score ?? -1e9) - (a.match?.score ?? -1e9));
      return matched.slice(0, 200).map(({ symbol, match }, index) => {
        const root = rootFor(symbol.path);
        const inside = root ? relativeTo(root.path, symbol.path) : undefined;
        const where = root && inside !== undefined ? `${several ? `${root.name}/` : ""}${inside}` : symbol.path;
        return {
          key: `${index}|${symbol.path}|${symbol.line}|${symbol.name}`, label: symbol.name, positions: match?.positions, detail: symbol.container ? `${symbol.container}  ·  ${where}` : where, hint: symbol.kind, icon: <Icon name="braces" />,
          // The way every other jump opens a file: the place left can be gone back to, and a file outside the open folders is shown read-only.
          run: () => openFile(symbol.path, { line: symbol.line, column: symbol.column }),
        };
      });
    },
  };
}

/** What the open folders offer to run (or one folder, when the list was asked for there), the one run last first. */
function runSource(folder?: string): Source {
  const { roots } = code.get();
  let known: ReturnType<typeof findRunnables> | null = null;
  const nothing = "Nothing to run was found: no scripts in package.json, and no Cargo.toml, Makefile, go.mod or pytest settings.";
  // Why the list is empty is known once the folders' trust is, which findRunnables waits for.
  const why = (): string => {
    if (!folder && !roots.length) return "No folder is open.";
    const held = folder ? !inTrusted(folder) : untrustedOf(roots, code.get().trust, pathKey).length;
    if (!held) return nothing;
    return folder || roots.length === 1 ? "This folder is not trusted yet, so nothing of it is offered to run. Trust it first, from the bar over the editor or the status bar." : `${nothing} A folder that is not trusted yet offers nothing to run.`;
  };
  return {
    placeholder: "Run a script in a terminal",
    icon: "play",
    get empty() { return why(); },
    async items(query) {
      known ??= findRunnables(folder);
      const last = lastRun();
      const again = (item: { folder: string; command: string }) => last !== null && item.folder === last.folder && item.command === last.command;
      return rank(await known, query, (item) => item.label).sort((a, b) => Number(again(b.item)) - Number(again(a.item))).map(({ item, positions }) => ({
        // The line that will be typed is shown beside a script's name, then the script's own text.
        key: `${item.folder}|${item.command}`, label: item.label, positions, detail: item.command === item.label ? item.detail : `${item.command}  ·  ${item.detail}`, icon: <Icon name="play" />,
        hint: [!folder && roots.length > 1 ? (roots.find((root) => root.path === item.folder)?.name ?? fileName(item.folder)) : "", again(item) ? "last run" : ""].filter(Boolean).join(" · "),
        run: () => run(item),
      }));
    },
  };
}

function themeSource(): Source {
  const before = code.get().settings.theme;
  const put = (name: string | null) => {
    applyTheme(pickTheme(name));
    applyEditorSettings();
  };
  return {
    placeholder: "Choose a theme",
    empty: "No theme matches.",
    cancel: () => put(before),
    items(query) {
      const list: { name: string | null; label: string }[] = [{ name: null, label: "Follow the system (One Dark / One Light)" }, ...THEMES.map((theme) => ({ name: theme.name, label: theme.name }))];
      return rank(list, query, (theme) => theme.label).map(({ item, positions }) => ({
        key: item.label, label: item.label, positions, hint: item.name === before ? "current" : item.name ? THEMES.find((theme) => theme.name === item.name)?.appearance : "",
        preview: () => put(item.name), run: () => { updateSettings({ theme: item.name }); put(item.name); },
      }));
    },
  };
}

function branchSource(): Source {
  const root = currentRoot();
  let known: Promise<{ current: string; branches: { name: string; current: boolean }[] }> | null = null;
  return {
    placeholder: root ? "Switch to a branch, or type a new name to create one" : "No folder is open",
    icon: "branch",
    empty: "This folder is not in a git repository.",
    async items(query) {
      if (!root) return [];
      // Git is not run there: the one thing to choose is to trust the folder.
      if (inUntrusted(root)) return [{ key: "+trust", label: GIT_OFF_TEXT, hint: "Trust it…", icon: <Icon name="branch" />, run: () => trustedFor(root, `${GIT_OFF_TEXT}.`) }];
      known ??= ide.gitBranches(root);
      const { branches } = await known.catch(() => ({ branches: [] as { name: string; current: boolean }[] }));
      const switchTo = (name: string, create: boolean) => async () => {
        const done = await attempt(() => ide.gitSwitch(root, name, create), create ? `Created ${name}` : `Switched to ${name}`);
        if (done) void refreshGit(root);
      };
      const items: Item[] = rank(branches, query, (branch) => branch.name).map(({ item, positions }) => ({ key: item.name, label: item.name, positions, hint: item.current ? "current" : "", icon: <Icon name="branch" />, run: switchTo(item.name, false) }));
      const name = query.trim();
      if (name && /^[\w./-]+$/.test(name) && !branches.some((branch) => branch.name === name)) items.push({ key: "+new", label: `Create branch ${name}`, icon: <Icon name="plus" />, run: switchTo(name, true) });
      return items;
    },
  };
}

const projectSource = (): Source => ({
  placeholder: "Open a project",
  icon: "folder",
  empty: "No project matches.",
  items(query) {
    const { projects, recent, roots } = code.get();
    const open = new Set(roots.map((root) => pathKey(root.path)));
    const list = [...projects.map((project) => ({ path: project.path, name: project.name })), ...recent.map((path) => ({ path, name: fileName(path) }))]
      .filter((entry, index, all) => all.findIndex((other) => pathKey(other.path) === pathKey(entry.path)) === index && !open.has(pathKey(entry.path)));
    const items: Item[] = rank(list, query, (entry) => `${entry.name} ${entry.path}`).map(({ item }) => ({ key: item.path, label: item.name, detail: item.path, icon: <Icon name="folder" />, run: () => addFolders([item.path]) }));
    items.push({ key: "+pick", label: "Choose a folder…", icon: <Icon name="plus" />, run: () => { setTimeout(() => void pickFolder(), 30); } });
    return items;
  },
});

// `about` narrows a list to one thing: the folder whose scripts are listed.
const SOURCES: Record<PickerMode, (about?: string) => Source> = { files: fileSource, commands: commandSource, line: lineSource, symbols: symbolSource, projectSymbols: projectSymbolSource, themes: themeSource, branches: branchSource, projects: projectSource, run: runSource };
// In the file picker a first character changes what is looked for, as in Zed and VS Code.
const PREFIX: Record<string, PickerMode> = { ">": "commands", ":": "line", "@": "symbols", "#": "projectSymbols" };

function Label({ text, positions }: { text: string; positions?: number[] }) {
  if (!positions?.length) return <>{text}</>;
  const marked = new Set(positions);
  const parts: ReactNode[] = [];
  let run = "";
  let on = false;
  [...text].forEach((char, index) => {
    const now = marked.has(index);
    if (now !== on && run) { parts.push(on ? <b key={index}>{run}</b> : run); run = ""; }
    on = now;
    run += char;
  });
  if (run) parts.push(on ? <b key="end">{run}</b> : run);
  return <>{parts}</>;
}

function Picker({ mode, about, close }: { mode: PickerMode; about?: string; close: () => void }) {
  const sources = useRef(new Map<PickerMode, Source>());
  const sourceOf = (wanted: PickerMode): Source => sources.current.get(wanted) ?? sources.current.set(wanted, SOURCES[wanted](about)).get(wanted)!;
  const [query, setQuery] = useState(() => sourceOf(mode).initial ?? "");
  const [items, setItems] = useState<Item[]>([]);
  const [busy, setBusy] = useState(true);
  const [index, setIndex] = useState(0);
  const picked = useRef(false);
  const list = useRef<HTMLDivElement>(null);

  const prefixed = mode === "files" ? PREFIX[query[0] ?? ""] : undefined;
  const nowMode = prefixed ?? mode;
  const source = sourceOf(nowMode);
  const text = prefixed ? query.slice(1) : query;

  useEffect(() => {
    let stale = false;
    setBusy(true);
    // A moment's wait while typing: each letter of a file search asks the daemon, and of a symbol search the language servers.
    const timer = setTimeout(async () => {
      try {
        const found = await source.items(text);
        if (stale) return;
        setItems(found.slice(0, 200));
        setIndex(0);
        found[0]?.preview?.();
      } catch (err) {
        if (!stale) { setItems([]); toast(String((err as Error)?.message ?? err), "error"); }
      } finally {
        if (!stale) setBusy(false);
      }
    }, !text ? 0 : nowMode === "files" ? 90 : nowMode === "projectSymbols" ? 150 : 0);
    return () => { stale = true; clearTimeout(timer); };
  }, [text, source, nowMode]);

  // Closed without a choice (Escape, a click outside): whatever was only being tried is put back.
  useEffect(() => () => { if (!picked.current) for (const used of sources.current.values()) used.cancel?.(); }, []);
  useEffect(() => { list.current?.querySelector(".picker-item.on")?.scrollIntoView({ block: "nearest" }); }, [index, items]);

  const choose = (item: Item | undefined) => {
    if (!item) return;
    picked.current = true;
    close();
    try {
      const result = item.run();
      if (result instanceof Promise) result.catch((err) => toast(String((err as Error)?.message ?? err), "error"));
    } catch (err) {
      toast(String((err as Error)?.message ?? err), "error");
    }
  };
  const move = (to: number) => {
    if (!items.length) return;
    const next = (to + items.length) % items.length;
    setIndex(next);
    items[next]?.preview?.();
  };

  return (
    <div className="picker-box">
      <h1 id="dialog-title" className="sr-only">{source.placeholder}</h1>
      <div className="picker-input">
        <Icon name={source.icon ?? "search"} />
        <input autoFocus value={query} onFocus={(event) => { if (source.initial && event.currentTarget.value === source.initial) event.currentTarget.select(); }} placeholder={source.placeholder} spellCheck={false} role="combobox" aria-expanded="true" aria-controls="picker-list" aria-activedescendant={items[index] ? `pick-${index}` : undefined}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") { event.preventDefault(); move(index + 1); }
            else if (event.key === "ArrowUp") { event.preventDefault(); move(index - 1); }
            else if (event.key === "PageDown") { event.preventDefault(); move(Math.min(items.length - 1, index + 10)); }
            else if (event.key === "PageUp") { event.preventDefault(); move(Math.max(0, index - 10)); }
            else if (event.key === "Enter") { event.preventDefault(); choose(items[index]); }
          }} />
        {busy ? <span className="spinner" /> : null}
      </div>
      <div className="picker-list" id="picker-list" role="listbox" ref={list}>
        {items.map((item, at) => (
          <Fragment key={item.key}>
            {item.section && item.section !== items[at - 1]?.section ? <div className="picker-section" role="presentation">{item.section}</div> : null}
            <div id={`pick-${at}`} role="option" aria-selected={at === index} className={`picker-item ${at === index ? "on" : ""}`} onMouseMove={() => { if (at !== index) setIndex(at); }} onClick={() => choose(item)}>
              {item.icon ?? null}
              <span className="label"><Label text={item.label} positions={item.positions} /></span>
              {item.detail ? <span className="detail truncate">{item.detail}</span> : <span className="grow" />}
              {item.hint ? <kbd>{item.hint}</kbd> : null}
            </div>
          </Fragment>
        ))}
        {!items.length && !busy ? <div className="picker-empty muted">{source.empty}</div> : null}
      </div>
    </div>
  );
}

export function openPicker(mode: PickerMode, about?: string): void {
  openDialog((close) => <Picker mode={mode} about={about} close={close} />, "picker");
}
