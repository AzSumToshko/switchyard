// What can be done with volumes: they hold what programs keep, so every dialog here says plainly
// what happens to the data in them.
import { useState } from "react";
import { Icon } from "../../../components/icons";
import { copyText, openDialog, type MenuEntry } from "../../../components/overlay";
import { bridge } from "../../../lib/bridge";
import { openRow, useDocker, type ActionResult, type ContainerRow, type VolumeRow } from "../data";
import { bytes, plural } from "../format";
import { Check, Field, Form, listed, Names, PathField, tell, total } from "./common";
import { filled, Pairs, type Pair } from "./Pairs";

export const shortName = (row: Pick<VolumeRow, "name" | "anonymous">): string => (row.anonymous ? `Unnamed ${row.name.slice(0, 12)}` : row.name);
const ON: ContainerRow["state"][] = ["running", "paused", "restarting"];
/** Which containers have it, and whether they run and may write to it. */
export function usersOf(row: VolumeRow, containers: ContainerRow[]): { all: ContainerRow[]; on: ContainerRow[]; writing: ContainerRow[] } {
  const all = containers.filter((entry) => row.usedBy.includes(entry.id));
  const on = all.filter((entry) => ON.includes(entry.state));
  return { all, on, writing: on.filter((entry) => entry.mounts.some((mount) => mount.name === row.name && mount.writable)) };
}
/** Where containers have it: "api at /data". What an unnamed volume is known by. */
export const placesOf = (row: VolumeRow, containers: ContainerRow[]): string => listed(containers.filter((entry) => row.usedBy.includes(entry.id)).map((entry) => `${entry.name} at ${entry.mounts.find((mount) => mount.name === row.name)?.target ?? "?"}`), 1);

/** The name as Docker takes it; what is wrong with it is said while it is typed. */
const NAME = /^[a-zA-Z0-9][\w.-]+$/;
const nameHelp = (name: string, taken: boolean): string => (taken ? "There is a volume of that name already." : name && !NAME.test(name) ? "Two or more letters, digits, dots, dashes and underscores, beginning with a letter or a digit." : "");
function NameField({ value, onChange, label = "Name", help, autoFocus }: { value: string; onChange: (name: string) => void; label?: string; help?: string; autoFocus?: boolean }) {
  const taken = useDocker((state) => state.volumes.some((row) => row.name === value.trim()));
  const wrong = nameHelp(value.trim(), taken);
  return <Field label={label} help={wrong || help}><input type="text" value={value} spellCheck={false} autoFocus={autoFocus} aria-invalid={Boolean(wrong)} placeholder="shop_data" onChange={(event) => onChange(event.target.value)} /></Field>;
}
const useFree = (name: string): boolean => useDocker((state) => NAME.test(name.trim()) && !state.volumes.some((row) => row.name === name.trim()));

function CreateVolume({ close }: { close: () => void }) {
  const [name, setName] = useState("");
  const [more, setMore] = useState(false);
  const [driver, setDriver] = useState("local");
  const [options, setOptions] = useState<Pair[]>([]);
  return (
    <Form title="New volume" action="Create" disabled={!useFree(name)} close={close}
      run={async () => { const made = await bridge.post<{ name: string }>("/docker/volumes/create", { name: name.trim(), driver: driver.trim(), options: filled(options) }); openRow("volumes", "volume", made.name); }}>
      <NameField value={name} onChange={setName} autoFocus help="A place Docker keeps for data. It stays when containers are removed." />
      <button type="button" className="quiet small disclosure" aria-expanded={more} onClick={() => setMore(!more)}><Icon name={more ? "chevronDown" : "chevronRight"} size={14} />Driver and options</button>
      {more ? <><Field label="Driver" help="“local” keeps it on this computer, and with options on a network share."><input type="text" value={driver} spellCheck={false} onChange={(event) => setDriver(event.target.value)} /></Field><Pairs label="Options" rows={options} onChange={setOptions} example={["type", "nfs"]} add="Add an option" /></> : null}
    </Form>
  );
}
export const createVolume = (): void => void openDialog((close) => <CreateVolume close={close} />, "medium");

