// A calendar of a year: one square per day, weeks as columns, darker for busier days. Ported from
// Arc UI's activity-heatmap (MIT, Copyright (c) 2026 Elia Kuratli; ui/NOTICE.md), with its motion
// library replaced by CSS (styles/kit.css) and its colours by the theme's.
import { useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { Tip } from "./Tip";

export interface HeatDay {
  /** Local date, YYYY-MM-DD. */
  date: string;
  count: number;
  /** A second line for the bubble, such as "1 failed". */
  note?: string;
}

const DAY = 86_400_000;
const WEEKS = 53;
/** The whole wave of squares takes this long to pass, in ms. */
const WAVE = 420;
const LEVELS = [0, 1, 2, 3, 4];
// Dates are counted in UTC, where every day is as long as the next: no clock change moves a square.
const toUtc = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
const toIso = (time: number) => new Date(time).toISOString().slice(0, 10);
const plural = (n: number, unit: [string, string]) => `${n ? n.toLocaleString() : "No"} ${n === 1 ? unit[0] : unit[1]}`;

function calendar(days: HeatDay[], today: string) {
  const end = toUtc(today);
  // Weeks start on Monday, and the last column is the week today is in.
  const start = end - ((new Date(end).getUTCDay() + 6) % 7) * DAY - (WEEKS - 1) * 7 * DAY;
  const length = Math.round((end - start) / DAY) + 1;
  const counts = new Array<number>(length).fill(0);
  const notes = new Map<number, string>();
  for (const day of days) {
    const index = Math.round((toUtc(day.date) - start) / DAY);
    if (!(index >= 0 && index < length)) continue;
    counts[index]! += day.count;
    if (day.note) notes.set(index, day.note);
  }
  const max = Math.max(0, ...counts);
  const bounds = [Math.max(1, Math.ceil(max * 0.25)), Math.max(2, Math.ceil(max * 0.5)), Math.max(3, Math.ceil(max * 0.75))] as const;
  const levels = counts.map((n) => (n <= 0 ? 0 : n <= bounds[0] ? 1 : n <= bounds[1] ? 2 : n <= bounds[2] ? 3 : 4));
  const perLevel = LEVELS.map((level) => levels.filter((other) => other === level).length);
  const months: { col: number; label: string }[] = [];
  const name = new Intl.DateTimeFormat([], { month: "short", timeZone: "UTC" });
  for (let index = 0; index < length; index++) {
    const date = new Date(start + index * DAY);
    if (index === 0 || date.getUTCDate() === 1) months.push({ col: Math.floor(index / 7), label: name.format(date) });
  }
  // The month cut off at the start keeps its name only when there is room before the next.
  if (months.length > 1 && months[1]!.col - months[0]!.col < 3) months.shift();
  // The same at the end, where a name would run out of the picture.
  if (months.length && WEEKS - months.at(-1)!.col < 2) months.pop();
  return { start, length, counts, notes, levels, bounds, perLevel, months };
}

/** `label` names the grid; `today` is the last day shown; `onSelect` opens a day (click, or Enter on the focused one). */
export function Heatmap({ days, today, label, unit, onSelect }: { days: HeatDay[]; today: string; label: string; unit: [one: string, many: string]; onSelect: (date: string) => void }) {
  const root = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const model = useMemo(() => calendar(days, today), [days, today]);
  // The one day Tab stops at; the arrow keys move from it.
  const [stop, setStop] = useState<number | null>(null);
  const [tip, setTip] = useState<{ index: number; anchor: HTMLElement } | null>(null);
  // A level under the pointer in the legend is picked out on the grid; a click keeps it picked out.
  const [preview, setPreview] = useState<number | null>(null);
  const [pinned, setPinned] = useState<number | null>(null);
  const level = preview ?? pinned;

  const [one, many] = unit;
  const [a, b, c] = model.bounds;
  const ranges = [`no ${many}`, a === 1 ? `1 ${one}` : `1 to ${a} ${many}`, a + 1 === b ? `${b} ${many}` : `${a + 1} to ${b} ${many}`, b + 1 === c ? `${c} ${many}` : `${b + 1} to ${c} ${many}`, `more than ${c} ${many}`];

  const cellAt = (target: EventTarget | null) => {
    const anchor = (target as Element | null)?.closest?.<HTMLElement>("[data-day]");
    return anchor && grid.current?.contains(anchor) ? { index: Number(anchor.dataset.day), anchor } : null;
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const hit = cellAt(event.target);
    if (!hit) return;
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onSelect(toIso(model.start + hit.index * DAY)); return; }
    if (event.key === "Escape") { setTip(null); return; }
    const last = model.length - 1;
    const to = ({ ArrowUp: hit.index - 1, ArrowDown: hit.index + 1, ArrowLeft: hit.index - 7, ArrowRight: hit.index + 7, Home: 0, End: last } as Record<string, number>)[event.key];
    if (to === undefined) return;
    event.preventDefault();
    const next = grid.current?.querySelector<HTMLElement>(`[data-day="${Math.min(last, Math.max(0, to))}"]`);
    next?.focus();
    next?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };

  // 371 squares: drawn again only when the days change, not each time the bubble moves.
  const tabStop = Math.min(stop ?? model.length - 1, model.length - 1);
  const rows = useMemo(() => {
    const long = new Intl.DateTimeFormat([], { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
    return Array.from({ length: 7 }, (_, row) => (
      <div key={row} role="row" className="row">
        {Array.from({ length: WEEKS }, (_, col) => {
          const index = col * 7 + row;
          const wave = { "--wave": `${Math.round(((col + row) / (WEEKS + 5)) * WAVE)}ms` } as CSSProperties;
          if (index >= model.length) return <span key={col} className="cell none" aria-hidden="true" />;
          const note = model.notes.get(index);
          return <span key={col} role="gridcell" className="cell" style={wave} data-day={index} data-level={model.levels[index]} tabIndex={index === tabStop ? 0 : -1}
            aria-label={`${plural(model.counts[index]!, [one, many])}${note ? `, ${note}` : ""}, ${long.format(new Date(model.start + index * DAY))}`} />;
        })}
      </div>
    ));
  }, [model, tabStop, one, many]);

  const weekday = new Intl.DateTimeFormat([], { weekday: "short", timeZone: "UTC" });
  return (
    <div ref={root} className="kit-heat" style={{ "--weeks": WEEKS } as CSSProperties}>
      {/* It starts at its newest weeks when it does not fit (kit.css). */}
      <div className="scroller" onScroll={() => setTip(null)}>
        <div className="canvas">
          <div className="months" aria-hidden="true">{model.months.map((month) => <span key={month.col} style={{ "--col": month.col } as CSSProperties}>{month.label}</span>)}</div>
          <div className="weekdays" aria-hidden="true">{LEVELS.concat(5, 6).map((row) => <span key={row}>{row % 2 === 0 && row < 6 ? weekday.format(new Date(model.start + row * DAY)) : ""}</span>)}</div>
          <div ref={grid} role="grid" aria-label={label} aria-readonly="true" className="grid" data-picked={level ?? undefined}
            onPointerOver={(event) => { const hit = cellAt(event.target); if (hit) setTip(hit); }} onPointerLeave={() => setTip(null)}
            onFocus={(event) => { const hit = cellAt(event.target); if (hit) { setStop(hit.index); setTip(hit); } }} onBlur={() => setTip(null)}
            onKeyDown={onKeyDown} onClick={(event) => { const hit = cellAt(event.target); if (hit) onSelect(toIso(model.start + hit.index * DAY)); }}>
            {rows}
          </div>
        </div>
      </div>
      <div className="foot">
        <span className="grow truncate" aria-live="polite">{level === null ? "" : `${plural(model.perLevel[level]!, ["day", "days"])} with ${ranges[level]}`}</span>
        <span aria-hidden="true">Less</span>
        <span className="levels" role="group" aria-label="Pick out days by how busy they were">
          {LEVELS.map((n) => (
            <button key={n} className="quiet" data-level={n} aria-pressed={pinned === n} aria-label={`Days with ${ranges[n]}`} onClick={() => setPinned(pinned === n ? null : n)}
              onPointerEnter={() => setPreview(n)} onPointerLeave={() => setPreview(null)} onFocus={() => setPreview(n)} onBlur={() => setPreview(null)} />
          ))}
        </span>
        <span aria-hidden="true">More</span>
      </div>
      <Tip anchor={tip?.anchor ?? null} box={root}>
        {tip ? (
          <>
            <b>{plural(model.counts[tip.index] ?? 0, unit)}</b>
            <span>{[model.notes.get(tip.index), new Date(model.start + tip.index * DAY).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })].filter(Boolean).join(" · ")}</span>
          </>
        ) : null}
      </Tip>
    </div>
  );
}
