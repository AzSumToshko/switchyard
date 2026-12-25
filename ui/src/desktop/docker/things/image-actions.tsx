// What can be done with images: the menu of one, and the dialogs that ask before something goes
// out to a registry, gets a name, becomes a file or is removed.
import { useState } from "react";
import { Icon } from "../../../components/icons";
import { copyText, openDialog, type MenuEntry } from "../../../components/overlay";
import { bridge } from "../../../lib/bridge";
import { send, sendJob } from "../actions";
import { openRow, useDocker, type ActionResult, type ContainerRow, type ImageRow, type RegistryRow } from "../data";
import { openRun } from "../dialogs/RunDialog";
import { bytes, plural, shortId } from "../format";
import { Check, Field, Form, listed, Names, PathField, tell, total, useAnswer } from "./common";

const DIGEST = /^(?!<none>)(.+)@sha256:/;
/** An image's name in two parts: the tag is what tells two of them apart, so it is never cut off. */
export function named(row: ImageRow): { name: string; tag: string; plain: boolean } {
  const ref = row.tags[0];
  if (ref) { const at = ref.lastIndexOf(":"); return at > ref.lastIndexOf("/") ? { name: ref.slice(0, at), tag: ref.slice(at + 1), plain: true } : { name: ref, tag: "", plain: true }; }
  const from = row.digests.map((digest) => DIGEST.exec(digest)?.[1]).find(Boolean);
  return from ? { name: from, tag: "without a tag", plain: false } : { name: "Untagged", tag: shortId(row.id), plain: false };
}
export const titleOf = (row: ImageRow): string => row.tags[0] ?? `${named(row).name} ${shortId(row.id)}`;
/** What Docker takes for this image: a name, or its id when it has none. */
export const refOf = (row: ImageRow): string => row.tags[0] ?? row.id;
/** It came from a registry, so a newer one may be there. */
export const fromRegistry = (row: ImageRow): boolean => row.tags.length > 0 && row.digests.some((digest) => DIGEST.test(digest));

const ACTIVE: ContainerRow["state"][] = ["running", "paused", "restarting", "removing"];
/** Which containers keep an image: those that run hold it for sure, the stopped ones only until it is removed by force. */
const holders = (row: ImageRow, containers: ContainerRow[]) => { const users = containers.filter((entry) => row.usedBy.includes(entry.id)); return { active: users.filter((entry) => ACTIVE.includes(entry.state)), stopped: users.filter((entry) => !ACTIVE.includes(entry.state)) }; };

function RemoveImages({ rows, close }: { rows: ImageRow[]; close: () => void }) {
  const containers = useDocker((state) => state.containers);
  const [force, setForce] = useState(false);
  const all = rows.map((row) => ({ row, ...holders(row, containers) }));
  const free = all.filter((entry) => !entry.active.length && !entry.stopped.length);
  const stopped = all.filter((entry) => !entry.active.length && entry.stopped.length);
  const kept = all.filter((entry) => entry.active.length);
  const going = force ? [...free, ...stopped] : free;
  const size = total(going, (entry) => entry.row.size);
  const one = rows.length === 1 ? rows[0]! : undefined;
  return (
    <Form title={one ? `Remove ${titleOf(one)}?` : `Remove ${going.length === rows.length ? "" : `${going.length} of `}${rows.length} images?`} action={going.length > 1 ? `Remove ${going.length}` : "Remove"} busyLabel="Removing" disabled={!going.length} close={close}
      run={async () => { tell(await bridge.post<ActionResult>("/docker/images/remove", { ids: going.map((entry) => entry.row.id), force })); }}>
      {going.length ? <p className="muted">Frees {bytes(size)} at most: layers that another image shares stay. {going.length === 1 ? "If it was built on this computer, it has to be built again when it is needed." : "What was built on this computer has to be built again when it is needed; the rest can be fetched."}</p> : null}
      {one && one.tags.length > 1 ? <p className="muted">It goes with all its names: {listed(one.tags, 6)}.</p> : null}
      {going.length && !one ? <Names rows={going.map(({ row }) => ({ key: row.id, name: titleOf(row), size: row.size }))} /> : null}
      {stopped.length ? <Check checked={force} onChange={setForce} title={one ? "Remove it although stopped containers were made from it" : `Also remove ${plural(stopped.length, "image")} that only stopped containers were made from`} text={`${listed(stopped.flatMap((entry) => entry.stopped.map((row) => row.name)))}. These containers stay as they are, but their image is gone when they are made anew.`} /> : null}
      {kept.length ? <div className="dk-note"><Icon name="alert" size={14} /><span className="grow">{one ? `It stays: ${listed(kept[0]!.active.map((row) => row.name))} ${kept[0]!.active.length === 1 ? "is running" : "are running"} from it. Stop and remove ${kept[0]!.active.length === 1 ? "that container" : "those containers"} first.` : `${plural(kept.length, "image")} ${kept.length === 1 ? "is" : "are"} skipped, because containers run from ${kept.length === 1 ? "it" : "them"}:`}</span></div> : null}
      {kept.length && !one ? <Names rows={kept.map(({ row, active }) => ({ key: row.id, name: titleOf(row), note: listed(active.map((entry) => entry.name), 1) }))} /> : null}
    </Form>
  );
}
export const removeImages = (rows: ImageRow[]): void => { if (rows.length) openDialog((close) => <RemoveImages rows={rows} close={close} />, "medium"); };

/** Takes one name from an image that has several: the image itself stays. */
export const removeTag = async (tag: string): Promise<void> => { tell(await send<ActionResult>("/images/remove", { ids: [tag] }), `${tag} is no longer a name of it`); };

