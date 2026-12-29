// The pieces the assistant's section of Settings is made of: her settings in the working copy, the
// part of the section that is open, a group of rows, a slider that says its value in words, a strip
// of choices, and what her three lists share (what she remembers, her reminders, the voice she
// knows): reading an answer that is no part of the working copy, and the box under a switch that
// such a list sits in. The lists change the daemon at once, not with Save changes.
import { useCallback, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { VoiceConfig } from "../../../../src/config";
import { Toggle } from "../../components/basics";
import { attempt } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { createStore } from "../../lib/store";
import { downloadVoice, stopDownload } from "../../lib/voice-list";
import { nameOf, type DownloadInfo, type PartId } from "../../lib/voice-panel";
import { useSettings } from "./draft";
import { Row } from "./fields";

/** Which part of the section is open. Kept outside the page, which is drawn anew after every save. */
export const herPlace = createStore({ part: "her" as PartId });
export const showPart = (part: PartId): void => herPlace.set({ part });

/** Her settings as they stand on the page, saved or not, and how to change some of them. `name` is what to call her in a text. */
export function useHer(): { v: Partial<VoiceConfig>; saved: Partial<VoiceConfig>; name: string; change(to: Partial<VoiceConfig>): void } {
  const { draft, loaded, edit } = useSettings();
  const v: Partial<VoiceConfig> = draft.config.voice ?? {};
  const change = useCallback((to: Partial<VoiceConfig>) => edit((d) => { d.config.voice = { ...d.config.voice, ...to } as VoiceConfig; }), [edit]);
  return { v, saved: loaded.config.voice ?? {}, name: nameOf(v.name), change };
}

/** One group of a part: what it is about in a word and a sentence, what belongs beside that, and its rows in a box. */
export function Group({ title, text, actions, plain, children }: { title: string; text?: ReactNode; actions?: ReactNode; /** The children bring their own boxes. */ plain?: boolean; children: ReactNode }) {
  const id = useId();
  return (
    <div className="voice-group" role="group" aria-labelledby={id}>
      <div className="voice-group-head"><div className="grow"><h2 id={id}>{title}</h2>{text ? <p>{text}</p> : null}</div>{actions}</div>
      {plain ? children : <div className="table-box">{children}</div>}
    </div>
  );
}

/** The settings that are a switch and nothing more. */
type SwitchKey = { [K in keyof VoiceConfig]-?: Exclude<VoiceConfig[K], undefined> extends boolean ? K : never }[keyof VoiceConfig];

/** A switch for one of her abilities. Some are on unless turned off (`usual`) and the others off unless turned on, as the daemon reads them. */
export function Ability({ name, title, text, usual = false }: { name: SwitchKey; title: string; text: ReactNode; usual?: boolean }) {
  const { v, change } = useHer();
  return <Row title={title} text={text}><Toggle checked={usual ? v[name] !== false : v[name] === true} onChange={(value) => change({ [name]: value })} label={title} /></Row>;
}

/**
 * A slider with its value in words beside its name. While it is dragged only the slider and its
 * words move; the setting takes the value when it is let go, or at each press of an arrow key.
 * `usual` is the value it has when nobody changed it: marked on the track, and one press away.
 */
export function Slider({ label, value, min, max, step, usual, words, figure, help, disabled, onCommit }: { label: string; value: number; min: number; max: number; step: number; usual: number; words: (value: number) => string; figure?: (value: number) => string; help?: ReactNode; disabled?: boolean; onCommit: (value: number) => void }) {
  const [moving, setMoving] = useState<number | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const commit = useRef(onCommit);
  commit.current = onCommit;
  // The browser's own "change" comes when the slider is let go, wherever the pointer is by then; React's onChange is every step of the way.
  useEffect(() => {
    const element = input.current!;
    const settled = () => { setMoving(null); commit.current(Number(element.value)); };
    element.addEventListener("change", settled);
    return () => element.removeEventListener("change", settled);
  }, []);
  const now = moving ?? value;
  const share = (at: number) => (Math.min(max, Math.max(min, at)) - min) / (max - min);
  const from = Math.min(share(now), share(usual)), to = Math.max(share(now), share(usual));
  const said = [words(now), figure?.(now)].filter(Boolean).join(", ");
  return (
    <div className={`her-slider${disabled ? " is-off" : ""}`}>
      <div className="her-slider-head">
        <label htmlFor={id}>{label}</label>
        <span className="her-slider-words">{words(now)}</span>
        {figure ? <span className="her-slider-figure num">{figure(now)}</span> : null}
      </div>
      <input ref={input} id={id} type="range" min={min} max={max} step={step} value={now} disabled={disabled} aria-valuetext={said} aria-describedby={help ? `${id}-help` : undefined}
        style={{ "--from": from, "--to": to, "--usual": share(usual) } as CSSProperties} onChange={(event) => setMoving(Number(event.target.value))} />
      <div className="her-slider-foot">
        {help ? <span className="grow" id={`${id}-help`}>{help}</span> : <span className="grow" />}
        {/* Always there, so nothing moves when the slider does. */}
        <button className="quiet small" style={{ visibility: now === usual || disabled ? "hidden" : undefined }} aria-label={`${label}: back to usual`} onClick={() => { onCommit(usual); input.current?.focus(); }}>Reset</button>
      </div>
    </div>
  );
}

/** A strip of choices of which one is taken: one Tab stop, the arrow keys move the choice. */
export function Segments<T extends string>({ label, items, value, onChange, disabled }: { label: string; items: { id: T; label: string; title?: string }[]; value: T; onChange: (id: T) => void; disabled?: boolean }) {
  const name = useId();
  return (
    <div className="her-segments" role="radiogroup" aria-label={label}>
      {items.map((item) => (
        <label key={item.id} title={item.title} className={item.id === value ? "on" : ""}>
          <input type="radio" name={name} checked={item.id === value} disabled={disabled} onChange={() => onChange(item.id)} /><span className="her-steady" data-text={item.label}>{item.label}</span>
        </label>
      ))}
    </div>
  );
}

/** Download, or Stop while it is under way: the button of a voice or a model that is not here. */
export function FetchButton({ id, name, download }: { id: string; name: string; download: DownloadInfo | null }) {
  return download
    ? <button className="small" aria-label={`Stop downloading ${name}`} onClick={() => void attempt(() => stopDownload(id))}>Stop</button>
    : <button className="small" aria-label={`Download ${name}`} onClick={() => void attempt(() => downloadVoice(id))}>Download</button>;
}

/** How far a download is, as a line along the bottom of its card or row. Nothing while it waits for its turn. */
export function FetchLine({ name, download }: { name: string; download: DownloadInfo | null }) {
  if (!download || download.waiting) return null;
  const share = download.progress;
  return <i className={`her-loading${share === null ? "" : " is-known"}`} role="progressbar" aria-label={`Downloading ${name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={share === null ? undefined : Math.round(share * 100)} style={share === null ? undefined : { width: `${share * 100}%` }} />;
}

/** Why the daemon refused, in its own words: it writes them for the user. */
export const reason = (err: unknown): string => String((err as Error)?.message ?? err);

export interface Answer<T> {
  /** What was read last. Null until the first answer has come. */
  answer: T | null;
  /** Why the last reading failed, when it did. */
  failed: string | null;
  /** Takes an answer that came back from a change, in place of reading again. */
  take(next: T): void;
  read(): Promise<void>;
}

/** One of the daemon's answers, read when the component is first shown and again on `read`. */
export function useAnswer<T>(path: string): Answer<T> {
  const [answer, setAnswer] = useState<T | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const shown = useRef(true);
  const take = useCallback((next: T) => { setAnswer(next); setFailed(null); }, []);
  const read = useCallback(async () => {
    try {
      const next = await bridge.get<T>(path);
      if (shown.current) take(next);
    } catch (err) {
      if (shown.current) setFailed(reason(err));
    }
  }, [path, take]);
  useEffect(() => {
    shown.current = true;
    void read();
    return () => { shown.current = false; };
  }, [read]);
  return { answer, failed, take, read };
}

/** The box under a switch. Until its answer has come it says so, and when it did not come it says why and offers to ask again. */
export function Panel({ label, ready, failed, retry, children }: { label: string; ready: boolean; failed: string | null; retry: () => void; children: ReactNode }) {
  return (
    <div className="voice-panel" role="group" aria-label={label}>
      {failed && !ready ? <div className="voice-panel-head"><p className="grow error-text" role="alert">{`This could not be read: ${failed}`}</p><button className="small" onClick={retry}>Try again</button></div>
        : !ready ? <p className="voice-none" role="status">Reading…</p>
        : children}
    </div>
  );
}
