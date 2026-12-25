// What Docker takes on the disk, what of it may go, and cleaning it up: first what it is made of,
// then each kind of cleaning with exactly what it removes and what it leaves, then a look at
// everything by name before anything is touched.
import { type ReactNode } from "react";
import { ListState } from "../../components/basics";
import { Icon, type IconName } from "../../components/icons";
import { useNow, useStore } from "../../lib/store";
import { useDocker, type DiskView as Disk } from "./data";
import { bytes, plural } from "./format";
import { Tick } from "./parts";
import { age, Check, listed, Waiting } from "./things/common";
import { chosen, contents, disk, isMeasured, measure, planFor, tick, useDisk, type Ticks } from "./things/disk";
import { Composition } from "./things/DiskBar";
import { Outcome, Review, Working } from "./things/DiskReview";

interface Kind { id: keyof Ticks; icon: IconName; title: string; removes: string; keeps: string; count: string; size?: number; /** How many there are to choose; none and the row cannot be ticked. */ amount: number; /** What its size is worth before it is measured. */ rough?: "most" | "sofar" | "known" | "unknown"; /** How many go as it is ticked now, when that differs. */ now?: number; /** Ticked as part of a larger one. */ within?: boolean; data?: boolean; extra?: ReactNode }

function KindRow({ kind, on, most, measuring }: { kind: Kind; on: boolean; most: number; measuring: boolean }) {
  const empty = !kind.amount && !measuring;
  const set = () => { if (!empty && !kind.within) tick({ [kind.id]: !on }); };
  return (
    <div className={`dk-kind ${on && !empty ? "on" : ""} ${empty ? "none" : ""} ${kind.within ? "within" : ""}`}>
      <div className="dk-kind-line" onClick={set}>
        {empty || kind.within ? <span className="dk-tick"><input type="checkbox" checked={Boolean(kind.within) && !empty} disabled readOnly aria-label={kind.title} /></span> : <Tick state={on ? "all" : "none"} label={kind.title} onChange={set} />}
        <Icon name={kind.icon} />
        <div className="text"><strong>{kind.title}{kind.data ? <span className="dk-tag data"><Icon name="alert" size={12} />Data</span> : null}{kind.within ? <span className="faint">part of the next one</span> : null}</strong><span>{kind.removes}</span><span className="faint">{kind.keeps}</span></div>
        <span className="num right">{kind.count}</span>
        {kind.size === undefined ? <span className="faint right">No room to speak of</span> : measuring && kind.rough ? <span className="right rough">{kind.rough === "unknown" ? <span className="faint">Not known yet</span> : <>{kind.rough === "most" ? <span className="faint">at most </span> : null}<b className="num">{bytes(kind.size)}</b>{kind.rough === "sofar" ? <span className="faint"> so far</span> : null}</>}</span> : <span className="dk-size"><b className="num">{bytes(kind.size)}</b><span className="dk-fill" aria-hidden="true"><i style={{ width: `${kind.size ? Math.max(3, (kind.size / most) * 100) : 0}%` }} /></span></span>}
      </div>
      {on && !empty && kind.extra ? <div className="extra">{kind.extra}</div> : null}
    </div>
  );
}

/** `partly`: some volumes have no size yet. */
function kindsOf(view: Disk, ticks: Ticks, partly: boolean): Kind[] {
  const plan = planFor(view, ticks);
  const all = view.cacheAll;
  const shared = all ? all.size - plan.cache.size : 0;
  return [
    { id: "containers", icon: "box", title: "Stopped containers", removes: "Every container that does not run, with what was written inside it.", keeps: "Kept: their volumes and images, unless those are ticked as well. Stacks can be brought up again.", count: plural(plan.containers.count, "container"), size: plan.containers.size, amount: plan.containers.count, rough: "unknown" },
    { id: "dangling", icon: "image", title: "Untagged images", removes: "Older builds that lost their name to a newer one.", keeps: "Kept: the ones a container still runs from.", count: plural(plan.dangling.count, "image"), size: plan.dangling.size, amount: plan.dangling.count, rough: "most", within: ticks.unused },
    { id: "unused", icon: "versions", title: "All unused images", removes: "Every image no container uses, with or without a name.", keeps: `Kept: images of every container${ticks.containers ? " that runs" : ", stopped ones too"}. The others are fetched or built again when needed.`, count: plural(plan.unused.count, "image"), size: plan.unused.size, amount: plan.unused.count, rough: "most" },
    { id: "cache", icon: "hammer", title: "Build cache", removes: "Steps of earlier builds. The next build takes longer.", keeps: "Kept: what a build uses right now, and what your images still share.", count: view.at ? plural(ticks.cacheAll && all ? all.count : plan.cache.count, "entry", "entries") : "", size: ticks.cacheAll && all ? all.size : plan.cache.size, amount: Math.max(plan.cache.count, all?.count ?? 0), rough: "unknown", now: ticks.cacheAll && all ? all.count : plan.cache.count,
      extra: isMeasured(view) && all && all.count > plan.cache.count ? <Check checked={ticks.cacheAll} onChange={(cacheAll) => tick({ cacheAll })} title={`Also what your images share${shared > 1e6 ? `, ${bytes(shared)} more` : ""}`} text="Every step then runs again at the next build." /> : null },
    { id: "networks", icon: "network", title: "Unused networks", removes: "Networks no running container is on.", keeps: "Kept: Docker's own. A stack makes its networks again when it is brought up.", count: plural(plan.networks.count, "network"), amount: plan.networks.count },
    { id: "anonymous", icon: "disk", title: "Unnamed volumes", removes: "Volumes Docker named itself, that no container has. Deletes the data in them.", keeps: `Kept: every volume with a name, and those of containers that ${ticks.containers ? "run" : "are stopped"}.`, count: plural(plan.anonymous.count, "volume"), size: plan.anonymous.size, amount: plan.anonymous.count, rough: partly ? "sofar" : "known", within: ticks.volumes, data: true },
    { id: "volumes", icon: "disk", title: "All unused volumes", removes: "Every volume no container has, with a name or without. Deletes the data in them for good.", keeps: `Kept: those of every container${ticks.containers ? " that runs" : ", stopped ones too"}. You see them by name before you agree.`, count: plural(plan.volumes.count, "volume"), size: plan.volumes.size, amount: plan.volumes.count, rough: partly ? "sofar" : "known", data: true },
  ];
}

