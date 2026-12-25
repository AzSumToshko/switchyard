// The images on this computer: which are used and by whom, what each weighs, and how old it is.
import { memo, useEffect, useMemo } from "react";
import { IconButton, ListState } from "../../components/basics";
import { Icon } from "../../components/icons";
import { useNow } from "../../lib/store";
import { closeRow, docker, openRow, setFilter, setQuery, useDocker, type ImageRow } from "./data";
import { openPull } from "./dialogs/PullDialog";
import { openRun } from "./dialogs/RunDialog";
import { bytes } from "./format";
import { Bar, Tick } from "./parts";
import { Age, has, Head, Name, Size, sorted, ThingRow, total, useList, useNames, Users, useSort } from "./things/common";
import { imageMenu, loadImages, named, pushImage, refOf, registryIn, removeImages, saveImages, titleOf } from "./things/image-actions";
import { ImagePanel } from "./things/ImagePanel";

type Filter = "all" | "used" | "unused" | "untagged";
const PASS: Record<Filter, (row: ImageRow) => boolean> = { all: () => true, used: (row) => row.usedBy.length > 0, unused: (row) => !row.usedBy.length, untagged: (row) => !row.tags.length };

const Row = memo(function Row({ row, users, most, minute, open, ticked, toggle, busy }: { row: ImageRow; users: string; most: number; minute: number; open: boolean; ticked: boolean; toggle: (id: string, range?: boolean) => void; busy: string }) {
  const { name, tag, plain } = named(row);
  const host = registryIn(name) === "Docker Hub" ? "" : name.slice(0, name.indexOf("/") + 1);
  const title = titleOf(row);
  return (
    <ThingRow id={row.id} name={title} className={`dk-images ${row.usedBy.length ? "" : "off"}`} open={open} ticked={ticked} toggle={toggle} show={() => (open ? closeRow("images") : openRow("images", "image", row.id))} menu={() => imageMenu(row)}
      actions={<><IconButton icon="play" label={`Run ${title}`} className="quiet small" onClick={() => openRun(refOf(row))} /><IconButton icon="upload" label={row.tags.length ? `Push ${title}` : "It needs a name before it can be pushed"} disabled={!row.tags.length} className="quiet small" onClick={() => pushImage(row)} /></>}>
      <div className="name" title={row.tags.join("\n") || title}>
        {busy ? <span className="dk-state busy" title={busy}><span className="spinner" /></span> : null}
        <Name text={name} start={host} /><span className={`tag truncate ${plain ? "" : "faint"}`}>{tag}</span>
        {row.tags.length > 1 ? <span className="faint num">+{row.tags.length - 1}</span> : null}
      </div>
      <Users names={users} />
      <Size size={row.size} most={most} />
      <Age at={row.createdAt} now={Math.max(minute, Date.now())} />
    </ThingRow>
  );
});

export function ImagesView() {
  const images = useDocker((state) => state.images);
  const jobs = useDocker((state) => state.jobs);
  const query = useDocker((state) => state.query.images ?? "");
  const wanted = useDocker((state) => state.filter.images) as Filter | undefined;
  const filter = wanted && wanted in PASS ? wanted : "all";
  const minute = useNow(60_000);
  const names = useNames();
  const sort = useSort("images", { by: "age" as "name" | "used" | "size" | "age", down: true }, ["name"]);
  const shown = useMemo(() => sorted(
    images.filter((row) => PASS[filter](row) && has(`${row.tags.join(" ")} ${row.digests.join(" ")} ${row.id} ${row.tags.length ? "" : "untagged"} ${names(row.usedBy)}`, query)), sort.down,
    // Those without a name come after the others.
    { name: (row: ImageRow) => `${row.tags.length ? 0 : 1}${titleOf(row)}`, used: (row: ImageRow) => row.usedBy.length, size: (row: ImageRow) => row.size, age: (row: ImageRow) => row.createdAt }[sort.by],
  ), [images, names, filter, query, sort.by, sort.down]);
  const { list, open, picking, toggle, ids } = useList("images", shown, (row) => row.id);
  const most = useMemo(() => Math.max(1, ...images.map((row) => row.size)), [images]);
  const busy = useMemo(() => new Map(jobs.filter((job) => job.state === "running" && job.target?.type === "image").map((job) => [job.target!.id, job.title])), [jobs]);
  const row = open ? images.find((entry) => entry.id === open) : undefined;
  useEffect(() => { if (open && docker.get().loaded && !row) closeRow("images"); }, [open, row]);
  const ticked = images.filter((entry) => picking.has(entry.id));
  const count = (which: Filter) => images.filter(PASS[which]).length;

  return (
    <>
      <Bar view="images" filter={filter} onFilter={(id) => setFilter("images", id)} search="Search images"
        filters={[{ id: "all", label: "All", count: images.length }, { id: "used", label: "In use", count: count("used") }, { id: "unused", label: "Unused", count: count("unused") }, { id: "untagged", label: "Untagged", count: count("untagged") }]}
        bulk={<><span className="faint num" title="Images share layers, so together they take less">{ticked.length > 1 ? "at most " : ""}{bytes(total(ticked, (entry) => entry.size))}</span><button className="small" onClick={() => saveImages(ticked)}><Icon name="file" size={14} />Save</button><button className="small danger" onClick={() => removeImages(ticked)}><Icon name="trash" size={14} />Remove</button></>}>
        <button className="dk-wordy" title="Load images from a file" aria-label="Load images from a file" onClick={loadImages}><Icon name="file" /><span>Load</span></button>
        <button title="Fetch an image from Docker Hub or another registry" onClick={() => openPull()}><Icon name="download" />Pull</button>
      </Bar>
      <div className="dk-split">
        <div className="dk-list" role="grid" aria-label="Images">
          <div className="dk-cols dk-images" role="row">
            <Tick state={picking.of(ids)} label="Select all shown" onChange={() => picking.toggleAll(ids)} />
            <Head by="name" sort={sort}>Name</Head><Head by="used" sort={sort}>Used by</Head><Head by="size" sort={sort} className="dk-sizehead">Size</Head><Head by="age" sort={sort}>Made</Head><span />
          </div>
          <div className="dk-scroll" ref={list} data-docker-list>
            {shown.map((entry) => <Row key={entry.id} row={entry} users={names(entry.usedBy)} most={most} minute={minute} open={entry.id === open} ticked={picking.has(entry.id)} toggle={toggle} busy={[entry.id, ...entry.tags].map((id) => busy.get(id)).find(Boolean) ?? ""} />)}
            {shown.length ? null : !images.length
              ? <ListState full kind="empty" title="No images yet" text="Fetch one from Docker Hub or another registry, or load one from a file." action={{ label: "Pull an image", icon: "download", run: () => openPull() }} />
              : query ? <ListState kind="empty" title="Nothing matches" text={`No ${filter === "all" ? "" : filter === "used" ? "used " : `${filter} `}image matches “${query}”.`} action={filter !== "all" ? { label: "Search in all", run: () => setFilter("images", "all") } : { label: "Clear the search", run: () => setQuery("images", "") }} />
              : filter === "untagged" ? <ListState kind="empty" title="None without a name" text="Images lose their name when a newer build takes it. There are no such leftovers." />
              : filter === "unused" ? <ListState kind="empty" title="All of them are used" text="A container is made from every image." />
              : <ListState kind="empty" title="None is used" text="No container is made from any of them." action={{ label: "Show all", run: () => setFilter("images", "all") }} />}
          </div>
        </div>
        {row ? <ImagePanel key={row.id} row={row} /> : null}
      </div>
    </>
  );
}
