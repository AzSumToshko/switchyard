// What a task changed, for reading on a narrow screen: the list of files with how much changed in
// each, then one file at a time with its added and removed lines. The work can be decided on from here.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { saved } from "../lib/storage";
import { api, message, type TaskDetail } from "./api";
import { DecideButtons } from "./Deciding";
import { join, Sheet } from "./parts";
import { openTask, setOpen, type Open } from "./state";
import { counts, folderOf, middle, nameOf, openChanges, useRead, type ChangeList, type DiffLine, type FileFacts, type FilePart } from "./see";
import { count } from "./words";

const CHANGE: Record<FileFacts["change"], string> = { added: "New", removed: "Deleted", changed: "", renamed: "Renamed" };
const SOURCE: Record<ChangeList["source"], string> = {
  copy: "In the task's own copy. Your project has none of this until you apply it.",
  report: "As they were when the task finished.",
  edits: "The edits the agent reported. Changes made by commands it ran may be missing.",
  none: "",
};

/** One file of the list: its name first, the folder below it, and how much changed. */
export function FileRow({ file, open }: { file: FileFacts; open: () => void }) {
  const folder = folderOf(file.path);
  return (
    <button className="filerow" onClick={open} aria-label={`${file.path}, ${file.added} added, ${file.removed} removed`}>
      <span className="grow"><b className={"one" + (file.change === "removed" ? " gone" : "")}>{nameOf(file.path)}</b>
        {folder || file.change !== "changed" ? <small className="one">{join([CHANGE[file.change], file.from ? "was " + middle(file.from) : "", middle(folder)])}</small> : null}</span>
      <span className="plusminus">{file.binary ? <small>not text</small> : <>{file.added ? <i className="okc">{"+" + file.added}</i> : null}{file.removed ? <i className="bad">{"−" + file.removed}</i> : null}</>}</span>
    </button>
  );
}

/** "@@ -12,7 +14,9 @@ function total()" said as "Line 14 · function total()". */
function hunkText(text: string): string {
  const at = text.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/);
  return at ? "Line " + at[1] + (at[2]?.trim() ? " · " + at[2].trim() : "") : text;
}

function Lines({ lines, wrap }: { lines: DiffLine[]; wrap: boolean }) {
  const rows: ReactNode[] = lines.map(([kind, text], index) => <div key={index} className={kind || undefined}>{kind === "hunk" ? hunkText(text) : text || " "}</div>);
  return <div className={"lines" + (wrap ? " wrap" : "")} role="region" aria-label="Changed lines" tabIndex={0}>{rows}</div>;
}

/** One file. Its lines come a part at a time; a long file says how much of it is showing. */
function FileView({ open, list, reread }: { open: Open & { kind: "changes" }; list: ChangeList; reread: () => void }) {
  const at = open.file!;
  const file = list.files[at]!;
  const [part, setPart] = useState<{ lines: DiffLine[]; total: number } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [wrap, setWrap] = useState(saved.get<boolean>("diffWrap", true));
  const top = useRef<HTMLDivElement>(null);
  const read = async (from: number) => {
    setBusy(true);
    setError("");
    try {
      const got = await api<FilePart>("GET", `/tasks/${open.id}/changes?file=${at}&from=${from}&stamp=${list.stamp}`);
      setPart((before) => ({ total: got.total, lines: from && before ? [...before.lines, ...got.lines] : got.lines }));
    } catch (err) {
      setError(message(err));
      // The work went on while it was read: the list is read again, and this file with it.
      if (/not the same any more/.test(message(err))) reread();
    }
    setBusy(false);
  };
  useEffect(() => { setPart(null); void read(0); top.current?.closest("main")?.scrollTo(0, 0); }, [open.id, at, list.stamp]);
  const go = (to: number) => setOpen({ ...open, file: to, path: undefined });
  const more = list.files.length > 1;
  return (
    <Sheet title={nameOf(file.path)} back={() => setOpen({ ...open, file: null, path: undefined })} actions={more ? <>
      <button className="b" disabled={at === 0} onClick={() => go(at - 1)}>Previous</button>
      <span className="pageof">{at + 1 + " of " + list.files.length}</span>
      <button className="b" disabled={at === list.files.length - 1} onClick={() => go(at + 1)}>Next file</button></> : null}>
      <div ref={top} className="m" style={{ margin: "4px 4px 0" }}>{file.path}</div>
      <div className="row filehead"><span className="grow m">{join([CHANGE[file.change], file.from ? "was " + file.from : "", counts(file)]) || "Changed"}</span>
        {file.binary ? null : <button className={"chip" + (wrap ? " on" : "")} aria-pressed={wrap} onClick={() => { saved.set("diffWrap", !wrap); setWrap(!wrap); }}>Wrap lines</button>}</div>
      {error ? <div className="card attn"><div className="t">The changes could not be read</div><div className="m">{error}</div><div className="btns"><button className="b" onClick={() => void read(0)}>Try again</button></div></div> : null}
      {!part && !error ? <div className="empty">Loading…</div> : null}
      {part ? file.binary ? <div className="empty">This file is not text, so there are no lines to show.</div>
        : !part.lines.length ? <div className="empty">{file.truncated ? "Too large to show here. Open it on the computer." : "No lines changed: only its name or its settings did, or the file is empty."}</div>
        : <>
          {part.lines.length < part.total ? <div className="m cap">{`Showing the first ${part.lines.length.toLocaleString()} of ${part.total.toLocaleString()} lines.`}</div> : null}
          <Lines lines={part.lines} wrap={wrap} />
          {part.lines.length < part.total ? <div className="btns"><button className="b" disabled={busy} onClick={() => void read(part.lines.length)}>{busy ? "Loading…" : `Show more (${(part.total - part.lines.length).toLocaleString()} left)`}</button></div>
            : file.truncated ? <div className="m cap">The changes were cut here because they are very long. The rest is on the computer.</div> : null}
        </> : null}
    </Sheet>
  );
}

