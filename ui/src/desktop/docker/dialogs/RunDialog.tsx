// Runs an image: the image, found here or on Docker Hub, and what it needs from this computer
// (ports, volumes and folders, variables), with the docker command that does the same under it.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { IconButton } from "../../../components/basics";
import { Icon } from "../../../components/icons";
import { copyText, openDialog } from "../../../components/overlay";
import { bridge } from "../../../lib/bridge";
import { formatAgo } from "../../../lib/format";
import { jobEnd, say, send } from "../actions";
import { docker, goTo, useDocker, type ContainerRow, type HubRow, type HubTag, type ImageDetail, type RunSpec } from "../data";
import { RESTARTS, SizeField, sizeBytes } from "../detail/StatsTab";
import { bytes, plural } from "../format";
import { asCommand, elsewhere, errorAbout, freePort, fullName, hereAs, looksSecret, portUser, readEnv, readWords, splitImage, type Place } from "./run";

let nextKey = 1;
interface PortLine { key: number; host: string; container: string; proto: "tcp" | "udp" }
interface MountLine { key: number; type: "volume" | "bind"; source: string; target: string; readonly: boolean }
interface EnvLine { key: number; name: string; value: string }

// ---------------- the image ----------------

interface Choice { id: string; group: string; name: string; note: string; more?: string; official?: boolean; /** What it puts into the field; with a colon at its end the tags are next. */ gives: string }

/** What fits what is typed: images of this computer, Docker Hub's, and once an image is named, its tags. */
function useChoices(typed: string, open: boolean): { choices: Choice[]; busy: boolean; problem: string } {
  const images = useDocker((state) => state.images);
  const [hub, setHub] = useState<{ of: string; rows: HubRow[]; problem: string }>({ of: "", rows: [], problem: "" });
  const [tags, setTags] = useState<{ of: string; rows: HubTag[]; problem: string }>({ of: "", rows: [], problem: "" });
  const text = typed.trim();
  const { repo, tag } = splitImage(text);
  const words = tag === undefined && text.length >= 2 && !elsewhere(text) ? text : "";
  const named = tag !== undefined && !elsewhere(repo) ? repo : "";
  useEffect(() => {
    if (!open || !words || hub.of === words) return;
    let over = false;
    // Asked once the typing rests: Docker Hub counts questions.
    const timer = setTimeout(() => void bridge.get<{ results: HubRow[] }>(`/docker/images/search?q=${encodeURIComponent(words)}`).then((answer) => { if (!over) setHub({ of: words, rows: answer.results, problem: "" }); }, (err: Error) => { if (!over) setHub({ of: words, rows: [], problem: err.message }); }), 350);
    return () => { over = true; clearTimeout(timer); };
  }, [open, words]);
  useEffect(() => {
    if (!open || !named || tags.of === named) return;
    let over = false;
    const timer = setTimeout(() => void bridge.get<{ tags: HubTag[] }>(`/docker/images/tags?repo=${encodeURIComponent(named)}`).then((answer) => { if (!over) setTags({ of: named, rows: answer.tags, problem: "" }); }, (err: Error) => { if (!over) setTags({ of: named, rows: [], problem: err.message }); }), 150);
    return () => { over = true; clearTimeout(timer); };
  }, [open, named]);
  return useMemo(() => {
    const low = text.toLowerCase();
    const mine = images.flatMap((row) => row.tags.map((name) => ({ row, name }))).filter(({ name }) => name.toLowerCase().includes(low))
      .sort((a, b) => Number(b.name.toLowerCase().startsWith(low)) - Number(a.name.toLowerCase().startsWith(low)) || b.row.createdAt - a.row.createdAt || a.name.localeCompare(b.name))
      .slice(0, words || named ? 6 : 40).map(({ row, name }): Choice => ({ id: `here ${name}`, group: "On this computer", name, note: bytes(row.size), gives: name }));
    if (named) {
      const have = new Set(mine.map((choice) => choice.name));
      const rows = tags.of === named ? tags.rows.filter((row) => row.name.toLowerCase().includes((tag ?? "").toLowerCase()) && !have.has(`${named}:${row.name}`)) : [];
      return { choices: [...mine, ...rows.map((row): Choice => ({ id: `tag ${row.name}`, group: `Tags of ${named} on Docker Hub`, name: row.name, note: row.size ? bytes(row.size) : "", more: row.updatedAt ? formatAgo(row.updatedAt) : "", gives: `${named}:${row.name}` }))], busy: tags.of !== named, problem: tags.of === named ? tags.problem : "" };
    }
    // The last answer stays while the next one is on its way.
    const rows = words ? hub.rows.filter((row) => hub.of === words || row.name.toLowerCase().includes(low)) : [];
    return { choices: [...mine, ...rows.slice(0, 20).map((row): Choice => ({ id: `hub ${row.name}`, group: "On Docker Hub", name: row.name, note: row.stars ? `${row.stars.toLocaleString()} stars` : "", more: row.description, official: row.official, gives: `${row.name}:` }))], busy: Boolean(words) && hub.of !== words, problem: words && hub.of === words ? hub.problem : "" };
  }, [images, text, hub, tags, words, named, tag]);
}