function RemoveVolumes({ rows, close }: { rows: VolumeRow[]; close: () => void }) {
  const containers = useDocker((state) => state.containers);
  const all = rows.map((row) => ({ row, users: usersOf(row, containers).all }));
  const going = all.filter((entry) => !entry.users.length).map((entry) => entry.row);
  const kept = all.filter((entry) => entry.users.length);
  const one = rows.length === 1 ? rows[0]! : undefined;
  const size = total(going, (row) => row.size);
  return (
    <Form title={one ? `Delete ${shortName(one)}?` : `Delete ${going.length === rows.length ? "" : `${going.length} of `}${rows.length} volumes?`} action={going.length > 1 ? `Delete ${going.length} volumes` : "Delete the volume"} busyLabel="Deleting" disabled={!going.length} close={close}
      foot={one && going.length ? <button type="button" onClick={() => { close(); backUpVolume(one); }}><Icon name="download" size={14} />Back up first</button> : null}
      run={async () => { tell(await bridge.post<ActionResult>("/docker/volumes/remove", { names: going.map((row) => row.name) })); }}>
      {going.length ? <p>The data in {going.length === 1 ? "it" : "them"} is gone for good{size ? <>: <b className="num">{bytes(size)}</b></> : ""}. It cannot be brought back.</p> : null}
      {going.length && !one ? <Names rows={going.map((row) => ({ key: row.name, name: shortName(row), start: row.stack && `${row.stack}_`, size: row.size }))} /> : null}
      {one?.stack && going.length ? <p className="muted">It belongs to the stack {one.stack}, which begins with an empty one the next time it is brought up.</p> : null}
      {kept.length ? <div className="dk-note"><Icon name="alert" size={14} /><span className="grow">{one ? `It stays: ${listed(kept[0]!.users.map((entry) => entry.name))} ${kept[0]!.users.length === 1 ? "has" : "have"} it. A volume can go once no container has it, not even a stopped one.` : `${plural(kept.length, "volume")} ${kept.length === 1 ? "is" : "are"} skipped, because containers have ${kept.length === 1 ? "it" : "them"}, running or not:`}</span></div> : null}
      {kept.length && !one ? <Names rows={kept.map(({ row, users }) => ({ key: row.name, name: shortName(row), start: row.stack && `${row.stack}_`, note: listed(users.map((entry) => entry.name), 1) }))} /> : null}
    </Form>
  );
}
export const removeVolumes = (rows: VolumeRow[]): void => { if (rows.length) openDialog((close) => <RemoveVolumes rows={rows} close={close} />, "medium"); };

function Writers({ row }: { row: VolumeRow }) {
  const containers = useDocker((state) => state.containers);
  const { writing } = usersOf(row, containers);
  if (!writing.length) return null;
  return <div className="dk-note warn"><Icon name="alert" size={14} /><span className="grow">{listed(writing.map((entry) => entry.name))} {writing.length === 1 ? "is running and may write to it" : "are running and may write to it"} meanwhile. For a copy of a database that is sure to be whole, stop {writing.length === 1 ? "it" : "them"} first.</span></div>;
}

function BackUp({ row, close }: { row: VolumeRow; close: () => void }) {
  const [folder, setFolder] = useState("");
  return (
    <Form title={`Back up ${shortName(row)}`} action="Back up" close={close} run={() => bridge.post("/docker/volumes/backup", { name: row.name, folder: folder.trim() || undefined })}>
      <p className="muted">Everything in it is packed into one .tar.gz file{row.size ? <>. There are <span className="num">{bytes(row.size)}</span> in it</> : ""}.</p>
      <PathField label="Folder" kind="folder" value={folder} onChange={setFolder} placeholder="Downloads" autoFocus />
      <Writers row={row} />
    </Form>
  );
}
export const backUpVolume = (row: VolumeRow): void => void openDialog((close) => <BackUp row={row} close={close} />, "medium");

