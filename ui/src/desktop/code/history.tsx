// Git's past as tabs: the commits that touched a file with what each changed in it, what one
// commit changed in every file, and a file as it was at a commit. All of it is read from the
// daemon (/ide/git/file-log, /ide/git/show, /ide/git/file-at) and none of it can be edited.
//
// Subjects, messages, author names and file names come from the repository: they are put on the
// page as text and nowhere else.
import { EditorState } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { useEffect, useRef, useState } from "react";
import { IconButton, ListState } from "../../components/basics";
import { Icon } from "../../components/icons";
import { arrowList, pressKey } from "../../lib/keys";
import { isDark } from "../../lib/themed";
import { fileName, ide, joinPath, relativeTo, type CommitDetail, type CommitFile, type FileCommit } from "./api";
import { when } from "./blame";
import { FileIcon } from "./FileIcon";
import { highlighting } from "./highlight";
import { languageForPath } from "./languages";
import { SideBySide } from "./SideBySide";
import { rootFor, useCode, type Tab } from "./state";
import { loadLanguage } from "./treesitter";
import { openFile, openHistory, openVersion } from "./workbench";

/** How many commits of a file are read at a time. */
const PAGE = 50;

const short = (hash: string): string => hash.slice(0, 7);
const day = (at: number): string => new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
const problem = (err: unknown): string => String((err as Error)?.message ?? err);

/**
 * What a commit changed in one file, side by side: the file at the commit before it on the left,
 * at the commit on the right. A side the commit does not have (the file was added, or deleted) is empty.
 */
function Change({ repo, path, from, rev, parent }: { repo: string; path: string; from?: string; rev: string; parent: string | null }) {
  const [state, setState] = useState<{ before: string | null; after: string | null } | { error: string } | null>(null);
  useEffect(() => {
    let gone = false;
    setState(null);
    Promise.all([ide.gitFileAt(joinPath(repo, path), rev), parent ? ide.gitFileAt(joinPath(repo, from ?? path), parent) : null]).then(
      ([after, before]) => { if (!gone) setState({ before: before?.text ?? null, after: after.text }); },
      (err) => { if (!gone) setState({ error: problem(err) }); },
    );
    return () => { gone = true; };
  }, [repo, path, from, rev, parent]);

  const read = state && !("error" in state) ? state : null;
  const sides = !read ? "" : `${read.before === null ? "Not there before" : `Before (${parent ? short(parent) : ""})`}  →  ${read.after === null ? "Deleted" : `This commit (${short(rev)})`}`;
  return (
    <>
      <div className="diff-head">
        <span className="truncate">{sides}</span>
        <span className="truncate grow muted">{from && from !== path ? `${path} (was ${from})` : path}</span>
        {read && read.after !== null ? <button className="small" title={`Open ${fileName(path)} as it was at ${short(rev)}, read-only`} onClick={() => openVersion(joinPath(repo, path), rev)}><Icon name="open" />Open the file as it was</button> : null}
      </div>
      {state && "error" in state ? <ListState kind="error" title="This change could not be shown" text={state.error} /> : null}
      {!state ? <div className="code-loading"><span className="spinner" /></div> : null}
      {read && read.before === read.after ? <div className="code-notice" role="status"><Icon name="check" /><span>The two sides are the same.</span></div> : null}
      {read ? <SideBySide before={read.before ?? ""} after={read.after ?? ""} path={path} /> : null}
    </>
  );
}

