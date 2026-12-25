// The containers, grouped by the stack they belong to: a row says how each is doing, what it uses
// and where it can be opened. The page's home.
import { memo, useEffect, useMemo, useRef } from "react";
import { IconButton, ListState } from "../../components/basics";
import { Icon } from "../../components/icons";
import { openMenu } from "../../components/overlay";
import { arrowList } from "../../lib/keys";
import { useNow } from "../../lib/store";
import { act, askAgent, containerMenu, openContainer, removeContainers } from "./actions";
import { closeRow, docker, goTo, setFilter, setQuery, stats, useDocker, useStatsFeed, type ContainerRow } from "./data";
import { ContainerDetail } from "./detail/ContainerDetail";
import { openRun } from "./dialogs/RunDialog";
import { cpu, memory as memoryText, plural, shortImage, stateText } from "./format";
import { Bar, HealthMark, Metric, Ports, rowKeys, StateGlyph, Tick, usePicking, type Picking } from "./parts";
import { useStore } from "../../lib/store";

type Filter = "running" | "all" | "problems";
const FILTERS: Filter[] = ["running", "all", "problems"];
const isLive = (row: ContainerRow) => row.state === "running" || row.state === "paused" || row.state === "restarting" || row.doing !== null;
const LOOSE = "";

/** Whether a container is what was typed: its name, image, service, id, a port, or its stack. */
export function matches(row: ContainerRow, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const text = [row.name, row.image, row.service, row.stack, row.id.slice(0, 12), ...row.ports.map((port) => `:${port.host ?? ""}:${port.container}`)].join(" ").toLowerCase();
  return words.every((word) => text.includes(word));
}

interface Group { stack: string; rows: ContainerRow[]; all: ContainerRow[] }
function groups(containers: ContainerRow[], filter: Filter, query: string): Group[] {
  const by = new Map<string, Group>();
  for (const row of containers) {
    const group = by.get(row.stack) ?? { stack: row.stack, rows: [], all: [] };
    group.all.push(row);
    if ((filter === "all" || (filter === "running" ? isLive(row) : Boolean(row.problem))) && matches(row, query)) group.rows.push(row);
    by.set(row.stack, group);
  }
  // What runs comes first, then by name; containers of no stack are last, under a heading that says so.
  const up = (group: Group) => (group.all.some(isLive) ? 0 : 1);
  return [...by.values()].filter((group) => group.rows.length).sort((a, b) => Number(a.stack === LOOSE) - Number(b.stack === LOOSE) || up(a) - up(b) || a.stack.localeCompare(b.stack));
}

function GroupUse({ ids }: { ids: string[] }) {
  // Added up once a second, by itself, so the rows under it are not drawn again.
  const [used, memory] = useStore(stats, (state) => { let percent = 0; let mem = 0; for (const id of ids) { const last = state.of[id]?.at(-1); if (last) { percent += last.cpu; mem += last.mem; } } return [Math.round(percent * 10) / 10, Math.round(mem / 1_048_576)] as const; }) as unknown as [number, number];
  if (!memory) return null;
  return <span className="use num"><span>CPU {cpu(used)}</span><span>Memory {memoryText(memory * 1_048_576)}</span></span>;
}

function GroupHead({ group, folded, picking }: { group: Group; folded: boolean; picking: Picking }) {
  const running = group.all.filter((row) => row.state === "running").length;
  const problems = group.all.filter((row) => row.problem).length;
  const name = group.stack || "Without a stack";
  const fold = () => docker.set((state) => ({ folded: folded ? state.folded.filter((other) => other !== group.stack) : [...state.folded, group.stack] }));
  const ids = group.rows.map((row) => row.id);
  const live = group.all.filter(isLive);
  return (
    <div className={`dk-group ${folded ? "folded" : ""}`} data-row tabIndex={0} role="row" aria-expanded={!folded} onClick={fold}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if ((event.key === "ArrowLeft" && !folded) || (event.key === "ArrowRight" && folded) || event.key === "Enter") { event.preventDefault(); fold(); }
        if (event.key === " ") { event.preventDefault(); picking.toggleAll(ids); }
      }}>
      <Tick state={picking.of(ids)} label={`Select all shown of ${name}`} onChange={() => picking.toggleAll(ids)} />
      <Icon name="chevronDown" size={14} />
      <strong className="truncate" title={name}>{name}</strong>
      <span className="faint num">{running ? `${running} of ${group.all.length} running` : plural(group.all.length, "container")}</span>
      {problems ? <span className="dk-problem"><Icon name="alert" size={14} />{plural(problems, "problem")}</span> : null}
      <span className="grow" />
      <GroupUse ids={live.map((row) => row.id)} />
      {group.stack ? (
        <span className="dk-actions" onClick={(event) => event.stopPropagation()}>
          {running < group.all.length ? <IconButton icon="play" label={`Start all of ${name}`} className="quiet small" onClick={() => act(group.all.filter((row) => row.state !== "running" && !(row.state === "exited" && row.exitCode === 0 && running)), "start")} /> : <span className="gap" />}
          {live.length ? <IconButton icon="stop" label={`Stop all of ${name}`} className="quiet small" onClick={() => act(live, "stop")} /> : <span className="gap" />}
          <IconButton icon="arrowRight" label={`Open the stack ${name}`} className="quiet small" onClick={() => goTo("stack", group.stack)} />
        </span>
      ) : null}
    </div>
  );
}

