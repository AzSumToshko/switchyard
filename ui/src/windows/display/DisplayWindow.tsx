// Her display: beside what she says, the rest of the answer. A list, figures, steps, what she
// found on the web with where she found it, or what a task came back with. The daemon says when
// it is on the screen (src/jarvis-display.ts) and the app opens and closes the window
// (app/src/display_window.rs). Words on a card come from models, web pages and agents: they are
// drawn as text, and a page is opened only by pressing on it.
import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react";
import { IconButton } from "../../components/basics";
import { Icon } from "../../components/icons";
import { AnswerButtons, StopSpeaking, Waits } from "../../components/jarvis-avatar/controls";
import { JarvisAvatar, useAvatar } from "../../components/jarvis-avatar/JarvisAvatar";
import { answersOf, FACES, refusedNote } from "../../components/jarvis-avatar/words";
import { Markdown } from "../../components/Markdown";
import { bridge } from "../../lib/bridge";
import { agentName, formatClock } from "../../lib/format";
import { useStore } from "../../lib/store";
import { takeStatus, useName, useVoiceReading, voice, type VoiceStatus } from "../../lib/voice";
import { display, hostOf, plainText, readCards, shownCard, whence, type Card } from "./cards";

const send = (path: string, body?: unknown) => void bridge.post<VoiceStatus>(path, body).then((answer) => { if (answer?.state) takeStatus(answer); }).catch(() => {});
const close = () => void bridge.post("/voice/display", { open: false }).catch(() => {});

/** The bar moves the window; the buttons on it do not. It has to be asked for while the button is down. */
const drag = (event: PointerEvent) => {
  if (event.button === 0 && !(event.target as Element).closest("button")) void bridge.invoke("plugin:window|start_dragging", { label: "display" });
};

function Sources({ card }: { card: Card }) {
  const there = card.sources.flatMap((source) => { const host = hostOf(source.url); return host ? [{ ...source, host }] : []; });
  if (!there.length) return null;
  return (
    <section className="display-sources" aria-label="Where this was found">
      <h2>Found at</h2>
      {there.map((source) => (
        <button key={source.url} className="quiet" title={source.url} onClick={() => void bridge.invoke("open_link", { url: source.url })?.catch(() => {})}>
          <Icon name="globe" size={14} /><span className="truncate">{source.title}</span><span className="display-host">{source.host}</span>
        </button>
      ))}
    </section>
  );
}

function CardBody({ card }: { card: Card }) {
  const working = card.state === "working";
  return (
    <article className={`display-card is-${card.state}`} lang={card.lang} aria-busy={working}>
      <div className="display-kind"><span>{whence(card, agentName)}</span><span className="num">{formatClock(card.at)}</span></div>
      <h1>{card.title || card.asked}</h1>
      {card.asked && card.asked !== card.title ? <p className="display-asked">“{card.asked}”</p> : null}
      {card.facts.length ? <dl className="display-facts">{card.facts.map((fact, index) => <div key={index}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>)}</dl> : null}
      {working ? <div className="display-waiting" aria-hidden="true"><i /><i /><i /></div> : null}
      {card.text ? <Markdown source={card.text} /> : null}
      <Sources card={card} />
    </article>
  );
}

/** Her open question, with its two answers: here too, as a yes said out loud may not have been taken. */
function Question({ status }: { status: VoiceStatus }) {
  const pending = status.pending!;
  const answers = answersOf(pending.action);
  const why = refusedNote(pending.refused, answers.yes);
  return (
    <section className="display-question" aria-label="Her question">
      <p>{pending.question}</p>
      {why ? <p className="display-why">{why}{pending.refused === "unlearned" ? <> <button className="link" onClick={() => void bridge.invoke("open_main", { view: "settings:voice:hearing" })}>Learn my voice</button></> : null}</p> : null}
      <div className="row"><AnswerButtons action={pending.action} onAnswer={(yes) => send("/voice/confirm", { yes })} />{pending.expiresAt ? <Waits until={pending.expiresAt} /> : null}</div>
    </section>
  );
}

export function DisplayWindow() {
  useVoiceReading();
  useEffect(readCards, []);
  const status = useStore(voice, (s) => s.status);
  const view = useStore(display, (s) => s.view);
  const avatar = useAvatar();
  const name = useName();
  const [turned, setTurned] = useState<{ at: number; id: number } | null>(null);
  const [copied, setCopied] = useState<number | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const { card, index, count } = shownCard(view, turned);
  const asking = Boolean(status?.pending);
  const turn = useCallback((by: number) => {
    const next = view?.cards[index + by];
    if (view && next) setTurned({ at: view.at, id: next.id });
  }, [view, index]);

  useEffect(() => { document.title = name; }, [name]);
  // Another card starts at its top.
  useEffect(() => { body.current?.scrollTo({ top: 0 }); }, [card?.id]);
  // It came up for a question only: with the question answered or lapsed there is nothing left on it.
  const asked = useRef(false);
  useEffect(() => {
    if (asking) asked.current = true;
    else if (asked.current) { asked.current = false; if (view?.question) close(); }
  }, [asking, view?.question]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
      else if (event.key === "ArrowLeft" && !event.altKey && !event.ctrlKey) turn(-1);
      else if (event.key === "ArrowRight" && !event.altKey && !event.ctrlKey) turn(1);
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [turn]);
  useEffect(() => {
    if (copied === null) return;
    const timer = setTimeout(() => setCopied(null), 1600);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = (one: Card) => void navigator.clipboard.writeText(plainText(one)).then(() => setCopied(one.id), () => {});
  // A question by itself is not shown over an older card, which has nothing to do with it.
  const only = Boolean(view?.question);
  return (
    <div className={`display is-${avatar.state}${only && asking ? " is-asking" : ""}`}>
      <header className="display-bar" onPointerDown={drag}>
        <JarvisAvatar avatar={avatar} size={30} drawn />
        <div className="grow"><strong className="truncate">{name}</strong><span className="display-state" role="status">{FACES[avatar.state].title}</span></div>
        {count > 1 && !only ? (
          <div className="display-turn" role="group" aria-label="Cards">
            <IconButton icon="chevronLeft" label="The one before" disabled={index <= 0} onClick={() => turn(-1)} />
            <span className="num">{index + 1} of {count}</span>
            <IconButton icon="chevronRight" label="The next one" disabled={index >= count - 1} onClick={() => turn(1)} />
          </div>
        ) : null}
        <IconButton icon="x" label="Close" onClick={close} />
      </header>
      {only && asking ? null : (
        <main className="display-scroll" ref={body} tabIndex={0} aria-label="What she shows">
          {card && !only ? <CardBody key={card.id} card={card} /> : only || !view ? null : <p className="display-empty">Nothing to show yet. Ask {name} something.</p>}
        </main>
      )}
      {asking ? <Question status={status!} /> : null}
      {(card && !only) || status?.speaking ? (
        <footer className="display-foot">
          {card && !only && card.state !== "working" ? <button className="small" onClick={() => copy(card)}><Icon name={copied === card.id ? "check" : "copy"} size={14} />{copied === card.id ? "Copied" : "Copy"}</button> : null}
          {card?.taskId && !only ? <button className="small" onClick={() => void bridge.invoke("open_main", { view: `task:${card.taskId}` })}><Icon name="open" size={14} />Open the task</button> : null}
          <span className="grow" />
          {status?.speaking ? <StopSpeaking onStop={() => send("/voice/stop")} /> : null}
        </footer>
      ) : null}
    </div>
  );
}
