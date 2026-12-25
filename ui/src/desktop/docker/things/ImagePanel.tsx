// Everything about one image: what it is and who uses it, the layers it is made of with what each
// weighs, its environment, what is known against it, and Docker's whole answer.
import { useState } from "react";
import { IconButton, Tabs } from "../../../components/basics";
import { Icon } from "../../../components/icons";
import { copyText, openMenu } from "../../../components/overlay";
import { closeRow, setTab, useDocker, type ImageDetail, type ImageLayer, type ImageRow, type ImageScan } from "../data";
import { JsonTree } from "../detail/JsonTree";
import { openRun } from "../dialogs/RunDialog";
import { bytes, plural } from "../format";
import { Copy, Facts, Inspector, PanelHead, Section } from "../parts";
import { Age, age, ContainerList, JobLine, moment, useAnswer, useJobOn, Values, Waiting } from "./common";
import { fromRegistry, imageMenu, named, refOf, registryIn, removeTag, scanImage, tagImage, titleOf } from "./image-actions";

type Part = "overview" | "layers" | "env" | "scan" | "raw";
const PARTS: { id: Part; label: string }[] = [{ id: "overview", label: "Overview" }, { id: "layers", label: "Layers" }, { id: "env", label: "Environment" }, { id: "scan", label: "Weaknesses" }, { id: "raw", label: "Raw" }];