const NAMES: Partial<Record<keyof Ticks, string>> = { containers: "stopped containers", dangling: "untagged images", unused: "unused images", cache: "build cache", networks: "unused networks", anonymous: "unnamed volumes", volumes: "unused volumes" };

function Choose({ view, error }: { view: Disk; error: string }) {
  const ticks = useStore(disk, (state) => state.ticks);
  const now = useNow(10_000);
  const partly = useDocker((state) => state.volumes.some((row) => row.size === null));
  const kinds = kindsOf(view, ticks, partly);
  const picked = kinds.filter((kind) => ticks[kind.id] && !kind.within && (kind.now ?? kind.amount) > 0);
  const some = chosen(view, ticks);
  const size = contents(view);
  const most = Math.max(1, ...kinds.map((kind) => kind.size ?? 0));
  // Nothing is offered by a figure that is only guessed at: the review waits until Docker has measured.
  const measuring = !isMeasured(view);
  // Docker's own networks are always there and take no room.
  if (view.at && !size && !kinds.some((kind) => kind.amount)) return <ListState full kind="empty" title="There is nothing in Docker" text="No images, volumes, containers or build cache, so there is nothing to clean up." action={{ label: "Measure again", icon: "refresh", run: () => void measure(true) }} />;
  // The file only ever grows. Said when it is worth saying, and never offered to be done.
  const file = view.file && view.at && view.file.size > size * 1.3 && view.file.size - size > 5e9 ? view.file : null;
  return (
    <>
      <div className="dk-disk-body">
        <div className="dk-total">
          <h2>{measuring ? (view.measuring ? "Docker is being measured" : "Docker has not been measured") : <><span className="num">{bytes(size)}</span> in Docker</>}</h2>
          {view.measuring ? <span className="dk-doing"><span className="spinner" /><span className="truncate">{measuring ? "Images share layers, so until it is done they look larger than they are." : "Being measured again"}</span></span> : <span className="faint">{view.at ? `Measured ${age(view.at, Math.max(now, view.at)) === "now" ? "just now" : age(view.at, now)}` : ""}</span>}
          <span className="grow" />
          <button className="quiet small" disabled={view.measuring} onClick={() => void measure(true)}><Icon name="refresh" size={14} />Measure again</button>
        </div>
        {error ? <Waiting of={{ data: undefined, error, busy: false, again: () => void measure(true) }} /> : null}
        <Composition view={view} chosen={some} />
        {file ? <p className="dk-file" title={file.path}><Icon name="file" size={14} /><span>Docker's disk file takes <b className="num">{bytes(file.size)}</b> for <span className="num">{bytes(size)}</span> of content. Windows gives the difference back only when the file is compacted. <span className="faint num">{bytes(file.free)} free on that drive.</span></span></p> : null}
        <h3 className="dk-may">What may go</h3>
        <div className="dk-kinds">{kinds.map((kind) => <KindRow key={kind.id} kind={kind} on={ticks[kind.id] || Boolean(kind.within)} most={most} measuring={measuring} />)}</div>
      </div>
      <footer className="dk-foot">
        <span className="truncate">{measuring ? <span className="faint">{view.measuring ? "What this frees is known in a moment." : "What this would free is not known."}</span> : picked.length ? <><b className="num">{some.size ? bytes(some.size) : plural(some.count, "thing")}</b><span className="faint">{listed(picked.map((kind) => NAMES[kind.id]!), 7)}</span></> : <span className="faint">Tick what may go. You see everything by name before it does.</span>}</span>
        <span className="grow" /><button className="primary" disabled={!picked.length || measuring} title={measuring ? "Docker has to be measured first" : undefined} onClick={() => disk.set({ step: "review" })}>{some.size && !measuring ? `Free ${bytes(some.size)}` : "Clean up"}<Icon name="chevronRight" size={14} /></button>
      </footer>
    </>
  );
}

export function DiskView() {
  useDisk();
  const { view, error, step, job, before } = useStore(disk, (state) => state);
  if (!view) return error ? <ListState full kind="error" title="The disk could not be read" text={error} action={{ label: "Try again", icon: "refresh", run: () => void measure() }} /> : <div className="dk-disk"><div className="dk-disk-body"><Waiting of={{ data: undefined, error: "", busy: true, again: () => {} }} lines={8} /></div></div>;
  return <div className="dk-disk" key={step}>{step === "review" ? <Review view={view} /> : step === "work" ? <Working id={job} /> : step === "done" && before ? <Outcome view={view} before={before} id={job} /> : <Choose view={view} error={error} />}</div>;
}
