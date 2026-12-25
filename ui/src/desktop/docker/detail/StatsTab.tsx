// What a container uses: four live charts of the last two minutes with one crosshair across all
// of them, the programs that run in it, and its limits, which can be changed while it runs.
import { useEffect, useMemo, useState } from "react";
import { Icon } from "../../../components/icons";
import { toast } from "../../../components/overlay";
import { bridge } from "../../../lib/bridge";
import { formatAgo, formatDuration, formatTime } from "../../../lib/format";
import { send } from "../actions";
import { useDocker, useHistory, type ContainerDetail, type ContainerRow, type Point, type ProcessRow } from "../data";
import { cpu, memory as memoryText, rate } from "../format";
import { Facts, Section } from "../parts";
import { useWidth, type Inspection } from "./about";

const SPAN_MS = 120_000;
const PLOT = 76;

// ---------------- charts ----------------

/** The next round number: 1, 2 or 5 and noughts, so a scale stays where it is while its figure moves about. */
const round = (value: number): number => { const ten = 10 ** Math.floor(Math.log10(value)); return ([1, 2, 5].find((step) => step * ten >= value * 0.999) ?? 10) * ten; };

interface Line { name: string; value: (point: Point) => number }
interface ChartOf {
  title: string;
  lines: Line[];
  format: (value: number) => string;
  /** What the full height stands for, at least, so that next to nothing does not look like a lot. */
  least: number;
  /** A line it should stay under. */
  limit?: number;
  /** Said beside the figure: "of 512 MB". */
  beside?: string;
  /** What the figure means, for who points at it. */
  about?: string;
  warn?: (point: Point) => boolean;
}

/**
 * Two minutes of one kind of figure. One line grows up from the ground; two of them (in and out)
 * go up and down from the middle, so neither hides the other. New readings come in at the right
 * edge and everything slides over to make room, as in the small lines of the list.
 */
