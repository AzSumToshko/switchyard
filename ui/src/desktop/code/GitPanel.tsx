// Git for the open folders: what changed, staging, committing, branches, and fetch, pull and
// push. Every action is a call to the daemon, which runs git itself.
import { useEffect, useState } from "react";
import { IconButton, ListState } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction, openMenu, toast } from "../../components/overlay";
import { createStore, useStore } from "../../lib/store";
import { formatAgo } from "../../lib/format";
import { fileName, ide, joinPath, type GitFile, type GitStatus } from "./api";
import { ui } from "./commands";
import { FileIcon } from "./FileIcon";
import { code, useCode } from "./state";
import { currentRoot, openDiff, openFile, refreshGit } from "./workbench";

// The message being written and the repository being looked at survive a change of panel.
const panel = createStore<{ root: string | null; messages: Record<string, string>; busy: string | null; log: boolean; /** The repository an agent is writing the commit message for. */ writing: string | null }>({ root: null, messages: {}, busy: null, log: false, writing: null });

const LETTER: Record<string, string> = { M: "M", A: "A", D: "D", R: "R", "?": "U", U: "!", C: "C", T: "T" };
const WORD: Record<string, string> = { M: "Modified", A: "Added", D: "Deleted", R: "Renamed", "?": "New, not in git yet", U: "Conflict", C: "Copied", T: "Type changed" };

function apply(root: string, status: GitStatus | undefined | null): void {
  if (status) code.set((state) => ({ git: { ...state.git, [root]: status } }));
  else void refreshGit(root);
}

async function act(root: string, name: string, run: () => Promise<GitStatus>, done?: string): Promise<boolean> {
  panel.set({ busy: name });
  const status = await attempt(run, done);
  panel.set({ busy: null });
  if (status) apply(root, status);
  return Boolean(status);
}

// Which asking for a commit message is the current one: an answer to an earlier one, stopped or asked again, is dropped.
let asked = 0;

/**
 * Has an agent write the commit message for what is staged (for every change, when nothing is)
 * and puts it in the box. Nothing is committed. Pressed again while it writes, it stops.
 */
async function writeMessage(root: string): Promise<void> {
  const mine = ++asked;
  const before = panel.get().writing;
  // One at a time: the one being written (for this repository or another) is stopped, not left running unseen.
  if (before) void ide.gitMessageStop(before).catch(() => {});
  if (before === root) { panel.set({ writing: null }); return; }
  panel.set({ writing: root });
  try {
    const written = await ide.gitMessage(root);
    if (mine !== asked) return;
    if (typeof written?.message !== "string" || !written.message.trim()) throw new Error("The agent answered with nothing.");
    panel.set({ messages: { ...panel.get().messages, [root]: written.message } });
    if (written.cut) toast("The change is long: the message was written from its first part. Read it before you commit.");
  } catch (err) {
    if (mine === asked) toast(String((err as Error)?.message ?? err), "error");
  } finally {
    if (mine === asked) panel.set({ writing: null });
  }
}

