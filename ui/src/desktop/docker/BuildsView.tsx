// The builds: what was built, how it went and how much of it came from the cache; and the cache.
import { memo, useEffect, useMemo } from "react";
import { IconButton, ListState, Tabs } from "../../components/basics";
import { Icon } from "../../components/icons";
import { formatDuration } from "../../lib/format";
import { useNow } from "../../lib/store";
import { closeRow, openRow, setFilter, setPicked, setQuery, useDocker, type BuildRow } from "./data";
import { JobBar } from "./Jobs";
import { Search, Tick } from "./parts";
import { BuildGlyph, buildMenu, removeBuilds, STATUS_WORDS } from "./things/build-parts";
import { BuildPanel } from "./things/BuildPanel";
import { entriesOf, type BuildEntry } from "./things/builds";
import { CacheList } from "./things/CacheList";
import { Age, has, Head, sorted, ThingRow, useAnswer, useList, useSort, Waiting } from "./things/common";
import { newBuild } from "./things/NewBuild";

type Filter = "all" | "failed" | "cache";
const Running = ({ since }: { since: number }) => <>{formatDuration(useNow() - since)}</>;

const Row = memo(function Row({ entry, minute, open, ticked, toggle }: { entry: BuildEntry; minute: number; open: boolean; ticked: boolean; toggle: (id: string, range?: boolean) => void }) {
  const live = entry.status === "running";
  return (
    <ThingRow id={entry.id} name={entry.name} className="dk-builds" open={open} ticked={ticked} toggle={toggle} show={() => (open ? closeRow("builds") : openRow("builds", "build", entry.id))} menu={() => buildMenu(entry)}
      actions={<IconButton icon="list" label={`Read the log of ${entry.name}`} className="quiet small" onClick={() => openRow("builds", "build", entry.id, "log")} />}>
      <div className="name"><BuildGlyph status={entry.status} /><strong className="truncate" title={entry.name}>{entry.name}</strong></div>
      <span className={`state truncate ${entry.status === "error" ? "bad" : ""}`}>{STATUS_WORDS[entry.status]}</span>
      <span className="num right">{live ? <Running since={entry.createdAt} /> : entry.duration === null ? "–" : formatDuration(entry.duration)}</span>
      {live && entry.job ? <span className="dk-cached live" title={entry.job.line}><span className="truncate">{entry.job.line.trim() || "Building"}</span><JobBar job={entry.job} /></span>
        : entry.steps ? <span className="dk-cached" title={`${entry.cached} of ${entry.steps} steps came from the cache`}><span className="num truncate">{entry.cached} of {entry.steps} cached</span><span className="dk-fill" aria-hidden="true"><i style={{ width: `${(entry.cached / entry.steps) * 100}%` }} /></span></span> : <span className="faint">–</span>}
      <Age at={entry.createdAt} now={Math.max(minute, Date.now())} />
    </ThingRow>
  );
});

function History({ entries, filter, answer }: { entries: BuildEntry[]; filter: Filter; answer: ReturnType<typeof useAnswer<{ builds: BuildRow[] }>> }) {
  const query = useDocker((state) => state.query.builds ?? "");
  const minute = useNow(60_000);
  const sort = useSort("builds", { by: "when" as "name" | "status" | "time" | "cached" | "when", down: true }, ["name", "status"]);
  const shown = useMemo(() => sorted(entries.filter((entry) => (filter !== "failed" || entry.status === "error") && has(`${entry.name} ${STATUS_WORDS[entry.status]} ${entry.id}`, query)), sort.down,
    { name: (entry: BuildEntry) => entry.name, status: (entry: BuildEntry) => STATUS_WORDS[entry.status], time: (entry: BuildEntry) => entry.duration ?? Infinity, cached: (entry: BuildEntry) => (entry.steps ? entry.cached / entry.steps : -1), when: (entry: BuildEntry) => entry.createdAt }[sort.by]), [entries, filter, query, sort.by, sort.down]);
  const { list, open, picking, toggle, ids } = useList("builds", shown, (entry) => entry.id);
  const known = Boolean(answer.data);
  return (
    <div className="dk-list" role="grid" aria-label="Builds">
      <div className="dk-cols dk-builds" role="row">
        <Tick state={picking.of(ids)} label="Select all shown" onChange={() => picking.toggleAll(ids)} />
        <Head by="name" sort={sort}>Name</Head><Head by="status" sort={sort} className="state">How it went</Head><Head by="time" sort={sort} className="right">Took</Head><Head by="cached" sort={sort} className="dk-cachedhead">Steps from the cache</Head><Head by="when" sort={sort}>When</Head><span />
      </div>
      <div className="dk-scroll" ref={list} data-docker-list>
        {answer.error && known ? <div className="dk-pad"><Waiting of={answer} /></div> : null}
        {shown.map((entry) => <Row key={entry.id} entry={entry} minute={minute} open={entry.id === open} ticked={picking.has(entry.id)} toggle={toggle} />)}
        {shown.length ? null : !known ? (answer.error ? <ListState full kind="error" title="The builds could not be read" text={answer.error} action={{ label: "Try again", icon: "refresh", run: answer.again }} /> : <div className="dk-pad"><Waiting of={answer} lines={9} /></div>)
          : !entries.length ? <ListState full kind="empty" title="Nothing was built yet" text="Build an image from a folder with a Dockerfile. Builds you start in a terminal are listed here too." action={{ label: "New build", icon: "hammer", run: () => newBuild() }} />
          : query ? <ListState kind="empty" title="Nothing matches" text={`No ${filter === "failed" ? "failed " : ""}build matches “${query}”.`} action={filter === "failed" ? { label: "Search in all", run: () => setFilter("builds", "all") } : { label: "Clear the search", run: () => setQuery("builds", "") }} />
          : <ListState kind="empty" title="None has failed" text="Every build in the list ended well or was stopped." />}
      </div>
    </div>
  );
}