const HUB = "Docker Hub";
/** Where a name leads: "ghcr.io/a/b:1" to ghcr.io, "postgres:16" to Docker Hub. */
export const registryIn = (ref: string): string => { const [first = "", ...rest] = ref.split("/"); return rest.length && (/[.:]/.test(first) || first === "localhost") && !/^(?:index\.)?docker\.io$/.test(first) ? first : HUB; };

function PushImage({ row, close }: { row: ImageRow; close: () => void }) {
  const [ref, setRef] = useState(row.tags[0]!);
  const logins = useAnswer<{ registries: RegistryRow[] }>("/docker/registries");
  const where = registryIn(ref);
  const login = logins.data?.registries.find((entry) => (where === HUB ? entry.name === HUB : entry.registry.includes(where)));
  return (
    <Form title={row.tags.length > 1 ? "Push an image" : `Push ${ref}?`} action="Push" close={close} run={async () => { await bridge.post("/docker/images/push", { ref }); }}>
      {row.tags.length > 1 ? <Field label="Name"><select value={ref} onChange={(event) => setRef(event.target.value)}>{row.tags.map((tag) => <option key={tag}>{tag}</option>)}</select></Field> : null}
      <p className="muted">Sends it to {where}{login?.user ? <> as <b>{login.user}</b></> : null}. Everybody who may read that repository can fetch it from there.</p>
      {logins.data && !login ? <div className="dk-note"><Icon name="key" size={14} /><span className="grow">This computer is not logged in to {where}, so it will likely be refused. Run <code>docker login{where === HUB ? "" : ` ${where}`}</code> in a terminal first.</span></div> : null}
    </Form>
  );
}
export const pushImage = (row: ImageRow): void => { if (row.tags.length) openDialog((close) => <PushImage row={row} close={close} />, "medium"); };

function TagImage({ row, close }: { row: ImageRow; close: () => void }) {
  const [ref, setRef] = useState(row.tags[0] ?? "");
  return (
    <Form title={row.tags.length ? "Another name for this image" : "A name for this image"} action="Add the name" disabled={!ref.trim() || row.tags.includes(ref.trim())} close={close} run={() => bridge.post("/docker/images/tag", { id: row.id, ref: ref.trim() })}>
      <Field label="Name and tag" help={row.tags.length ? `It keeps the ${row.tags.length === 1 ? "name" : "names"} it has: ${listed(row.tags)}.` : "Without a tag it gets “latest”."}><input type="text" value={ref} placeholder="ghcr.io/someone/app:1.2" autoFocus spellCheck={false} onChange={(event) => setRef(event.target.value)} /></Field>
    </Form>
  );
}
export const tagImage = (row: ImageRow): void => void openDialog((close) => <TagImage row={row} close={close} />, "medium");

function SaveImages({ rows, close }: { rows: ImageRow[]; close: () => void }) {
  const first = titleOf(rows[0]!).split("/").at(-1)!.replace(/[^\w.-]+/g, "_");
  const [folder, setFolder] = useState("");
  const [name, setName] = useState(rows.length > 1 ? `${first} and ${rows.length - 1} more` : first);
  return (
    <Form title={rows.length > 1 ? `Save ${rows.length} images to one file` : `Save ${titleOf(rows[0]!)} to a file`} action="Save" close={close} run={() => bridge.post("/docker/images/save", { refs: rows.map(refOf), folder: folder.trim() || undefined, name: name.trim() || undefined })}>
      <Field label="File name" help={`Ends in .tar. About ${bytes(total(rows, (row) => row.size))} or less.`}><input type="text" value={name} autoFocus spellCheck={false} onChange={(event) => setName(event.target.value)} /></Field>
      <PathField label="Folder" kind="folder" value={folder} onChange={setFolder} placeholder="Downloads" />
    </Form>
  );
}
export const saveImages = (rows: ImageRow[]): void => { if (rows.length) openDialog((close) => <SaveImages rows={rows} close={close} />, "medium"); };

function LoadImages({ close }: { close: () => void }) {
  const [file, setFile] = useState("");
  return (
    <Form title="Load images from a file" action="Load" disabled={!file.trim()} close={close} run={() => bridge.post("/docker/images/load", { file: file.trim() })}>
      <PathField label="File" kind="file" endings={["tar", "gz", "tgz"]} value={file} onChange={setFile} placeholder="C:\images\app.tar" help="One that “Save to a file” or docker save made. The images in it get the names they had." autoFocus />
    </Form>
  );
}
export const loadImages = (): void => void openDialog((close) => <LoadImages close={close} />, "medium");

/** Shows what is known against an image, and looks for it when nobody has yet. */
export async function scanImage(row: ImageRow): Promise<void> {
  openRow("images", "image", row.id, "scan");
  await sendJob("/images/scan", { ref: refOf(row) });
}

export function imageMenu(row: ImageRow): MenuEntry[] {
  return [
    { label: "Run", icon: "play", run: () => openRun(refOf(row)) },
    { label: "Push", icon: "upload", disabled: !row.tags.length, hint: row.tags.length ? undefined : "It needs a name first", run: () => pushImage(row) },
    fromRegistry(row) && { label: "Fetch the newest", icon: "download", hint: "Pull", run: () => sendJob("/images/pull", { ref: row.tags[0] }) },
    "-",
    { label: "Copy its name", icon: "copy", run: () => copyText(refOf(row), "Name copied") },
    { label: "Give it another name", icon: "pencil", hint: "Tag", run: () => tagImage(row) },
    { label: "Save to a file", icon: "file", run: () => saveImages([row]) },
    { label: "Look for weaknesses", icon: "search", hint: "Scan", run: () => scanImage(row) },
    "-",
    { label: "Remove", icon: "trash", danger: true, run: () => removeImages([row]) },
  ];
}
