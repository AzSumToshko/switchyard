// Settings, Agent instructions: every text Switchyard sends to agents by itself, in the order an
// agent meets them, each editable (src/prompts.ts). An edit is saved on its own, with the button
// beside it, and is used from the next time the text is sent.
import { useEffect, useMemo, useRef, useState } from "react";
import { IconButton, ListState } from "../../components/basics";
import { ChangeView } from "../../components/ChangeView";
import { Icon } from "../../components/icons";
import { attempt, confirmAction, openDialog } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { baseName, formatAgo } from "../../lib/format";
import type { PromptView } from "../../../../src/prompts";
import { useSettings } from "./draft";
import { Section } from "./fields";

function Instruction({ item, draw }: { item: PromptView; draw: (list: PromptView[]) => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(item.current);
  const [compare, setCompare] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  // Saved, or put back: the box shows what is in use now.
  useEffect(() => setText(item.current), [item.current]);
  const changed = text.trim() !== item.current.trim();
  const names = Object.entries(item.vars);
  const save = async () => { const list = await attempt(() => bridge.post<PromptView[]>("/prompts/save", { id: item.id, text }), "Instruction saved"); if (Array.isArray(list)) draw(list); };
  const reset = () => confirmAction(`Use Switchyard's own text for "${item.title}"?`, "Your version is removed.", "Use the original", async () => {
    const list = await attempt(() => bridge.post<PromptView[]>("/prompts/reset", { id: item.id }), "The original is back");
    if (Array.isArray(list)) { setText(item.text); draw(list); }
  });
  const insert = (name: string) => {
    const el = area.current!;
    const [start, end] = [el.selectionStart, el.selectionEnd];
    setText(`${text.slice(0, start)}{{${name}}}${text.slice(end)}`);
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(start + name.length + 4, start + name.length + 4); });
  };
  return (
    <div className="ins-item">
      <button className="ins-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={open ? "chevronDown" : "chevronRight"} />
        <span className="text"><b>{item.title}</b><span>{item.when}</span></span>
        {changed ? <span className="set-dot" role="img" aria-label="Unsaved changes" title="Unsaved changes" /> : null}
        {item.edited ? <span className="kind">{item.outdated ? "Edited, original is newer" : "Edited"}</span> : null}
      </button>
      {open ? (
        <div className="ins-body">
          {item.outdated ? <div className="stale-note" style={{ margin: 0 }}><Icon name="alert" size={14} /><span className="grow">Switchyard's own text has changed since you wrote yours. Compare them to see if you want something from it.</span></div> : null}
          <textarea ref={area} aria-label={item.title} spellCheck={false} value={text} onChange={(event) => setText(event.target.value)} />
          {names.length ? <div className="ins-vars"><span>Filled in when it is sent:</span>{names.map(([name, help]) => <button key={name} className="small" title={`${help}. Click to insert.`} onClick={() => insert(name)}>{`{{${name}}}`}</button>)}</div> : null}
          {item.needs?.length ? <p className="help">{`Keep ${item.needs.map((need) => `${need.text} in it: ${need.why}`).join("; ")}.`}</p> : null}
          <div className="row">
            <button className="primary small" disabled={!changed} onClick={() => void save()}>Save</button>
            {changed ? <button className="small" onClick={() => setText(item.current)}>Undo changes</button> : null}
            <span className="grow faint">{item.edited && item.editedAt ? `Edited ${formatAgo(item.editedAt)}` : ""}</span>
            {item.edited || changed ? <button className="small quiet" aria-pressed={compare} onClick={() => setCompare(!compare)}>{compare ? "Hide the comparison" : "Compare with the original"}</button> : null}
            {item.edited ? <button className="small quiet" onClick={reset}>Use the original</button> : null}
          </div>
          {compare && (item.edited || changed) ? <ChangeView open change={{ path: "The original, and your text", oldText: item.text, newText: text }} /> : null}
        </div>
      ) : null}
    </div>
  );
}

/** Everything a new task's agent is told, put together as it would be now. */
function Preview({ close, projects }: { close: () => void; projects: { path: string; label: string }[] }) {
  const [cwd, setCwd] = useState(projects[0]?.path ?? "");
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let here = true;
    bridge.get<{ text: string }>(`/prompts/preview?cwd=${encodeURIComponent(cwd)}`).then((answer) => { if (here) { setText(answer.text); setError(null); } }).catch((err) => { if (here) setError(String(err?.message ?? err)); });
    return () => { here = false; };
  }, [cwd]);
  return (
    <>
      <header className="dialog-head"><h1 id="dialog-title" className="grow">What an agent is told</h1><IconButton icon="x" label="Close" onClick={close} /></header>
      <div className="dialog-body">
        <p className="muted">The whole message a new task starts with, with the saved instructions, the project's notes and the memory filled in.</p>
        {projects.length ? <label className="field"><span className="label">Project</span><select value={cwd} onChange={(event) => setCwd(event.target.value)}>{projects.map((project) => <option key={project.path} value={project.path}>{project.label}</option>)}</select></label> : null}
        {error ? <ListState kind="error" title="The preview could not be made" text={error} /> : text === null ? <ListState kind="loading" /> : <pre className="ins-preview selectable">{text}</pre>}
      </div>
    </>
  );
}

export function InstructionsSection() {
  const { loaded } = useSettings();
  const [list, setList] = useState<PromptView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => { setError(null); bridge.get<PromptView[]>("/prompts").then(setList).catch((err) => setError(String(err?.message ?? err))); };
  useEffect(load, []);
  const groups = useMemo(() => [...new Set((list ?? []).map((item) => item.group))].map((group) => ({ group, items: list!.filter((item) => item.group === group) })), [list]);
  const preview = () => {
    const projects = loaded.projects.map((project) => ({ path: project.path, label: baseName(project.path) }));
    openDialog((close) => <Preview close={close} projects={projects} />);
  };
  return (
    <Section id="instructions" title="Agent instructions" text="What Switchyard tells agents by itself, on top of what you ask for. Change the wording to change how they work."
      more={["A change is used from the next time that text is sent; agents already working keep what they were told.", "Notes about one project go in Settings, Projects. They are added to these texts, not kept here."]}
      actions={<button onClick={preview}><Icon name="review" />Preview a full message</button>}>
      {error ? <ListState kind="error" title="The instructions could not be read" text={error} action={{ label: "Try again", icon: "refresh", run: load }} /> : !list ? <ListState kind="loading" /> : groups.map(({ group, items }) => (
        <div key={group} className="ins-group"><h3>{group}</h3><div className="table-box">{items.map((item) => <Instruction key={item.id} item={item} draw={setList} />)}</div></div>
      ))}
    </Section>
  );
}