function ImageField({ value, onChange, problem }: { value: string; onChange: (value: string) => void; problem: string }) {
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(-1);
  const { choices, busy, problem: silent } = useChoices(value, open);
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => { setAt(-1); }, [value]);
  useEffect(() => { list.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" }); }, [at]);
  const take = (choice: Choice) => { onChange(choice.gives); if (choice.gives.endsWith(":")) field.current?.focus(); else setOpen(false); };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) return setOpen(true);
      const step = event.key === "ArrowDown" ? 1 : -1;
      setAt(choices.length ? (at < 0 && step < 0 ? choices.length - 1 : (at + step + choices.length) % choices.length) : -1);
    } else if (event.key === "Enter" && open && at >= 0) { event.preventDefault(); take(choices[at]!); }
    // The list closes on Escape, not the dialog around it.
    else if (event.key === "Escape" && open) { event.stopPropagation(); setOpen(false); }
  };
  return (
    <div className="dk-image-field" onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
      <input ref={field} type="text" className="mono" value={value} autoFocus={!value} spellCheck={false} placeholder="postgres:16-alpine" aria-label="Image" role="combobox" aria-expanded={open} aria-controls={id} aria-activedescendant={at >= 0 ? `${id}-${at}` : undefined} aria-invalid={Boolean(problem)}
        onChange={(event) => { onChange(event.target.value); setOpen(true); }} onMouseDown={() => setOpen(true)} onKeyDown={onKey} />
      {busy && open ? <span className="spinner" /> : null}
      {open && (choices.length || busy || silent) ? (
        <div className="dk-choices" id={id} role="listbox" ref={list} tabIndex={-1}>
          {choices.map((choice, index) => (
            <div key={choice.id}>
              {choices[index - 1]?.group !== choice.group ? <p className="group">{choice.group}</p> : null}
              {/* The mouse must not take the focus from the field: leaving it closes the list. */}
              <div className="choice" id={`${id}-${index}`} role="option" aria-selected={index === at} onMouseDown={(event) => event.preventDefault()} onMouseMove={() => setAt(index)} onClick={() => take(choice)}>
                <span className="mono truncate" title={choice.name}>{choice.name}</span>{choice.official ? <span className="dk-official">Official</span> : null}
                <span className="faint truncate grow" title={choice.more}>{choice.more}</span><span className="faint num">{choice.note}</span>
              </div>
            </div>
          ))}
          {busy ? <p className="faint note">Asking Docker Hub</p> : silent ? <p className="faint note">{silent}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

// ---------------- pieces ----------------

function Group({ title, hint, problem, action, children }: { title: string; hint?: ReactNode; problem?: string; action: ReactNode; children: ReactNode }) {
  return <section className="dk-run-group"><header><h2>{title}</h2>{hint ? <span className="faint truncate">{hint}</span> : null}<span className="grow" />{action}</header>{children}{problem ? <p className="bad-text dk-run-problem" role="alert"><Icon name="alert" size={14} />{problem}</p> : null}</section>;
}

/** Lines of an .env file, typed or pasted. What is pasted is taken at once. */
function EnvPaste({ take, close }: { take: (text: string) => void; close: () => void }) {
  const [text, setText] = useState("");
  const count = readEnv(text).length;
  return (
    <div className="dk-env-paste">
      <textarea className="mono" rows={4} value={text} autoFocus spellCheck={false} aria-label="Lines of an .env file" placeholder={"POSTGRES_PASSWORD=...\nTZ=Europe/Sofia"} onChange={(event) => setText(event.target.value)}
        onPaste={(event) => { const pasted = event.clipboardData.getData("text"); if (!text.trim() && readEnv(pasted).length) { event.preventDefault(); take(pasted); } }}
        onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); close(); } if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && count) { event.preventDefault(); take(text); } }} />
      <button type="button" className="small" disabled={!count} onClick={() => take(text)}>{count ? `Add ${plural(count, "variable")}` : "Add"}</button><button type="button" className="small quiet" onClick={close}>Cancel</button>
    </div>
  );
}

