// The pieces around writing to an agent: adding pictures to what is written, and the page with
// templates and the last tasks started from this phone.
import { useReducer, useRef } from "react";
import { useStore } from "../lib/store";
import { Glyph, join, Sheet } from "./parts";
import { addPictures, canPick, dropPicture, pictures, sendAgain } from "./pictures";
import { BUILT_IN, dropTemplate, recents, saveTemplate, templates, usePrompt } from "./prompts";
import { ask, toast, type Ui } from "./state";
import { ago } from "./words";

const PICTURE = ["M4 5.5h16v13H4z", "M4 16l4.5-4.5 4 4 2.5-2.5 5 5", "M15.5 9.5h.01"];
const CROSS = "M7 7l10 10M17 7L7 17";

/** Pictures for a new task ("new") or for a message to a task (its id): the button, then what was added. */
export function PicturePick({ where, extra }: { where: string; extra?: React.ReactNode }) {
  const list = useStore(pictures, (all) => all[where]) ?? [];
  const input = useRef<HTMLInputElement>(null);
  const pick = () => (canPick() ? input.current?.click() : toast("This version of the app cannot open the gallery. Open Switchyard in the phone's browser to add pictures."));
  return (
    <>
      <input ref={input} type="file" accept="image/*" multiple hidden onChange={(event) => { addPictures(where, [...(event.target.files ?? [])]); event.target.value = ""; }} />
      <div className="chips tools">{extra}<button className="chip lined" onClick={pick}><Glyph paths={PICTURE} />{list.length ? "Add another" : "Add pictures"}</button></div>
      {list.length ? <div className="thumbs">{list.map((one, index) => (
        <div key={one.key} className={"thumb " + one.state}>
          <img src={one.url} alt={"Picture " + (index + 1)} />
          {one.state === "sending" ? <span role="status">Sending…</span> : one.state === "failed" ? <button className="again" title={one.note} onClick={() => sendAgain(where, one)}>Send again</button> : null}
          <button className="drop" aria-label={"Remove picture " + (index + 1)} onClick={() => dropPicture(where, one.key)}><Glyph paths={CROSS} /></button>
        </div>))}</div> : null}
      {list.filter((one) => one.state === "failed").slice(0, 1).map((one) => <div key="note" className="m bad" role="alert">{one.note}</div>)}
    </>
  );
}

/** Templates and recent tasks. Choosing one puts it into the new task, to be changed or started. */
export function PromptsSheet({ s }: { s: Ui }) {
  const [, again] = useReducer((count: number) => count + 1, 0);
  const draft = s.draft;
  const own = templates(), last = recents();
  const known = (cwd: string) => s.state!.projects.find((p) => p.path === cwd);
  const save = draft.prompt.trim() ? <button className="b" onClick={() => { saveTemplate(draft.prompt, draft.kind); again(); }}>Save what is written as a template</button> : null;
  return (
    <Sheet title="Templates and recent" actions={save}>
      {last.length ? <><h2>Started from this phone</h2>{last.map((one) => (
        <button key={one.prompt} className="card pick" onClick={() => usePrompt(one.prompt, { agent: one.agent, kind: one.kind, ...(known(one.cwd) ? { cwd: one.cwd } : {}) })}>
          <span className="t two">{one.prompt}</span><span className="m">{join([known(one.cwd)?.name, s.state!.agents.find((a) => a.id === one.agent)?.label, ago(one.at)])}</span></button>))}</> : null}
      {own.length ? <><h2>Your templates</h2>{own.map((one) => (
        <div key={one.prompt} className="card pick-row"><button className="pick" onClick={() => usePrompt(one.prompt, one.kind ? { kind: one.kind } : {})}><span className="t two">{one.name}</span></button>
          <button className="drop" aria-label={"Delete the template " + one.name} onClick={() => ask("Delete this template from the phone?", "Delete", () => { dropTemplate(one.prompt); again(); })}><Glyph paths={CROSS} /></button></div>))}</> : null}
      <h2>Templates</h2>
      {BUILT_IN.filter((one) => !one.kind || one.kind !== "image" || s.state!.kinds.includes("image")).map((one) => (
        <button key={one.name} className="card pick" onClick={() => usePrompt(one.prompt, one.kind && s.state!.kinds.includes(one.kind) ? { kind: one.kind } : {})}><span className="t">{one.name}</span><span className="m two">{one.prompt}</span></button>))}
      {own.length || last.length ? null : <div className="m" style={{ margin: "12px 4px" }}>Tasks you start here, and templates you save, are listed on this page. They stay on this phone.</div>}
    </Sheet>
  );
}