export function ChangesSheet({ open }: { open: Open & { kind: "changes" } }) {
  const { data: list, error, again } = useRead<ChangeList>(`/tasks/${open.id}/changes`);
  const { data: task } = useRead<TaskDetail>(`/tasks/${open.id}`);
  // Opened for one file (from the report, say): found by its path once the list is there. A report may name it by its last parts only.
  const wanted = open.path;
  useEffect(() => {
    if (!list || !wanted) return;
    const plain = wanted.replace(/\\/g, "/");
    const at = list.files.findIndex((file) => file.path === plain || file.path.endsWith("/" + plain) || plain.endsWith("/" + file.path));
    setOpen({ ...open, file: at >= 0 ? at : null, path: undefined });
  }, [list, wanted]);
  if (list && open.file !== null && list.files[open.file]) return <FileView open={open} list={list} reread={again} />;
  const back = () => void openTask(open.id);
  const added = list ? list.files.reduce((sum, file) => sum + file.added, 0) : 0, removed = list ? list.files.reduce((sum, file) => sum + file.removed, 0) : 0;
  return (
    <Sheet title="Changes" back={back} actions={task ? <DecideButtons t={task} /> : null}>
      <div className="m" style={{ margin: "4px 4px 12px" }}>{open.title}</div>
      {error ? <div className="card attn"><div className="t">The changes could not be read</div><div className="m">{error}</div><div className="btns"><button className="b" onClick={again}>Try again</button></div></div>
        : !list ? <div className="empty">Reading the changes…</div>
        : !list.files.length ? <div className="empty"><div className="t">No changes</div><div className="m" style={{ marginTop: "8px" }}>This task changed no files, or nothing was kept of them.</div></div>
        : <>
          <h2>{join([count(list.total, "file"), counts({ added, removed })])}</h2>
          <div className="card list">{list.files.map((file, index) => <FileRow key={index} file={file} open={() => setOpen({ ...open, file: index, path: undefined })} />)}</div>
          {list.total > list.files.length ? <div className="m cap">{`Showing the first ${list.files.length} of ${list.total} files.`}</div> : null}
          {list.cut ? <div className="m cap">There are more changes than can be shown here. The rest is on the computer.</div> : null}
          <div className="m cap">{SOURCE[list.source]}</div>
        </>}
    </Sheet>
  );
}

/** On a task's page: the first files it changed, each opening its own lines. */
export function ChangesCard({ t }: { t: TaskDetail }) {
  const has = Boolean(t.changes || t.worktree || t.files?.length);
  const { data: list, error, again } = useRead<ChangeList>(has ? `/tasks/${t.id}/changes` : null, 0, [t.status, t.changes, t.files?.length, t.worktree?.state].join());
  if (!has || (list && !list.files.length)) return null;
  if (error) return <><h2>Changes</h2><div className="card"><div className="m">{"The changes could not be read. " + error}</div><div className="btns"><button className="b" onClick={again}>Try again</button></div></div></>;
  if (!list) return <><h2>Changes</h2><div className="card"><div className="m">Reading the changes…</div></div></>;
  const added = list.files.reduce((sum, file) => sum + file.added, 0), removed = list.files.reduce((sum, file) => sum + file.removed, 0);
  const first = list.files.slice(0, 5);
  return (
    <><h2>{"Changes · " + join([count(list.total, "file"), counts({ added, removed })])}</h2>
      <div className="card list">{first.map((file, index) => <FileRow key={index} file={file} open={() => setOpen({ kind: "changes", id: t.id, title: t.title, file: index })} />)}</div>
      {list.total > first.length ? <div className="btns" style={{ marginTop: 0 }}><button className="b" onClick={() => openChanges(t)}>{"See all " + list.total + " files"}</button></div> : null}</>
  );
}
