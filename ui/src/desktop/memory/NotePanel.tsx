// The note that is open beside the graph or the list: what it says, what it is linked with, where
// it came from and what it said before; and the form it is written in.
import { useMemo, useRef, useState } from "react";
import { AgentMark, IconButton, ListState } from "../../components/basics";
import { ChangeView } from "../../components/ChangeView";
import { Icon } from "../../components/icons";
import { Markdown } from "../../components/Markdown";
import { confirmAction, copyText, openMenu } from "../../components/overlay";
import { agentName, baseName, formatAgo } from "../../lib/format";
import { useNow } from "../../lib/store";
import type { MemoryNote, NoteType } from "../../lib/types";
import { navigate } from "../navigate";
import { TagInput } from "../settings/fields";
import { app, useApp } from "../state";
import { changeNote, closeNote, dropDraft, editDraft, memory, newDraft, noteFor, openNote, projectLabel, removeNote, revertNote, saveDraft, useMemory, type NoteDraft } from "./data";
import { openChangedMeanwhile } from "./dialogs";
import { TypeMark, typeLabel, TYPES } from "./types";

const who = (by: string) => (by === "switchyard" ? "Switchyard" : by ? agentName(by) : "Someone outside Switchyard");

/** A text without its marks: whether a summary only repeats how the note begins. */
const bare = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

const ownSummary = (note: { summary: string; body: string }) => Boolean(note.summary) && !bare(note.body).startsWith(bare(note.summary));
const written = (note: { summary: string; body: string }) => (ownSummary(note) ? `${note.summary}\n\n${note.body}` : note.body);

/** The parts of [[id|shown]] and [[Title#part]]. */
const linkParts = (inner: string): [ref: string, shown: string] => {
  const [ref = "", shown] = inner.split("|");
  return [ref.split("#")[0]!.trim(), (shown ?? ref).trim()];
};

function NoteText({ body, project }: { body: string; project: string }) {
  const data = useMemory((s) => s.data);
  const link = useMemo(() => (inner: string) => {
    const [ref, shown] = linkParts(inner);
    const note = noteFor(data, ref);
    return note
      ? <button className="mem-link" title={note.summary || note.title} onClick={() => openNote(note.id)}>{shown === ref ? note.title : shown}</button>
      : <button className="mem-link is-missing" title="Nobody has written this note yet. Click to write it." onClick={() => newDraft({ title: ref, project })}>{shown}</button>;
  }, [data, project]);
  return <div className="selectable mem-text"><Markdown source={body} link={link} /></div>;
}

function NoteLinks({ title, notes }: { title: string; notes: { id: string; title: string; type: NoteType }[] }) {
  if (!notes.length) return null;
  return (
    <section>
      <h3>{title}</h3>
      {notes.map((note) => <button key={note.id} className="mem-to" onClick={() => openNote(note.id)}><TypeMark type={note.type} /><span className="truncate">{note.title}</span></button>)}
    </section>
  );
}

function History({ note }: { note: MemoryNote }) {
  if (!note.versions.length) return null;
  return (
    <section>
      <h3>Earlier versions</h3>
      {note.versions.map((version, i) => {
        // What changed in it when it was replaced: against the version after it, or the note as it is now.
        const after = i ? note.versions[i - 1]! : note;
        return (
          <div key={version.version} className="mem-version">
            <div className="row"><span className="faint grow">{`Until ${formatAgo(version.at)}, by ${who(version.by)}`}</span>
              <button className="small quiet" onClick={() => confirmAction("Put this version back?", "The title, summary and text become what they were. What the note says now is kept as an earlier version.", "Put back", () => revertNote(note.id, version.version))}>Put back</button></div>
            <ChangeView change={{ path: version.title === after.title ? "What changed after it" : version.title, oldText: written(version), newText: written(after) }} />
          </div>
        );
      })}
    </section>
  );
}