/** The commits that touched a file, newest first; choosing one shows what it changed in the file. */
export function FileHistoryView({ tab }: { tab: Tab }) {
  const [list, setList] = useState<{ repo: string; commits: FileCommit[]; more: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [again, setAgain] = useState(0);
  const rows = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let gone = false;
    setList(null);
    setError(null);
    void (async () => {
      try {
        let commits: FileCommit[] = [];
        let repo = "";
        let more = true;
        // A commit asked for by name (a click on a line's blame) may be further back than the first page.
        for (let round = 0; more && round < (tab.rev ? 6 : 1); round++) {
          const page = await ide.gitFileLog(tab.path, commits.length, PAGE);
          if (gone) return;
          commits = [...commits, ...page.commits];
          repo = page.repo;
          more = page.more;
          if (!tab.rev || commits.some((commit) => commit.hash === tab.rev)) break;
        }
        setList({ repo, commits, more });
        setChosen((commits.find((commit) => commit.hash === tab.rev) ?? commits[0])?.hash ?? null);
      } catch (err) {
        if (!gone) setError(problem(err));
      }
    })();
    return () => { gone = true; };
  }, [tab.path, tab.rev, again]);

  useEffect(() => (rows.current ? arrowList(rows.current, ".git-log-row") : undefined), [list !== null]);
  // The commit asked for may be far down the list.
  useEffect(() => { if (list && tab.rev) rows.current?.querySelector(".git-log-row.on")?.scrollIntoView({ block: "nearest" }); }, [list !== null, tab.rev]);

  const showMore = async () => {
    if (!list || busy) return;
    setBusy(true);
    try {
      const page = await ide.gitFileLog(tab.path, list.commits.length, PAGE);
      setList({ repo: page.repo, commits: [...list.commits, ...page.commits], more: page.more });
    } catch (err) {
      setError(problem(err));
    }
    setBusy(false);
  };

  const root = rootFor(tab.path);
  const rel = root ? (relativeTo(root.path, tab.path) ?? tab.path) : tab.path;
  const commit = list?.commits.find((candidate) => candidate.hash === chosen);
  return (
    <div className="git-view">
      <div className="diff-head">
        <span className="truncate grow">{`History of ${rel}`}</span>
        {list ? <span className="muted num">{`${list.commits.length}${list.more ? "+" : ""} ${list.commits.length === 1 && !list.more ? "commit" : "commits"}`}</span> : null}
        <IconButton icon="refresh" label="Read the history again" className="quiet small" onClick={() => setAgain((count) => count + 1)} />
        <button className="small" onClick={() => void openFile(tab.path)}><Icon name="open" />Open file</button>
      </div>
      {error ? <ListState kind="error" title="The history could not be read" text={error} /> : null}
      {!list && !error ? <div className="code-loading"><span className="spinner" /></div> : null}
      {list && !list.commits.length && !error ? <ListState kind="empty" title="No commits yet" text="Git has no commit that touched this file." /> : null}
      {list?.commits.length ? (
        <div className="git-log" ref={rows} role="list" aria-label="Commits that touched this file">
          {list.commits.map((entry) => (
            <div key={entry.hash} role="listitem">
              <div className={`git-log-row ${entry.hash === chosen ? "on" : ""}`} role="button" tabIndex={0} aria-pressed={entry.hash === chosen}
                title={`${entry.subject}\n${entry.author}, ${day(entry.at)}\n${entry.hash}${entry.from ? `\nRenamed from ${entry.from}` : ""}`}
                onClick={() => setChosen(entry.hash)} onKeyDown={pressKey(() => setChosen(entry.hash))}>
                <span className="hash">{short(entry.hash)}</span>
                <span className="truncate grow">{entry.subject}</span>
                <span className="muted truncate author">{entry.author}</span>
                <span className="muted num when">{when(entry.at)}</span>
                {entry.status === "D" ? <span className="row-actions" /> : (
                  <span className="row-actions"><IconButton icon="open" label="Open the file as it was" className="quiet small" onClick={(event) => { event.stopPropagation(); openVersion(joinPath(list.repo, entry.path), entry.hash); }} /></span>
                )}
              </div>
            </div>
          ))}
          {list.more ? <button className="small quiet git-more" disabled={busy} onClick={() => void showMore()}>{busy ? <span className="spinner" /> : null}Show more</button> : null}
        </div>
      ) : null}
      {list && commit ? <Change key={commit.hash} repo={list.repo} path={commit.path} from={commit.from} rev={commit.hash} parent={commit.parent} /> : null}
    </div>
  );
}

const STATUS_CLASS: Record<string, string> = { A: "added", D: "deleted", U: "conflict" };
const STATUS_WORD: Record<string, string> = { A: "Added", M: "Changed", D: "Deleted", R: "Renamed", C: "Copied", T: "Type changed" };

