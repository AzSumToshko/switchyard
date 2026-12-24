// Settings, the assistant's section: the reminders she will say, soonest first, under the switch for them. The
// list is the daemon's (src/jarvis-reminders.ts); adding one and cancelling one happen at once,
// not with Save changes. Why the daemon refused one (no text, a time that has passed) is said beside the fields.
import { useState } from "react";
import { toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { formatSpan } from "../../lib/format";
import { useNow } from "../../lib/store";
import type { Reminder } from "../../../../src/jarvis-reminders";
import { Panel, reason, useAnswer, useHer } from "./voice-parts";

/** GET /voice/reminders. Adding one also answers with `say`: the words she would confirm it with. */
interface RemindersView { enabled: boolean; reminders: Reminder[]; say?: string }

const two = (n: number) => String(n).padStart(2, "0");
/** A moment as a date-time field holds it, and as POST /voice/reminders takes it: local, YYYY-MM-DDTHH:MM. */
const fieldTime = (at: number) => { const d = new Date(at); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`; };

/** "Today at 19:00", "Tomorrow at 09:00", "Monday, 28 December at 08:30": the day in words, the time as this computer writes times. */
export function writtenTime(at: number, now: number): string {
  const date = new Date(at);
  const days = Math.round((new Date(at).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 86_400_000);
  const day = days === 0 ? "Today" : days === 1 ? "Tomorrow"
    : date.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", ...(date.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }) });
  return `${day} at ${date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

/** `on` is the switch as the page shows it, saved or not. */
export function VoiceReminders({ on }: { on: boolean }) {
  const { name } = useHer();
  const { answer, failed, take, read } = useAnswer<RemindersView>("/voice/reminders");
  const now = useNow();
  const [text, setText] = useState("");
  const [when, setWhen] = useState("");
  const [refused, setRefused] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const list = [...(answer?.reminders ?? [])].sort((a, b) => a.at - b.at);
  // With the switch off there is nothing to show, unless some are still waiting: they can be cancelled here.
  if (!on && !list.length) return null;

  const send = async (path: string, body: unknown, refuse: (why: string) => void): Promise<RemindersView | undefined> => {
    setBusy(true);
    try {
      const next = await bridge.post<RemindersView>(path, body);
      take(next);
      return next;
    } catch (err) {
      refuse(reason(err));
      return undefined;
    } finally {
      setBusy(false);
    }
  };
  const add = async () => {
    if (!text.trim() || !when || busy) return;
    // She reads a reminder in the language it is written in, as she does everything else she says.
    const made = await send("/voice/reminders", { text, at: when, lang: /[Ѐ-ӿ]/.test(text) ? "bg" : "en" }, setRefused);
    if (!made) return;
    setText("");
    setWhen("");
    setRefused(null);
    toast("Reminder added");
  };
  // One that is already gone was said or cancelled meanwhile: the list is read again.
  const cancel = (id: string) => void send("/voice/reminders/cancel", { id }, (why) => { toast(why, "error"); void read(); });
  // The settings that are saved decide whether one can be added: the daemon refuses while reminders are off there.
  const saved = answer?.enabled === true;
  return (
    <Panel label="Reminders" ready={answer !== null} failed={failed} retry={() => void read()}>
      <div className="voice-panel-head">
        <p className="grow">
          {!on ? "Reminders are off, so these will not be said. " : ""}
          {"She says each one at its time; one she missed by more than ten minutes is shown as a notification instead. Changes to this list apply at once."}
        </p>
      </div>
      {list.length ? (
        <ul className="voice-list">
          {list.map((one) => (
            <li key={one.id}>
              <span className="voice-due"><b>{writtenTime(one.at, now)}</b><span className="voice-when">{one.at > now ? `in ${formatSpan(one.at - now)}` : "due now"}</span></span>
              <span className="grow selectable">{one.text}</span>
              <button className="small" aria-label={`Cancel the reminder: ${one.text}`} disabled={busy} onClick={() => cancel(one.id)}>Cancel</button>
            </li>
          ))}
        </ul>
      ) : <p className="voice-none">{`No reminders are waiting. Say “${name}, remind me at seven to …”, or add one here.`}</p>}
      {on && saved ? (
        <>
          <div className="voice-add">
            <input className="grow" aria-label="What to remind you of" placeholder="What to remind you of" maxLength={300} value={text} onChange={(event) => { setText(event.target.value); setRefused(null); }} onKeyDown={(event) => { if (event.key === "Enter") void add(); }} />
            <input type="datetime-local" aria-label="When" min={fieldTime(now)} value={when} aria-invalid={refused ? true : undefined} aria-describedby={refused ? "voice-reminder-refused" : undefined} onChange={(event) => { setWhen(event.target.value); setRefused(null); }} onKeyDown={(event) => { if (event.key === "Enter") void add(); }} />
            <button disabled={busy || !text.trim() || !when} onClick={() => void add()}>Add</button>
          </div>
          {refused ? <p className="error-text" id="voice-reminder-refused" role="alert">{refused}</p> : null}
        </>
      ) : on ? <p className="voice-none">Save changes to turn reminders on. Then one can be added here.</p> : null}
    </Panel>
  );
}
