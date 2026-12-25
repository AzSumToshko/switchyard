// What can be done with a stack and with one service of it: the same from the list, the head, the
// topology and the table. Everything that takes a while is a job of the daemon (sendJob).
import { useState } from "react";
import { Icon } from "../../../components/icons";
import { attempt, confirmAction, copyText, openDialog, toast, type MenuEntry } from "../../../components/overlay";
import { bridge, inApp } from "../../../lib/bridge";
import { openFolderInEditor } from "../../code/reveal";
import { openFile } from "../../code/workbench";
import { askAgent, send, sendJob } from "../actions";
import { docker, goTo, setFilter, useDocker, type ContainerRow, type StackAction, type StackRow, type VolumeRow } from "../data";
import { bytes, plural } from "../format";
import { shortName, stateOf, type Service } from "./model";

export const stackDo = (stack: string, action: StackAction, more: { services?: string[]; volumes?: boolean; build?: boolean; profiles?: string[] } = {}): Promise<string | undefined> => sendJob("/stacks/action", { name: stack, action, ...more });

// ---------------- its file and its folder ----------------

export const openFolder = (path: string): void => void attempt(() => bridge.invoke("open_folder", { path }));
/** The folder a file or a folder of this computer is in: a mount says a path and not which of both it is. */
export const showPlace = (path: string): void => void attempt(async () => { try { await bridge.invoke("open_folder", { path }); } catch { await bridge.invoke("open_folder", { path: path.replace(/[\\/][^\\/]*$/, "") }); } });
export const openInEditor = (stack: StackRow, path: string): void => void attempt(async () => { await openFolderInEditor(path.replace(/[\\/][^\\/]*$/, "") || stack.folder); await openFile(path); });

// ---------------- taking down, forgetting, adding ----------------

const volumesOf = (stack: StackRow): VolumeRow[] => {
  const { volumes, containers } = docker.get();
  const own = new Set(containers.filter((row) => row.stack === stack.name).map((row) => row.id));
  // Those the stack made, and those Docker made for its containers alone; one from elsewhere is not touched.
  return volumes.filter((volume) => volume.stack === stack.name || (volume.anonymous && volume.usedBy.length > 0 && volume.usedBy.every((id) => own.has(id)))).sort((a, b) => Number(a.anonymous) - Number(b.anonymous) || a.name.localeCompare(b.name));
};

function VolumeList({ stack, volumes }: { stack: StackRow; volumes: VolumeRow[] }) {
  return <ul className="dk-st-volumes">{volumes.map((volume) => <li key={volume.name}><Icon name="disk" size={14} /><span className="truncate" title={volume.name}>{shortName(stack.name, volume.name)}</span><span className="faint num">{volume.size === null ? "size not known" : bytes(volume.size)}</span></li>)}</ul>;
}

function DownDialog({ stack, close }: { stack: StackRow; close: () => void }) {
  const [data, setData] = useState(false);
  // Read once: the list must not change under the pointer between reading it and pressing the button.
  const [volumes] = useState(() => volumesOf(stack));
  const networks = useDocker((state) => state.networks.filter((network) => network.stack === stack.name).length);
  return (
    <>
      <div className="dialog-body dk-st-down">
        <h1 id="dialog-title">Take down {stack.name}?</h1>
        <p className="muted">{stack.running ? "It is stopped first. " : ""}{plural(stack.total, "container")}{networks ? ` and ${plural(networks, "network")}` : ""} will be removed. What containers wrote inside, outside of volumes, is lost. Its images{stack.fileMissing ? "" : " and its compose file"} stay{stack.fileMissing ? "." : ", so it can be brought up again."}</p>
        {stack.fileMissing ? <p className="dk-st-note"><Icon name="alert" size={14} />Its compose file is gone, so it cannot be brought up again from here.</p> : null}
        {volumes.length ? (
          <div className={`dk-st-data ${data ? "on" : ""}`}>
            <label><input type="checkbox" checked={data} onChange={(event) => setData(event.target.checked)} /><span>Also delete its volumes</span></label>
            <p className="help">{data ? "Everything in them is gone for good. There is no way back." : `Left alone, ${volumes.length === 1 ? "this volume is" : "these volumes are"} kept with everything in ${volumes.length === 1 ? "it" : "them"}.`}</p>
            <VolumeList stack={stack} volumes={volumes} />
          </div>
        ) : null}
      </div>
      <div className="dialog-foot">
        <span className="grow" />
        <button onClick={close}>Cancel</button>
        <button className={data ? "danger" : "primary"} autoFocus onClick={() => { close(); void stackDo(stack.name, "down", data ? { volumes: true } : {}); }}>{data ? `Take down and delete ${plural(volumes.length, "volume")}` : "Take down"}</button>
      </div>
    </>
  );
}
export const takeDown = (stack: StackRow): void => void openDialog((close) => <DownDialog stack={stack} close={close} />, "medium");

