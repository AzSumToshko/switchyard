// Git for the open folders: what changed, staging, committing, branches, fetch, pull and push,
// files in a merge conflict, the recent commits (each opens in a tab) and the stashes. Every
// action is a call to the daemon, which runs git itself, and only in a folder that is trusted:
// for another one the panel says that source control is off, with the button that trusts it.
import { useEffect, useState } from "react";
import { IconButton, ListState } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction, openDialog, openMenu, toast } from "../../components/overlay";
import { createStore, useStore } from "../../lib/store";
import { formatAgo } from "../../lib/format";
import { pressKey } from "../../lib/keys";
import { fileName, ide, joinPath, pathKey, relativeTo, type GitFile, type GitStatus, type Stash } from "./api";
import { when } from "./blame";
import { ui } from "./commands";
import { FileIcon } from "./FileIcon";
import { GitOff } from "./GitOff";
import { code, rootFor, useCode } from "./state";
import { currentRoot, openCommit, openDiff, openFile, refreshGit } from "./workbench";

// The message being written and the repository being looked at survive a change of panel.
const panel = createStore<{ root: string | null; messages: Record<string, string>; busy: string | null; log: boolean; stashOpen: boolean; stashes: Record<string, Stash[]>; /** The repository an agent is writing the commit message for. */ writing: string | null }>({ root: null, messages: {}, busy: null, log: false, stashOpen: false, stashes: {}, writing: null });

const LETTER: Record<string, string> = { M: "M", A: "A", D: "D", R: "R", "?": "U", U: "!", C: "C", T: "T" };
const WORD: Record<string, string> = { M: "Modified", A: "Added", D: "Deleted", R: "Renamed", "?": "New, not in git yet", U: "Conflict", C: "Copied", T: "Type changed" };
/** Git's two letters for a file in a merge conflict: the first is this side, the second the one coming in. */
const CONFLICT: Record<string, string> = { UU: "Both sides changed it", AA: "Both sides added it", DD: "Both sides deleted it", DU: "Deleted here, changed on the other side", UD: "Changed here, deleted on the other side", AU: "Added here", UA: "Added on the other side" };
const inConflict = (file: GitFile): boolean => file.conflict !== undefined || file.index === "U" || file.worktree === "U";

function apply(root: string, status: GitStatus | undefined | null): void {
  if (status) code.set((state) => ({ git: { ...state.git, [root]: status } }));
  else void refreshGit(root);
}

async function act(root: string, name: string, run: () => Promise<GitStatus>, done?: string): Promise<boolean> {
  panel.set({ busy: name });
  const status = await attempt(run, done);
  panel.set({ busy: null });
  // Not done: what git says now is read again (the folder may have lost its trust meanwhile).
  apply(root, status);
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
        staged ? null : { label: code_ === "?" ? "Delete this new file" : "Discard changes", danger: true, icon: code_ === "?" ? "trash" : "undo", run: () => discard(root, [file]) },
      ]); }}>
      <FileIcon path={file.path} />
      <span className={`name ${deleted ? "struck" : ""}`}>{fileName(file.path)}</span>
      <span className="muted truncate grow">{folder}</span>
      <span className="row-actions">
        {staged ? <IconButton icon="minus" label="Unstage" className="quiet small" onClick={(event) => { event.stopPropagation(); void act(root, "unstage", () => ide.gitUnstage(root, [file.path])); }} />
          : <>
            <IconButton icon={code_ === "?" ? "trash" : "undo"} label={code_ === "?" ? "Delete this new file" : "Discard changes"} className="quiet small danger" onClick={(event) => { event.stopPropagation(); discard(root, [file]); }} />
            <IconButton icon="plus" label="Stage" className="quiet small" onClick={(event) => { event.stopPropagation(); void act(root, "stage", () => ide.gitStage(root, [file.path])); }} />
          </>}
      </span>
      <span className="git-letter">{LETTER[code_] ?? code_}</span>
    </div>
  );
}

