// What building keeps to be faster the next time: every step, what it weighs and whether it can go.
import { useMemo, useRef, useState, useEffect } from "react";
import { ListState } from "../../../components/basics";
import { Icon } from "../../../components/icons";
import { openDialog } from "../../../components/overlay";
import { bridge } from "../../../lib/bridge";
import { arrowList } from "../../../lib/keys";
import { useNow } from "../../../lib/store";
import { setQuery, useDocker, type CacheRow, type JobRow } from "../data";
import { bytes, plural } from "../format";
import { cacheKind, cacheText, canGo } from "./builds";
import { Age, Form, has, Head, JobLine, moment, Size, sorted, total, useAnswer, useSort, Waiting } from "./common";

function ClearCache({ rows, close }: { rows: CacheRow[]; close: () => void }) {
  const some = rows.filter(canGo);
  const [all, setAll] = useState(!some.length);
  const every = rows.filter((row) => !row.inUse);
  const pick = (id: boolean, title: string, text: string, of: CacheRow[], shown: number) => (
    <label className={`dk-option ${all === id ? "on" : ""}`}><input type="radio" name="cache" checked={all === id} onChange={() => setAll(id)} /><span className="grow"><b>{title}</b><span className="help">{text}</span></span><span className="num">{bytes(shown)}<span className="help">{plural(of.length, "entry", "entries")}</span></span></label>
  );
  return (
    <Form title="Clear the build cache" action="Clear it" disabled={!(all ? every : some).length} close={close} run={() => bridge.post("/docker/prune", { cache: all ? "all" : "unused" })}>
      {pick(false, "What nothing uses", "Keeps the steps your images share, so the next build is still quick.", some, total(some, (row) => row.size))}
      {pick(true, "Everything", "Every step runs again at the next build. What an image shares stays with the image.", every, total(every.filter((row) => !row.shared), (row) => row.size))}
      <p className="faint">Your images, containers and volumes are not touched.</p>
    </Form>
  );
}

export function CacheList() {
  const query = useDocker((state) => state.query.builds ?? "");
  const cleaning = useDocker((state) => state.jobs.find((job): job is JobRow => job.kind === "prune"));
  // A build adds to it and cleaning takes from it: both are jobs that end.
  const ended = useDocker((state) => state.jobs.filter((job) => (job.kind === "build" || job.kind === "prune") && job.state !== "running").length);
  const answer = useAnswer<{ cache: CacheRow[] }>(ended ? "/docker/builds/cache?fresh=1" : "/docker/builds/cache", { stamp: ended });
  const minute = useNow(60_000);
  const list = useRef<HTMLDivElement>(null);
  const sort = useSort("cache", { by: "size" as "what" | "kind" | "size" | "used", down: true }, ["what", "kind"]);
  const rows = answer.data?.cache;
  const shown = useMemo(() => sorted((rows ?? []).filter((row) => has(`${cacheText(row)} ${cacheKind(row)}`, query)), sort.down, { what: cacheText, kind: cacheKind, size: (row: CacheRow) => row.size, used: (row: CacheRow) => row.lastUsedAt ?? row.createdAt }[sort.by]), [rows, query, sort.by, sort.down]);
  const most = Math.max(1, ...(rows ?? []).map((row) => row.size));
  useEffect(() => arrowList(list.current!, "[data-row]"), []);
  const free = (rows ?? []).filter(canGo);
  return (
    <div className="dk-list" role="grid" aria-label="Build cache">
      {rows?.length ? (
        <div className="dk-sum">
          <span><b className="num">{bytes(total(rows, (row) => row.size))}</b> in {plural(rows.length, "entry", "entries")}</span><span className="faint">{free.length ? <><span className="num">{bytes(total(free, (row) => row.size))}</span> of it can go: nothing uses it</> : "Images share all of it, or a build uses it"}</span>
          <span className="grow" />{cleaning?.state === "running" ? <span className="dk-doing"><span className="spinner" />Clearing</span> : <button className="small" onClick={() => openDialog((close) => <ClearCache rows={rows} close={close} />, "medium")}><Icon name="trash" size={14} />Clear</button>}
        </div>
      ) : null}
      {cleaning?.state === "running" ? <div className="dk-pad"><JobLine job={cleaning} /></div> : null}
      <div className="dk-cols dk-cache" role="row"><Head by="what" sort={sort}>What was built</Head><Head by="kind" sort={sort}>Kind</Head><Head by="size" sort={sort} className="dk-sizehead">Size</Head><Head by="used" sort={sort}>Used last</Head><span>Can it go</span></div>
      <div className="dk-scroll" ref={list} data-docker-list>
        {shown.map((row) => (
          <div key={row.id} className={`dk-row dk-cache flat ${row.inUse || row.shared ? "off" : ""}`} data-row role="row" tabIndex={0}>
            <div className="name"><code className="truncate" title={`${row.description || row.id}\n${moment(row.createdAt)}`}>{cacheText(row)}</code></div>
            <span className="truncate">{cacheKind(row)}</span><Size size={row.size} most={most} />
            <Age at={row.lastUsedAt ?? row.createdAt} now={Math.max(minute, Date.now())} />
            <span className="truncate" title={row.shared ? "An image has the same layer: the room comes back with the image" : undefined}>{row.inUse ? "In use" : row.shared ? "Shared with an image" : canGo(row) ? "Yes" : "Only with everything"}</span>
          </div>
        ))}
        {shown.length ? null : !rows ? <div className="dk-pad">{answer.error ? <ListState kind="error" title="The cache could not be read" text={answer.error} action={{ label: "Try again", icon: "refresh", run: answer.again }} /> : <Waiting of={answer} lines={9} />}</div>
          : query ? <ListState kind="empty" title="Nothing matches" text={`Nothing in the cache matches “${query}”.`} action={{ label: "Clear the search", run: () => setQuery("builds", "") }} />
          : <ListState kind="empty" title="The cache is empty" text="Building an image fills it, so that the next build is faster." />}
      </div>
    </div>
  );
}
