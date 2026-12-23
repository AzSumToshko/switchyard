// The dialog that commits a finished task's work: the message, the files, which branch, and
// whether to push and open a pull request.
import { useEffect, useRef, useState } from "react";
import { IconButton, Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, openDialog, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { baseName } from "../../lib/format";
import type { AnyTask } from "../../lib/types";
import { refreshDetail } from "../state";

/** GET /tasks/:id/commit: what a commit of this task's work would cover. */
interface CommitInfo { root?: string; files: string[]; branch: string; suggestedBranch: string; remote?: string | null; gh?: boolean }
interface Committed { sha: string; branch: string; pushed: boolean; pullRequest?: string }
interface CommitForm { branch: "current" | "new"; push: boolean; pr: boolean }

/** A pull request needs a new branch, and needs it pushed. */
function settled(form: CommitForm): CommitForm {
  const pr = form.branch === "current" ? false : form.pr;
  return { branch: form.branch, pr, push: pr ? true : form.push };
}

function CommitDialog({ task, info, close }: { task: AnyTask; info: CommitInfo & { root: string }; close: () => void }) {
  const [message, setMessage] = useState(task.title);
  const [branchName, setBranchName] = useState(info.suggestedBranch);
  const [form, setForm] = useState<CommitForm>({ branch: "current", push: false, pr: false });
  const [writing, setWriting] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const busy = useRef(false);
  const change = (fields: Partial<CommitForm>) => setForm((before) => settled({ ...before, ...fields }));
  // The message starts as the task's title, selected, so typing replaces it.
  useEffect(() => { field.current?.focus(); field.current?.select(); }, []);

  const write = async () => {
    setWriting(true);
    const result = await attempt(() => bridge.post<{ message?: string }>(`/tasks/${task.id}/commit-message`));
    if (result?.message) setMessage(result.message);
    setWriting(false);
  };
  const commit = async () => {
    if (busy.current) return;
    busy.current = true;
    const result = await attempt(() => bridge.post<{ committed?: Committed }>(`/tasks/${task.id}/commit`, {
      message, newBranch: form.branch === "new" ? branchName.trim() : undefined, push: form.push, pullRequest: form.pr,
    }));
    busy.current = false;
    if (!result?.committed) return;
    close();
    const done = result.committed;
    toast(done.pullRequest ? "Committed, pushed and pull request opened" : done.pushed ? `Committed ${done.sha} and pushed` : `Committed ${done.sha} on ${done.branch}`);
    void refreshDetail();
  };

  return (
    <>
      <div className="dialog-head"><h1 className="grow" id="dialog-title">Commit this task's work</h1><IconButton icon="x" label="Close (Esc)" onClick={close} /></div>
      <div className="dialog-body">
        <div className="field">
          <div className="row"><span className="label grow">Message</span>
            <button className="small" disabled={writing} onClick={() => void write()}>{writing ? <><span className="spinner" />Writing…</> : <><Icon name="spark" size={14} />Write it for me</>}</button>
          </div>
          <textarea ref={field} rows={4} className="mono" placeholder="Commit message" aria-label="Commit message" value={message} onChange={(event) => setMessage(event.target.value)} />
        </div>
        <div className="field"><span className="label">{`${info.files.length} ${info.files.length === 1 ? "file" : "files"} in ${baseName(info.root)}`}</span>
          <div className="file-list selectable max-height-110px overflow-auto">{info.files.map((file, index) => <div key={index}>{file}</div>)}</div>
          <span className="help">Only these files are committed. Other changes in the folder are left as they are.</span>
        </div>
        <div className="stack gap-10px">
          <div className="choice">
            <button className={form.branch === "current" ? "on" : ""} aria-pressed={form.branch === "current"} onClick={() => change({ branch: "current" })}>{`Commit to ${info.branch}`}</button>
            <button className={form.branch === "new" ? "on" : ""} aria-pressed={form.branch === "new"} onClick={() => change({ branch: "new" })}>Commit to a new branch</button>
          </div>
          {form.branch === "new" ? <input value={branchName} spellCheck={false} aria-label="New branch name" onChange={(event) => setBranchName(event.target.value)} /> : null}
          {info.remote
            ? <label className="check-row"><Toggle checked={form.push} onChange={(value) => change(value ? { push: true } : { push: false, pr: false })} label="Push" /><span className="text"><b>{`Push to ${info.remote}`}</b></span></label>
            : <div className="help">This repository has no remote, so the commit stays local.</div>}
          {info.remote && info.gh && form.branch === "new"
            ? <label className="check-row"><Toggle checked={form.pr} onChange={(value) => change({ pr: value })} label="Open a pull request" /><span className="text"><b>Open a pull request</b><div className="help">Uses the GitHub CLI. The first line of the message becomes the title.</div></span></label>
            : null}
        </div>
      </div>
      {/* The old dialog wrote this button's label once, before a pull request could be chosen, so it always reads "Commit". */}
      <div className="dialog-foot"><span className="grow" /><button onClick={close}>Cancel</button><button className="primary" onClick={() => void commit()}>Commit</button></div>
    </>
  );
}

export async function openCommit(task: AnyTask): Promise<void> {
  const info = await attempt(() => bridge.get<CommitInfo>(`/tasks/${task.id}/commit`));
  if (!info?.root) return;
  if (!info.files.length) return toast("None of this task's files differ from the last commit.", "error");
  const root = info.root;
  openDialog((close) => <CommitDialog task={task} info={{ ...info, root }} close={close} />, "medium");
}