function Chart({ chart, points, at, place, put }: { chart: ChartOf; points: Point[]; /** The reading under the crosshair. */ at: Point | undefined; /** Where the crosshair is, 0 to 1 from the left. */ place: number | null; put: (place: number | null) => void }) {
  const [box, width] = useWidth<HTMLDivElement>();
  const two = chart.lines.length > 1;
  const last = points.at(-1);
  const top = useMemo(() => {
    const most = Math.max(chart.least, ...points.flatMap((point) => chart.lines.map((line) => line.value(point))));
    // Near its limit, the limit is what the figure is seen against; far below it, it would only flatten the line.
    if (chart.limit && most > chart.limit * 0.4) return Math.max(chart.limit, most) * 1.04;
    return round(most * 1.08);
  }, [points, chart]);
  const middle = two ? PLOT / 2 : PLOT - 1;
  const high = two ? PLOT / 2 - 3 : PLOT - 5;
  const step = points.length > 1 ? last!.at - points.at(-2)!.at : 0;
  const x = (point: Point) => width * (1 - (last!.at - step - point.at) / SPAN_MS);
  const y = (value: number, index: number) => middle + (index ? 1 : -1) * Math.min(1, value / top) * high;
  const shown = at ?? last;
  const warn = shown && chart.warn?.(shown);
  const move = (event: React.PointerEvent) => { const area = event.currentTarget.getBoundingClientRect(); put(Math.max(0, Math.min(1, (event.clientX - area.left) / area.width))); };
  return (
    <figure className="dk-chart" aria-label={`${chart.title}: ${shown ? chart.lines.map((line) => `${two ? `${line.name} ` : ""}${chart.format(line.value(shown))}`).join(", ") : "nothing yet"}`}>
      <figcaption title={chart.about}>
        <span>{chart.title}</span>
        <span className="grow" />
        {shown ? chart.lines.map((line, index) => <span key={line.name} className={`value num ${warn ? "warn" : ""}`}>{two ? <span className="faint">{line.name} </span> : null}<strong>{chart.format(line.value(shown))}</strong></span>) : <span className="faint">–</span>}
        {chart.beside ? <span className="faint num">{chart.beside}</span> : null}
      </figcaption>
      <div className="plot" ref={box} onPointerMove={move} onPointerLeave={() => put(null)}>
        <svg width={width} height={PLOT} aria-hidden="true">
          {[0.25, 0.5, 0.75].map((part) => <path key={part} className="grid" d={`M${Math.round(width * part) + 0.5} 0V${PLOT}`} />)}
          <path className="grid" d={`M0 ${two ? 3.5 : PLOT - 1 - high + 0.5}H${width}`} />
          <path className="base" d={`M0 ${two ? middle + 0.5 : PLOT - 0.5}H${width}`} />
          {chart.limit && chart.limit <= top ? <path className="limit" d={`M0 ${Math.round(y(chart.limit, 0)) + 0.5}H${width}`} /> : null}
          {last && points.length > 1 && width ? (
            <g className="slide" key={last.at} style={{ "--step": `${(-width * step) / SPAN_MS}px`, "--time": `${Math.max(200, Math.min(2000, step))}ms` } as React.CSSProperties}>
              {chart.lines.map((line, index) => {
                const path = points.map((point, order) => `${order ? "L" : "M"}${x(point).toFixed(1)} ${y(line.value(point), index).toFixed(1)}`).join("");
                return <g key={line.name}><path className="area" d={`${path}L${x(last).toFixed(1)} ${middle}L${x(points[0]!).toFixed(1)} ${middle}Z`} /><path className="trace" d={path} /></g>;
              })}
              {at ? <><path className="cross" d={`M${x(at).toFixed(1)} 0V${PLOT}`} />{chart.lines.map((line, index) => <circle key={line.name} cx={x(at)} cy={y(line.value(at), index)} r={3} />)}</> : null}
            </g>
          ) : null}
        </svg>
        {/* What the full height stands for. Where the limit is drawn, the heading says how much that is. */}
        {chart.limit && top >= chart.limit ? null : <span className="most num">{two ? `${chart.lines[0]!.name}, ` : ""}{chart.format(top)}</span>}
        {two ? <span className="way">{chart.lines[1]!.name}</span> : null}
      </div>
      <div className="axis num" aria-hidden="true">
        {at && place !== null
          ? <span className="now" style={{ left: `${Math.max(6, Math.min(94, place * 100))}%` }}>{formatTime(at.at, true)}</span>
          : <><span>2 min ago</span><span>1 min ago</span><span>now</span></>}
      </div>
    </figure>
  );
}

function Charts({ row, detail }: { row: ContainerRow; detail: ContainerDetail | undefined }) {
  const points = useHistory(row.id);
  const [place, setPlace] = useState<number | null>(null);
  const cpus = useDocker((state) => state.engine?.cpus ?? 0);
  const machine = useDocker((state) => state.engine?.memory ?? 0);
  const last = points.at(-1);
  const at = useMemo(() => {
    if (place === null || !last) return undefined;
    const wanted = last.at - (1 - place) * SPAN_MS;
    return points.reduce((best, point) => (Math.abs(point.at - wanted) < Math.abs(best.at - wanted) ? point : best), last);
  }, [place, points, last]);
  const allowed = detail?.limits.cpus || cpus;
  // Docker gives the whole machine's memory as the limit of a container that has none.
  const limit = detail?.limits.memory || 0;
  const most = limit || last?.limit || machine;
  const charts = useMemo((): ChartOf[] => [
    { title: "Processor", lines: [{ name: "", value: (point) => point.cpu }], format: cpu, least: 5, limit: detail?.limits.cpus ? detail.limits.cpus * 100 : undefined, beside: allowed ? `of ${allowed * 100}%` : "", about: `100% is one processor, busy all the time.${allowed ? ` It may use ${allowed}.` : ""}`, warn: (point) => Boolean(allowed) && point.cpu > allowed * 90 },
    { title: "Memory", lines: [{ name: "", value: (point) => point.mem }], format: memoryText, least: 1_048_576, limit: most || undefined, beside: most ? `of ${memoryText(most)}` : "", warn: (point) => Boolean(most) && point.mem > most * 0.9 },
    { title: "Network", lines: [{ name: "in", value: (point) => point.rx }, { name: "out", value: (point) => point.tx }], format: rate, least: 1000 },
    { title: "Disk", lines: [{ name: "read", value: (point) => point.read }, { name: "written", value: (point) => point.write }], format: rate, least: 1000 },
  ], [detail?.limits.cpus, allowed, most]);
  return (
    <div className="dk-charts" tabIndex={0} role="group" aria-label="The last two minutes. Left and Right move through them."
      onBlur={() => setPlace(null)}
      onKeyDown={(event) => {
        const by = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
        if (by) { event.preventDefault(); setPlace(Math.max(0, Math.min(1, (place ?? 1) + (by * (event.shiftKey ? 10 : 1)) / 120))); }
        if (event.key === "Escape" && place !== null) { event.stopPropagation(); setPlace(null); }
      }}>
      {charts.map((chart) => <Chart key={chart.title} chart={chart} points={points} at={at} place={place} put={setPlace} />)}
    </div>
  );
}

