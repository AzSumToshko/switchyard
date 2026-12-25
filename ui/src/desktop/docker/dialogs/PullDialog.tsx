// Fetching an image. One field does it all: words search Docker Hub, a name with a colon lists the
// tags there are, and Enter fetches what stands in it. Then the dialog shows how it goes, layer by
// layer; closing it does not stop it, and the page's corner has it from then on.
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { IconButton } from "../../../components/basics";
import { Icon } from "../../../components/icons";
import { openDialog } from "../../../components/overlay";
import { bridge } from "../../../lib/bridge";
import { arrowList } from "../../../lib/keys";
import { saved } from "../../../lib/storage";
import { goTo, useDocker, type HubRow, type HubTag, type JobRow } from "../data";
import { bytes } from "../format";
import { age, JobLine, useAnswer, useJob, Waiting } from "../things/common";
import { registryIn } from "../things/image-actions";
import { openRun } from "./RunDialog";

const RECENT = "dockerPulls";
const recent = (): string[] => saved.get<string[]>(RECENT, []);
const remember = (ref: string) => saved.set(RECENT, [ref, ...recent().filter((other) => other !== ref)].slice(0, 8));
const stars = (count: number): string => (count >= 1000 ? `${(count / 1000).toFixed(count >= 10_000 ? 0 : 1)}k` : String(count));
/** "a/b:1" is a/b and 1; "localhost:5000/a" has no tag. Undefined while no colon was typed. */
const split = (text: string): { repo: string; tag: string | undefined } => { const at = text.lastIndexOf(":"); return at > text.lastIndexOf("/") ? { repo: text.slice(0, at), tag: text.slice(at + 1) } : { repo: text, tag: undefined }; };

function Layers({ job }: { job: JobRow }) {
  return (
    <ul className="dk-pull-layers">
      {job.layers.map((layer) => {
        const share = layer.total ? Math.min(1, layer.current / layer.total) : 0;
        return <li key={layer.id} className={share === 1 ? "done" : ""}><code>{layer.id.slice(0, 12)}</code><span className="truncate">{layer.status}</span><span className="dk-progress running"><i style={{ width: `${share * 100}%` }} /></span><span className="num faint">{layer.total > 1 ? bytes(layer.total) : ""}</span></li>;
      })}
    </ul>
  );
}

function Pulling({ id, image, close, again }: { id: string; image: string; close: () => void; again: () => void }) {
  const job = useJob(id);
  const here = useDocker((state) => state.images.find((row) => row.tags.includes(image) || row.tags.includes(`${image}:latest`))?.id);
  const over = job && job.state !== "running";
  return (
    <>
      <div className="dialog-head"><h1 id="dialog-title" className="truncate">{job?.state === "done" ? `${image} is here` : over ? `${image} was not fetched` : `Fetching ${image}`}</h1><span className="grow" /><IconButton icon="x" label="Close" onClick={close} /></div>
      <div className="dialog-body dk-pull-body">{job ? <><JobLine job={job} />{job.layers.length ? <Layers job={job} /> : null}</> : <div className="dk-bones"><i style={{ width: "60%" }} /></div>}</div>
      <div className="dialog-foot">
        <span className="help grow">{over ? "" : "It goes on when this is closed."}</span>
        {!over ? <button autoFocus onClick={close}>Close</button> : job.state !== "done" ? <><button onClick={close}>Close</button><button className="primary" onClick={again}>Choose again</button></>
          : <><button disabled={!here} onClick={() => { close(); if (here) goTo("image", here); }}>Show it</button><button className="primary" autoFocus onClick={() => { close(); openRun(image); }}><Icon name="play" size={14} />Run it</button></>}
      </div>
    </>
  );
}