function deleteVolumes(stack: StackRow, volumes: VolumeRow[]): void {
  openDialog((close) => (
    <>
      <div className="dialog-body dk-st-down"><h1 id="dialog-title">Delete the volumes of {stack.name}?</h1><p className="muted">Everything in {volumes.length === 1 ? "it" : "them"} is gone for good. There is no way back.</p><VolumeList stack={stack} volumes={volumes} /></div>
      <div className="dialog-foot"><span className="grow" /><button autoFocus onClick={close}>Cancel</button><button className="danger" onClick={() => { close(); void stackDo(stack.name, "down", { volumes: true }); }}>Delete {plural(volumes.length, "volume")}</button></div>
    </>
  ), "medium");
}

export function forget(stack: StackRow): void {
  confirmAction(`Forget ${stack.name}?`, "It is taken off this list. Its compose file and its volumes stay where they are, and it can be added again.", "Forget", () => send("/stacks/forget", { name: stack.name }));
}

function AddDialog({ close }: { close: () => void }) {
  const [path, setPath] = useState("");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const add = async (given: string) => {
    if (!given.trim() || busy) return;
    setBusy(true);
    setProblem("");
    try {
      // Pasted from Explorer a path comes in quotation marks.
      const made = await bridge.post<{ name: string; services: string[] }>("/docker/stacks/add", { path: given.trim().replace(/^"(.*)"$/, "$1") });
      close();
      setFilter("stacks", "all");
      goTo("stack", made.name, "topology");
      toast(`Added ${made.name}: ${plural(made.services.length, "service")}. Nothing runs until you bring it up.`);
    } catch (err) { setProblem(String((err as Error)?.message ?? err)); setBusy(false); }
  };
  const pick = async () => { const folder = await attempt(() => bridge.pickFolder()); if (typeof folder === "string") { setPath(folder); void add(folder); } };
  return (
    <form onSubmit={(event) => { event.preventDefault(); void add(path); }}>
      <div className="dialog-body dk-st-add">
        <h1 id="dialog-title">Add a stack</h1>
        <div className="field">
          <label className="label" htmlFor="dk-st-path">A compose file, or the folder it is in</label>
          <div className="row">
            <input id="dk-st-path" type="text" value={path} autoFocus spellCheck={false} placeholder="C:\Projects\shop\compose.yaml" aria-invalid={Boolean(problem)} aria-describedby="dk-st-help" onChange={(event) => { setPath(event.target.value); setProblem(""); }} />
            {inApp ? <button type="button" disabled={busy} onClick={() => void pick()}><Icon name="folder" />Pick a folder</button> : null}
          </div>
          <p className={problem ? "dk-st-wrong selectable" : "help"} id="dk-st-help" role={problem ? "alert" : undefined}>{problem || "It is only read and listed. Nothing is started, and nothing is changed in the folder."}</p>
        </div>
      </div>
      <div className="dialog-foot"><span className="grow" /><button type="button" onClick={close}>Cancel</button><button className="primary" type="submit" disabled={busy || !path.trim()}>{busy ? <span className="spinner" /> : null}Add</button></div>
    </form>
  );
}
export const addStack = (): void => void openDialog((close) => <AddDialog close={close} />, "medium");

// ---------------- menus ----------------

