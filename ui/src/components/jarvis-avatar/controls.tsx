// The buttons that go with Jarvis's picture, the same in the sidebar and in its own window: the
// two answers to a question, named after what they do; the time a question still waits; "Stop
// speaking"; and "Hold to talk".
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { bridge } from "../../lib/bridge";
import { useStore } from "../../lib/store";
import { useName, voice } from "../../lib/voice";
import { Icon } from "../icons";
import { answersOf, secondsLeft } from "./words";

/** How long the yes waits after a question appears, or is asked again. */
export const SETTLE_MS = 1000;

/** What tells one asking of a question from another: a new question, a new time limit, or a spoken answer refused. */
interface Asked {
  question: string;
  action?: string | null;
  expiresAt?: number | null;
  refused?: string | null;
}

/**
 * The two answers to an open question (`pending.action` says what it is about). Full-height
 * buttons: they decide something. The yes can be pressed only a moment (SETTLE_MS) after the
 * question appears: the display window comes up on top, unasked, where the user may be about to
 * click something else, and that question can be an agent's request to act. The phone waits the same.
 */
export function AnswerButtons({ pending, onAnswer }: { pending: Asked; onAnswer: (yes: boolean) => void }) {
  const answers = answersOf(pending.action);
  const asked = `${pending.question}\0${pending.expiresAt ?? ""}\0${pending.refused ?? ""}`;
  const [settled, setSettled] = useState<string | null>(null);
  useEffect(() => {
    setSettled(null);
    const timer = setTimeout(() => setSettled(asked), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [asked]);
  return (
    <div className="jarvis-answers">
      <button className="primary" disabled={settled !== asked} onClick={() => settled === asked && onAnswer(true)}>{answers.yes}</button>
      <button onClick={() => onAnswer(false)}>{answers.no}</button>
    </div>
  );
}

/** How long a question still waits, counted down by this page's clock set right by the daemon's. */
export function Waits({ until, short }: { until: number; short?: boolean }) {
  const skew = useStore(voice, (s) => s.skew);
  const name = useName();
  const [, again] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => again((n) => n + 1), 500);
    return () => clearInterval(timer);
  }, []);
  // A timer is not read out at every tick; the question beside it is.
  const left = secondsLeft(until, Date.now() - skew);
  return <span className="jarvis-waits" role="timer" aria-live="off" title={`${name} waits this long for your answer`}>{short ? `${left} s` : `${left} s left`}</span>;
}

/** Shown exactly while something is being said (`status.speaking`). `plain` leaves the sign out, where the words alone have to fit beside others. */
export function StopSpeaking({ onStop, plain }: { onStop: () => void; plain?: boolean }) {
  const name = useName();
  return <button className="small jarvis-stop" title={`${name} stops talking at once`} onClick={onStop}>{plain ? null : <Icon name="stop" size={12} />}Stop speaking</button>;
}

/** Push-to-talk lasts as long as the button is held, wherever the pointer goes meanwhile. Space or Enter held down does the same. */
export function HoldToTalk({ disabled, onHeld }: { disabled: boolean; onHeld?: (held: boolean) => void }) {
  const [held, setHeld] = useState(false);
  const holding = useRef(false);
  const talk = (on: boolean) => {
    if (holding.current === on) return;
    holding.current = on;
    setHeld(on);
    onHeld?.(on);
    void bridge.post("/voice/ptt", { on }).catch(() => {});
  };
  // Taken off the page while held (Jarvis was turned off): the microphone must not stay open.
  useEffect(() => () => { if (holding.current) void bridge.post("/voice/ptt", { on: false }).catch(() => {}); }, []);
  const key = (on: boolean) => (event: KeyboardEvent) => {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    if (!event.repeat) talk(on);
  };
  return (
    // Not disabled while it is held: a disabled button hears nothing of the release.
    <button className={`small jarvis-hold${held ? " on" : ""}`} disabled={disabled && !held} aria-pressed={held} title="Hold while you speak. No need to say her name."
      onPointerDown={(event) => { if (event.button !== 0) return; event.currentTarget.setPointerCapture(event.pointerId); talk(true); }}
      onPointerUp={() => talk(false)} onPointerCancel={() => talk(false)} onKeyDown={key(true)} onKeyUp={key(false)} onBlur={() => talk(false)}>
      <Icon name="mic" size={14} />Hold to talk
    </button>
  );
}
