// What can be done with networks: making and removing them, and putting containers on one.
import { useState } from "react";
import { Icon } from "../../../components/icons";
import { confirmAction, copyText, openDialog, type MenuEntry } from "../../../components/overlay";
import { bridge } from "../../../lib/bridge";
import { send } from "../actions";
import { openRow, useDocker, type ActionResult, type ContainerRow, type NetworkRow } from "../data";
import { plural, stateText } from "../format";
import { StateGlyph } from "../parts";
import { Check, Field, Form, has, listed, Names, tell } from "./common";

const DRIVERS: [string, string][] = [["bridge", "Bridge: a network of its own on this computer"], ["ipvlan", "IPvlan: addresses on your own network"], ["macvlan", "Macvlan: each container like a device of its own on your network"], ["overlay", "Overlay: across several computers of a swarm"]];

function CreateNetwork({ close }: { close: () => void }) {
  const [name, setName] = useState("");
  const [driver, setDriver] = useState("bridge");
  const [internal, setInternal] = useState(false);
  const [subnet, setSubnet] = useState("");
  const [gateway, setGateway] = useState("");
  const taken = useDocker((state) => state.networks.some((row) => row.name === name.trim()));
  const wrong = taken ? "There is a network of that name already." : name.trim() && !/^[a-zA-Z0-9][\w.-]*$/.test(name.trim()) ? "Letters, digits, dots, dashes and underscores, beginning with a letter or a digit." : "";
  return (
    <Form title="New network" action="Create" disabled={!name.trim() || Boolean(wrong)} close={close}
      run={async () => { const made = await bridge.post<{ id: string }>("/docker/networks/create", { name: name.trim(), driver, internal, subnet: subnet.trim(), gateway: subnet.trim() ? gateway.trim() : "" }); openRow("networks", "network", made.id); }}>
      <Field label="Name" help={wrong || "Containers on it find each other by their names."}><input type="text" value={name} autoFocus spellCheck={false} placeholder="shop_backend" aria-invalid={Boolean(wrong)} onChange={(event) => setName(event.target.value)} /></Field>
      <Field label="Kind"><select value={driver} onChange={(event) => setDriver(event.target.value)}>{DRIVERS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></Field>
      <div className="dialog-grid">
        <Field label="Subnet" help="Docker chooses one when it is empty."><input type="text" value={subnet} spellCheck={false} placeholder="172.30.0.0/16" onChange={(event) => setSubnet(event.target.value)} /></Field>
        <Field label="Gateway"><input type="text" value={gateway} disabled={!subnet.trim()} spellCheck={false} placeholder="172.30.0.1" onChange={(event) => setGateway(event.target.value)} /></Field>
      </div>
      <Check checked={internal} onChange={setInternal} title="Closed to the outside" text="Containers on it reach each other, and nothing else: no internet, no published ports." />
    </Form>
  );
}
export const createNetwork = (): void => void openDialog((close) => <CreateNetwork close={close} />, "medium");

function RemoveNetworks({ rows, close }: { rows: NetworkRow[]; close: () => void }) {
  const containers = useDocker((state) => state.containers);
  const all = rows.map((row) => { const users = containers.filter((entry) => row.usedBy.includes(entry.id)); return { row, on: users.filter((entry) => ["running", "paused", "restarting"].includes(entry.state)), off: users.filter((entry) => !["running", "paused", "restarting"].includes(entry.state)) }; });
  const going = all.filter((entry) => !entry.on.length && !entry.row.builtin);
  const kept = all.filter((entry) => entry.on.length || entry.row.builtin);
  const stranded = [...new Set(going.flatMap((entry) => entry.off.map((row) => row.name)))];
  const one = rows.length === 1 ? rows[0]! : undefined;
  const why = (entry: (typeof all)[number]) => (entry.row.builtin ? "Docker's own" : `${listed(entry.on.map((row) => row.name), 1)} on it`);
  return (
    <Form title={one ? `Remove ${one.name}?` : `Remove ${going.length === rows.length ? "" : `${going.length} of `}${rows.length} networks?`} action={going.length > 1 ? `Remove ${going.length}` : "Remove"} busyLabel="Removing" disabled={!going.length} close={close}
      run={async () => { tell(await bridge.post<ActionResult>("/docker/networks/remove", { ids: going.map((entry) => entry.row.id) })); }}>
      {going.length && !one ? <Names rows={going.map(({ row }) => ({ key: row.id, name: row.name, start: row.stack && `${row.stack}_` }))} /> : null}
      {going.length ? <p className="muted">{stranded.length ? `${listed(stranded)} ${stranded.length === 1 ? "is stopped and was on it. It cannot start until the network is" : "are stopped and were on it. They cannot start until it is"} there again: a stack makes its own when it is brought up.` : "Nothing is on it. A stack makes its networks again when it is brought up."}</p> : null}
      {kept.length ? <div className="dk-note"><Icon name="alert" size={14} /><span className="grow">{one ? (one.builtin ? "It is one of Docker's own and cannot be removed." : `It stays: ${listed(kept[0]!.on.map((row) => row.name))} ${kept[0]!.on.length === 1 ? "is" : "are"} running on it. Stop or disconnect ${kept[0]!.on.length === 1 ? "it" : "them"} first.`) : `${plural(kept.length, "network")} ${kept.length === 1 ? "is" : "are"} skipped:`}</span></div> : null}
      {kept.length && !one ? <Names rows={kept.map((entry) => ({ key: entry.row.id, name: entry.row.name, note: why(entry) }))} /> : null}
    </Form>
  );
}
export const removeNetworks = (rows: NetworkRow[]): void => { if (rows.length) openDialog((close) => <RemoveNetworks rows={rows} close={close} />, "medium"); };

function Connect({ row, close }: { row: NetworkRow; close: () => void }) {
  const containers = useDocker((state) => state.containers);
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState("");
  // The ones that run are what somebody connects; the stopped ones are there too, below them.
  const free = containers.filter((entry) => !row.usedBy.includes(entry.id) && has(`${entry.name} ${entry.image} ${entry.stack}`, query)).sort((a, b) => Number(b.state === "running") - Number(a.state === "running") || a.name.localeCompare(b.name));
  return (
    <Form title={`Connect a container to ${row.name}`} action="Connect" disabled={!free.some((entry) => entry.id === chosen)} close={close} run={() => bridge.post("/docker/networks/connect", { network: row.id, container: chosen })}>
      <div className="dk-search wide"><Icon name="search" /><input type="text" value={query} placeholder="Search containers" aria-label="Search containers" autoFocus spellCheck={false} onChange={(event) => setQuery(event.target.value)} /></div>
      <div className="dk-choose" role="radiogroup" aria-label="Container">
        {free.map((entry) => <label key={entry.id} className={entry.id === chosen ? "on" : ""}><input type="radio" name="container" checked={entry.id === chosen} onChange={() => setChosen(entry.id)} /><StateGlyph row={entry} /><strong className="truncate">{entry.name}</strong><span className="grow" /><span className="faint">{stateText(entry)}</span></label>)}
        {free.length ? null : <p className="quiet-words">{query ? `No container matches “${query}”.` : "Every container is on it already."}</p>}
      </div>
    </Form>
  );
}
export const connectTo = (row: NetworkRow): void => void openDialog((close) => <Connect row={row} close={close} />, "medium");

export function disconnect(network: NetworkRow, container: ContainerRow): void {
  confirmAction(`Disconnect ${container.name}?`, `It leaves ${network.name} at once${container.state === "running" ? " while it runs" : ""}, and the containers there no longer find it.${container.networks.length === 1 ? " It is on no other network, so it is cut off from everything." : ""}`, "Disconnect", () => send("/networks/disconnect", { network: network.id, container: container.id }));
}

export function networkMenu(row: NetworkRow): MenuEntry[] {
  return [
    { label: "Connect a container", icon: "plus", disabled: row.name === "none" || row.name === "host", run: () => connectTo(row) },
    { label: "Copy its name", icon: "copy", run: () => copyText(row.name, "Name copied") },
    { label: "Copy its id", icon: "copy", run: () => copyText(row.id, "Id copied") },
    "-",
    { label: "Remove", icon: "trash", danger: true, disabled: row.builtin, hint: row.builtin ? "Docker's own" : undefined, run: () => removeNetworks([row]) },
  ];
}