function PullDialog({ first, close }: { first: string; close: () => void }) {
  const [text, setText] = useState(first);
  const [platform, setPlatform] = useState("");
  const [asked, setAsked] = useState(first);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [job, setJob] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const tags = useDocker((state) => state.images).flatMap((row) => row.tags);
  // Docker Hub is asked when the typing stops, not at every letter.
  useEffect(() => { const timer = setTimeout(() => setAsked(text.trim()), 320); return () => clearTimeout(timer); }, [text]);
  useEffect(() => (job ? undefined : arrowList(list.current!, "[data-row]")), [job]);

  const name = text.trim();
  const { repo, tag } = split(name);
  const hub = registryIn(name) === "Docker Hub";
  const old = split(asked);
  const settled = asked === name;
  const search = useAnswer<{ results: HubRow[] }>(hub && asked.length > 1 && old.tag === undefined ? `/docker/images/search?q=${encodeURIComponent(asked)}` : null);
  const versions = useAnswer<{ tags: HubTag[] }>(hub && old.repo && old.tag !== undefined ? `/docker/images/tags?repo=${encodeURIComponent(old.repo)}` : null);

  const pull = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!name || busy) return;
    const image = tag === "" ? repo : name;
    setBusy(true);
    setError("");
    try { const { job: id } = await bridge.post<{ job: string }>("/docker/images/pull", { ref: image, platform: platform || undefined }); remember(image); setJob(id); } catch (err) { setError(String((err as Error)?.message ?? err)); }
    setBusy(false);
  };
  const choose = (next: string) => { setText(next); setAsked(next); setError(""); field.current?.focus(); };
  const intoList = (event: KeyboardEvent) => { if (event.key !== "ArrowDown") return; const row = list.current?.querySelector<HTMLElement>("[data-row]"); if (row) { event.preventDefault(); row.focus(); } };
  const backUp = (event: KeyboardEvent) => { if (event.key === "ArrowUp" && document.activeElement === list.current?.querySelector("[data-row]")) { event.preventDefault(); event.stopPropagation(); field.current?.focus(); } };

  if (job) return <Pulling id={job} image={tag === "" ? repo : name} close={close} again={() => setJob("")} />;
  const matching = (versions.data?.tags ?? []).filter((entry) => !tag || entry.name.includes(tag));
  // What was typed exactly is what will be fetched: the list goes on showing the others beside it.
  const rows = tag && versions.data?.tags.some((entry) => entry.name === tag) ? versions.data.tags : matching;
  return (
    <form className="dk-form" onSubmit={pull}>
      <div className="dialog-head"><h1 id="dialog-title">Pull an image</h1><span className="grow" /><IconButton icon="x" label="Close" type="button" onClick={close} /></div>
      <div className="dialog-body dk-pull-body">
        <div className="dk-search wide"><Icon name="search" /><input ref={field} type="text" value={text} placeholder="postgres, nginx:1.27 or ghcr.io/someone/app:1.2" aria-label="Name of an image, or words to search Docker Hub for" autoFocus spellCheck={false} onChange={(event) => { setText(event.target.value); setError(""); }} onKeyDown={intoList} /></div>
        {error ? <div className="dk-note bad" role="alert"><Icon name="alert" size={14} /><span className="grow selectable">{error}</span></div> : null}
        <div className="dk-hub" ref={list} onKeyDownCapture={backUp}>
          {!name ? (recent().length ? <><h3>Fetched before</h3>{recent().map((entry) => <button key={entry} type="button" data-row className="quiet" onClick={() => choose(entry)}><Icon name="clock" /><strong className="truncate">{entry}</strong><span className="grow" />{tags.includes(entry) || tags.includes(`${entry}:latest`) ? <span className="dk-here"><Icon name="check" size={14} />Here</span> : null}</button>)}</> : <p className="quiet-words">Type a name, or what you are looking for. A colon after a name lists its tags.</p>)
            : !hub ? <p className="quiet-words">{registryIn(name)} cannot be searched from here. Give the whole name, with its tag.</p>
            : tag === undefined ? (
              <>
                <h3>On Docker Hub{search.busy || !settled ? <span className="spinner" /> : null}</h3>
                {search.error ? <Waiting of={search} /> : !search.data ? <Waiting of={search} lines={6} /> : search.data.results.length ? search.data.results.map((entry) => (
                  <button key={entry.name} type="button" data-row className="quiet two" onClick={() => choose(`${entry.name}:`)}>
                    <span className="who"><span className="line"><strong className="truncate">{entry.name}</strong>{entry.official ? <span className="dk-here"><Icon name="checkCircle" size={14} />Official</span> : null}</span><span className="truncate faint" title={entry.description}>{entry.description || "It says nothing about itself"}</span></span>
                    <span className="num faint" title={`${entry.stars} stars on Docker Hub`}>{stars(entry.stars)} stars</span><Icon name="chevronRight" size={14} />
                  </button>
                )) : <p className="quiet-words">Docker Hub knows nothing called “{asked}”. A private image is fetched by its whole name.</p>}
              </>
            ) : (
              <>
                <h3><button type="button" className="quiet small" onClick={() => choose(repo)}><Icon name="chevronLeft" size={14} />{repo}</button>newest tags{versions.busy ? <span className="spinner" /> : null}</h3>
                {!versions.data ? (versions.error ? <p className="quiet-words">{versions.error}</p> : <Waiting of={versions} lines={6} />) : rows.length ? rows.map((entry) => (
                  <button key={entry.name} type="button" data-row className={`quiet ${entry.name === tag ? "on" : ""}`} aria-pressed={entry.name === tag} onClick={() => choose(`${repo}:${entry.name}`)} onDoubleClick={() => void pull()}>
                    <strong className="truncate">{entry.name}</strong>{tags.includes(`${repo}:${entry.name}`) ? <span className="dk-here"><Icon name="check" size={14} />Here</span> : null}<span className="grow" />
                    <span className="num faint size">{entry.size ? bytes(entry.size) : ""}</span><span className="num faint when">{age(entry.updatedAt)}</span>
                  </button>
                )) : <p className="quiet-words">None of its newest tags has “{tag}” in it. An older one is fetched all the same.</p>}
              </>
            )}
        </div>
      </div>
      <div className="dialog-foot">
        <select className="dk-platform" aria-label="For which kind of computer" value={platform} onChange={(event) => setPlatform(event.target.value)}><option value="">For this computer</option><option value="linux/amd64">For linux/amd64</option><option value="linux/arm64">For linux/arm64</option></select>
        <span className="grow" /><button type="button" onClick={close}>Cancel</button>
        <button className="primary dk-pull-go" type="submit" disabled={!name || busy}>{busy ? <span className="spinner" /> : null}<span className="truncate">{name ? `Pull ${tag === "" ? `${repo}:latest` : name}` : "Pull"}</span></button>
      </div>
    </form>
  );
}

/** Opens it, with a name in it when there is one. */
export const openPull = (ref = ""): void => void openDialog((close) => <PullDialog first={ref} close={close} />, "dk-pull");
