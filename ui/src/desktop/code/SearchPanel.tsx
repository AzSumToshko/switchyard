// Search in every file of the open folders, with replace. The daemon does the looking (ripgrep
// when it is installed); this lists what was found and opens the file at the match.
import { useEffect, useRef, useState } from "react";
import { ListState } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction, toast } from "../../components/overlay";
import { createStore, useStore } from "../../lib/store";
import { fileName, ide, joinPath, pathKey, type SearchQuery, type SearchResult, type SkipReason } from "./api";
import { allBuffers, bufferFor, reloadBuffer } from "./buffers";
import { FileIcon } from "./FileIcon";
import { markOf, useCode } from "./state";
import { openFile } from "./workbench";

interface SearchState extends Required<Pick<SearchQuery, "query" | "regex" | "caseSensitive" | "wholeWord" | "include" | "exclude">> {
  replacement: string;
  replacing: boolean;
  filters: boolean;
  result: SearchResult | null;
  /** The search that gave `result`: a replace uses it, so it changes what the list shows and nothing else. */
  searched: SearchQuery | null;
  busy: boolean;
  error: string | null;
  closed: Record<string, boolean>;
  /** The match opened last, so the list still shows where one was. */
  current: string | null;
}
// Kept outside the component, so the search is still there after a look at another panel.
const search = createStore<SearchState>({ query: "", regex: false, caseSensitive: false, wholeWord: false, include: "", exclude: "", replacement: "", replacing: false, filters: false, result: null, searched: null, busy: false, error: null, closed: {}, current: null });

let run = 0;
async function runSearch(): Promise<void> {
  const state = search.get();
  const mine = ++run;
  if (!state.query) { search.set({ result: null, searched: null, error: null, busy: false }); return; }
  search.set({ busy: true, error: null });
  try {
    const searched: SearchQuery = { query: state.query, regex: state.regex, caseSensitive: state.caseSensitive, wholeWord: state.wholeWord, include: state.include, exclude: state.exclude };
    const result = await ide.search(searched);
    if (mine === run) search.set({ result, searched, busy: false, closed: {} });
  } catch (err) {
    if (mine === run) search.set({ result: null, searched: null, busy: false, error: String((err as Error)?.message ?? err) });
  }
}

/** Puts a word in the search field and looks for it (used by "search for the selection"). */
export function searchFor(query: string): void {
  search.set({ query });
  void runSearch();
}

const SKIPPED: Record<SkipReason | "unsaved", string> = {
  unsaved: "it has unsaved changes",
  changed: "it changed since the search",
  gone: "it is no longer there",
  large: "it is too large",
  "not-text": "it is not UTF-8 or UTF-16 text",
};

/** What was left alone, in a sentence: a few files by name, then how many more. */
function skippedText(skipped: { path: string; reason: SkipReason | "unsaved" }[]): string {
  if (!skipped.length) return "";
  const named = skipped.slice(0, 3).map((file) => `${fileName(file.path)} (${SKIPPED[file.reason]})`).join(", ");
  return ` Left alone: ${named}${skipped.length > 3 ? ` and ${skipped.length - 3} more` : ""}.`;
}

function replaceAll(): void {
  const state = search.get();
  const result = state.result;
  const searched = state.searched;
  if (!result?.matches || !searched) return;
  // Only the files the list shows, as they were when searched. One open with unsaved changes keeps
  // what was typed in it; replacing on disk under it would leave the tab and the file at odds.
  const files = result.files.map((file) => ({ path: joinPath(file.root, file.path), ...(file.version ? { version: file.version } : {}) }));
  const unsaved = files.filter((file) => { const buffer = bufferFor(file.path); return buffer && markOf(buffer.path).dirty; });
  const left = new Set(unsaved.map((file) => pathKey(file.path)));
  const targets = files.filter((file) => !left.has(pathKey(file.path)));
  confirmAction("Replace in all files?", `${result.matches}${result.truncated ? "+" : ""} ${result.matches === 1 ? "match" : "matches"} in ${result.files.length} ${result.files.length === 1 ? "file" : "files"} will be changed on disk.${unsaved.length ? ` ${unsaved.length === 1 ? "One file has" : `${unsaved.length} files have`} unsaved changes and ${unsaved.length === 1 ? "is" : "are"} left alone.` : ""} A file that changed since the search is left alone too.`, "Replace all", async () => {
    const done = targets.length ? await attempt(() => ide.replace({ ...searched, replacement: state.replacement, files: targets })) : { files: 0, replacements: 0, skipped: [] };
    if (!done) return;
    const skipped = [...unsaved.map((file) => ({ path: file.path, reason: "unsaved" as const })), ...done.skipped];
    toast(`Replaced ${done.replacements} ${done.replacements === 1 ? "match" : "matches"} in ${done.files} ${done.files === 1 ? "file" : "files"}.${skippedText(skipped)}`, skipped.length ? "error" : "");
    for (const buffer of allBuffers()) void reloadBuffer(buffer.path);
    void runSearch();
  });
}

