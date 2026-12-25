// The pieces the settings sections are made of: a section with its heading, a row with its
// control, and the field that holds a list of words.
import { useContext, useId, useRef, useState, type ReactNode } from "react";
import { Icon } from "../../components/icons";
import { SettingsContext, settingIn } from "./draft";

/**
 * One section of the page. Its id and title are what the list on the left finds it by. `text` is one sentence;
 * what else is worth knowing about the section goes in `more`, a paragraph each, behind "How it works".
 */
export function Section({ id, title, text, more, actions, grow = true, keys, children }: { id: string; title: string; text?: ReactNode; more?: string[]; actions?: ReactNode; grow?: boolean; /** The settings by name that are in it: when one differs from its default, the heading offers to put them back. */ keys?: string[]; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const moreId = `set-${id}-more`;
  return (
    <section id={`set-${id}`} data-title={title}>
      <div className="section-head">
        <div className={grow ? "grow" : undefined}>
          <h2>{title}</h2>{text ? <p>{text}</p> : null}
          {more?.length ? <button className="quiet small disclosure" aria-expanded={open} aria-controls={moreId} onClick={() => setOpen(!open)}><Icon name={open ? "chevronDown" : "chevronRight"} size={14} />How it works</button> : null}
        </div>
        {actions ?? null}
        {keys ? <ResetSection keys={keys} title={title} /> : null}
      </div>
      {/* Below the heading and not inside it, so the buttons beside the heading stay where they are when this opens. */}
      {more?.length && open ? <div className="section-more" id={moreId}>{more.map((line) => <p key={line}>{line}</p>)}</div> : null}
      {children}
    </section>
  );
}

/** Puts every setting of a section back at once. There only while one of them differs from its default. */
function ResetSection({ keys, title }: { keys: string[]; title: string }) {
  const context = useContext(SettingsContext);
  const changed = context ? keys.filter((key) => settingIn(context, key)?.changed) : [];
  if (!context || !changed.length) return null;
  return <button className="small set-reset-all" title={`Put ${changed.length === 1 ? "the changed setting" : `the ${changed.length} changed settings`} under ${title} back to the default. Nothing is saved until you save.`} onClick={() => context.reset(changed)}><Icon name="undo" size={14} />Reset section</button>;
}

export function Row({ title, text, children }: { title: string; text: ReactNode; children?: ReactNode }) {
  return <div className="set-row"><div className="text"><h2>{title}</h2><p>{text}</p></div>{children}</div>;
}

/** A list of words, each removable; Enter or a comma adds what was typed, Backspace in the empty field takes the last one away. */
export function TagInput({ values, onChange, placeholder, label }: { values: string[]; onChange: (values: string[]) => void; placeholder: string; label: string }) {
  const [text, setText] = useState("");
  const id = useId();
  const commit = () => {
    const value = text.trim().toLowerCase().replace(/,$/, "");
    setText("");
    if (!value || values.includes(value)) return;
    onChange([...values, value]);
  };
  return (
    // A click on the box around the words puts the cursor in the field, as it would in a plain field. A label does that
    // without a click handler of its own, which a keyboard could not reach; the field is named, so the label is not its name.
    <label className="tags" htmlFor={id}>
      {values.map((value) => (
        <span key={value} className="tag">{value}
          <button title={`Remove ${value}`} aria-label={`Remove ${value}`} onClick={() => onChange(values.filter((other) => other !== value))}><Icon name="x" size={12} /></button>
        </span>
      ))}
      <input id={id} spellCheck={false} aria-label={label} placeholder={values.length ? "" : placeholder} value={text} onChange={(event) => setText(event.target.value)} onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === ",") {
            event.preventDefault();
            commit();
          } else if (event.key === "Backspace" && !text && values.length) {
            onChange(values.slice(0, -1));
          }
        }} />
    </label>
  );
}

/** One line of the Health section: a mark (good, bad, or neither), what was checked, what was found, and a way to fix it. */
export function HealthRow({ ok, title, text, action }: { ok: boolean | null; title: string; text: ReactNode; action?: ReactNode }) {
  return (
    <div className="health-row">
      <span className={`status ${ok === true ? "ok" : ok === false ? "bad" : "idle"}`}><Icon name={ok === true ? "checkCircle" : ok === false ? "xCircle" : "slashCircle"} /></span>
      <div className="text"><h2>{title}</h2><p className="selectable">{text}</p></div>{action ?? null}
    </div>
  );
}
