// Settings, the assistant's section: what she was asked to remember, under the switch for it. The list is the
// daemon's (src/jarvis-memory.ts); a fact added, put in other words or forgotten here is changed
// at once, not with Save changes. What the daemon refuses (a secret, too long) is said beside the field.
import { useEffect, useRef, useState } from "react";
import { confirmAction, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { formatAgo } from "../../lib/format";
import type { Fact } from "../../../../src/jarvis-memory";
import { Panel, reason, useAnswer, useHer } from "./voice-parts";

/** GET /voice/memory: whether the saved settings have memory on, how many facts fit, how many go with a command, and the facts. */
interface MemoryView { enabled: boolean; max: number; sent: number; facts: Fact[] }

/** `on` is the switch as the page shows it, saved or not. */
export function VoiceMemory({ on }: { on: boolean }) {
  const { name } = useHer();
  const { answer, failed, take, read } = useAnswer<MemoryView>("/voice/memory");
  const [text, setText] = useState("");
  const [refused, setRefused] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; text: string; refused: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  // The fact whose Change button gets the focus back when its field closes.
  const back = useRef<string | null>(null);
  useEffect(() => {
    if (editing || !back.current) return;
    document.getElementById(`voice-fact-${back.current}`)?.focus();
    back.current = null;
  }, [editing]);
  const facts = answer?.facts ?? [];
  // With the switch off there is nothing to show, unless something is still kept: that is worth knowing, and removable.
  if (!on && !facts.length) return null;

  const send = async (path: string, body: unknown, refuse: (why: string) => void): Promise<boolean> => {
    setBusy(true);
    try {
      take(await bridge.post<MemoryView>(path, body));
      return true;
    } catch (err) {
      refuse(reason(err));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const add = async () => {
    if (!text.trim() || busy) return;
    if (await send("/voice/memory", { text }, setRefused)) { setText(""); setRefused(null); }
  };
  const close = (id: string) => { back.current = id; setEditing(null); };
  const save = async () => {
    if (!editing?.text.trim() || busy) return;
    const { id } = editing;
    if (await send("/voice/memory", { id, text: editing.text }, (why) => setEditing((now) => (now ? { ...now, refused: why } : now)))) close(id);
  };
  // A fact that is already gone was removed by voice meanwhile: the list is read again, and the toast says why nothing happened.
  const forget = (id: string) => void send("/voice/memory/forget", { id }, (why) => { toast(why, "error"); void read(); });
  const count = facts.length;
  return (
    <Panel label={`What ${name} remembers`} ready={answer !== null} failed={failed} retry={() => void read()}>
      <div className="voice-panel-head">
        <p className="grow">
          {!on ? "Memory is off, so she does not use these, but they are still kept. " : answer && !answer.enabled ? "She starts using these when you save. " : ""}
          {`${count ? `${count} of at most ${answer?.max ?? 200} kept` : `At most ${answer?.max ?? 200} are kept`}. Anything that looks like a password or a key is refused. Changes to this list apply at once.`}
        </p>
        {count ? <button className="small danger" disabled={busy} onClick={() => confirmAction("Forget everything?", `${name} deletes ${count === 1 ? "the one thing" : `all ${count} things`} she remembers. They cannot be brought back.`, "Forget everything", () => send("/voice/memory/forget", { all: true }, (why) => toast(why, "error")))}>Forget everything</button> : null}
      </div>
      {count ? (
        <ul className="voice-list">
          {facts.map((fact) => editing?.id === fact.id ? (
            <li key={fact.id}>
              <input autoFocus className="grow" aria-label="The same in other words" maxLength={300} value={editing.text} aria-invalid={editing.refused ? true : undefined} aria-describedby={editing.refused ? "voice-fact-refused" : undefined}
                onChange={(event) => setEditing({ id: fact.id, text: event.target.value, refused: null })}
                onKeyDown={(event) => { if (event.key === "Enter") void save(); else if (event.key === "Escape") { event.stopPropagation(); close(fact.id); } }} />
              <button className="small primary" disabled={busy || !editing.text.trim()} onClick={() => void save()}>Save</button>
              <button className="small" onClick={() => close(fact.id)}>Cancel</button>
              {editing.refused ? <p className="error-text" id="voice-fact-refused" role="alert">{editing.refused}</p> : null}
            </li>
          ) : (
            <li key={fact.id}>
              <span className="grow selectable">{fact.text}</span>
              <span className="voice-when">{formatAgo(fact.at)}</span>
              <button className="small" id={`voice-fact-${fact.id}`} aria-label={`Change: ${fact.text}`} disabled={busy} onClick={() => setEditing({ id: fact.id, text: fact.text, refused: null })}>Change</button>
              <button className="small" aria-label={`Forget: ${fact.text}`} disabled={busy} onClick={() => forget(fact.id)}>Forget</button>
            </li>
          ))}
        </ul>
      ) : <p className="voice-none">{`Nothing is kept yet. Say “${name}, remember that …”, or write it here.`}</p>}
      {on ? (
        <>
          <div className="voice-add">
            <input className="grow" aria-label="Something to remember" placeholder="Something to remember, such as “the tests need the database running first”" maxLength={300} value={text} aria-invalid={refused ? true : undefined} aria-describedby={refused ? "voice-memory-refused" : undefined}
              onChange={(event) => { setText(event.target.value); setRefused(null); }} onKeyDown={(event) => { if (event.key === "Enter") void add(); }} />
            <button disabled={busy || !text.trim()} onClick={() => void add()}>Remember</button>
          </div>
          {refused ? <p className="error-text" id="voice-memory-refused" role="alert">{refused}</p> : null}
        </>
      ) : null}
    </Panel>
  );
}
