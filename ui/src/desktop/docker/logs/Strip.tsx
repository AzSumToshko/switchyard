// How many lines there were over time, over the lines themselves: errors and warnings in their
// colours, what is searched for as a mark on top, and a frame around what is in sight. A click or
// a drag goes there.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKey, type PointerEvent as ReactPointer } from "react";
import { Icon } from "../../../components/icons";
import { plural, span } from "../format";
import { columnAt, density, indexAmong, type Column } from "./lay";
import type { LogModel } from "./model";
import { clockOf, dateOf } from "./text";

/** A bar and the room beside it are at least so wide; few of them are drawn wider, to fill the strip. */
const LEAST = 4;
const WIDEST = 14;
const HIGH = 32;
/** New lines are counted in so often, not with each of them. */
const EVERY_MS = 500;

const path = (columns: Column[], from: number, pitch: number, high: (column: Column) => [number, number]): string => {
  let line = "";
  for (let at = 0; at < columns.length; at++) {
    const [bottom, size] = high(columns[at]!);
    if (size > 0) line += `M${from + at * pitch} ${(HIGH - bottom - size).toFixed(1)}h${pitch - 1}v${size.toFixed(1)}h-${pitch - 1}z`;
  }
  return line;
};

export function Strip({ model, version }: { model: LogModel; version: number }) {
  const box = useRef<HTMLDivElement>(null);
  const lens = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState(0);
  const [over, setOver] = useState<number | null>(null);
  const [turn, setTurn] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useLayoutEffect(() => {
    const size = new ResizeObserver(() => setWidth(box.current?.clientWidth ?? 0));
    size.observe(box.current!);
    return () => { size.disconnect(); clearTimeout(timer.current); };
  }, []);
  useEffect(() => { timer.current ??= setTimeout(() => { timer.current = undefined; setTurn((count) => count + 1); }, EVERY_MS); }, [version]);

  const { container, after, stream } = model;
  const { find } = model.search;
  const begun = (stream?.entries.length ?? 0) > 0;
  const columns = useMemo(() => {
    const entries = stream?.entries ?? [];
    const from = indexAmong(entries, after) + 1;
    const own = from || container ? entries.filter((entry, at) => at >= from && (!container || entry.c === container)) : entries;
    return density(own, Math.floor(width / LEAST), find);
  }, [stream, begun, after, container, find, width, turn]);
  // The newest stand at the right edge; as time goes on, the bars move to the left.
  const pitch = Math.max(LEAST, Math.min(WIDEST, Math.floor((width / Math.max(1, columns.length)) * 2) / 2));
  const left = width - columns.length * pitch;
  const bars = useMemo(() => {
    const most = Math.max(4, ...columns.map((column) => column.lines));
    const high = (count: number, least: number) => (count ? Math.max(least, (count / most) * (HIGH - 6)) : 0);
    const errors = (column: Column) => high(column.errors, 3);
    const warnings = (column: Column) => high(column.warnings, 2);
    return {
      rest: path(columns, left, pitch, (column) => { const under = errors(column) + warnings(column); return [under, Math.max(0, high(column.lines, 2) - under)]; }),
      warnings: path(columns, left, pitch, (column) => [errors(column), warnings(column)]),
      errors: path(columns, left, pitch, (column) => [0, errors(column)]),
      hits: columns.map((column, at) => (column.hits ? `M${left + at * pitch} 0h${pitch - 1}v2h-${pitch - 1}z` : "")).join(""),
      quiet: columns.flatMap((column, at) => (column.quiet && !columns[at - 1]?.quiet ? [at] : [])),
    };
  }, [columns, left, pitch]);

  // Where the lines stand is told with every step of scrolling: only the frame moves, nothing is drawn anew.
  const sight = useRef({ from: 0, to: 0 });
  const frame = () => {
    const el = lens.current;
    if (!el) return;
    const from = columnAt(columns, sight.current.from);
    const to = columnAt(columns, sight.current.to);
    // Around everything it would say nothing.
    if (!columns.length || !sight.current.to || Math.abs(to - from) > columns.length - 3) { el.style.opacity = "0"; return; }
    el.style.opacity = "";
    el.style.transform = `translateX(${left + Math.min(from, to) * pitch - 2}px)`;
    el.style.width = `${(Math.abs(to - from) + 1) * pitch + 3}px`;
  };
  useLayoutEffect(() => {
    model.onSight = (from, to) => { sight.current = { from, to }; frame(); };
    frame();
    return () => { model.onSight = null; };
  });

  const at = (event: ReactPointer) => Math.max(0, Math.min(columns.length - 1, Math.floor((event.clientX - box.current!.getBoundingClientRect().left - left) / pitch)));
  const go = (index: number) => { const column = columns[index]; if (!column) return; if (index === columns.length - 1) model.follow(); else model.goTime(column.quiet ? column.to : column.from); };
  const move = (event: ReactPointer) => { const index = at(event); setOver(columns.length ? index : null); if (event.buttons & 1) go(index); };
  const keys = (event: ReactKey) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step || !columns.length) return;
    event.preventDefault();
    const index = Math.max(0, Math.min(columns.length - 1, (over ?? columnAt(columns, sight.current.to)) + step * (event.shiftKey ? 10 : 1)));
    setOver(index);
    go(index);
  };
  const column = over === null ? undefined : columns[over];
  const { lines, errors, warnings } = model.arranged;
  const toggle = (level: "error" | "warn") => model.set({ level: model.level === level ? "all" : level });
  return (
    <div className="dk-log-strip">
      <div className="dk-log-density" ref={box} role="slider" tabIndex={0} aria-label="Lines over time" aria-valuemin={0} aria-valuemax={Math.max(0, columns.length - 1)} aria-valuenow={over ?? Math.max(0, columns.length - 1)} aria-valuetext={column ? says(column) : "Newest lines"}
        onPointerDown={(event) => { if (event.button || !columns.length) return; event.currentTarget.setPointerCapture(event.pointerId); go(at(event)); }} onPointerMove={move} onPointerLeave={() => setOver(null)} onBlur={() => setOver(null)} onKeyDown={keys}>
        <svg width={width} height={HIGH} aria-hidden="true">
          {over !== null && column ? <rect className="over" x={left + over * pitch - 0.5} y={0} width={pitch} height={HIGH} /> : null}
          <path className="rest" d={bars.rest} /><path className="warnings" d={bars.warnings} /><path className="errors" d={bars.errors} /><path className="hits" d={bars.hits} />
          {bars.quiet.map((index) => <path key={index} className="quiet" d={`M${left + (index + 1.5) * pitch - 3} ${HIGH}l2 -8M${left + (index + 1.5) * pitch} ${HIGH}l2 -8`} />)}
        </svg>
        <span className="lens" ref={lens} />
        {column ? <span className="dk-log-density-says" style={{ left: Math.max(0, Math.min(width - 8, left + over! * pitch)), "--shift": `${-Math.round(Math.max(0, Math.min(1, (left + over! * pitch) / Math.max(1, width))) * 100)}%` } as React.CSSProperties}>{says(column)}</span> : null}
      </div>
      <button className={`quiet small count-of error ${model.level === "error" ? "on" : ""}`} aria-pressed={model.level === "error"} disabled={!errors && model.level !== "error"} title={errors ? (model.level === "error" ? "Show every level again" : "Show only the errors") : "No errors"} onClick={() => toggle("error")}><Icon name="xCircle" size={14} /><span className="num">{errors.toLocaleString("en")}</span></button>
      <button className={`quiet small count-of warn ${model.level === "warn" ? "on" : ""}`} aria-pressed={model.level === "warn"} disabled={!warnings && model.level !== "warn"} title={warnings ? (model.level === "warn" ? "Show every level again" : "Show warnings and errors") : "No warnings"} onClick={() => toggle("warn")}><Icon name="alert" size={14} /><span className="num">{warnings.toLocaleString("en")}</span></button>
      <span className="lines faint num" title="Lines that are kept here">{plural(lines, "line").replace(/^\d+/, (count) => Number(count).toLocaleString("en"))}</span>
    </div>
  );
}

function says(column: Column): string {
  if (column.quiet) return `Nothing for ${span(column.to - column.from)}`;
  const today = dateOf(column.from) === dateOf(Date.now());
  const size = column.to - column.from;
  const clock = (at: number) => clockOf(at).slice(0, size < 1000 ? 10 : size < 60_000 ? 8 : 5);
  return [`${today ? "" : `${dateOf(column.from)} `}${clock(column.from)}${size >= 1000 ? ` to ${clock(column.to)}` : ""}`, plural(column.lines, "line"), column.errors && plural(column.errors, "error"), column.warnings && plural(column.warnings, "warning"), column.hits && `${column.hits} found`].filter(Boolean).join(" · ");
}