/** One commit: its message, who made it and when, the files it changed with their counts, and the chosen file's change. */
export function CommitView({ tab }: { tab: Tab }) {
  const rev = tab.rev ?? "";
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const rows = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let gone = false;
    setDetail(null);
    setError(null);
    ide.gitShow(tab.path, rev).then(
      (read) => { if (!gone) { setDetail(read); setChosen(read.files[0]?.path ?? null); } },
      (err) => { if (!gone) setError(problem(err)); },
    );
    return () => { gone = true; };
  }, [tab.path, rev]);
  useEffect(() => (rows.current ? arrowList(rows.current, ".git-row") : undefined), [detail !== null]);

  if (error) return <ListState kind="error" title="This commit could not be read" text={error} />;
  if (!detail) return <div className="code-loading"><span className="spinner" /></div>;
  const file: CommitFile | undefined = detail.files.find((candidate) => candidate.path === chosen);
  const rest = detail.message.slice(detail.subject.length).trim();
  const total = detail.files.length + detail.left;
  return (
    <div className="git-view">
      <div className="git-commit-head selectable">
        <strong>{detail.subject}</strong>
        <span className="muted">{`${detail.author} · ${day(detail.at)} (${when(detail.at)}) · ${short(detail.hash)}${detail.parents > 1 ? " · a merge, compared with the branch it was merged into" : ""}`}</span>
        {rest ? <pre>{rest}</pre> : null}
      </div>
      <div className="git-log" ref={rows} role="list" aria-label="Files this commit changed">
        <div className="git-group"><span className="grow">{`${total} ${total === 1 ? "file" : "files"} changed`}</span></div>
        {detail.files.map((entry) => {
          const folder = entry.path.includes("/") ? entry.path.slice(0, entry.path.lastIndexOf("/")) : "";
          return (
            <div key={entry.path} role="listitem">
              <div className={`git-row git-${STATUS_CLASS[entry.status] ?? "modified"} ${entry.path === chosen ? "on" : ""}`} role="button" tabIndex={0} aria-pressed={entry.path === chosen}
                title={`${entry.path} — ${STATUS_WORD[entry.status] ?? entry.status}${entry.from ? ` (was ${entry.from})` : ""}`}
                onClick={() => setChosen(entry.path)} onKeyDown={pressKey(() => setChosen(entry.path))}>
                <FileIcon path={entry.path} />
                <span className={`name ${entry.status === "D" ? "struck" : ""}`}>{fileName(entry.path)}</span>
                <span className="muted truncate grow">{folder}</span>
                <span className="git-counts num">
                  {entry.added === null ? <span className="muted">not text</span> : null}
                  {entry.added ? <span className="add">{`+${entry.added}`}</span> : null}
                  {entry.removed ? <span className="del">{`−${entry.removed}`}</span> : null}
                </span>
                <span className="git-letter">{entry.status}</span>
              </div>
            </div>
          );
        })}
        {detail.left ? <div className="side-hint muted">{`${detail.left} more ${detail.left === 1 ? "file is" : "files are"} not listed: this commit changed ${total}.`}</div> : null}
        {!total ? <div className="side-hint muted">This commit changed no files.</div> : null}
      </div>
      {file ? <Change key={file.path} repo={detail.repo} path={file.path} from={file.from} rev={detail.hash} parent={detail.parent} /> : null}
    </div>
  );
}

/** A file as it was at a commit, in an editor that cannot be typed in. */
export function VersionView({ tab }: { tab: Tab }) {
  const rev = tab.rev ?? "";
  const host = useRef<HTMLDivElement>(null);
  const wrap = useCode((s) => s.settings.wrap);
  const [state, setState] = useState<{ text: string | null } | { error: string } | null>(null);

  useEffect(() => {
    let gone = false;
    setState(null);
    ide.gitFileAt(tab.path, rev).then((read) => { if (!gone) setState({ text: read.text }); }, (err) => { if (!gone) setState({ error: problem(err) }); });
    return () => { gone = true; };
  }, [tab.path, rev]);

  const text = state && "text" in state ? state.text : null;
  useEffect(() => {
    if (text === null) return;
    let gone = false;
    let view: EditorView | null = null;
    void (async () => {
      const language = languageForPath(tab.path, text.slice(0, 200).split("\n")[0] ?? "");
      const loaded = language ? await loadLanguage(language).catch(() => null) : null;
      if (gone || !host.current) return;
      view = new EditorView({
        doc: text, parent: host.current,
        extensions: [lineNumbers(), EditorState.readOnly.of(true), EditorView.editable.of(false), EditorView.darkTheme.of(isDark()), wrap ? EditorView.lineWrapping : [], loaded ? highlighting(loaded) : [], EditorView.contentAttributes.of({ "aria-label": `${tab.path} at ${short(rev)}` })],
      });
    })();
    return () => { gone = true; view?.destroy(); };
  }, [text, tab.path, rev, wrap]);

  if (state && "error" in state) return <ListState kind="error" title="This version could not be read" text={state.error} />;
  if (!state) return <div className="code-loading"><span className="spinner" /></div>;
  if (text === null) return <ListState kind="empty" title="The file was not there" text={`The commit ${short(rev)} has no file under this name.`} />;
  return (
    <>
      <div className="code-notice" role="status">
        <Icon name="clock" /><span className="grow">{`Read-only. ${fileName(tab.path)} as it was at ${short(rev)}.`}</span>
        <button className="small" onClick={() => openHistory(tab.path, rev)}>History</button>
        <button className="small" onClick={() => void openFile(tab.path)}>Open the file as it is now</button>
      </div>
      <div className="code-editor" ref={host} />
    </>
  );
}