// ---------------- programs ----------------

type By = "pid" | "user" | "cpu" | "memory" | "time" | "command";
const COLUMNS: { id: By; label: string; right?: boolean }[] = [{ id: "pid", label: "Number", right: true }, { id: "user", label: "User" }, { id: "cpu", label: "CPU", right: true }, { id: "memory", label: "Memory", right: true }, { id: "time", label: "Time", right: true }, { id: "command", label: "Command" }];
/** "1:02" is a minute and two seconds, "1-02:03:04" a day and some. */
const seconds = (time: string): number => time.split(/[-:]/).reduce((sum, part) => sum * 60 + (Number(part) || 0), 0);
const worth = (row: ProcessRow, by: By): number | string => (by === "user" || by === "command" ? row[by].toLowerCase() : by === "time" ? seconds(row.time) : Number(row[by]) || 0);

function Programs({ row }: { row: ContainerRow }) {
  const [rows, setRows] = useState<ProcessRow[]>();
  const [error, setError] = useState("");
  const [by, setBy] = useState<{ column: By; down: boolean }>({ column: "cpu", down: true });
  useEffect(() => {
    let over = false;
    let timer: ReturnType<typeof setTimeout>;
    const look = async () => {
      if (!document.hidden) try { const answer = await bridge.get<{ processes: ProcessRow[] }>(`/docker/containers/top?id=${row.id}`); if (!over) { setRows(answer.processes); setError(""); } } catch (err) { if (!over) setError((err as Error).message); }
      if (!over) timer = setTimeout(look, 3000);
    };
    void look();
    return () => { over = true; clearTimeout(timer); };
  }, [row.id]);
  const sorted = useMemo(() => [...(rows ?? [])].sort((a, b) => { const [one, other] = [worth(a, by.column), worth(b, by.column)]; return (one < other ? -1 : one > other ? 1 : Number(a.pid) - Number(b.pid)) * (by.down ? -1 : 1); }), [rows, by]);
  return (
    <Section title="Programs" count={rows?.length}>
      {error && !rows ? <p className="muted">{error}</p> : null}
      {rows ? (
        <div className="dk-programs" role="table" aria-label="Programs running in it">
          <div className="heads" role="row">
            {COLUMNS.map(({ id, label, right }) => (
              <span key={id} role="columnheader" className={right ? "right" : ""} aria-sort={by.column === id ? (by.down ? "descending" : "ascending") : "none"}>
                <button className={by.column === id ? "on" : ""} onClick={() => setBy({ column: id, down: by.column === id ? !by.down : id !== "user" && id !== "command" && id !== "pid" })}>{label}{by.column === id ? <Icon name={by.down ? "chevronDown" : "chevronUp"} size={14} /> : null}</button>
              </span>
            ))}
          </div>
          {sorted.map((entry) => <div key={entry.pid} role="row">{COLUMNS.map(({ id, right }) => <span key={id} role="cell" className={`${right ? "right num" : id === "command" ? "mono truncate selectable" : "truncate"}`} title={id === "command" || id === "user" ? entry[id] : undefined}>{entry[id]}{(id === "cpu" || id === "memory") && entry[id] ? "%" : ""}</span>)}</div>)}
        </div>
      ) : error ? null : <div className="skeleton"><i style={{ width: "80%" }} /><i style={{ width: "64%" }} /></div>}
    </Section>
  );
}