function FileRow({ root, status, file, staged }: { root: string; status: GitStatus; file: GitFile; staged: boolean }) {
  const code_ = staged ? file.index : file.index === "?" ? "?" : file.worktree;
  const full = joinPath(status.repo, file.path);
  const folder = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "";
  const deleted = code_ === "D";
  return (
    <div className={`git-row git-${code_ === "?" ? "untracked" : code_ === "A" ? "added" : code_ === "D" ? "deleted" : code_ === "U" ? "conflict" : "modified"}`} role="button" tabIndex={0} title={`${file.path} — ${WORD[code_] ?? code_}${file.from ? ` (was ${file.from})` : ""}`}
      onClick={() => (deleted || code_ !== "?" ? openDiff(full, staged) : void openFile(full, { preview: true }))}
      onKeyDown={(event) => { if (event.key === "Enter") { if (deleted || code_ !== "?") openDiff(full, staged); else void openFile(full, { preview: true }); } }}
      onContextMenu={(event) => { event.preventDefault(); openMenu(event.currentTarget, [
        { label: "Show changes", icon: "branch", run: () => openDiff(full, staged) },
        deleted ? null : { label: "Open file", icon: "open", run: () => void openFile(full) },
        "-",
        staged ? { label: "Unstage", run: () => void act(root, "unstage", () => ide.gitUnstage(root, [file.path])) } : { label: "Stage", run: () => void act(root, "stage", () => ide.gitStage(root, [file.path])) },
        staged ? null : { label: code_ === "?" ? "Delete this new file" : "Discard changes", danger: true, icon: "trash", run: () => discard(root, [file]) },
      ]); }}>
      <FileIcon path={file.path} />
      <span className={`name ${deleted ? "struck" : ""}`}>{fileName(file.path)}</span>
      <span className="muted truncate grow">{folder}</span>
      <span className="row-actions">
        {staged ? <IconButton icon="minus" label="Unstage" className="quiet small" onClick={(event) => { event.stopPropagation(); void act(root, "unstage", () => ide.gitUnstage(root, [file.path])); }} />
          : <>
            <IconButton icon="refresh" label={code_ === "?" ? "Delete this new file" : "Discard changes"} className="quiet small" onClick={(event) => { event.stopPropagation(); discard(root, [file]); }} />
            <IconButton icon="plus" label="Stage" className="quiet small" onClick={(event) => { event.stopPropagation(); void act(root, "stage", () => ide.gitStage(root, [file.path])); }} />
          </>}
      </span>
      <span className="git-letter">{LETTER[code_] ?? code_}</span>
    </div>
  );
}

function discard(root: string, files: GitFile[]): void {
  const fresh = files.filter((file) => file.index === "?").length;
  const text = files.length === 1
    ? (fresh ? `${fileName(files[0]!.path)} is not in git: it will be deleted from the disk.` : `What you changed in ${fileName(files[0]!.path)} since the last commit will be lost.`)
    : `The changes in ${files.length} files will be lost${fresh ? `, and ${fresh} new ${fresh === 1 ? "file" : "files"} will be deleted from the disk` : ""}.`;
  confirmAction(files.length === 1 ? "Discard changes?" : "Discard all changes?", `${text} This cannot be undone.`, "Discard", () => act(root, "discard", () => ide.gitDiscard(root, files.map((file) => file.path))));
}

function History({ root }: { root: string }) {
  const [log, setLog] = useState<{ hash: string; author: string; at: number; subject: string }[] | null>(null);
  const status = useCode((s) => s.git[root]);
  useEffect(() => { let gone = false; ide.gitLog(root, 30).then((entries) => { if (!gone) setLog(entries); }, () => { if (!gone) setLog([]); }); return () => { gone = true; }; }, [root, status]);
  if (!log) return <div className="side-hint muted">Reading…</div>;
  if (!log.length) return <div className="side-hint muted">No commits yet.</div>;
  return <>{log.map((entry) => <div key={entry.hash} className="git-commit" title={`${entry.hash.slice(0, 10)} — ${entry.author}`}><span className="truncate grow">{entry.subject}</span><span className="muted num">{formatAgo(entry.at)}</span></div>)}</>;
}