/** Waits until the page has read of a container: opened before that, its panel would close again. */
function whenHere(find: (row: ContainerRow) => boolean): Promise<ContainerRow | undefined> {
  return new Promise((resolve) => {
    const look = () => { const row = docker.get().containers.find(find); if (row) { stop(); clearTimeout(timer); resolve(row); } };
    const timer = setTimeout(() => { stop(); resolve(undefined); }, 8000);
    const stop = docker.subscribe(look);
    look();
  });
}

/** What a first name for a volume is made of: "postgres" of "ghcr.io/x/postgres:16". */
const plainName = (image: string): string => splitImage(image).repo.split("/").at(-1)?.replace(/[^\w.-]/g, "") || "data";

// ---------------- the dialog ----------------

function RunDialog({ start, close }: { start: string; close: () => void }) {
  const [image, setImage] = useState(start);
  const [name, setName] = useState("");
  const [ports, setPorts] = useState<PortLine[]>([]);
  const [mounts, setMounts] = useState<MountLine[]>([]);
  const [env, setEnv] = useState<EnvLine[]>([]);
  const [pasting, setPasting] = useState(false);
  const [network, setNetwork] = useState("");
  const [restart, setRestart] = useState("no");
  const [memory, setMemory] = useState<{ amount: string; unit: "MB" | "GB" }>({ amount: "", unit: "MB" });
  const [cpus, setCpus] = useState("");
  const [command, setCommand] = useState("");
  const [remove, setRemove] = useState(false);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [jobId, setJobId] = useState("");
  const [wrong, setWrong] = useState<{ place: Place; text: string; port?: number }>({ place: "", text: "" });
  const [about, setAbout] = useState<{ image: string; detail: ImageDetail }>();
  /** The rows of ports were changed by hand: another image no longer replaces them. */
  const touched = useRef(false);
  const gone = useRef(false);
  const body = useRef<HTMLDivElement>(null);
  const [images, containers, volumes, networks, engineCpus] = useDocker((state) => [state.images, state.containers, state.volumes, state.networks, state.engine?.cpus ?? 0]) as [ReturnType<typeof docker.get>["images"], ContainerRow[], ReturnType<typeof docker.get>["volumes"], ReturnType<typeof docker.get>["networks"], number];
  const job = useDocker((state) => (jobId ? state.jobs.find((row) => row.id === jobId) : undefined));
  const here = hereAs(images, image);
  const known = about && here && about.image === here.id ? about.detail : undefined;
  useEffect(() => () => { gone.current = true; }, []);

  // What the image says it opens and keeps becomes the first rows.
  useEffect(() => {
    if (!here) return;
    let over = false;
    bridge.get<ImageDetail>(`/docker/images/detail?id=${encodeURIComponent(here.id)}`).then((detail) => { if (!over) setAbout({ image: here.id, detail }); }, () => {});
    return () => { over = true; };
  }, [here?.id]);
  useEffect(() => {
    if (touched.current) return;
    const used: number[] = [];
    setPorts((known?.exposed ?? []).map((entry) => {
      const [port = "0", proto = "tcp"] = entry.split("/");
      // Ports below 1024 are often taken on a computer that serves something already: 80 becomes 8080.
      const host = freePort(docker.get().containers, Number(port) < 1024 ? Number(port) + 8000 : Number(port), proto, used);
      used.push(host);
      return { key: nextKey++, host: String(host), container: port, proto: proto === "udp" ? "udp" : "tcp" };
    }));
  }, [known]);

  const setPort = (key: number, change: Partial<PortLine>) => { touched.current = true; setPorts((rows) => rows.map((row) => (row.key === key ? { ...row, ...change } : row))); if (wrong.place === "ports") setWrong({ place: "", text: "" }); };
  const setMount = (key: number, change: Partial<MountLine>) => { setMounts((rows) => rows.map((row) => (row.key === key ? { ...row, ...change } : row))); if (wrong.place === "mounts") setWrong({ place: "", text: "" }); };
  const setLine = (key: number, change: Partial<EnvLine>) => setEnv((rows) => rows.map((row) => (row.key === key ? { ...row, ...change } : row)));
  const fill = (text: string) => {
    const found = readEnv(text);
    if (found.length) setEnv((rows) => [...rows.filter((row) => row.name && !found.some((entry) => entry.name === row.name)), ...found.map((entry) => ({ key: nextKey++, ...entry }))]);
    return found.length;
  };
  /** Several lines pasted into a name are an .env file, whatever field they went into. */
  const pasted = (event: React.ClipboardEvent) => { const text = event.clipboardData.getData("text"); if (/\n/.test(text.trim()) && readEnv(text).length) { event.preventDefault(); fill(text); } };

  const spec = useMemo((): RunSpec => {
    const [rowsOfPorts, rowsOfMounts, rowsOfEnv] = [ports.filter((row) => row.container.trim()), mounts.filter((row) => row.source.trim() && row.target.trim()), env.filter((row) => row.name.trim())];
    const words = readWords(command);
    return {
      image: image.trim().replace(/:$/, ""), ...(name.trim() ? { name: name.trim() } : {}),
      ...(rowsOfPorts.length ? { ports: rowsOfPorts.map((row) => ({ host: row.host.trim() ? Number(row.host) : null, container: Number(row.container), proto: row.proto })) } : {}),
      ...(rowsOfMounts.length ? { mounts: rowsOfMounts.map((row) => ({ type: row.type, source: row.source.trim(), target: row.target.trim(), ...(row.readonly ? { readonly: true } : {}) })) } : {}),
      ...(rowsOfEnv.length ? { env: rowsOfEnv.map((row) => ({ name: row.name.trim(), value: row.value })) } : {}),
      ...(network ? { network } : {}), ...(!remove && restart !== "no" ? { restart: restart as RunSpec["restart"] } : {}), ...(sizeBytes(memory) ? { memory: sizeBytes(memory) } : {}), ...(Number(cpus) > 0 ? { cpus: Number(cpus) } : {}),
      ...(words.length ? { command: words } : {}), ...(remove ? { remove: true } : {}),
    };
  }, [image, name, ports, mounts, env, network, restart, memory, cpus, command, remove]);
  const parts = asCommand(spec);
  const half = mounts.some((row) => Boolean(row.source.trim()) !== Boolean(row.target.trim()));
  const nameTaken = name.trim() && containers.some((row) => row.name === name.trim()) ? `There is already a container called ${name.trim()}.` : "";

  const fail = (message: string) => {
    const found = errorAbout(message, spec);
    setWrong(found);
    if (found.place === "more") setMore(true);
    // What is wrong may be out of sight in a long form.
    setTimeout(() => body.current?.querySelector("[role=alert]")?.scrollIntoView({ block: "nearest" }));
  };
  const run = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !spec.image) return;
    setBusy(true);
    setWrong({ place: "", text: "" });
    try {
      const answer = await bridge.post<{ id?: string; name?: string; job?: string }>("/docker/containers/run", here ? spec : { ...spec, pull: true });
      let find = (row: ContainerRow) => row.id === answer.id;
      if (answer.job) {
        setJobId(answer.job);
        const end = await jobEnd(answer.job);
        // Closed meanwhile: the corner shows how it ended, and nobody is taken away from what they do now.
        if (gone.current) return;
        setJobId("");
        if (end?.state !== "done") { fail(end?.state === "cancelled" ? "It was stopped." : end?.error || "It could not be run."); return setBusy(false); }
        const made = /^(\S+) is running/.exec(end.result)?.[1] ?? spec.name;
        find = (row) => row.name === made;
      }
      const row = await whenHere(find);
      if (gone.current) return;
      close();
      if (row) goTo("container", row.id, "logs");
    } catch (err) {
      if (gone.current) return say(err);
      fail((err as Error).message);
      setBusy(false);
    }
  };

  const state = !image.trim() ? "" : here ? `On this computer, ${bytes(here.size)}` : splitImage(image).tag === "" ? "Choose a tag" : "Not on this computer yet: it is fetched first";
  return (
    <form className="dk-run" onSubmit={run}>
      <div className="dialog-head"><h1 id="dialog-title">Run an image</h1><span className="grow" /><IconButton icon="x" label="Close" type="button" onClick={close} /></div>
      <div className="dialog-body" ref={body}>
        <fieldset disabled={busy}>
          <div className="dk-run-top">
            <div className="field"><span className="label">Image</span><ImageField value={image} onChange={(next) => { setImage(next); if (wrong.place === "image") setWrong({ place: "", text: "" }); }} problem={wrong.place === "image" ? wrong.text : ""} />
              {wrong.place === "image" ? <span className="hint bad-text" role="alert">{wrong.text}</span> : <span className="hint">{state || "One of this computer, or any of Docker Hub"}</span>}</div>
            <label className="field"><span className="label">Name</span><input type="text" value={name} spellCheck={false} placeholder="Docker makes one up" aria-invalid={Boolean(nameTaken || wrong.place === "name")} onChange={(event) => { setName(event.target.value); if (wrong.place === "name") setWrong({ place: "", text: "" }); }} />
              {nameTaken || wrong.place === "name" ? <span className="hint bad-text" role="alert">{nameTaken || wrong.text}</span> : null}</label>
          </div>

          <Group title="Ports" hint={ports.length ? "" : known && !known.exposed.length ? "The image opens none" : "Nothing can reach it from outside yet"} problem={wrong.place === "ports" ? wrong.text : ""} action={<button type="button" className="small quiet" onClick={() => { touched.current = true; setPorts((rows) => [...rows, { key: nextKey++, host: "", container: "", proto: "tcp" }]); }}><Icon name="plus" size={14} />Add a port</button>}>
            {ports.length ? <div className="dk-run-rows ports">
              <span className="head">On this computer</span><span /><span className="head">In the container</span><span /><span />
              {ports.map((row) => {
                const host = Number(row.host);
                const user = host ? portUser(containers, host, row.proto) : undefined;
                const twice = host > 0 && ports.some((other) => other !== row && Number(other.host) === host && other.proto === row.proto);
                return [
                  <input key={`h${row.key}`} type="number" min={1} max={65535} value={row.host} placeholder="Any free one" aria-label="Port on this computer" aria-invalid={Boolean(user) || twice || wrong.port === host && host > 0} onChange={(event) => setPort(row.key, { host: event.target.value })} />,
                  <Icon key={`a${row.key}`} name="arrowRight" size={14} />,
                  <input key={`c${row.key}`} type="number" min={1} max={65535} value={row.container} placeholder="80" aria-label="Port in the container" autoFocus={!row.container} onChange={(event) => setPort(row.key, { container: event.target.value })} />,
                  <select key={`p${row.key}`} value={row.proto} aria-label="Protocol" onChange={(event) => setPort(row.key, { proto: event.target.value as "tcp" | "udp" })}><option value="tcp">TCP</option><option value="udp">UDP</option></select>,
                  <IconButton key={`x${row.key}`} type="button" icon="x" label="Take this port out" onClick={() => { touched.current = true; setPorts((rows) => rows.filter((other) => other !== row)); }} />,
                  user || twice ? <p key={`w${row.key}`} className="hint warn">{user ? `${user.name} uses ${host}.` : `${host} is here twice.`} <button type="button" className="link" onClick={() => setPort(row.key, { host: String(freePort(containers, host + 1, row.proto, ports.map((other) => Number(other.host)))) })}>Use {freePort(containers, host + 1, row.proto, ports.map((other) => Number(other.host)))}</button></p> : null,
                ];
              })}
            </div> : null}
          </Group>

          <Group title="Volumes and folders" hint={mounts.length ? "" : "What it writes is lost with it unless it is kept here"} problem={wrong.place === "mounts" ? wrong.text : half ? "A row needs both: what is kept, and where it is in the container." : ""} action={<><button type="button" className="small quiet" onClick={() => setMounts((rows) => [...rows, { key: nextKey++, type: "volume", source: "", target: "", readonly: false }])}><Icon name="disk" size={14} />Add a volume</button><button type="button" className="small quiet" onClick={async () => { const folder = await bridge.pickFolder().catch(() => null); setMounts((rows) => [...rows, { key: nextKey++, type: "bind", source: folder ?? "", target: "", readonly: false }]); }}><Icon name="folder" size={14} />Add a folder</button></>}>
            {known?.volumes.filter((target) => !mounts.some((row) => row.target === target)).map((target) => (
              <p key={target} className="dk-run-offer"><Icon name="disk" size={14} /><span>The image keeps its data in <code>{target}</code></span><button type="button" className="small" onClick={() => setMounts((rows) => [...rows, { key: nextKey++, type: "volume", source: `${name.trim() || plainName(image)}-data`, target, readonly: false }])}>Keep it in a volume</button></p>
            ))}
            {mounts.length ? <div className="dk-run-rows mounts">
              <span className="head">From</span><span /><span className="head">Where in the container</span><span className="head">Read only</span><span />
              {mounts.map((row) => [
                <span key={`s${row.key}`} className="source"><Icon name={row.type === "volume" ? "disk" : "folder"} />
                  <input type="text" value={row.source} spellCheck={false} placeholder={row.type === "volume" ? "A volume, or a new name" : "C:\\Users\\you\\project"} aria-label={row.type === "volume" ? "Volume" : "Folder of this computer"} list={row.type === "volume" ? "dk-volumes" : undefined} autoFocus={!row.source} title={row.source} onChange={(event) => setMount(row.key, { source: event.target.value })} />
                  {row.type === "bind" ? <IconButton type="button" icon="more" label="Choose a folder" onClick={async () => { const folder = await bridge.pickFolder(row.source || undefined).catch(() => null); if (folder) setMount(row.key, { source: folder }); }} /> : null}</span>,
                <Icon key={`a${row.key}`} name="arrowRight" size={14} />,
                <input key={`t${row.key}`} type="text" className="mono" value={row.target} spellCheck={false} placeholder="/data" aria-label="Folder in the container" aria-invalid={Boolean(row.target) && !row.target.startsWith("/")} onChange={(event) => setMount(row.key, { target: event.target.value })} />,
                <span key={`r${row.key}`} className="ro"><input type="checkbox" checked={row.readonly} aria-label="Read only" onChange={(event) => setMount(row.key, { readonly: event.target.checked })} /></span>,
                <IconButton key={`x${row.key}`} type="button" icon="x" label="Take this out" onClick={() => setMounts((rows) => rows.filter((other) => other !== row))} />,
                row.type === "volume" && row.source.trim() && !volumes.some((volume) => volume.name === row.source.trim()) ? <p key={`n${row.key}`} className="hint">A new volume called {row.source.trim()} is made for it.</p> : null,
              ])}
            </div> : null}
            <datalist id="dk-volumes">{volumes.filter((volume) => !volume.anonymous).map((volume) => <option key={volume.name} value={volume.name}>{volume.usedBy.length ? `Used by ${plural(volume.usedBy.length, "container")}` : "Unused"}</option>)}</datalist>
          </Group>

          <Group title="Environment" hint={env.length ? "" : "Passwords and settings the program reads"} problem={wrong.place === "env" ? wrong.text : ""} action={<><button type="button" className={`small quiet ${pasting ? "on" : ""}`} aria-expanded={pasting} onClick={() => setPasting(!pasting)}><Icon name="copy" size={14} />Paste a .env</button><button type="button" className="small quiet" onClick={() => setEnv((rows) => [...rows, { key: nextKey++, name: "", value: "" }])}><Icon name="plus" size={14} />Add a variable</button></>}>
            {pasting ? <EnvPaste take={(text) => { if (fill(text)) setPasting(false); }} close={() => setPasting(false)} /> : null}
            {env.length ? <div className="dk-run-rows env">
              {env.map((row) => { const secret = looksSecret(row.name); return [
                <input key={`n${row.key}`} type="text" className="mono" value={row.name} spellCheck={false} placeholder="NAME" aria-label="Name" autoFocus={!row.name} list="dk-env-names" title={row.name} onPaste={pasted} onChange={(event) => setLine(row.key, { name: event.target.value })} />,
                <span key={`v${row.key}`} className={`value ${secret ? "secret" : ""}`}><input type="text" className="mono" value={row.value} spellCheck={false} placeholder="value" aria-label={secret ? `Value of ${row.name}, a secret` : `Value of ${row.name || "it"}`} onChange={(event) => setLine(row.key, { value: event.target.value })} />{secret ? <span title="Looks like a secret. It can be read in the command below, and by whoever may look into the container."><Icon name="key" size={14} /></span> : null}</span>,
                <IconButton key={`x${row.key}`} type="button" icon="x" label={`Take ${row.name || "it"} out`} onClick={() => setEnv((rows) => rows.filter((other) => other !== row))} />,
              ]; })}
            </div> : null}
            <datalist id="dk-env-names">{(known?.env ?? []).filter((row) => row.name !== "PATH").map((row) => <option key={row.name} value={row.name} />)}</datalist>
          </Group>

          <details className="dk-run-more" open={more} onToggle={(event) => setMore(event.currentTarget.open)}>
            <summary><Icon name="chevronRight" size={14} />Network, limits, command and when it starts again</summary>
            <div className="grid">
              <label className="field"><span className="label">Network</span><select value={network} onChange={(event) => setNetwork(event.target.value)}><option value="">Docker's own (bridge)</option>{networks.filter((entry) => entry.name !== "bridge").map((entry) => <option key={entry.id} value={entry.name}>{entry.name}</option>)}</select></label>
              <label className="field"><span className="label">Start it again</span><select value={remove ? "no" : restart} disabled={remove} onChange={(event) => setRestart(event.target.value)}>{RESTARTS.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}</select></label>
              <label className="field"><span className="label">Memory</span><SizeField value={memory} onChange={setMemory} label="Memory" /></label>
              <label className="field"><span className="label">Processors</span><input type="number" min={0} step="any" value={cpus} placeholder={engineCpus ? `All ${engineCpus}` : "All"} onChange={(event) => setCpus(event.target.value)} /></label>
              <label className="field wide"><span className="label">Command</span><input type="text" className="mono" value={command} spellCheck={false} placeholder={known ? [...known.entrypoint, ...known.command].join(" ") || "The image's own" : "The image's own"} onChange={(event) => setCommand(event.target.value)} /></label>
              <label className="check wide"><input type="checkbox" checked={remove} onChange={(event) => setRemove(event.target.checked)} /><span>Remove it when it ends<span className="faint"> with the volumes that have no name</span></span></label>
            </div>
            {wrong.place === "more" ? <p className="bad-text dk-run-problem" role="alert"><Icon name="alert" size={14} />{wrong.text}</p> : null}
          </details>
          {wrong.text && !wrong.place ? <p className="bad-text dk-run-problem" role="alert"><Icon name="alert" size={14} />{wrong.text}</p> : null}
        </fieldset>
      </div>
      <div className="dk-run-command" aria-label="The same as a command">
        <code className="selectable">{parts.map((part, index) => <span key={index}>{part}{index < parts.length - 1 ? " " : ""}</span>)}</code>
        <IconButton type="button" icon="copy" label="Copy the command" className="quiet small" onClick={() => copyText(parts.join(" "), "Command copied")} />
      </div>
      <div className="dialog-foot">
        {job ? <div className="dk-run-job"><span className="truncate">{job.line || `Fetching ${fullName(image)}`}</span><span className={`dk-progress ${job.progress === null ? "unknown" : ""}`}><i style={job.progress === null ? undefined : { width: `${job.progress * 100}%` }} /></span></div> : <span className="grow" />}
        {job ? <button type="button" onClick={() => send("/jobs/cancel", { id: job.id })}>Stop</button> : null}
        <button type="button" onClick={close}>{job ? "Go on in the background" : "Cancel"}</button>
        <button className="primary" type="submit" disabled={busy || !spec.image || Boolean(nameTaken) || half}>{busy ? <><span className="spinner" />{job ? "Fetching" : "Starting"}</> : <><Icon name="play" />{here || !image.trim() ? "Run" : "Fetch and run"}</>}</button>
      </div>
    </form>
  );
}

export function openRun(image = ""): void {
  openDialog((close) => <RunDialog start={image} close={close} />, "dk-run-dialog");
}