export function SearchPanel({ focusKey }: { focusKey: number }) {
  const state = useStore(search, (s) => s);
  const several = useCode((s) => s.roots.length > 1);
  const roots = useCode((s) => s.roots);
  const input = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => { input.current?.focus(); input.current?.select(); }, [focusKey]);

  const change = (fields: Partial<SearchState>, wait = 350) => {
    search.set(fields);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void runSearch(), wait);
  };
  const toggle = (field: "regex" | "caseSensitive" | "wholeWord", label: string, text: string) => (
    <button className={`small toggle ${state[field] ? "on" : ""}`} aria-pressed={state[field]} title={label} aria-label={label} onClick={() => change({ [field]: !state[field] }, 0)}>{text}</button>
  );
  const result = state.result;

  return (
    <>
      <div className="search-form">
        <div className="search-line">
          <button className="small quiet icon-button" title={state.replacing ? "Hide replace" : "Replace"} aria-label="Replace" aria-expanded={state.replacing} onClick={() => search.set({ replacing: !state.replacing })}><Icon name={state.replacing ? "chevronDown" : "chevronRight"} /></button>
          <input ref={input} value={state.query} placeholder="Search" spellCheck={false} aria-label="Search in all files" onChange={(event) => change({ query: event.target.value })} onKeyDown={(event) => { if (event.key === "Enter") { clearTimeout(timer.current); void runSearch(); } }} />
          {toggle("caseSensitive", "Match case", "Aa")}{toggle("wholeWord", "Whole word", "ab")}{toggle("regex", "Regular expression", ".*")}
        </div>
        {state.replacing ? (
          <div className="search-line">
            <span className="indent" />
            <input value={state.replacement} placeholder="Replace with" spellCheck={false} aria-label="Replace with" onChange={(event) => search.set({ replacement: event.target.value })} />
            <button className="small" disabled={!result?.matches} onClick={replaceAll}>Replace all</button>
          </div>
        ) : null}
        <div className="search-line">
          <button className="small quiet" aria-expanded={state.filters} onClick={() => search.set({ filters: !state.filters })}>{state.filters ? "Hide filters" : "Filters"}</button>
          <span className="grow" />
          {state.busy ? <span className="spinner" /> : result ? <span className="muted num">{`${result.matches}${result.truncated ? "+" : ""} in ${result.files.length} ${result.files.length === 1 ? "file" : "files"}`}</span> : null}
        </div>
        {state.filters ? (
          <>
            <input value={state.include} placeholder="Only in: src/**, *.ts" spellCheck={false} aria-label="Files to include" onChange={(event) => change({ include: event.target.value })} />
            <input value={state.exclude} placeholder="Not in: dist/**, *.min.js" spellCheck={false} aria-label="Files to exclude" onChange={(event) => change({ exclude: event.target.value })} />
          </>
        ) : null}
      </div>
      <div className="side-body search-results">
        {state.error ? <ListState kind="error" title="The search did not work" text={state.error} /> : null}
        {!state.error && result && !result.files.length ? <ListState kind="empty" title="Nothing found" text="No file in the open folders has this text." /> : null}
        {!state.error && !result && !state.busy ? <div className="side-hint muted">Type to search every file in the open folders. Files that git ignores are left out.</div> : null}
        {result?.files.map((file) => {
          const key = `${file.root}|${file.path}`;
          const full = joinPath(file.root, file.path);
          const rootName = several ? roots.find((root) => root.path === file.root)?.name : undefined;
          const folder = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "";
          return (
            <div key={key} className="found-file">
              <button className="found-head quiet" aria-expanded={!state.closed[key]} onClick={() => search.set({ closed: { ...state.closed, [key]: !state.closed[key] } })}>
                <Icon name={state.closed[key] ? "chevronRight" : "chevronDown"} /><FileIcon path={file.path} />
                <span className="name">{fileName(file.path)}</span><span className="muted truncate grow">{[rootName, folder].filter(Boolean).join("/")}</span><span className="count num">{file.matches.length}</span>
              </button>
              {state.closed[key] ? null : file.matches.map((match, index) => {
                const [from, to] = match.ranges[0] ?? [0, 0];
                const start = Math.max(0, from - match.offset);
                const end = Math.max(start, Math.min(match.text.length, to - match.offset));
                // Long lines are shown from a little before the match, so the match is in view.
                const lead = Math.max(0, start - 28);
                return (
                  <button key={index} className={`found-line quiet ${state.current === `${key}|${index}` ? "current" : ""}`} title={`Line ${match.line}`} aria-current={state.current === `${key}|${index}` ? "true" : undefined}
                    onClick={() => { search.set({ current: `${key}|${index}` }); void openFile(full, { line: match.line, column: from + 1, length: to - from, preview: true }); }}>
                    <span className="line-no num">{match.line}</span>
                    <span className="text">{lead ? "…" : ""}{match.text.slice(lead, start)}<mark>{match.text.slice(start, end)}</mark>{match.text.slice(end, end + 160)}</span>
                  </button>
                );
              })}
            </div>
          );
        })}
        {result?.truncated ? <div className="side-hint muted">There are more matches than are shown. Narrow the search to see the rest.</div> : null}
      </div>
    </>
  );
}