/** A file in a merge conflict. It opens as a file, where each conflict has its buttons; staging it tells git it is settled. */
function ConflictRow({ root, status, file }: { root: string; status: GitStatus; file: GitFile }) {
  const full = joinPath(status.repo, file.path);
  const folder = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "";
  const open = () => void openFile(full);
  const resolve = () => void act(root, "stage", () => ide.gitStage(root, [file.path]), "Marked as resolved");
  return (
    <div className="git-row git-conflict" role="button" tabIndex={0} title={`${file.path} — ${CONFLICT[file.conflict ?? ""] ?? "Conflict"}`} onClick={open} onKeyDown={pressKey(open)}
      onContextMenu={(event) => { event.preventDefault(); openMenu(event.currentTarget, [
        { label: "Open file", icon: "open", run: open },
        { label: "Mark as resolved (stage)", icon: "check", run: resolve },
      ]); }}>
      <FileIcon path={file.path} />
      <span className="name">{fileName(file.path)}</span>
      <span className="muted truncate grow">{folder}</span>
      <span className="row-actions"><IconButton icon="check" label="Mark as resolved (stage)" className="quiet small" onClick={(event) => { event.stopPropagation(); resolve(); }} /></span>
      <span className="git-letter">!</span>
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
  return <>{log.map((entry) => <button key={entry.hash} className="git-commit quiet" title={`${entry.hash.slice(0, 10)} — ${entry.author}\nShow what this commit changed`} onClick={() => openCommit(root, entry.hash, entry.subject)}><span className="truncate grow">{entry.subject}</span><span className="muted num">{formatAgo(entry.at)}</span></button>)}</>;
}

// ---- stashes ----

async function readStashes(root: string): Promise<void> {
  try {
    const { stashes } = await ide.gitStash(root, "list");
    panel.set((state) => ({ stashes: { ...state.stashes, [root]: stashes } }));
  } catch {
    // The next reading says so again if it still fails; an old list is better than none.
  }
}

/** One thing done with the stashes: git's new state and the new list come back with it. */
async function stashAct(root: string, action: "push" | "apply" | "pop" | "drop", options: { stash?: Stash; message?: string } = {}): Promise<void> {
  panel.set({ busy: `stash-${action}` });
  const answer = await attempt(() => ide.gitStash(root, action, { ...(options.stash ? { index: options.stash.index, hash: options.stash.hash } : {}), ...(options.message ? { message: options.message } : {}) }));
  panel.set({ busy: null });
  if (!answer) {
    // What went wrong may have changed things all the same (the list moved, a file was half put back).
    void refreshGit(root);
    void readStashes(root);
    return;
  }
  panel.set((state) => ({ stashes: { ...state.stashes, [root]: answer.stashes }, ...(action === "push" ? { stashOpen: true } : {}) }));
  apply(root, answer.status);
  toast(answer.conflicts ? "Brought back with conflicts. Put the files under Conflicts right, then stage them. The stash is still on the list."
    : action === "push" ? "Stashed" : action === "drop" ? "Stash dropped" : action === "pop" ? "Brought back, and taken off the list" : "Brought back");
}

/** Asks for a note to find the stash by, then puts every change away, new files included. */
function askStash(root: string): void {
  const unsaved = Object.entries(code.get().marks).filter(([key, mark]) => mark.dirty && rootFor(key)?.path === root).length;
  openDialog((close) => (
    <form onSubmit={(event) => { event.preventDefault(); const note = new FormData(event.currentTarget).get("note"); close(); void stashAct(root, "push", { message: typeof note === "string" ? note.trim() : "" }); }}>
      <div className="dialog-body">
        <h1 id="dialog-title">Stash the changes</h1>
        <p className="muted">Everything that changed, new files included, is put away, and the files go back to the last commit. Bring it back from Stashes in this panel.</p>
        {unsaved ? <p className="muted">{`${unsaved === 1 ? "One open file has" : `${unsaved} open files have`} changes that are not saved. What is not saved is not stashed.`}</p> : null}
        <label className="field"><span>A note to find it by (optional)</span><input name="note" autoFocus maxLength={200} /></label>
      </div>
      <div className="dialog-foot"><span className="grow" /><button type="button" onClick={close}>Cancel</button><button className="primary" type="submit">Stash</button></div>
    </form>
  ), "confirm");
}

function Stashes({ root, busy }: { root: string; busy: boolean }) {
  const stashes = useStore(panel, (s) => s.stashes[root]);
  const status = useCode((s) => s.git[root]);
  useEffect(() => { void readStashes(root); }, [root, status]);
  if (!stashes) return <div className="side-hint muted">Reading…</div>;
  if (!stashes.length) return <div className="side-hint muted">Nothing is stashed.</div>;
  const drop = (stash: Stash) => confirmAction("Drop this stash?", `"${stash.subject}" will be thrown away. This cannot be undone.`, "Drop", () => stashAct(root, "drop", { stash }));
  return <>{stashes.map((stash) => (
    <div key={stash.hash} className="git-stash" role="group" tabIndex={0} aria-label={stash.subject} title={`${stash.subject}\nstash ${stash.index}, ${new Date(stash.at).toLocaleString()}`}
      onContextMenu={(event) => { event.preventDefault(); openMenu(event.currentTarget, [
        { label: "Apply (bring back, keep the stash)", run: () => void stashAct(root, "apply", { stash }) },
        { label: "Pop (bring back, drop the stash)", run: () => void stashAct(root, "pop", { stash }) },
        "-",
        { label: "Drop", danger: true, icon: "trash", run: () => drop(stash) },
      ]); }}>
      <span className="truncate grow">{stash.subject}</span>
      <span className="muted num">{when(stash.at)}</span>
      <span className="stash-actions">
        <button className="small quiet" disabled={busy} title="Bring these changes back and keep the stash" onClick={() => void stashAct(root, "apply", { stash })}>Apply</button>
        <button className="small quiet" disabled={busy} title="Bring these changes back and take the stash off the list" onClick={() => void stashAct(root, "pop", { stash })}>Pop</button>
        <button className="small quiet" disabled={busy} title="Throw this stash away" onClick={() => drop(stash)}>Drop</button>
      </span>
    </div>
  ))}</>;
}

export function GitPanel() {
  const roots = useCode((s) => s.roots);
  const git = useCode((s) => s.git);
  const heads = useCode((s) => s.heads);
  const trust = useCode((s) => s.trust);
  const state = useStore(panel, (s) => s);
  const repos = roots.filter((root) => root.git);
  const root = repos.find((candidate) => candidate.path === state.root)?.path ?? repos.find((candidate) => candidate.path === currentRoot())?.path ?? repos[0]?.path;
  const status = root ? git[root] : null;

  useEffect(() => { if (root) void refreshGit(root); }, [root]);

  if (!roots.length) return <div className="side-body"><ListState kind="empty" title="No folder is open" /></div>;
  if (!root) return <div className="side-body"><ListState kind="empty" title="Not a git repository" text="None of the open folders is in a repository." /></div>;
  // Several repositories are open: which one is looked at. Each follows its own folder's trust.
  const chooser = repos.length > 1 ? (
    <select aria-label="Repository" value={root} onChange={(event) => panel.set({ root: event.target.value })}>
      {repos.map((repo) => <option key={repo.path} value={repo.path}>{repo.name}</option>)}
    </select>
  ) : null;
  if (trust[pathKey(root)]?.trusted === false) {
    const head = heads[root];
    return (
      <>
        {chooser || head?.branch ? (
          <div className="git-head">
            {chooser}
            {head?.branch ? <div className="git-off-branch" title="The branch this folder is on"><Icon name="branch" /><span className="truncate">{head.detached ? `${head.branch} (detached)` : head.branch}</span></div> : null}
          </div>
        ) : null}
        <div className="side-body"><GitOff root={root} /></div>
      </>
    );
  }
  if (!status) return <div className="side-body"><ListState kind="loading" /></div>;

  // A file in a conflict is neither staged nor an ordinary change: it has a group of its own until it is staged.
  const conflicts = status.files.filter(inConflict);
  const staged = status.files.filter((file) => !inConflict(file) && file.index !== "." && file.index !== "?");
  const changes = status.files.filter((file) => !inConflict(file) && (file.index === "?" || file.worktree !== "."));
  const message = state.messages[root] ?? "";
  const busy = state.busy !== null;
  const writing = state.writing === root;
  const commit = async () => {
    if (conflicts.length) { toast("Settle the conflicts first: put each file right, then stage it."); return; }
    if (!message.trim()) { toast("Write what the commit is about first."); return; }
    // With nothing staged, everything that changed goes into the commit, as in Zed: everything in
    // this folder, that is. When the folder is part of a larger repository, changes outside it are
    // not the person's to commit from here.
    if (!staged.length) {
      const mine = changes.filter((file) => relativeTo(root, joinPath(status.repo, file.path)) !== undefined);
      if (!mine.length) { toast(changes.length ? "Nothing changed in this folder. The changes are elsewhere in the repository." : "There is nothing to commit."); return; }
      if (!(await act(root, "stage", () => ide.gitStage(root, mine.map((file) => file.path))))) return;
    }
    if (await act(root, "commit", () => ide.gitCommit(root, message), "Committed")) panel.set({ messages: { ...panel.get().messages, [root]: "" } });
  };
  const sync = (action: "fetch" | "pull" | "push") => () => void act(root, action, () => ide.gitSync(root, action), action === "fetch" ? "Fetched" : action === "pull" ? "Pulled" : "Pushed");

  return (
    <>
      <div className="git-head">
        {chooser}
        <div className="git-branch">
          <button className="small quiet branch truncate" title="Switch branch" onClick={() => ui.openPicker("branches")}><Icon name="branch" /><span className="truncate">{status.detached ? `${status.branch} (detached)` : status.branch}</span></button>
          <span className="grow" />
          {status.upstream ? <span className="muted num" title={`${status.ahead} to push, ${status.behind} to pull (${status.upstream})`}>{`↑${status.ahead} ↓${status.behind}`}</span> : <span className="muted" title="This branch is not on a remote yet">local</span>}
          <IconButton icon="refresh" label="Fetch" className="quiet small" disabled={busy} onClick={sync("fetch")} />
          <IconButton icon="download" label="Pull" className="quiet small" disabled={busy} onClick={sync("pull")} />
          <IconButton icon="arrowUp" label="Push" className="quiet small" disabled={busy} onClick={sync("push")} />
          <IconButton icon="more" label="More" className="quiet small" aria-haspopup="menu" onClick={(event) => openMenu(event.currentTarget, [
            { label: "Stash the changes", icon: "box", disabled: busy || !status.files.length, hint: status.files.length ? "Put every change away, new files included" : "There is nothing to stash", run: () => askStash(root) },
            { label: state.stashOpen ? "Hide the stashes" : "Show the stashes", icon: "list", run: () => panel.set({ stashOpen: !state.stashOpen }) },
          ])} />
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
        {/* The button stands out only once there is a message to commit with: until then it is one control among the others. */}
        <button className={`git-commit-action ${message.trim() && !conflicts.length ? "ready" : ""}`} disabled={busy || (!staged.length && !changes.length)} title="Ctrl+Enter" onClick={() => void commit()}>
          {state.busy === "commit" ? <span className="spinner" /> : <Icon name="commit" />}{staged.length ? `Commit ${staged.length} staged` : changes.length ? "Commit all" : "Nothing to commit"}
        </button>
      </div>
      <div className="side-body git-lists">
        {conflicts.length ? (
          <>
            <div className="git-group" title="Files both sides changed. Open each one, choose what stays, then stage it."><span className="grow">{`Conflicts (${conflicts.length})`}</span></div>
            {conflicts.map((file) => <ConflictRow key={`c:${file.path}`} root={root} status={status} file={file} />)}
            <div className="side-hint muted">Open each file, choose what stays, then stage it.</div>
          </>
        ) : null}
        {staged.length ? (
          <>
            <div className="git-group"><span className="grow">{`Staged (${staged.length})`}</span><button className="small quiet" disabled={busy} onClick={() => void act(root, "unstage", () => ide.gitUnstage(root, staged.map((file) => file.path)))}>Unstage all</button></div>
            {staged.map((file) => <FileRow key={`s:${file.path}`} root={root} status={status} file={file} staged />)}
          </>
        ) : null}
        <div className="git-group">
          <span className="grow">{`Changes (${changes.length})`}</span>
          {changes.length ? <><button className="small quiet danger" disabled={busy} onClick={() => discard(root, changes)}>Discard all</button><button className="small quiet" disabled={busy} onClick={() => void act(root, "stage", () => ide.gitStage(root, changes.map((file) => file.path)))}>Stage all</button></> : null}
        </div>
        {changes.length ? changes.map((file) => <FileRow key={`w:${file.path}`} root={root} status={status} file={file} staged={false} />) : <div className="side-hint muted">The working files are the same as the last commit.</div>}
        <button className="git-group quiet" aria-expanded={state.log} onClick={() => panel.set({ log: !state.log })}><Icon name={state.log ? "chevronDown" : "chevronRight"} /><span className="grow">Recent commits</span></button>
        {state.log ? <History root={root} /> : null}
        <button className="git-group quiet" aria-expanded={state.stashOpen} onClick={() => panel.set({ stashOpen: !state.stashOpen })}><Icon name={state.stashOpen ? "chevronDown" : "chevronRight"} /><span className="grow">Stashes</span></button>
        {state.stashOpen ? <Stashes root={root} busy={busy} /> : null}
      </div>
    </>
  );
}
