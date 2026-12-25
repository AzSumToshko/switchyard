// Before anything is cleaned: everything that goes, by name, with what that means. Volumes are
// data, so they are asked about once more. Then the cleaning itself, and what came of it.
import { useMemo, useState } from "react";
import { Icon } from "../../../components/icons";
import { bridge } from "../../../lib/bridge";
import { useStore } from "../../../lib/store";
import { say, send } from "../actions";
import { docker, useDocker, type CacheRow, type DiskView } from "../data";
import { bytes, plural, stateText } from "../format";
import { JobOutputView } from "../Jobs";
import { cacheText, canGo } from "./builds";
import { Check, JobLine, Name, useAnswer, useJob } from "./common";
import { chosen, contents, disk, FIRST, going, measure, planFor, request, worth } from "./disk";
import { PartBar } from "./DiskBar";
import { titleOf } from "./image-actions";
import { placesOf, shortName } from "./volume-actions";

interface Named { key: string; name: string; /** What says where it belongs, and gives way first. */ start?: string; note?: string; size?: number | null }
const FEW = 12;
function Group({ title, count, size, text, rows, more, tone = "" }: { title: string; /** As Docker counts them. */ count: number; size?: number; text: string; rows: Named[]; /** Why Docker counts more or fewer than are named. */ more?: string; tone?: "" | "data" }) {
  const [all, setAll] = useState(false);
  const shown = all ? rows : rows.slice(0, FEW);
  return (
    <section className={`dk-going ${tone}`}>
      <header><h3>{title}</h3><span className="faint num">{count}</span><span className="grow" />{size === undefined ? null : <b className="num">{bytes(size)}</b>}</header>
      <p>{text}</p>
      <ul>{shown.map((row) => <li key={row.key} title={row.note ? `${row.name}\n${row.note}` : row.name}><span className="dk-name"><Name text={row.name} start={row.start ?? ""} /></span>{row.note ? <span className="faint truncate why">{row.note}</span> : null}{row.size === undefined ? null : <span className="faint num">{row.size === null ? "–" : bytes(row.size)}</span>}</li>)}</ul>
      {rows.length > FEW ? <button className="quiet small" aria-expanded={all} onClick={() => setAll(!all)}><Icon name={all ? "chevronDown" : "chevronRight"} size={14} />{all ? "Show fewer" : `Show all ${rows.length}`}</button> : null}
      {rows.length !== count ? <p className="faint">{more ?? `Docker counted ${count} when it measured; these ${rows.length} are what this page knows now.`}</p> : null}
    </section>
  );
}

const bySize = <T,>(rows: T[], size: (row: T) => number | null): T[] => [...rows].sort((a, b) => (size(b) ?? -1) - (size(a) ?? -1));

export function Review({ view }: { view: DiskView }) {
  const all = useStore(disk, (state) => state.ticks);
  const ticks = useMemo(() => worth(view, all), [view, all]);
  const [containers, images, volumes, networks] = [useDocker((state) => state.containers), useDocker((state) => state.images), useDocker((state) => state.volumes), useDocker((state) => state.networks)];
  const go = useMemo(() => going(ticks, { containers, images, volumes, networks }), [ticks, containers, images, volumes, networks]);
  const cache = useAnswer<{ cache: CacheRow[] }>(ticks.cache ? "/docker/builds/cache" : null);
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const plan = planFor(view, ticks);
  const { size } = chosen(view, ticks);
  const data = ticks.volumes || ticks.anonymous;
  const loose = go.volumes.length > 0 || (data && (ticks.volumes ? plan.volumes : plan.anonymous).count > 0);
  const entries = bySize((cache.data?.cache ?? []).filter((row) => (ticks.cacheAll ? !row.inUse : canGo(row))), (row) => row.size);
  const stopped = bySize(go.containers, () => 0);
  const clean = async () => {
    setBusy(true);
    try {
      const { job } = await bridge.post<{ job: string }>("/docker/prune", request(ticks));
      disk.set({ job, step: "work", before: view });
    } catch (err) { say(err); setBusy(false); }
  };
  return (
    <>
      <div className="dk-disk-body">
        <div className="dk-review-head"><h2>This goes</h2><p>Nothing has been removed yet. What is not listed here stays.</p></div>
        {ticks.containers ? <Group title="Stopped containers" count={plan.containers.count} size={plan.containers.size} text="They are removed with what was written inside them. Their volumes stay, unless volumes are ticked too. Stacks can be brought up again." rows={stopped.map((row) => ({ key: row.id, name: row.name, start: row.stack && `${row.stack}-`, note: stateText(row) }))} /> : null}
        {ticks.unused || ticks.dangling ? <Group title={ticks.unused ? "Images no container uses" : "Untagged images"} count={(ticks.unused ? plan.unused : plan.dangling).count} size={(ticks.unused ? plan.unused : plan.dangling).size} text={ticks.unused ? "They are fetched again when they are needed. The ones built on this computer have to be built again. Beside each is its whole size; together they free less, because they share layers." : "Older builds that lost their name to a newer one. No container uses them."} rows={bySize(go.images, (row) => row.size).map((row) => ({ key: row.id, name: titleOf(row), size: row.size }))} /> : null}
        {ticks.networks ? <Group title="Networks nothing runs on" count={plan.networks.count} text="A stack makes its own again when it is brought up. A stopped container that was on one cannot be started by itself until then." rows={go.networks.map((row) => ({ key: row.id, name: row.name, start: row.stack && `${row.stack}_` }))} /> : null}
        {ticks.cache ? <Group title={ticks.cacheAll ? "The whole build cache" : "Build cache nothing uses"} count={(ticks.cacheAll && view.cacheAll ? view.cacheAll : plan.cache).count} size={(ticks.cacheAll && view.cacheAll ? view.cacheAll : plan.cache).size} text="Steps of earlier builds. The next build runs them again and takes longer." rows={entries.map((row) => ({ key: row.id, name: cacheText(row), size: row.size }))} more={cache.data ? "Docker keeps what these steps are built on, so the two counts can differ a little." : cache.error || "Reading what is in it."} /> : null}
        {data ? (
          <>
            <Group tone="data" title={ticks.volumes ? "Volumes no container has" : "Unnamed volumes no container has"} count={(ticks.volumes ? plan.volumes : plan.anonymous).count} size={(ticks.volumes ? plan.volumes : plan.anonymous).size} text="This is data: databases, uploads, whatever programs kept in them. Nothing can bring it back." rows={bySize(go.volumes, (row) => row.size).map((row) => ({ key: row.name, name: shortName(row), start: row.stack && `${row.stack}_`, note: row.anonymous ? placesOf(row, containers) || undefined : undefined, size: row.size }))} more="Docker leaves alone what lies elsewhere, such as a network share." />
            {loose ? <div className="dk-sure"><Check checked={sure} onChange={setSure} title={`Delete the data in ${go.volumes.length === 1 ? "this volume" : `these ${plural(go.volumes.length, "volume")}`} for good`} text="I have looked at the names above, and I do not need what is in them." /></div> : null}
          </>
        ) : null}
      </div>
      <footer className="dk-foot"><button onClick={() => disk.set({ step: "choose" })}><Icon name="chevronLeft" />Back</button><span className="grow" /><button className="primary" autoFocus={!data} disabled={busy || (loose && !sure)} title={loose && !sure ? "Tick first that the data may go" : undefined} onClick={() => void clean()}>{busy ? <span className="spinner" /> : null}{size ? `Remove and free ${bytes(size)}` : "Remove"}</button></footer>
    </>
  );
}

