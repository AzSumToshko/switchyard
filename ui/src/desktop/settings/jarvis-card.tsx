// The parts of Jarvis's block in the sidebar that hold words: the conversation so far, the
// question that waits for an answer, and the field for typing to it instead of speaking.
// The block itself is VoiceBlock in ./voice.tsx; the daemon does the work (src/jarvis.ts).
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { AnswerButtons } from "../../components/jarvis-avatar/controls";
import { answersOf, refusedNote, talkOf, type Exchange } from "../../components/jarvis-avatar/words";
import { Icon } from "../../components/icons";
import { bridge } from "../../lib/bridge";
import { useStore } from "../../lib/store";
import { voice, type VoiceStatus } from "../../lib/voice";

/** A typed command that has no answer yet: `at` is on the daemon's clock. */
export interface Sent { text: string; at: number }

/** A typed command is taken as answered when an exchange came after it, or when this long has passed with none. */
export const SENT_MS = 90_000;

/** Whether the typed command still waits for its answer. */
export function unanswered(sent: Sent | null, status: VoiceStatus | null, now: number): sent is Sent {
  return Boolean(sent) && now - sent!.at < SENT_MS && (status?.recent?.at(-1)?.at ?? 0) < sent!.at;
}

function Turn({ item, old, last }: { item: Exchange; old: boolean; last: boolean }) {
  // Only the newest is shown in full; an older one that is cut short has the rest in its tooltip.
  return (
    <div className={`voice-turn${old ? " is-earlier" : ""}${last ? " is-last" : ""}`}>
      <p className="voice-heard" title={last ? undefined : item.heard}>{`“${item.heard}”`}</p>
      <p className="voice-reply" title={last ? undefined : item.reply}>{item.reply}</p>
      {item.deed ? <span className="voice-deed">{item.deed}</span> : null}
    </div>
  );
}

/**
 * The conversation: the exchanges of the last two minutes, the newest at the bottom and in sight.
 * When nothing was said for that long they fold into one line, "Earlier", which opens them again.
 */
export function JarvisTalk({ status, sent }: { status: VoiceStatus; sent: Sent | null }) {
  const skew = useStore(voice, (s) => s.skew);
  const [open, setOpen] = useState(false);
  const [, again] = useState(0);
  const talk = talkOf(status, Date.now() - skew);
  const waiting = talk.open ?? sent?.text ?? null;
  const shown = open ? [...talk.earlier, ...talk.going] : talk.going;
  const log = useRef<HTMLDivElement>(null);
  // An exchange leaves the conversation by the clock: nothing else happens at that moment.
  useEffect(() => {
    if (talk.until === null) return;
    const timer = setTimeout(() => again((n) => n + 1), Math.max(50, talk.until - (Date.now() - skew) + 20));
    return () => clearTimeout(timer);
  }, [talk.until, skew]);
  const newest = shown.at(-1)?.at ?? 0;
  useLayoutEffect(() => { if (log.current) log.current.scrollTop = log.current.scrollHeight; }, [newest, shown.length, waiting, open]);
  if (!talk.earlier.length && !shown.length && !waiting) return null;
  return (
    <div className="voice-talk">
      {talk.earlier.length ? (
        <button className="quiet small voice-earlier" aria-expanded={open} title={open ? "Fold away what was said earlier" : "Show what was said earlier"} onClick={() => setOpen(!open)}>
          <Icon name={open ? "chevronDown" : "chevronRight"} size={12} />Earlier<span className="count">{talk.earlier.length}</span>
        </button>
      ) : null}
      {shown.length || waiting ? (
        // Reachable by keyboard, so it can be scrolled with the arrow keys.
        <div className="voice-log" ref={log} role="log" aria-label="What you and Jarvis said" tabIndex={0}>
          {shown.map((item, index) => <Turn key={`${item.at}.${index}`} item={item} old={index < shown.length - talk.going.length} last={index === shown.length - 1 && !waiting} />)}
          {waiting ? <div className="voice-turn is-last"><p className="voice-heard">{`“${waiting}”`}</p></div> : null}
        </div>
      ) : null}
    </div>
  );
}

/** The question that waits: what was heard, what Jarvis asks, why a spoken yes did not count, and the two answers. */
export function JarvisAsk({ status, onAnswer }: { status: VoiceStatus; onAnswer: (yes: boolean) => void }) {
  const pending = status.pending;
  if (!pending) return null;
  const heard = status.recent?.at(-1)?.reply === pending.question ? status.recent.at(-1)!.heard : null;
  const refused = refusedNote(pending.refused, answersOf(pending.action).yes);
  return (
    <div className="voice-ask" role="group" aria-label="Jarvis asks">
      {/* A long question is not cut short: it scrolls, and the answers stay in sight under it. */}
      <div className="voice-ask-text" role="status" aria-live="polite">
        {/* In place of what was heard, and first: it is the news, and in sight however long the question under it is. */}
        {refused ? <p className="jarvis-refused">{refused}</p> : heard ? <p className="voice-heard">{`“${heard}”`}</p> : null}
        <p>{pending.question}</p>
      </div>
      <AnswerButtons action={pending.action} onAnswer={onAnswer} />
    </div>
  );
}

/** One line to write to Jarvis in: the owner's own words, with no wake word and no microphone. Enter sends. */
export function JarvisType({ waiting, onSent }: { waiting: boolean; onSent: (text: string) => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    const words = text.trim();
    if (!words || busy) return;
    setBusy(true);
    setError(null);
    setText("");
    try {
      await bridge.post("/voice/command", { text: words });
      onSent(words);
    } catch (err) {
      // What was written is put back, unless something new was typed meanwhile.
      setText((now) => now || words);
      setError((err as Error)?.message || "Jarvis did not take that.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="voice-type" onSubmit={(event: FormEvent) => { event.preventDefault(); void send(); }}>
      <div className="voice-type-row">
        <input type="text" value={text} maxLength={2000} placeholder="Type to Jarvis" aria-label="Type to Jarvis" aria-invalid={error ? true : undefined} enterKeyHint="send" autoComplete="off" spellCheck={false}
          onChange={(event) => { setText(event.target.value); setError(null); }}
          // Enter sends, but not the Enter that only picks a word while one is being composed (Bulgarian by phonetic keyboard, Chinese, …).
          onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }} />
        {busy || waiting
          ? <span className="voice-type-busy" role="status" aria-label="Jarvis is working on it"><span className="spinner" /></span>
          : <button type="submit" className="quiet small icon-button" title="Send to Jarvis (Enter)" aria-label="Send to Jarvis" disabled={!text.trim()}><Icon name="arrowUp" size={14} /></button>}
      </div>
      {error ? <p className="voice-error" role="alert">{error}</p> : null}
    </form>
  );
}