/** "shop_data-2026-12-25-0317.tar.gz" was made from shop_data. */
const nameFrom = (path: string): string => (path.split(/[\\/]/).at(-1) ?? "").replace(/\.(?:tar\.gz|tgz|tar)$/i, "").replace(/-\d{4}-\d{2}-\d{2}-\d{4}(?:-\d+)?$/, "").replace(/[^\w.-]+/g, "-");

function Restore({ row, close }: { row?: VolumeRow; close: () => void }) {
  const [file, setFile] = useState("");
  const [into, setInto] = useState<"new" | "this">(row ? "this" : "new");
  const [typed, setTyped] = useState<string | null>(null);
  const [sure, setSure] = useState(false);
  const containers = useDocker((state) => state.containers);
  const on = row ? usersOf(row, containers).on : [];
  const name = typed ?? (nameFrom(file) ? `${nameFrom(file)}-restored` : "");
  const free = useFree(name);
  const ready = into === "new" ? free : sure && !on.length;
  return (
    <Form title={row ? `Restore ${shortName(row)}` : "Restore a volume from a file"} action="Restore" disabled={!file.trim() || !ready} close={close}
      run={() => bridge.post("/docker/volumes/restore", into === "this" ? { file: file.trim(), name: row!.name, replace: true } : { file: file.trim(), name: name.trim() })}>
      <PathField label="Backup" kind="file" endings={["gz", "tgz", "tar"]} value={file} onChange={setFile} placeholder="C:\backups\shop_data-2026-12-25-0317.tar.gz" autoFocus />
      {row ? <div className="field"><span className="label">Into</span><div className="choice"><button type="button" className={into === "this" ? "on" : ""} aria-pressed={into === "this"} onClick={() => setInto("this")}>This volume</button><button type="button" className={into === "new" ? "on" : ""} aria-pressed={into === "new"} onClick={() => setInto("new")}>A new one</button></div></div> : null}
      {into === "new" ? <NameField label="Name of the new volume" value={name} onChange={setTyped} />
        : on.length ? <div className="dk-note"><Icon name="alert" size={14} /><span className="grow">{listed(on.map((entry) => entry.name))} {on.length === 1 ? "is" : "are"} running and {on.length === 1 ? "uses" : "use"} it. Stop {on.length === 1 ? "it" : "them"} first, or restore into a new volume.</span></div>
        : <Check checked={sure} onChange={setSure} title="Replace what is in it now" text={`What is in ${shortName(row!)} today${row!.size ? ` (${bytes(row!.size)})` : ""} is deleted and cannot be brought back.`} />}
    </Form>
  );
}
export const restoreVolume = (row?: VolumeRow): void => void openDialog((close) => <Restore row={row} close={close} />, "medium");

function Clone({ row, close }: { row: VolumeRow; close: () => void }) {
  const [name, setName] = useState(row.anonymous ? "" : `${row.name}-copy`);
  return (
    <Form title={`Copy ${shortName(row)}`} action="Copy" disabled={!useFree(name)} close={close} run={() => bridge.post("/docker/volumes/clone", { from: row.name, to: name.trim() })}>
      <NameField label="Name of the copy" value={name} onChange={setName} autoFocus help={`Everything in it is copied${row.size ? `, ${bytes(row.size)}` : ""}. This one stays as it is.`} />
      <Writers row={row} />
    </Form>
  );
}
export const cloneVolume = (row: VolumeRow): void => void openDialog((close) => <Clone row={row} close={close} />, "medium");

export function volumeMenu(row: VolumeRow): MenuEntry[] {
  return [
    { label: "Look at its files", icon: "folder", run: () => openRow("volumes", "volume", row.name, "files") },
    { label: "Copy its name", icon: "copy", run: () => copyText(row.name, "Name copied") },
    "-",
    { label: "Back up to a file", icon: "download", run: () => backUpVolume(row) },
    { label: "Restore from a file", icon: "undo", run: () => restoreVolume(row) },
    { label: "Copy into a new volume", icon: "versions", hint: "Clone", run: () => cloneVolume(row) },
    "-",
    { label: "Delete", icon: "trash", danger: true, run: () => removeVolumes([row]) },
  ];
}