// ---------------- limits ----------------

export const RESTARTS: { id: string; label: string; short: string }[] = [
  { id: "no", label: "Never", short: "Never" }, { id: "on-failure", label: "When it fails", short: "When it fails" },
  { id: "unless-stopped", label: "Always, unless I stopped it", short: "Unless stopped" }, { id: "always", label: "Always, also when Docker starts", short: "Always" },
];
export const restartText = (policy: string): string => { const [name = "no", times] = policy.split(":"); return `${RESTARTS.find((entry) => entry.id === name)?.short ?? name}${times ? `, at most ${times} times` : ""}`; };

/** A size as it is typed, a number and its unit. Empty is no limit. */
export function SizeField({ value, onChange, label, id }: { value: { amount: string; unit: "MB" | "GB" }; onChange: (value: { amount: string; unit: "MB" | "GB" }) => void; label: string; id?: string }) {
  return (
    <span className="dk-amount">
      <input id={id} type="number" min={0} step="any" inputMode="decimal" value={value.amount} placeholder="No limit" aria-label={label} onChange={(event) => onChange({ ...value, amount: event.target.value })} />
      <select value={value.unit} aria-label="Unit" onChange={(event) => onChange({ ...value, unit: event.target.value as "MB" | "GB" })}><option value="MB">MB</option><option value="GB">GB</option></select>
    </span>
  );
}
/** Docker counts the memory it hands out in twos: 512 MB there are 512 × 1024 × 1024 bytes. */
const UNIT = { MB: 1024 ** 2, GB: 1024 ** 3 };
export const sizeBytes = (value: { amount: string; unit: "MB" | "GB" }): number => Math.round((Number(value.amount) || 0) * UNIT[value.unit]);
const sizeOf = (size: number): { amount: string; unit: "MB" | "GB" } => (!size ? { amount: "", unit: "MB" } : size >= UNIT.GB && Number.isInteger((size / UNIT.GB) * 4) ? { amount: String(size / UNIT.GB), unit: "GB" } : { amount: String(Math.round((size / UNIT.MB) * 10) / 10), unit: "MB" });
/** A limit in the unit it was given in. */
const sizeText = (size: number): string => { const { amount, unit } = sizeOf(size); return `${amount} ${unit}`; };

