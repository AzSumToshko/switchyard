// The two dialogs of the Memory page: bringing in what Claude Code already remembers, and the trash.
import { useEffect, useState } from "react";
import { IconButton, ListState } from "../../components/basics";
import { attempt, openDialog } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { agentName, formatAgo } from "../../lib/format";
import type { MemoryTrash } from "../../lib/types";
import type { Importable } from "../../../../src/memoryimport";
import { loadMemory, memory, projectLabel, restoreNote } from "./data";
import { TypeMark } from "./types";

const notes = (count: number) => `${count} ${count === 1 ? "note" : "notes"}`;

function ImportDialog({ close }: { close: () => void }) {
  const [found, setFound] = useState<Importable | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [off, setOff] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => { bridge.get<Importable>("/memory/import").then(setFound).catch((err) => setError(String(err?.message ?? err))); }, []);
  const fresh = found?.groups.filter((group) => group.fresh.length) ?? [];
  const chosen = fresh.filter((group) => !off.includes(group.project));
  const count = chosen.reduce((sum, group) => sum + group.fresh.length, 0);
  const lost = found?.gone.reduce((sum, one) => sum + one.notes, 0) ?? 0;
  const run = async () => {
    setBusy(true);
    const done = await attempt(() => bridge.post<{ imported: number }>("/memory/import", { projects: chosen.map((group) => group.project) }), `${notes(count)} brought in`);
    setBusy(false);
    if (done) { loadMemory(); close(); }
  };
  return (
    <>
      <header className="dialog-head"><h1 id="dialog-title" className="grow">Import from Claude Code</h1><IconButton icon="x" label="Close" onClick={close} /></header>
      <div className="dialog-body">
        <p className="muted">Claude Code keeps notes of its own for each project. Copies of them can go into this memory, where Codex and Cursor can read them too. The originals stay as they are.</p>
        {error ? <ListState kind="error" title="The notes could not be read" text={error} /> : !found ? <ListState kind="loading" text="Looking for notes" /> : !fresh.length ? <ListState kind="empty" title="Nothing new to import" text={found.groups.length ? "Everything Claude Code noted is here already." : "Claude Code has no notes on this computer."} /> : (
          <div className="table-box">
            {fresh.map((group) => (
              <label key={group.project} className="set-row compact mem-pick">
                <input type="checkbox" checked={!off.includes(group.project)} onChange={(event) => setOff(event.target.checked ? off.filter((one) => one !== group.project) : [...off, group.project])} />
                <div className="text"><h2>{group.label}</h2><p className="truncate" title={group.fresh.map((note) => note.title).join("\n")}>{group.fresh.map((note) => note.title).join(", ")}</p></div>
                <span className="faint num">{`${notes(group.fresh.length)}${group.known ? `, ${group.known} here already` : ""}`}</span>
              </label>
            ))}
          </div>
        )}
        {lost ? <p className="help">{`${notes(lost)} more ${lost === 1 ? "belongs" : "belong"} to ${found!.gone.length === 1 ? "a folder that is" : `${found!.gone.length} folders that are`} no longer on this computer, and ${lost === 1 ? "is" : "are"} left out.`}</p> : null}
      </div>
      <div className="dialog-foot"><span className="grow" /><button onClick={close}>Cancel</button><button className="primary" disabled={!count || busy} onClick={() => void run()}>{count ? `Import ${notes(count)}` : "Import"}</button></div>
    </>
  );
}

function TrashDialog({ close }: { close: () => void }) {
  const [trash, setTrash] = useState<MemoryTrash | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { bridge.get<MemoryTrash>("/memory/trash").then(setTrash).catch((err) => setError(String(err?.message ?? err))); }, []);
  return (
    <>
      <header className="dialog-head"><h1 id="dialog-title" className="grow">Deleted notes</h1><IconButton icon="x" label="Close" onClick={close} /></header>
      <div className="dialog-body">
        {error ? <ListState kind="error" title="The trash could not be read" text={error} /> : !trash ? <ListState kind="loading" /> : !trash.length ? <ListState kind="empty" title="Nothing has been deleted" text="Notes that you or an agent delete wait here and can be brought back." /> : (
          <div className="table-box">
            {trash.map((note) => (
              <div key={note.id} className="set-row compact"><TypeMark type={note.type} />
                <div className="text"><h2>{note.title}</h2><p>{`${projectLabel(memory.get().data, note.project)}. Deleted by ${note.by === "switchyard" ? "Switchyard" : agentName(note.by)}, ${formatAgo(note.at)}`}</p></div>
                <button className="small" onClick={() => void restoreNote(note.id).then((done) => { if (done) close(); })}>Restore</button></div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

export const openImport = () => openDialog((close) => <ImportDialog close={close} />);
export const openTrash = () => openDialog((close) => <TrashDialog close={close} />, "medium");
