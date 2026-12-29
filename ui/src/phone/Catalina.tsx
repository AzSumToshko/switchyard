// Typing to the assistant from the phone: the conversation, her "shall I?" with its yes and no,
// and the box to write in, which stays at the bottom above the keyboard. She is shown under the
// name set on the computer. She can do here what the phone can do itself, and nothing more.
import { useEffect, useRef, useState } from "react";
import { canOpenLink } from "../lib/report";
import { useStore } from "../lib/store";
import { Glyph, ICONS, Sheet } from "./parts";
import { go, openTask, setMoreTab, setOpen, type Ui } from "./state";
import { answerVoice, askVoice, readVoice, voice, type VoiceCard, type VoiceExchange } from "./voice";

const SPARK = ["M12 4v3", "M12 17v3", "M4 12h3", "M17 12h3", "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z"];
const EXAMPLES = ["What is running?", "What needs me?", "Stop everything"];

/** Opens what she was asked to show: a task, or the page the phone has for it. */
function show(target: string): void {
  if (target.startsWith("task:")) return void openTask(target.slice(5));
  if (target === "map" || target === "usage") return go(target);
  if (target === "tasks") return go("now");
  go("more");
  setMoreTab(target === "schedules" ? "schedules" : target === "history" ? "history" : "day");
}

/** The way in, at the top of Now. While she waits for a yes it says what she asked. */
export function VoiceEntry({ s }: { s: Ui }) {
  const v = s.state!.voice;
  if (!v?.enabled) return null;
  return (
    <button className={"voice-entry" + (v.pending ? " attn" : "")} onClick={() => setOpen({ kind: "voice", id: "voice" })}>
      <Glyph paths={SPARK} /><span className="grow one">{v.pending ? v.name + " asks: " + v.pending : "Ask " + v.name}</span><Glyph paths={ICONS.right} />
    </button>
  );
}

/** The rest of an answer: what the computer would show on her display. Words from a model and from web pages, drawn as they are. */
function Shown({ card }: { card: VoiceCard }) {
  return (
    <div className="msg text shown">
      {card.title ? <b>{card.title}</b> : null}
      {card.facts.length ? <dl>{card.facts.map((fact, index) => <div key={index}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>)}</dl> : null}
      {card.text ? <div>{card.text.replace(/\*\*([^*\n]+)\*\*/g, "$1")}</div> : null}
      {card.sources.filter((source) => source.url.startsWith("https://") && canOpenLink(source.url)).map((source) => <button key={source.url} className="more" onClick={() => window.open(source.url, "_blank", "noopener")}>{source.title}</button>)}
    </div>
  );
}

function Said({ one, name }: { one: VoiceExchange; name: string }) {
  const target = one.show;
  return (
    <>
      <div className="msg user">{one.text}</div>
      {one.state === "thinking" ? <div className="msg text wait-note" role="status">{name + " is thinking…"}</div>
        : <div className={"msg text" + (one.state === "refused" || one.state === "failed" ? " off" : "")}>{one.reply}</div>}
      {one.card ? <Shown card={one.card} /> : null}
      {target ? <button className="b open" onClick={() => show(target)}>{target.startsWith("task:") ? "Open the task" : "Open it"}</button> : null}
    </>
  );
}

export function VoiceSheet({ s }: { s: Ui }) {
  const { view, until, error, text, sending } = useStore(voice, (state) => state);
  const end = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(Date.now());
  const lively = Boolean(view?.busy || view?.pending);
  const name = view?.name ?? s.state!.voice?.name ?? "The assistant";
  useEffect(() => {
    void readVoice();
    const timer = setInterval(() => { setNow(Date.now()); if (!document.hidden) void readVoice(); }, lively ? 1000 : 4000);
    return () => clearInterval(timer);
  }, [lively]);
  const last = view?.exchanges.at(-1);
  const pending = view?.pending && until > now ? view.pending : null;
  // The newest line stays in sight as answers come in.
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [last?.id, last?.state, Boolean(pending), error]);
  // The phone's keyboard makes the page shorter; what was said last stays in sight above it.
  useEffect(() => {
    const stay = () => end.current?.scrollIntoView({ block: "end" });
    addEventListener("resize", stay);
    return () => removeEventListener("resize", stay);
  }, []);
  // Her question lapses after half a minute; it is asked again with the same words.
  const lapsed = last?.state === "asked" && !pending ? last : null;
  const send = () => void askVoice(text);
  const usable = view?.enabled === true;
  const composer = usable ? (
    <form className="say" onSubmit={(event) => { event.preventDefault(); send(); }}>
      <textarea rows={1} value={text} placeholder={"Write to " + name} aria-label={"Write to " + name} enterKeyHint="send" maxLength={2000}
        onChange={(event) => voice.set({ text: event.target.value })} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send(); } }} />
      <button className="b go" type="submit" aria-label="Send" disabled={!text.trim() || sending || view.busy}><Glyph paths={ICONS.up} /></button>
    </form>
  ) : null;
  return (
    <Sheet title={name} actions={composer}>
      {!view ? <div className="empty">{error ? <><div className="t">She cannot be reached</div><div className="m" style={{ marginTop: "8px" }}>{error}</div><div className="btns"><button className="b" onClick={() => void readVoice()}>Try again</button></div></> : "Loading…"}</div>
        : !usable ? <div className="empty"><div className="t">{name + " is turned off"}</div><div className="m" style={{ marginTop: "8px" }}>She is turned on at the computer, in Settings.</div></div>
        : <>
          {view.exchanges.length ? null : <div className="empty"><div className="t">{"Ask " + name}</div>
            <div className="m" style={{ marginTop: "8px" }}>How things are going, or to start, message, pause or stop work. She answers here in writing; nothing is said aloud on the computer.</div>
            <div className="chips" style={{ marginTop: "16px", justifyContent: "center" }}>{EXAMPLES.map((example) => <button key={example} className="chip" onClick={() => void askVoice(example)}>{example}</button>)}</div></div>}
          <div className="chat">{view.exchanges.map((one) => <Said key={one.id} one={one} name={name} />)}</div>
          {pending ? <div className="btns" role="group" aria-label={pending.question}><button className="b" disabled={sending} onClick={() => void answerVoice(false)}>No</button><button className="b go" disabled={sending} onClick={() => void answerVoice(true)}>{"Yes (" + Math.max(1, Math.ceil((until - now) / 1000)) + ")"}</button></div> : null}
          {lapsed ? <div className="lapsed"><div className="m">That question has lapsed. Nothing was done.</div><button className="more" onClick={() => void askVoice(lapsed.text)}>Ask again</button></div> : null}
          {error ? <div className="m bad" role="alert" style={{ marginTop: "12px" }}>{error}</div> : null}
          <div ref={end} />
        </>}
    </Sheet>
  );
}