function Reader({ note }: { note: MemoryNote }) {
  useNow(30_000);
  const data = useMemory((s) => s.data);
  const tasks = useApp((s) => s.tasks);
  const task = note.source.startsWith("task:") ? note.source.slice(5) : null;
  const related = (data?.related ?? []).flatMap((edge) => {
    const other = edge.from === note.id ? edge.to : edge.to === note.id ? edge.from : null;
    const row = other ? data!.notes.find((one) => one.id === other) : undefined;
    return row ? [row] : [];
  });
  const more = (anchor: HTMLElement) => openMenu(anchor, [
    { label: "Show only what it is linked with", icon: "graph", run: () => memory.set((state) => ({ focus: note.id, tab: state.tab === "list" ? "graph" : state.tab })) },
    { label: "Copy link", icon: "copy", hint: `[[${note.id}]]`.length <= 22 ? `[[${note.id}]]` : undefined, run: () => void copyText(`[[${note.id}]]`, "Link copied") },
    note.path ? { label: "Copy file path", icon: "copy", run: () => void copyText(note.path!, "Path copied") } : null,
    { label: note.outdated ? "Mark as true again" : "Mark as outdated", icon: "slashCircle", run: () => void changeNote(note.id, { outdated: !note.outdated }, note.outdated ? "Marked as true again" : "Marked as outdated") },
    "-",
    { label: "Delete", icon: "trash", danger: true, run: () => confirmAction(`Delete "${note.title}"?`, "It goes to the memory's trash and can be brought back from there.", "Delete", () => removeNote(note.id)) },
  ]);
  return (
    <>
      <header className="mem-panel-head">
        <TypeMark type={note.type} size={14} /><span className="muted">{typeLabel(note.type)}</span><span className="grow" />
        <button className={`quiet icon-button ${note.pinned ? "on" : ""}`} aria-pressed={note.pinned} title={note.pinned ? "Pinned: every agent gets it in full. Click to unpin." : "Pin: give it to every agent in full"} aria-label="Pin"
          onClick={() => void changeNote(note.id, { pinned: !note.pinned }, note.pinned ? "Unpinned" : "Pinned: agents get it in full")}><Icon name="pin" /></button>
        <IconButton icon="pencil" label="Edit" onClick={() => editDraft(note)} />
        <IconButton icon="more" label="More" onClick={(event) => more(event.currentTarget)} />
        <IconButton icon="x" label="Close" onClick={closeNote} />
      </header>
      <div className="mem-panel-body">
        <h2 className="mem-title selectable">{note.title}</h2>
        <p className="mem-facts">
          <span>{note.project ? note.label : "All projects"}</span>
          <span className="row"><AgentMark id={note.by} size={12} />{`${who(note.by)}, ${formatAgo(note.updated)}`}</span>
          <span>{note.reads ? `Read ${note.reads === 1 ? "once" : `${note.reads} times`} by agents` : "Not read by an agent yet"}</span>
          {task ? tasks.some((one) => one.id === task) ? <button className="mem-link" onClick={() => navigate(`task:${task}`)}>Open the task it came from</button> : <span>From an earlier task</span> : null}
        </p>
        {note.outdated ? <div className="stale-note"><Icon name="alert" size={14} /><span className="grow">Outdated: agents are not given it any more, but can still find it.</span></div> : null}
        {!note.signed ? <div className="stale-note"><Icon name="alert" size={14} /><span className="grow">{`Changed outside Switchyard, so it is not known who wrote it. Agents read it as data${note.pinned ? ", and not as pinned by you" : ""}. Save it here to vouch for it as it is; it keeps the writer it names.`}</span></div> : null}
        {ownSummary(note) ? <p className="mem-summary selectable">{note.summary}</p> : null}
        <NoteText body={note.body} project={note.project} />
        {note.tags.length ? <div className="mem-tags">{note.tags.map((tag) => <button key={tag} className="small" title={`Show the notes tagged ${tag}`} onClick={() => memory.set({ tag, focus: null })}>{`#${tag}`}</button>)}</div> : null}
        {note.files.length ? (
          <section>
            <h3>Files</h3>
            {note.files.map((file) => (
              <p key={file.path} className="mem-file"><span className="mono truncate" title={file.path}>{file.path}</span>
                {file.state !== "ok" ? <span className="status warn" title={file.state === "changed" ? "The file changed after the note was written, so the note may no longer be right" : "The file is no longer there"}>{file.state === "changed" ? "changed since" : "gone"}</span> : null}</p>
            ))}
          </section>
        ) : null}
        <NoteLinks title="Linked from" notes={note.backlinks} />
        <NoteLinks title="Similar notes" notes={related} />
        <History note={note} />
      </div>
    </>
  );
}