const Row = memo(function Row({ row, open, ticked, toggle, minute }: { row: ContainerRow; open: boolean; ticked: boolean; toggle: (id: string, range?: boolean) => void; /** Changes once a minute, so "Up 5m" does. */ minute: number }) {
  const up = row.state === "running" || row.state === "restarting";
  const show = () => (open ? closeRow("containers") : openContainer(row));
  return (
    <div className={`dk-row dk-containers ${open ? "open" : ""} ${ticked ? "ticked" : ""} ${up || row.state === "paused" ? "" : "off"}`} data-row data-id={row.id} role="row" aria-selected={open} tabIndex={0} onClick={show} onKeyDown={rowKeys(show, (range) => toggle(row.id, range))}
      onContextMenu={(event) => { event.preventDefault(); openMenu(event.currentTarget.querySelector<HTMLElement>("[data-more]")!, containerMenu(row)); }}>
      <Tick state={ticked ? "all" : "none"} label={`Select ${row.name}`} onChange={(range) => toggle(row.id, range)} />
      <div className="name"><StateGlyph row={row} /><strong className="truncate" title={row.name}>{row.name}</strong>{row.service && !row.name.includes(row.service) ? <span className="faint truncate">{row.service}</span> : null}<HealthMark health={row.health} /></div>
      <span className={`state truncate ${row.problem && !row.doing ? "bad" : ""}`} title={row.status}>{stateText(row, Math.max(minute, Date.now()))}</span>
      <span className="image truncate" title={row.image}>{shortImage(row.image)}</span>
      <Ports ports={row.ports} />
      {row.state === "running" ? <Metric id={row.id} kind="cpu" /> : <span />}
      {row.state === "running" ? <Metric id={row.id} kind="mem" /> : <span />}
      <span className="dk-actions" onClick={(event) => event.stopPropagation()}>
        {up ? <IconButton icon="stop" label={`Stop ${row.name}`} className="quiet small" disabled={Boolean(row.doing)} onClick={() => act([row], "stop")} />
          : <IconButton icon="play" label={`${row.state === "paused" ? "Resume" : "Start"} ${row.name}`} className="quiet small" disabled={Boolean(row.doing)} onClick={() => act([row], row.state === "paused" ? "unpause" : "start")} />}
        {row.problem ? <IconButton icon="spark" label="Ask an agent why this fails" className="quiet small" onClick={() => askAgent({ container: row.id })} />
          : <IconButton icon="refresh" label={`Restart ${row.name}`} className="quiet small" disabled={Boolean(row.doing)} onClick={() => act([row], "restart")} />}
        <IconButton icon="more" label={`More for ${row.name}`} className="quiet small" data-more onClick={(event) => openMenu(event.currentTarget, containerMenu(row))} />
      </span>
    </div>
  );
});

function Bulk({ rows }: { rows: ContainerRow[] }) {
  const up = rows.filter((row) => row.state === "running" || row.state === "restarting");
  const down = rows.filter((row) => row.state !== "running" && row.state !== "restarting" && row.state !== "paused");
  return (
    <>
      <button className="small" disabled={!down.length} onClick={() => act(down, "start")}><Icon name="play" size={14} />Start</button>
      <button className="small" disabled={!up.length} onClick={() => act(up, "stop")}><Icon name="stop" size={14} />Stop</button>
      <button className="small" disabled={!up.length} onClick={() => act(up, "restart")}><Icon name="refresh" size={14} />Restart</button>
      <button className="small danger" onClick={() => removeContainers(rows)}><Icon name="trash" size={14} />Remove</button>
    </>
  );
}