export function BuildsView() {
  const jobs = useDocker((state) => state.jobs);
  const wanted = useDocker((state) => state.filter.builds) as Filter | undefined;
  const filter: Filter = wanted === "failed" || wanted === "cache" ? wanted : "all";
  const open = useDocker((state) => state.open.builds?.id);
  const picked = useDocker((state) => state.picked.builds)?.length ?? 0;
  const going = jobs.filter((job) => job.kind === "build");
  const running = going.some((job) => job.state === "running");
  // The history is a list buildx keeps, which nothing tells about: it is asked again when a build
  // of ours began or ended, often while one runs, and now and then for those of a terminal.
  const answer = useAnswer<{ builds: BuildRow[] }>("/docker/builds", { every: running ? 2500 : 20_000, stamp: going.map((job) => `${job.id}${job.state}`).join() });
  const entries = useMemo(() => entriesOf(answer.data?.builds ?? [], jobs), [answer.data, jobs]);
  const entry = open ? entries.find((row) => row.id === open) ?? entries.find((row) => row.job && `job:${row.job.id}` === open) : undefined;
  // A job that was opened is written down as a build a moment later: the same one stays open.
  useEffect(() => {
    if (!open || !answer.data) return;
    if (entry && entry.id !== open) openRow("builds", "build", entry.id);
    else if (!entry && !open.startsWith("job:")) closeRow("builds");
  }, [open, entry?.id, answer.data]);
  const failed = entries.filter((row) => row.status === "error").length;
  const cache = filter === "cache";

  return (
    <>
      <div className="dk-bar">
        {picked && !cache ? (
          <div className="dk-bulk" role="toolbar" aria-label="With the ticked rows"><strong className="num">{picked} selected</strong><Bulk entries={entries} again={answer.again} /><button className="quiet small" onClick={() => setPicked("builds", [])}>Clear</button></div>
        ) : (
          <>
            <Tabs variant="navigation" label="Builds or their cache" items={[{ id: "all", label: "History", count: entries.length }, { id: "cache", label: "Cache" }]} value={cache ? "cache" : "all"} onChange={(id) => { setPicked("builds", []); setFilter("builds", id); }} />
            {cache ? null : <Tabs variant="filter" label="Show" items={[{ id: "all", label: "All" }, { id: "failed", label: "Failed", count: failed }]} value={filter} onChange={(id) => setFilter("builds", id)} />}
          </>
        )}
        <span className="grow" />
        <button onClick={() => newBuild()}><Icon name="hammer" />New build</button>
        <Search view="builds" placeholder={cache ? "Search the cache" : "Search builds"} />
      </div>
      <div className="dk-split">
        {cache ? <CacheList /> : <History entries={entries} filter={filter} answer={answer} />}
        {entry && !cache ? <BuildPanel key={entry.job?.id ?? entry.id} entry={entry} /> : null}
      </div>
    </>
  );
}

function Bulk({ entries, again }: { entries: BuildEntry[]; again: () => void }) {
  const picked = useDocker((state) => state.picked.builds) ?? [];
  return <button className="small danger" onClick={() => removeBuilds(entries.filter((entry) => picked.includes(entry.id)), again)}><Icon name="trash" size={14} />Take off the list</button>;
}