export function Working({ id }: { id: string }) {
  const job = useJob(id);
  if (!job) return <div className="dk-disk-body"><div className="dk-review-head"><h2>Cleaning</h2></div></div>;
  return (
    <div className="dk-disk-body">
      <div className="dk-review-head"><h2>Cleaning</h2><p>Docker goes through it kind by kind. It goes on when you leave this page.</p></div>
      <JobLine job={job} />
      <div className="dk-boxed"><JobOutputView id={id} state={job.state} /></div>
    </div>
  );
}

const LABELS = { images: "Images", volumes: "Volumes", cache: "Build cache", containers: "Written in containers" } as const;
export function Outcome({ view, before, id }: { view: DiskView; before: DiskView; id: string }) {
  const job = useJob(id);
  // The first figures after a cleaning are the old ones until Docker has added everything up again.
  const measured = !view.measuring && view.at > before.at;
  const unknown = useStore(disk, (state) => state.error);
  const [was, is] = [contents(before), contents(view)];
  const failed = job?.state === "failed" || job?.state === "cancelled";
  return (
    <>
      <div className="dk-disk-body">
        <div className="dk-review-head"><h2>{job?.state === "cancelled" ? "Stopped in the middle" : failed ? "Not everything could be cleaned" : job?.result || "Cleaned"}</h2><p className={failed ? "selectable" : ""}>{job?.state === "cancelled" ? "What was removed until then is gone; the rest is still there." : failed ? job.error : measured ? `Docker had ${bytes(was)} and has ${bytes(is)} now.` : unknown ? `How much is left could not be measured: ${unknown}` : "Docker adds up what is left."}</p></div>
        <div className="dk-change">
          <span>Before</span><PartBar view={before} /><b className="num">{bytes(was)}</b>
          <span>Now</span>{measured ? <PartBar view={view} scale={was} /> : <div className={`dk-parts ${unknown ? "" : "unknown"}`} role="status" aria-label={unknown ? "Not known" : "Measuring"} />}<b className="num">{measured ? bytes(is) : unknown ? "–" : <span className="spinner" />}</b>
        </div>
        {measured ? <dl className="dk-differences">{(["images", "volumes", "cache", "containers"] as const).map((part) => { const change = before[part].size - view[part].size; return <div key={part}><dt><i className={`swatch ${part}`} />{LABELS[part]}</dt><dd className="num">{bytes(view[part].size)}</dd><dd className="num faint">{change > 0 ? `${bytes(change)} less` : change < 0 ? `${bytes(-change)} more` : "as before"}</dd></div>; })}</dl> : null}
      </div>
      <footer className="dk-foot"><span className="grow" /><button className="primary" autoFocus onClick={() => { disk.set({ step: "choose", job: "", before: null, ticks: FIRST }); if (job) void send("/jobs/clear", { id }); }}>Done</button></footer>
    </>
  );
}

/** The job that was seen running: one that is not in the list yet has only just been asked for. */
let seen = "";
/** Follows the job from here, so that its end is seen whichever part of the page is open. */
docker.subscribe(() => {
  const { step, job: id } = disk.get();
  if (step !== "work" || !id) return;
  const job = docker.get().jobs.find((row) => row.id === id);
  if (job) seen = id;
  if (job ? job.state === "running" : seen !== id) return;
  // What was measured before the cleaning is no longer so, and must not be offered again.
  disk.set((state) => ({ step: "done", view: state.view && { ...state.view, at: 0, measuring: true } }));
  void measure(true);
});