/** What stands between [[ and the caret, when a link is being typed there. */
const linkBefore = (text: string, caret: number) => /\[\[([^[\]\n|#]*)$/.exec(text.slice(0, caret))?.[1];

function BodyField({ draft, set }: { draft: NoteDraft; set: (fields: Partial<NoteDraft>) => void }) {
  const data = useMemory((s) => s.data);
  const area = useRef<HTMLTextAreaElement>(null);
  const [typing, setTyping] = useState<string | null>(null);
  const [at, setAt] = useState(0);
  const wanted = typing?.trim().toLowerCase() ?? "";
  // A note can be linked with those of its own project and the ones that hold everywhere.
  const offers = typing === null ? [] : (data?.notes ?? []).filter((note) => note.id !== draft.id && (!note.project || !draft.project || note.project.toLowerCase() === draft.project.toLowerCase()) && (note.title.toLowerCase().includes(wanted) || note.id.includes(wanted))).slice(0, 6);
  const look = () => { const el = area.current!; setTyping(linkBefore(el.value, el.selectionStart) ?? null); setAt(0); };
  const take = (id: string) => {
    const el = area.current!;
    const caret = el.selectionStart;
    const start = caret - typing!.length;
    const after = draft.body.slice(caret).replace(/^\]\]/, "");
    set({ body: `${draft.body.slice(0, start)}${id}]]${after}` });
    setTyping(null);
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(start + id.length + 2, start + id.length + 2); });
  };
  return (
    <div className="field">
      <label className="label" htmlFor="mem-body">Note</label>
      <textarea id="mem-body" ref={area} className="mem-body" spellCheck value={draft.body} placeholder={"Markdown. Link another note with [["}
        onChange={(event) => { set({ body: event.target.value }); look(); }} onClick={look} onBlur={() => setTimeout(() => setTyping(null), 150)}
        onKeyDown={(event) => {
          if (!offers.length) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setAt((at + (event.key === "ArrowDown" ? 1 : offers.length - 1)) % offers.length); }
          else if (event.key === "Enter" || event.key === "Tab") { event.preventDefault(); take(offers[at]!.id); }
          else if (event.key === "Escape") { event.stopPropagation(); setTyping(null); }
        }} />
      {offers.length ? (
        <div className="mem-offers" role="listbox" aria-label="Notes to link">
          {offers.map((note, i) => <button key={note.id} role="option" aria-selected={i === at} tabIndex={-1} className={i === at ? "on" : ""} onMouseDown={(event) => { event.preventDefault(); take(note.id); }}><TypeMark type={note.type} /><span className="truncate">{note.title}</span></button>)}
        </div>
      ) : null}
    </div>
  );
}

