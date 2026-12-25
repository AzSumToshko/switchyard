// What Docker's room on the disk is made of, as one bar: a part for each kind of thing, hatched
// where it may go, and in the colour of a choice where it is about to.
import { useState } from "react";
import { showView, useDocker, type DiskPart, type DiskView, type ViewName } from "../data";
import { bytes } from "../format";
import { contents, isMeasured, type Chosen, type Part } from "./disk";

const PARTS: { id: Part; label: string; view: ViewName; used: string }[] = [
  { id: "images", label: "Images", view: "images", used: "in use" }, { id: "volumes", label: "Volumes", view: "volumes", used: "in use" },
  { id: "cache", label: "Build cache", view: "builds", used: "in use" }, { id: "containers", label: "Written in containers", view: "containers", used: "running" },
];
/** Which parts are too small to see and still there. */
const LEAST = 0.4;

export function PartBar({ view, chosen, scale, hot, setHot }: { view: DiskView; chosen?: Chosen; /** What the whole width stands for; what is in it when missing. */ scale?: number; hot?: Part | null; setHot?: (part: Part | null) => void }) {
  const all = Math.max(1, scale ?? contents(view));
  const share = (size: number) => `${(Math.max(0, size) / all) * 100}%`;
  return (
    <div className={`dk-parts ${hot ? "pointing" : ""}`} role="img" aria-label={PARTS.map(({ id, label }) => `${label} ${bytes(view[id].size)}, ${bytes(view[id].reclaimable)} of it can go`).join("; ")}>
      {PARTS.map(({ id, label }) => {
        const part = view[id];
        const goes = Math.min(part.size, chosen?.by[id] ?? 0);
        const may = Math.max(0, Math.min(part.size, part.reclaimable) - goes);
        const kept = Math.max(0, part.size - goes - may);
        if (!part.size) return null;
        return (
          <span key={id} className={`part ${id} ${hot === id ? "hot" : ""}`} style={{ width: share(part.size), minWidth: (part.size / all) * 100 < LEAST ? 3 : undefined }} title={`${label}: ${bytes(part.size)}`} onMouseEnter={() => setHot?.(id)} onMouseLeave={() => setHot?.(null)}>
            {kept ? <i style={{ flexGrow: kept }} /> : null}{may ? <i className="may" style={{ flexGrow: may }} /> : null}{goes ? <i className="goes" style={{ flexGrow: goes }} /> : null}
          </span>
        );
      })}
    </div>
  );
}

const usedText = (part: DiskPart, word: string) => `${part.active} of ${part.count} ${word}`;
/** The bar with what each part of it is, each lighting up the other. */
export function Composition({ view, chosen }: { view: DiskView; chosen: Chosen }) {
  const [hot, setHot] = useState<Part | null>(null);
  const known = isMeasured(view);
  // A volume whose size is not there yet counts as nothing in the sum.
  const partly = useDocker((state) => state.volumes.some((row) => row.size === null));
  const amount = (id: Part, size: number) => (known ? bytes(size) : id === "images" ? `at most ${bytes(size)}` : id === "volumes" && partly ? `${bytes(size)} so far` : bytes(size));
  const cap = (text: string) => text.replace(/^./, (first) => first.toUpperCase());
  return (
    <div className="dk-composition">
      {known ? <PartBar view={view} chosen={chosen} hot={hot} setHot={setHot} /> : <div className={`dk-parts ${view.measuring ? "unknown" : "blank"}`} role="status" aria-label={view.measuring ? "Being measured" : "Not measured"} />}
      <div className="dk-legend">
        {PARTS.map(({ id, label, view: page, used }) => {
          const part = view[id];
          // Before it is measured, these two are not known at all.
          const missing = !known && (id === "cache" || id === "containers");
          return (
            <button key={id} className={`quiet ${hot === id ? "hot" : ""}`} title={`Go to ${label === "Written in containers" ? "the containers" : label.toLowerCase()}`} onClick={() => showView(page)} onMouseEnter={() => setHot(id)} onMouseLeave={() => setHot(null)} onFocus={() => setHot(id)} onBlur={() => setHot(null)}>
              <i className={`swatch ${id}`} /><span className="what"><span className="truncate">{label}</span><b className="num">{missing ? <span className="dk-doing">{view.measuring ? "Measuring" : "Not known"}</span> : cap(amount(id, part.size))}</b>
                <span className="faint num truncate">{missing && id === "cache" ? " " : usedText(part, used)}</span><span className="faint num truncate">{missing ? " " : part.reclaimable ? `${cap(amount(id, part.reclaimable))} can go` : "Nothing can go"}</span></span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
