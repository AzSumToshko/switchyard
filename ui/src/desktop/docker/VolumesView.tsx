// The volumes: where programs in containers keep their data. Who has each one, how much is in it,
// and which ones nobody uses any more.
import { memo, useEffect, useMemo } from "react";
import { IconButton, ListState } from "../../components/basics";
import { Icon } from "../../components/icons";
import { toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { useNow } from "../../lib/store";
import { say } from "./actions";
import { closeRow, docker, openRow, setFilter, setQuery, useDocker, type VolumeRow } from "./data";
import { bytes } from "./format";
import { Bar, Tick } from "./parts";
import { Age, has, Head, Name, Size, sorted, ThingRow, total, useList, useNames, Users, useSort } from "./things/common";
import { backUpVolume, createVolume, placesOf, removeVolumes, restoreVolume, shortName, volumeMenu } from "./things/volume-actions";
import { VolumePanel } from "./things/VolumePanel";

type Filter = "all" | "used" | "unused" | "unnamed";
const PASS: Record<Filter, (row: VolumeRow) => boolean> = { all: () => true, used: (row) => row.usedBy.length > 0, unused: (row) => !row.usedBy.length, unnamed: (row) => row.anonymous };

const Row = memo(function Row({ row, users, places, most, minute, open, ticked, toggle, busy }: { row: VolumeRow; users: string; /** Where an unnamed one is used, which is all there is to know it by. */ places: string; most: number; minute: number; open: boolean; ticked: boolean; toggle: (id: string, range?: boolean) => void; busy: string }) {
  const name = shortName(row);
  return (
    <ThingRow id={row.name} name={name} className={`dk-volumes ${row.usedBy.length ? "" : "off"}`} open={open} ticked={ticked} toggle={toggle} show={() => (open ? closeRow("volumes") : openRow("volumes", "volume", row.name))} menu={() => volumeMenu(row)}
      actions={<><IconButton icon="folder" label={`Look at the files of ${name}`} className="quiet small" onClick={() => openRow("volumes", "volume", row.name, "files")} /><IconButton icon="download" label={`Back up ${name}`} className="quiet small" onClick={() => backUpVolume(row)} /></>}>
      <div className="name" title={row.anonymous ? `${row.name}${places ? `\n${places}` : ""}` : row.name}>
        {busy ? <span className="dk-state busy" title={busy}><span className="spinner" /></span> : null}
        {row.anonymous ? <><strong>Unnamed</strong><code className="faint">{row.name.slice(0, 8)}</code><span className="faint truncate">{places}</span></> : <Name text={row.name} start={row.stack && `${row.stack}_`} />}
      </div>
      <span className="truncate" title={row.stack}>{row.stack || <span className="faint">–</span>}</span>
      <Users names={users} />
      <Size size={row.size} most={most} waiting="Measuring" />
      <Age at={row.createdAt} now={Math.max(minute, Date.now())} />
    </ThingRow>
  );
});

export function VolumesView() {
  const volumes = useDocker((state) => state.volumes);
  const containers = useDocker((state) => state.containers);
  const jobs = useDocker((state) => state.jobs);
  const query = useDocker((state) => state.query.volumes ?? "");
  const wanted = useDocker((state) => state.filter.volumes) as Filter | undefined;
  const filter = wanted && wanted in PASS ? wanted : "all";
  const minute = useNow(60_000);
  const names = useNames();
  const sort = useSort("volumes", { by: "name" as "name" | "stack" | "used" | "size" | "age", down: false }, ["name", "stack"]);
  const places = useMemo(() => new Map(volumes.filter((row) => row.anonymous).map((row) => [row.name, placesOf(row, containers)])), [volumes, containers]);
  const shown = useMemo(() => sorted(
    volumes.filter((row) => PASS[filter](row) && has(`${row.name} ${row.stack} ${row.driver} ${row.anonymous ? "unnamed" : ""} ${names(row.usedBy)}`, query)), sort.down,
    // The ones Docker named itself come last: their names say nothing.
    { name: (row: VolumeRow) => `${row.anonymous ? 1 : 0}${row.name}`, stack: (row: VolumeRow) => `${row.stack ? 0 : 1}${row.stack}`, used: (row: VolumeRow) => row.usedBy.length, size: (row: VolumeRow) => row.size ?? -1, age: (row: VolumeRow) => row.createdAt ?? 0 }[sort.by],
  ), [volumes, names, filter, query, sort.by, sort.down]);
  const { list, open, picking, toggle, ids } = useList("volumes", shown, (row) => row.name);
  const most = useMemo(() => Math.max(1, ...volumes.map((row) => row.size ?? 0)), [volumes]);
  const busy = useMemo(() => new Map(jobs.filter((job) => job.state === "running" && job.target?.type === "volume").map((job) => [job.target!.id, job.title])), [jobs]);
  const row = open ? volumes.find((entry) => entry.name === open) : undefined;
  useEffect(() => { if (open && docker.get().loaded && !row) closeRow("volumes"); }, [open, row]);
  const ticked = volumes.filter((entry) => picking.has(entry.name));
  const count = (which: Filter) => volumes.filter(PASS[which]).length;
  const measure = () => void bridge.get("/docker/volumes/measure").then(() => toast("Docker adds up the sizes. They change in the list when it is done."), say);

  return (
    <>
      <Bar view="volumes" filter={filter} onFilter={(id) => setFilter("volumes", id)} search="Search volumes"
        filters={[{ id: "all", label: "All", count: volumes.length }, { id: "used", label: "In use", count: count("used") }, { id: "unused", label: "Unused", count: count("unused") }, { id: "unnamed", label: "Unnamed", count: count("unnamed") }]}
        bulk={<><span className="faint num">{bytes(total(ticked, (entry) => entry.size))}</span><button className="small danger" onClick={() => removeVolumes(ticked)}><Icon name="trash" size={14} />Delete</button></>}>
        <IconButton icon="refresh" label="Measure the sizes again" onClick={measure} />
        <button className="dk-wordy" title="Restore a volume from a backup" aria-label="Restore a volume from a backup" onClick={() => restoreVolume()}><Icon name="undo" /><span>Restore</span></button>
        <button onClick={createVolume}><Icon name="plus" />New</button>
      </Bar>
      <div className="dk-split">
        <div className="dk-list" role="grid" aria-label="Volumes">
          <div className="dk-cols dk-volumes" role="row">
            <Tick state={picking.of(ids)} label="Select all shown" onChange={() => picking.toggleAll(ids)} />
            <Head by="name" sort={sort}>Name</Head><Head by="stack" sort={sort}>Stack</Head><Head by="used" sort={sort}>Used by</Head><Head by="size" sort={sort} className="dk-sizehead">Size</Head><Head by="age" sort={sort}>Made</Head><span />
          </div>
          <div className="dk-scroll" ref={list} data-docker-list>
            {shown.map((entry) => <Row key={entry.name} row={entry} users={names(entry.usedBy)} places={places.get(entry.name) ?? ""} most={most} minute={minute} open={entry.name === open} ticked={picking.has(entry.name)} toggle={toggle} busy={busy.get(entry.name) ?? ""} />)}
            {shown.length ? null : !volumes.length
              ? <ListState full kind="empty" title="No volumes yet" text="A volume keeps a container's data when the container is removed. Stacks make their own." action={{ label: "New volume", icon: "plus", run: createVolume }} />
              : query ? <ListState kind="empty" title="Nothing matches" text={`No ${filter === "all" ? "" : filter === "used" ? "used " : `${filter} `}volume matches “${query}”.`} action={filter !== "all" ? { label: "Search in all", run: () => setFilter("volumes", "all") } : { label: "Clear the search", run: () => setQuery("volumes", "") }} />
              : filter === "unnamed" ? <ListState kind="empty" title="Every volume has a name" text="Docker names one itself when an image wants a volume and nobody gave it one." />
              : filter === "unused" ? <ListState kind="empty" title="All of them are used" text="A container has every volume." />
              : <ListState kind="empty" title="None is used" text="No container has any of them." action={{ label: "Show all", run: () => setFilter("volumes", "all") }} />}
          </div>
        </div>
        {row ? <VolumePanel key={row.name} row={row} /> : null}
      </div>
    </>
  );
}