/** What made a layer, as it stood in the Dockerfile: without the shell Docker puts around it. */
export function madeBy(layer: Pick<ImageLayer, "command" | "comment">): { verb: string; text: string } {
  const clean = layer.command.replace(/^\/bin\/sh -c #\(nop\)\s+/, "").replace(/\s+# buildkit$/, "").replace(/^(?:RUN )?(?:\|\d+ .*?)?\/bin\/(?:ba|da|a|z)?sh (?:\S+ ){0,4}?-[a-z]*c /, "RUN ").trim();
  const [, verb = "", text = clean] = /^([A-Z]{3,})\s+([\s\S]*)$/.exec(clean) ?? [];
  return { verb, text: text || layer.comment || "It does not say" };
}

function Layer({ layer, index, most }: { layer: ImageLayer; index: number; most: number }) {
  const [open, setOpen] = useState(false);
  const { verb, text } = madeBy(layer);
  const top = layer.size > 0 && layer.size === most;
  return (
    <li className={`dk-layer ${open ? "open" : ""} ${layer.size ? "" : "weightless"}`}>
      <button className="quiet" aria-expanded={open} title={open ? "Fold it" : "Show all of it"} onClick={() => setOpen(!open)}>
        <span className="faint num">{index}</span>
        <span className="line truncate">{verb ? <b>{verb}</b> : null}{text.replace(/\s+/g, " ")}</span>
        {top ? <span className="dk-tag" title="The layer that weighs the most">Largest</span> : null}
        <span className="num size">{layer.size ? bytes(layer.size) : "–"}</span>
        <span className="dk-fill" aria-hidden="true"><i style={{ width: `${layer.size ? Math.max(3, (layer.size / most) * 100) : 0}%` }} /></span>
      </button>
      {open ? (
        <div className="all">
          <pre className="selectable">{verb ? `${verb} ` : ""}{text.replace(/ (&&|\|\|) /g, " \\\n    $1 ")}</pre>
          <span className="row"><span className="faint grow">{moment(layer.createdAt)}</span><button className="quiet small" onClick={() => void copyText(`${verb ? `${verb} ` : ""}${text}`, "Command copied")}><Icon name="copy" size={14} />Copy</button></span>
        </div>
      ) : null}
    </li>
  );
}

function Layers({ detail }: { detail: ImageDetail }) {
  const [heavy, setHeavy] = useState(false);
  // Docker tells the last one first; a Dockerfile is read from its first line.
  const all = [...detail.layers].reverse().map((layer, index) => ({ layer, index: index + 1 }));
  const weighing = all.filter(({ layer }) => layer.size > 0);
  const most = Math.max(1, ...all.map(({ layer }) => layer.size));
  const shown = heavy ? weighing : all;
  return (
    <Section title="How it was made" count={shown.length} action={weighing.length < all.length ? <button className={`quiet small ${heavy ? "on" : ""}`} aria-pressed={heavy} onClick={() => setHeavy(!heavy)}>Only what takes room</button> : null}>
      <ol className="dk-layerlist">{shown.map(({ layer, index }) => <Layer key={index} layer={layer} index={index} most={most} />)}</ol>
    </Section>
  );
}

// ---------------- weaknesses ----------------

const LEVELS = ["critical", "high", "medium", "low", "unrated"] as const;
type Level = (typeof LEVELS)[number];
/** How bad it is, as a shape: pointed and full is worse. The word is always beside it. */
export function LevelMark({ level }: { level: Level }) {
  return (
    <svg className={`dk-level ${level}`} width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      {level === "critical" ? <path d="M6 0.5L11.5 6 6 11.5 0.5 6z" /> : level === "high" ? <path d="M6 1l5.2 9.5H0.8z" /> : level === "medium" ? <path className="line" d="M6 2l4.2 7.7H1.8z" /> : level === "low" ? <circle className="line" cx="6" cy="6" r="3.7" /> : <path className="line" d="M2.5 6h7" />}
    </svg>
  );
}

function Scan({ row }: { row: ImageRow }) {
  const job = useJobOn(["scan"], [row.id, ...row.tags]);
  const answer = useAnswer<{ scan: ImageScan | null }>(`/docker/images/scan?ref=${encodeURIComponent(refOf(row))}`, { stamp: job?.state });
  const scan = answer.data?.scan;
  const all = scan ? LEVELS.reduce((sum, level) => sum + scan[level], 0) : 0;
  if (!answer.data && !job) return <Waiting of={answer} />;
  return (
    <>
      {job && (job.state === "running" || (job.state === "failed" && !scan)) ? <JobLine job={job} /> : null}
      {scan ? (
        <>
          <Section title={all ? `${plural(all, "known weakness", "known weaknesses")}` : "Nothing is known against it"} action={<button className="small" disabled={job?.state === "running"} onClick={() => void scanImage(row)}><Icon name="refresh" size={14} />Look again</button>}>
            {all ? <ul className="dk-levels">{LEVELS.map((level) => <li key={level} className={scan[level] ? "" : "none"}><LevelMark level={level} /><b className="num">{scan[level]}</b><span>{level === "unrated" ? "Not rated" : level.replace(/^./, (first) => first.toUpperCase())}</span></li>)}</ul> : null}
            <p className="faint">{all ? (scan.fixable ? `${scan.fixable === all ? "All of them go" : scan.fixable === 1 ? "One of them goes" : `${scan.fixable} of them go`} away with newer packages. ` : "No newer package takes any of them away yet. ") : ""}Looked at {age(scan.at) === "now" ? "just now" : age(scan.at)}.</p>
          </Section>
          {scan.packages.length ? (
            <Section title="Packages to update" count={scan.packages.length}>
              <table className="dk-packages"><thead><tr><th>Package</th><th>Has</th><th>Needs</th><th>Known weaknesses</th></tr></thead><tbody>
                {scan.packages.map((entry) => (
                  <tr key={`${entry.name}@${entry.version}`}>
                    <td title={entry.name}>{entry.name}</td><td className="mono" title={entry.version}>{entry.version || "–"}</td><td className="mono" title={entry.fixedIn}>{entry.fixedIn || <span className="faint">no fix yet</span>}</td>
                    <td><span className="counts">{LEVELS.flatMap((level) => (level !== "unrated" && entry[level] ? [<span key={level} title={`${entry[level]} ${level}`}><LevelMark level={level} /><span className="num">{entry[level]}</span></span>] : []))}</span></td>
                  </tr>
                ))}
              </tbody></table>
            </Section>
          ) : null}
        </>
      ) : job?.state === "running" ? null : (
        <div className="dk-ask">
          <h3>Nobody has looked yet</h3>
          <p>Docker Scout reads the packages in this image and compares them with what is publicly known. It asks Docker's servers about their names; the image itself stays here.</p>
          <button className="primary" onClick={() => void scanImage(row)}><Icon name="search" size={14} />{job?.state === "failed" ? "Try again" : "Look for weaknesses"}</button>
        </div>
      )}
    </>
  );
}

// ---------------- the panel ----------------

function Overview({ row, detail }: { row: ImageRow; detail: ImageDetail | undefined }) {
  const run = detail ? [...detail.entrypoint, ...detail.command].map((word) => (/\s/.test(word) ? JSON.stringify(word) : word)).join(" ") : "";
  return (
    <>
      <Section title="Names" count={row.tags.length} action={<button className="quiet small" onClick={() => tagImage(row)}><Icon name="plus" size={14} />Add</button>}>
        {row.tags.length ? <ul className="dk-tags">{row.tags.map((tag) => <li key={tag}><Copy text={tag} what="Name copied" />{row.tags.length > 1 ? <IconButton icon="x" label={`Take the name ${tag} away`} className="quiet small" onClick={() => void removeTag(tag)} /> : null}</li>)}</ul> : <p className="faint">It lost its name to a newer image, or was built without one.</p>}
      </Section>
      <Section title="Used by" count={row.usedBy.length}>{row.usedBy.length ? <ContainerList ids={row.usedBy} /> : <p className="faint">No container is made from it.</p>}</Section>
      <Section title="Facts">
        <Facts rows={[
          ["Size", bytes(row.size)], ["Made", moment(row.createdAt) ? `${moment(row.createdAt)} (${age(row.createdAt)})` : "It does not say when"],
          detail && ["For", `${detail.os}/${detail.arch}`], detail && ["Runs", run ? <Copy text={run} what="Command copied" /> : ""], detail && ["In the folder", <Copy text={detail.workdir} />], detail && ["As the user", detail.user],
          detail && ["Listens on", detail.exposed.join(", ")], detail && ["Keeps data in", detail.volumes.join(", ")], detail && ["Author", detail.author],
          ["Id", <Copy text={row.id} what="Id copied" />], fromRegistry(row) && ["Digest", <Copy text={row.digests.find((digest) => !digest.startsWith("<none>"))!} what="Digest copied" />],
        ]} />
      </Section>
    </>
  );
}

export function ImagePanel({ row }: { row: ImageRow }) {
  const wanted = useDocker((state) => state.tab.image) as Part | undefined;
  const tab = PARTS.some((part) => part.id === wanted) ? wanted! : "overview";
  const answer = useAnswer<ImageDetail>(`/docker/images/detail?id=${encodeURIComponent(row.id)}`, { stamp: row.tags.join() });
  const close = () => closeRow("images");
  const detail = answer.data;
  const { name, tag } = named(row);
  return (
    <Inspector label={`Image ${titleOf(row)}`} close={close}>
      <PanelHead title={row.tags.length ? `${registryIn(name) === "Docker Hub" ? name : name.slice(name.indexOf("/") + 1)}${tag ? `:${tag}` : ""}` : titleOf(row)} close={close}
        sub={<><span className="num">{bytes(row.size)}</span><Age at={row.createdAt} /><span>{row.usedBy.length ? `${plural(row.usedBy.length, "container")} ${row.usedBy.length === 1 ? "uses" : "use"} it` : "Unused"}</span></>}
        actions={<><button className="small dk-panel-act" onClick={() => openRun(refOf(row))}><Icon name="play" size={14} />Run</button><IconButton icon="more" label="More" onClick={(event) => openMenu(event.currentTarget, imageMenu(row))} /></>} />
      <Tabs variant="navigation" label="About this image" items={PARTS} value={tab} onChange={(id) => setTab("image", id)} />
      {tab === "raw" ? <div className="dk-panel-body">{detail ? <JsonTree value={detail.raw} name="image" /> : <div className="dk-pad"><Waiting of={answer} lines={9} /></div>}</div> : (
        <div className="dk-panel-body padded" key={tab}>
          {tab === "overview" ? <Overview row={row} detail={detail} /> : tab === "scan" ? <Scan row={row} />
            : !detail ? <Waiting of={answer} lines={7} />
            : tab === "layers" ? <Layers detail={detail} />
            : <><Section title="Environment" count={detail.env.length}><Values rows={detail.env} empty="It sets nothing." /></Section><Section title="Labels" count={detail.labels.length}><Values rows={detail.labels} empty="It has none." /></Section></>}
          {tab === "overview" && !detail ? <Waiting of={answer} /> : null}
        </div>
      )}
    </Inspector>
  );
}