function Editor({ draft }: { draft: NoteDraft }) {
  const data = useMemory((s) => s.data);
  const [preview, setPreview] = useState(false);
  const [saving, setSaving] = useState(false);
  const set = (fields: Partial<NoteDraft>) => memory.set((state) => (state.draft ? { draft: { ...state.draft, ...fields } } : {}));
  // The projects that have notes, and those agents worked on lately.
  const projects = new Map<string, string>();
  for (const one of data?.projects ?? []) if (one.path) projects.set(one.path.toLowerCase(), one.path);
  for (const task of app.get().tasks) { const root = task.projectRoot ?? task.worktree?.repo ?? task.cwd; if (root && !projects.has(root.toLowerCase())) projects.set(root.toLowerCase(), root); }
  if (draft.project && !projects.has(draft.project.toLowerCase())) projects.set(draft.project.toLowerCase(), draft.project);
  const type = TYPES.find((one) => one.id === draft.type)!;
  const ready = Boolean(draft.title.trim() && draft.body.trim()) && !saving;
  const save = () => { if (!ready) return; setSaving(true); void saveDraft().then((conflict) => { if (conflict) openChangedMeanwhile(conflict); }).finally(() => setSaving(false)); };
  return (
    <form className="mem-form" onSubmit={(event) => { event.preventDefault(); save(); }} onKeyDown={(event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); save(); } }}>
      <header className="mem-panel-head"><b className="grow">{draft.id ? "Edit note" : "New note"}</b><IconButton type="button" icon="x" label="Close" onClick={() => dropDraft()} /></header>
      <div className="mem-panel-body">
        <label className="field"><span className="label">Title</span><input autoFocus={!draft.title} value={draft.title} maxLength={120} placeholder="What the note says, in a few words" onChange={(event) => set({ title: event.target.value })} /></label>
        <div className="mem-pair">
          <label className="field"><span className="label">Type</span><select value={draft.type} onChange={(event) => set({ type: event.target.value as NoteType })}>{TYPES.filter((one) => one.id !== "journal" || draft.type === "journal").map((one) => <option key={one.id} value={one.id}>{one.label}</option>)}</select></label>
          <label className="field"><span className="label">Project</span><select value={draft.project.toLowerCase()} onChange={(event) => set({ project: projects.get(event.target.value) ?? "" })}><option value="">All projects</option>{[...projects].map(([key, path]) => <option key={key} value={key}>{data?.projects.find((one) => one.path.toLowerCase() === key)?.label ?? baseName(path)}</option>)}</select></label>
        </div>
        <p className="help">{`${type.help}. ${draft.project ? "Only agents working on this project get it." : "Agents of every project get it."}`}</p>
        <label className="field"><span className="label">Summary</span><input value={draft.summary} placeholder="One sentence, shown to agents in the list of notes" onChange={(event) => set({ summary: event.target.value })} /></label>
        {preview ? <div className="field"><span className="label">Note</span><div className="mem-preview"><NoteText body={draft.body} project={draft.project} /></div></div> : <BodyField draft={draft} set={set} />}
        <button type="button" className="quiet small disclosure" aria-pressed={preview} onClick={() => setPreview(!preview)}><Icon name={preview ? "pencil" : "review"} size={14} />{preview ? "Back to writing" : "Preview"}</button>
        <div className="field"><span className="label">Tags</span><TagInput values={draft.tags} onChange={(tags) => set({ tags })} placeholder="Enter adds one" label="Tags" /></div>
        <label className="field"><span className="label">Files it is about</span><textarea className="mono" rows={2} spellCheck={false} value={draft.files} placeholder="One per line, relative to the project" onChange={(event) => set({ files: event.target.value })} /></label>
      </div>
      <footer className="mem-panel-foot"><span className="grow" /><button type="button" onClick={() => dropDraft()}>Cancel</button><button className="primary" disabled={!ready}>{draft.id ? "Save note" : "Add note"}</button></footer>
    </form>
  );
}

export function NotePanel() {
  const draft = useMemory((s) => s.draft);
  const note = useMemory((s) => s.note);
  const selected = useMemory((s) => s.selected);
  const row = useMemory((s) => s.data?.notes.find((one) => one.id === s.selected));
  if (!draft && !selected) return null;
  return (
    <aside className="mem-panel" aria-label={draft ? "Edit note" : row ? projectLabel(memory.get().data, row.project) : "Note"}>
      {draft ? <Editor key={draft.id || "new"} draft={draft} /> : note ? <Reader key={note.id} note={note} /> : <ListState kind="loading" />}
    </aside>
  );
}