function LimitsForm({ row, detail, done }: { row: ContainerRow; detail: ContainerDetail; done: (changed: boolean) => void }) {
  const [memory, setMemory] = useState(() => sizeOf(detail.limits.memory));
  const [cpus, setCpus] = useState(detail.limits.cpus ? String(detail.limits.cpus) : "");
  const [name = "no", most = ""] = detail.restartPolicy.split(":");
  const [restart, setRestart] = useState(name || "no");
  const [times, setTimes] = useState(most);
  const [busy, setBusy] = useState(false);
  const all = useDocker((state) => state.engine?.cpus ?? 0);
  const used = useHistory(row.id).at(-1)?.mem ?? 0;
  const wanted = sizeBytes(memory);
  const wrong = wanted && wanted < 6 * UNIT.MB ? "Docker gives a container at least 6 MB." : wanted && used > wanted ? `It uses ${memoryText(used)} right now: with less than that it is ended.` : all && Number(cpus) > all ? `This Docker has ${all} processors.` : "";
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    const policy = restart === "on-failure" && Number(times) > 0 ? `on-failure:${Math.round(Number(times))}` : restart;
    const change = { id: row.id, ...(wanted !== detail.limits.memory ? { memory: wanted } : {}), ...(Number(cpus) !== detail.limits.cpus ? { cpus: Number(cpus) || 0 } : {}), ...(policy !== detail.restartPolicy ? { restart: policy } : {}) };
    const said = Object.keys(change).length > 1 ? await send("/containers/update", change) : {};
    setBusy(false);
    if (said === undefined) return;
    if (Object.keys(change).length > 1) toast("Limits changed");
    done(true);
  };
  return (
    <form className="dk-limits" onSubmit={save}>
      <label className="field"><span className="label">Memory</span><SizeField value={memory} onChange={setMemory} label="Memory" /></label>
      <label className="field"><span className="label">Processors</span><input type="number" min={0} step="any" inputMode="decimal" value={cpus} placeholder={all ? `All ${all}` : "All"} onChange={(event) => setCpus(event.target.value)} /></label>
      <label className="field wide"><span className="label">Start it again</span>
        <span className="row"><select value={restart} onChange={(event) => setRestart(event.target.value)}>{RESTARTS.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}</select>
          {restart === "on-failure" ? <input className="times" type="number" min={0} value={times} placeholder="No limit" aria-label="At most this many times" title="At most this many times" onChange={(event) => setTimes(event.target.value)} /> : null}</span>
      </label>
      {wrong ? <p className="wide hint warn"><Icon name="alert" size={14} />{wrong}</p> : null}
      {row.stack ? <p className="wide hint">Its stack does not know of this: made anew from the compose file, it has the file's limits again.</p> : null}
      <div className="wide row"><button className="primary" disabled={busy}>Save</button><button type="button" onClick={() => done(false)}>Cancel</button></div>
    </form>
  );
}

function Limits({ row, inspection }: { row: ContainerRow; inspection: Inspection }) {
  const [changing, setChanging] = useState(false);
  const cpus = useDocker((state) => state.engine?.cpus ?? 0);
  const { detail } = inspection;
  if (!detail) return null;
  return (
    <Section title="Limits" action={changing ? null : <button className="small quiet" onClick={() => setChanging(true)}><Icon name="pencil" size={14} />Change</button>}>
      {changing ? <LimitsForm row={row} detail={detail} done={(changed) => { setChanging(false); if (changed) inspection.again(); }} />
        : <Facts rows={[["Memory", detail.limits.memory ? sizeText(detail.limits.memory) : "No limit"], ["Processors", detail.limits.cpus ? `${detail.limits.cpus}${cpus ? ` of ${cpus}` : ""}` : cpus ? `All ${cpus}` : "No limit"], detail.limits.pids > 0 && ["Programs", `At most ${detail.limits.pids}`], ["Start it again", `${restartText(detail.restartPolicy)}${row.restarts ? ` (${row.restarts} so far)` : ""}`]]} />}
    </Section>
  );
}

// ---------------- all of it ----------------

export function StatsTab({ row, inspection }: { row: ContainerRow; inspection: Inspection }) {
  const runs = row.state === "running" || row.state === "paused";
  const { startedAt, finishedAt } = inspection.detail ?? row;
  return (
    <div className="dk-stats">
      {runs ? <Charts row={row} detail={inspection.detail} /> : (
        <div className="dk-rest">
          <Icon name="stop" size={20} />
          <div><strong>{row.state === "restarting" ? "It is between two starts" : "It is not running"}</strong>
            <p>{row.state === "created" || !finishedAt ? "It has not run yet." : `It last ran ${startedAt && finishedAt > startedAt ? `for ${formatDuration(finishedAt - startedAt)}, until ` : "until "}${new Date(finishedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })} (${formatAgo(finishedAt)}).`}</p></div>
        </div>
      )}
      {row.state === "running" ? <Programs row={row} /> : null}
      <Limits row={row} inspection={inspection} />
    </div>
  );
}
