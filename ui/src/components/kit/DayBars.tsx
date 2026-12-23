// Stacked bars, one per day, with a readout: the bar under the pointer (or the one the arrow keys
// are on) gets a ring, the others step back, and one bubble says what it is made of. The ideas are
// from bencho's stacked-bars and Arc UI's bar-chart (both MIT, ui/NOTICE.md); the bars are the
// ones this page had.
import { useRef, useState, type KeyboardEvent } from "react";
import { Tip } from "./Tip";

export interface BarPart {
  /** Names its colour: a class of the stylesheet ("claude", "codex"). */
  id: string;
  label: string;
  value: number;
}
export interface Bar {
  key: string;
  /** The whole date, for the readout. */
  label: string;
  /** What stands under the bar. */
  short: string;
  /** From the top of the bar down. */
  parts: BarPart[];
}

const sum = (bar: Bar) => bar.parts.reduce((total, part) => total + part.value, 0);

export function DayBars({ bars, label, format }: { bars: Bar[]; label: string; format: (value: number) => string }) {
  const root = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ index: number; anchor: HTMLElement } | null>(null);
  const [stop, setStop] = useState(bars.length - 1);
  const max = Math.max(1, ...bars.map(sum));
  const current = at ? bars[at.index] : undefined;
  const total = current ? sum(current) : 0;

  const show = (index: number, day: HTMLElement) => setAt({ index, anchor: day.querySelector<HTMLElement>(".day-bar") ?? day });
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") { setAt(null); return; }
    const days = [...event.currentTarget.querySelectorAll<HTMLElement>(".day")];
    const from = days.indexOf(document.activeElement as HTMLElement);
    const to = ({ ArrowLeft: from - 1, ArrowRight: from + 1, Home: 0, End: days.length - 1 } as Record<string, number>)[event.key];
    if (from < 0 || to === undefined) return;
    event.preventDefault();
    days[Math.min(days.length - 1, Math.max(0, to))]?.focus();
  };
  return (
    <div ref={root} className={`kit-bars ${at ? "reading" : ""}`}>
      <div className="days" role="group" aria-label={label} onPointerLeave={() => setAt(null)} onBlur={() => setAt(null)} onKeyDown={onKeyDown}>
        {bars.map((bar, index) => {
          const all = sum(bar);
          return (
            <div key={bar.key} className={`day ${at?.index === index ? "on" : ""}`} role="img" tabIndex={index === Math.min(stop, bars.length - 1) ? 0 : -1}
              aria-label={`${bar.label}: ${all ? `${format(all)}, ${bar.parts.map((part) => `${part.label} ${format(part.value)}`).join(", ")}` : "nothing"}`}
              onPointerEnter={(event) => show(index, event.currentTarget)} onFocus={(event) => { setStop(index); show(index, event.currentTarget); }}>
              <div className="day-bar">{bar.parts.map((part) => <i key={part.id} className={part.id} style={{ height: `${(part.value / max) * 100}%` }} />)}</div>
              <div className="num">{all ? format(all) : "–"}</div>
              <div className="faint">{bar.short}</div>
            </div>
          );
        })}
      </div>
      <Tip anchor={at?.anchor ?? null} box={root} beside>
        {current ? (
          <>
            <span className="line"><span className="grow">{current.label}</span><b className="num">{total ? format(total) : "Nothing"}</b></span>
            {total ? current.parts.toSorted((x, y) => y.value - x.value).map((part) => (
              <span key={part.id} className="line"><i className={`sw ${part.id}`} /><span className="grow">{part.label}</span><span className="num">{`${Math.round((part.value / total) * 100)}%`}</span><b className="num">{format(part.value)}</b></span>
            )) : null}
          </>
        ) : null}
      </Tip>
    </div>
  );
}