/** The menu of a stack. `head` leaves out what the head has buttons for. */
export function stackMenu(stack: StackRow, head = false): MenuEntry[] {
  const { name, state, fileMissing } = stack;
  const busy = Boolean(stack.job);
  const file = stack.files[0];
  const gone = fileMissing ? "Its file is missing" : undefined;
  const volumes = state === "down" ? volumesOf(stack) : [];
  return [
    !head && state !== "running" && !fileMissing && { label: "Up", icon: "playCircle", disabled: busy, run: () => stackDo(name, "up") },
    !head && (state === "stopped" || state === "partial") && { label: "Start", icon: "play", disabled: busy, run: () => stackDo(name, "start") },
    !head && (state === "running" || state === "partial") && { label: "Stop", icon: "stop", disabled: busy, run: () => stackDo(name, "stop") },
    !head && state !== "down" && { label: "Restart", icon: "refresh", disabled: busy, run: () => stackDo(name, "restart") },
    !head && "-",
    state === "running" && { label: "Up again", icon: "playCircle", hint: gone ?? "Applies its file", disabled: busy || fileMissing, run: () => stackDo(name, "up") },
    { label: "Pull new images", icon: "download", hint: gone, disabled: busy || fileMissing, run: () => stackDo(name, "pull") },
    { label: "Build", icon: "hammer", hint: gone, disabled: busy || fileMissing, run: () => stackDo(name, "build") },
    { label: "Up with build", icon: "hammer", hint: gone, disabled: busy || fileMissing, run: () => stackDo(name, "up", { build: true }) },
    state !== "down" && { label: "Recreate", icon: "loop", hint: gone ?? "All made anew", disabled: busy || fileMissing, run: () => stackDo(name, "recreate") },
    "-",
    file !== undefined && { label: "Copy the file's path", icon: "copy", run: () => copyText(file, "Path copied") },
    stack.folder !== "" && { label: "Open its folder", icon: "folder", run: () => openFolder(stack.folder) },
    file !== undefined && !fileMissing && { label: "Open in the Code page", icon: "braces", run: () => openInEditor(stack, file) },
    { label: stack.problems ? "Ask an agent why this fails" : "Ask an agent about it", icon: "spark", run: () => askAgent({ stack: name }) },
    "-",
    state !== "down" && { label: "Take down", icon: "trash", danger: true, disabled: busy, run: () => takeDown(stack) },
    volumes.length > 0 && { label: `Delete its ${volumes.length === 1 ? "volume" : `${volumes.length} volumes`}`, icon: "disk", danger: true, disabled: busy, run: () => deleteVolumes(stack, volumes) },
    state === "down" && { label: "Forget", icon: "x", disabled: busy, run: () => forget(stack) },
  ];
}

export const openLogs = (row: ContainerRow): void => goTo("container", row.id, "logs");
export const openShell = (row: ContainerRow): void => goTo("container", row.id, "terminal");
/** The container of a service that says most: one with a problem, else one that runs. */
export const mainRow = (service: Service): ContainerRow | undefined => service.rows.find((row) => row.problem) ?? service.rows.find((row) => row.state === "running") ?? service.rows[0];

/** More containers are made at once; fewer means that some are removed, which is asked first. */
export function scaleTo(stack: StackRow, service: string, now: number, replicas: number): void {
  const go = () => void sendJob("/stacks/scale", { name: stack.name, service, replicas });
  if (replicas >= now) return go();
  const fewer = now - replicas;
  confirmAction(replicas ? `Remove ${plural(fewer, "container")} of ${service}?` : `Remove ${fewer === 1 ? "the container" : `all ${fewer} containers`} of ${service}?`, `${replicas ? `It goes from ${now} to ${replicas}.` : "The service is then no longer there until the stack is brought up again."} What ${fewer === 1 ? "it" : "they"} wrote inside, outside of volumes, is lost. Volumes are kept.`, "Remove", go);
}

/** The menu of one service. */
export function serviceMenu(stack: StackRow, service: Service): MenuEntry[] {
  const state = stateOf(service);
  const busy = Boolean(stack.job);
  const row = mainRow(service);
  const only = { services: [service.name] };
  const up = state === "running" || state === "partial" || state === "restarting" || state === "paused";
  const file = stack.fileMissing || service.orphan;
  const gone = service.orphan ? "Not in its file" : stack.fileMissing ? "Its file is missing" : undefined;
  return [
    !row && { label: "Up", icon: "playCircle", hint: gone, disabled: busy || file, run: () => stackDo(stack.name, "up", { ...only, ...(service.profiles.length ? { profiles: service.profiles } : {}) }) },
    row !== undefined && state !== "running" && { label: "Start", icon: "play", disabled: busy, run: () => stackDo(stack.name, "start", only) },
    up && { label: "Stop", icon: "stop", disabled: busy, run: () => stackDo(stack.name, "stop", only) },
    row !== undefined && { label: "Restart", icon: "refresh", disabled: busy, run: () => stackDo(stack.name, "restart", only) },
    row !== undefined && { label: "Recreate", icon: "loop", hint: gone ?? "Made anew", disabled: busy || file, run: () => stackDo(stack.name, "recreate", only) },
    service.build ? { label: "Build", icon: "hammer", hint: gone, disabled: busy || file, run: () => stackDo(stack.name, "build", only) } : { label: "Pull its image", icon: "download", hint: gone, disabled: busy || file, run: () => stackDo(stack.name, "pull", only) },
    row !== undefined && "-",
    row !== undefined && { label: "Open the container", icon: "box", run: () => goTo("container", row.id) },
    row !== undefined && { label: "Logs", icon: "list", run: () => openLogs(row) },
    row?.state === "running" && { label: "Terminal", icon: "terminal", run: () => openShell(row) },
    row !== undefined && { label: row.problem ? "Ask an agent why this fails" : "Ask an agent about it", icon: "spark", run: () => askAgent({ container: row.id }) },
  ];
}