export function ContainersView() {
  const containers = useDocker((state) => state.containers);
  const query = useDocker((state) => state.query.containers ?? "");
  const wanted = useDocker((state) => state.filter.containers) as Filter | undefined;
  const folded = useDocker((state) => state.folded);
  const open = useDocker((state) => state.open.containers?.id);
  const minute = useNow(60_000);
  const list = useRef<HTMLDivElement>(null);
  useStatsFeed(containers.some((row) => row.state === "running"));

  const running = containers.filter(isLive).length;
  const problems = containers.filter((row) => row.problem).length;
  // Until one was chosen: what runs, or everything when nothing does.
  const filter: Filter = wanted && FILTERS.includes(wanted) ? wanted : running ? "running" : "all";
  const shown = useMemo(() => groups(containers, filter, query), [containers, filter, query]);
  const visible = useMemo(() => shown.flatMap((group) => (folded.includes(group.stack) && !query ? [] : group.rows)), [shown, folded, query]);
  const picking = usePicking("containers", useMemo(() => shown.flatMap((group) => group.rows.map((row) => row.id)), [shown]));
  const toggle = useRef(picking.toggle);
  toggle.current = picking.toggle;
  const stable = useRef((id: string, range?: boolean) => toggle.current(id, range)).current;
  const row = open ? containers.find((entry) => entry.id === open) : undefined;

  // One container that was open has been removed: its panel goes with it.
  useEffect(() => { if (open && docker.get().loaded && !row) closeRow("containers"); }, [open, row]);
  useEffect(() => arrowList(list.current!, "[data-row]"), []);

  return (
    <>
      <Bar view="containers" filter={filter} onFilter={(id) => setFilter("containers", id)} search="Search containers"
        filters={[{ id: "running", label: "Running", count: running }, { id: "all", label: "All", count: containers.length }, { id: "problems", label: "Problems", count: problems }]}
        bulk={<Bulk rows={containers.filter((entry) => picking.has(entry.id))} />}>
        <button onClick={() => openRun()}><Icon name="plus" />Run</button>
      </Bar>
      <div className="dk-split">
        <div className="dk-list" role="grid" aria-label="Containers">
          <div className="dk-cols dk-containers" role="row">
            <Tick state={picking.of(visible.map((entry) => entry.id))} label="Select all shown" onChange={() => picking.toggleAll(visible.map((entry) => entry.id))} />
            <span>Container</span><span className="state">State</span><span className="image">Image</span><span>Ports</span><span className="right">CPU</span><span className="right">Memory</span><span />
          </div>
          <div className="dk-scroll" ref={list} data-docker-list>
            {shown.map((group) => {
              // A search shows what it finds, folded or not.
              const shut = folded.includes(group.stack) && !query;
              return (
                <div key={group.stack} role="rowgroup" className="dk-groupbox">
                  <GroupHead group={group} folded={shut} picking={picking} />
                  <div className={`dk-fold ${shut ? "shut" : ""}`} inert={shut}><div>{group.rows.map((entry) => <Row key={entry.id} row={entry} open={entry.id === open} ticked={picking.has(entry.id)} toggle={stable} minute={minute} />)}</div></div>
                </div>
              );
            })}
            {shown.length ? null : containers.length === 0
              ? <ListState full kind="empty" title="No containers yet" text="Run an image, or bring up a compose file as a stack." action={{ label: "Run an image", icon: "plus", run: () => openRun() }} />
              : query ? <ListState kind="empty" title="Nothing matches" text={`No ${filter === "all" ? "" : filter === "running" ? "running " : "troubled "}container matches “${query}”.`} action={filter !== "all" ? { label: "Search in all", run: () => setFilter("containers", "all") } : { label: "Clear the search", run: () => setQuery("containers", "") }} />
              : filter === "problems" ? <ListState kind="empty" title="No problems" text="Nothing ended badly, is unhealthy or keeps restarting." />
              : <ListState kind="empty" title="Nothing is running" text={`${plural(containers.length, "container")} stopped.`} action={{ label: "Show all", run: () => setFilter("containers", "all") }} />}
          </div>
        </div>
        {row ? <ContainerDetail key={row.id} row={row} /> : null}
      </div>
    </>
  );
}