export function GitPanel() {
  const roots = useCode((s) => s.roots);
  const git = useCode((s) => s.git);
  const state = useStore(panel, (s) => s);
  const repos = roots.filter((root) => root.git);
  const root = repos.find((candidate) => candidate.path === state.root)?.path ?? repos.find((candidate) => candidate.path === currentRoot())?.path ?? repos[0]?.path;
  const status = root ? git[root] : null;

  useEffect(() => { if (root) void refreshGit(root); }, [root]);

  if (!roots.length) return <div className="side-body"><ListState kind="empty" title="No folder is open" /></div>;
  if (!root) return <div className="side-body"><ListState kind="empty" title="Not a git repository" text="None of the open folders is in a repository." /></div>;
  if (!status) return <div className="side-body"><ListState kind="loading" /></div>;

  const staged = status.files.filter((file) => file.index !== "." && file.index !== "?");
  const changes = status.files.filter((file) => file.index === "?" || file.worktree !== ".");
  const message = state.messages[root] ?? "";
  const busy = state.busy !== null;
  const writing = state.writing === root;
  const commit = async () => {
    if (!message.trim()) { toast("Write what the commit is about first."); return; }
    // With nothing staged, everything that changed goes into the commit, as in Zed.
    if (!staged.length) {
      if (!changes.length) { toast("There is nothing to commit."); return; }
      if (!(await act(root, "stage", () => ide.gitStage(root, changes.map((file) => file.path))))) return;
    }
    if (await act(root, "commit", () => ide.gitCommit(root, message), "Committed")) panel.set({ messages: { ...panel.get().messages, [root]: "" } });
  };
  const sync = (action: "fetch" | "pull" | "push") => () => void act(root, action, () => ide.gitSync(root, action), action === "fetch" ? "Fetched" : action === "pull" ? "Pulled" : "Pushed");

  return (
    <>
      <div className="git-head">
        {repos.length > 1 ? (
          <select aria-label="Repository" value={root} onChange={(event) => panel.set({ root: event.target.value })}>
            {repos.map((repo) => <option key={repo.path} value={repo.path}>{repo.name}</option>)}
          </select>
        ) : null}
        <div className="git-branch">
          <button className="small quiet branch truncate" title="Switch branch" onClick={() => ui.openPicker("branches")}><Icon name="branch" /><span className="truncate">{status.detached ? `${status.branch} (detached)` : status.branch}</span></button>
          <span className="grow" />
          {status.upstream ? <span className="muted num" title={`${status.ahead} to push, ${status.behind} to pull (${status.upstream})`}>{`↑${status.ahead} ↓${status.behind}`}</span> : <span className="muted" title="This branch is not on a remote yet">local</span>}
          <IconButton icon="refresh" label="Fetch" className="quiet small" disabled={busy} onClick={sync("fetch")} />
          <IconButton icon="download" label="Pull" className="quiet small" disabled={busy} onClick={sync("pull")} />
          <IconButton icon="arrowUp" label="Push" className="quiet small" disabled={busy} onClick={sync("push")} />
        </div>
        <div className="git-message-row">
          <textarea className="git-message" value={message} placeholder="What this commit does" aria-label="Commit message" rows={3} spellCheck
            onChange={(event) => panel.set({ messages: { ...state.messages, [root]: event.target.value } })}
            onKeyDown={(event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void commit(); } }} />
          <button className="small quiet icon-button" disabled={!writing && (busy || (!staged.length && !changes.length))} onClick={() => void writeMessage(root)}
            aria-label={writing ? "Stop writing the message" : "Write the message"}
            title={writing ? "An agent is writing the message. Click to stop it." : `Write the message: an agent reads ${staged.length ? "what is staged" : "the changes"} and puts a commit message in the box. Nothing is committed.`}>
            {writing ? <span className="spinner" /> : <Icon name="spark" />}
          </button>
        </div>
        <button className="primary" disabled={busy || (!staged.length && !changes.length)} title="Ctrl+Enter" onClick={() => void commit()}>
          {state.busy === "commit" ? <span className="spinner" /> : <Icon name="commit" />}{staged.length ? `Commit ${staged.length} staged` : changes.length ? "Commit all" : "Nothing to commit"}
        </button>
      </div>
      <div className="side-body git-lists">
        {staged.length ? (
          <>
            <div className="git-group"><span className="grow">{`Staged (${staged.length})`}</span><button className="small quiet" disabled={busy} onClick={() => void act(root, "unstage", () => ide.gitUnstage(root, staged.map((file) => file.path)))}>Unstage all</button></div>
            {staged.map((file) => <FileRow key={`s:${file.path}`} root={root} status={status} file={file} staged />)}
          </>
        ) : null}
        <div className="git-group">
          <span className="grow">{`Changes (${changes.length})`}</span>
          {changes.length ? <><button className="small quiet" disabled={busy} onClick={() => discard(root, changes)}>Discard all</button><button className="small quiet" disabled={busy} onClick={() => void act(root, "stage", () => ide.gitStage(root, changes.map((file) => file.path)))}>Stage all</button></> : null}
        </div>
        {changes.length ? changes.map((file) => <FileRow key={`w:${file.path}`} root={root} status={status} file={file} staged={false} />) : <div className="side-hint muted">The working files are the same as the last commit.</div>}
        <button className="git-group quiet" aria-expanded={state.log} onClick={() => panel.set({ log: !state.log })}><Icon name={state.log ? "chevronDown" : "chevronRight"} /><span className="grow">Recent commits</span></button>
        {state.log ? <History root={root} /> : null}
      </div>
    </>
  );
}
