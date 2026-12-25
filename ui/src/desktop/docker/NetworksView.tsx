// The networks: which containers can reach each other, and at which addresses.
import { memo, useEffect, useMemo } from "react";
import { IconButton, ListState } from "../../components/basics";
import { Icon } from "../../components/icons";
import { closeRow, docker, openRow, setFilter, setQuery, useDocker, type NetworkRow } from "./data";
import { Bar, Tick } from "./parts";
import { has, Head, Name, sorted, ThingRow, useList, useNames, Users, useSort } from "./things/common";
import { connectTo, createNetwork, networkMenu, removeNetworks } from "./things/network-actions";
import { NetworkPanel } from "./things/NetworkPanel";

type Filter = "all" | "used" | "unused";
const PASS: Record<Filter, (row: NetworkRow) => boolean> = { all: () => true, used: (row) => row.usedBy.length > 0, unused: (row) => !row.usedBy.length && !row.builtin };

const Row = memo(function Row({ row, users, open, ticked, toggle }: { row: NetworkRow; users: string; open: boolean; ticked: boolean; toggle: (id: string, range?: boolean) => void }) {
  return (
    <ThingRow id={row.id} name={row.name} className={`dk-networks ${row.usedBy.length ? "" : "off"}`} open={open} ticked={ticked} toggle={row.builtin ? undefined : toggle} show={() => (open ? closeRow("networks") : openRow("networks", "network", row.id))} menu={() => networkMenu(row)}
      actions={row.builtin ? null : <><IconButton icon="plus" label={`Connect a container to ${row.name}`} className="quiet small" onClick={() => connectTo(row)} /><IconButton icon="trash" label={`Remove ${row.name}`} className="quiet small" onClick={() => removeNetworks([row])} /></>}>
      <div className="name" title={row.name}><Name text={row.name} start={row.stack && `${row.stack}_`} />{row.builtin ? <span className="dk-tag" title="Docker makes it itself. It cannot be removed.">Docker's own</span> : null}{row.internal ? <span className="dk-tag" title="Containers on it reach only each other">Closed</span> : null}</div>
      <span className="truncate" title={row.driver}>{row.driver || <span className="faint">–</span>}</span>
      <span className="truncate num" title={row.subnets.join("\n")}>{row.subnets[0] ?? <span className="faint">–</span>}{row.subnets.length > 1 ? <span className="faint"> +{row.subnets.length - 1}</span> : null}</span>
      <span className="truncate" title={row.stack}>{row.stack || <span className="faint">–</span>}</span>
      <Users names={users} none="Nothing on it" />
    </ThingRow>
  );
});

export function NetworksView() {
  const networks = useDocker((state) => state.networks);
  const query = useDocker((state) => state.query.networks ?? "");
  const wanted = useDocker((state) => state.filter.networks) as Filter | undefined;
  const filter = wanted && wanted in PASS ? wanted : "all";
  const names = useNames();
  const sort = useSort("networks", { by: "name" as "name" | "driver" | "subnet" | "stack" | "used", down: false }, ["name", "driver", "subnet", "stack"]);
  const shown = useMemo(() => sorted(
    networks.filter((row) => PASS[filter](row) && has(`${row.name} ${row.driver} ${row.stack} ${row.subnets.join(" ")} ${row.id} ${names(row.usedBy)}`, query)), sort.down,
    { name: (row: NetworkRow) => row.name, driver: (row: NetworkRow) => row.driver, subnet: (row: NetworkRow) => row.subnets[0] ?? "~", stack: (row: NetworkRow) => `${row.stack ? 0 : 1}${row.stack}`, used: (row: NetworkRow) => row.usedBy.length }[sort.by],
  ), [networks, names, filter, query, sort.by, sort.down]);
  const { list, open, picking, toggle } = useList("networks", shown, (row) => row.id);
  const removable = useMemo(() => shown.filter((row) => !row.builtin).map((row) => row.id), [shown]);
  const row = open ? networks.find((entry) => entry.id === open) : undefined;
  useEffect(() => { if (open && docker.get().loaded && !row) closeRow("networks"); }, [open, row]);
  const count = (which: Filter) => networks.filter(PASS[which]).length;

  return (
    <>
      <Bar view="networks" filter={filter} onFilter={(id) => setFilter("networks", id)} search="Search networks"
        filters={[{ id: "all", label: "All", count: networks.length }, { id: "used", label: "In use", count: count("used") }, { id: "unused", label: "Unused", count: count("unused") }]}
        bulk={<button className="small danger" onClick={() => removeNetworks(networks.filter((entry) => picking.has(entry.id)))}><Icon name="trash" size={14} />Remove</button>}>
        <button onClick={createNetwork}><Icon name="plus" />New</button>
      </Bar>
      <div className="dk-split">
        <div className="dk-list" role="grid" aria-label="Networks">
          <div className="dk-cols dk-networks" role="row">
            <Tick state={picking.of(removable)} label="Select all shown" onChange={() => picking.toggleAll(removable)} />
            <Head by="name" sort={sort}>Name</Head><Head by="driver" sort={sort}>Driver</Head><Head by="subnet" sort={sort}>Subnet</Head><Head by="stack" sort={sort}>Stack</Head><Head by="used" sort={sort}>Containers</Head><span />
          </div>
          <div className="dk-scroll" ref={list} data-docker-list>
            {shown.map((entry) => <Row key={entry.id} row={entry} users={names(entry.usedBy)} open={entry.id === open} ticked={picking.has(entry.id)} toggle={toggle} />)}
            {shown.length ? null : !networks.length
              ? <ListState full kind="empty" title="No networks" text="Docker usually has three of its own. Stacks make theirs when they are brought up." action={{ label: "New network", icon: "plus", run: createNetwork }} />
              : query ? <ListState kind="empty" title="Nothing matches" text={`No ${filter === "all" ? "" : `${filter} `}network matches “${query}”.`} action={filter !== "all" ? { label: "Search in all", run: () => setFilter("networks", "all") } : { label: "Clear the search", run: () => setQuery("networks", "") }} />
              : filter === "unused" ? <ListState kind="empty" title="All of them are used" text="Something is on every network that is not Docker's own." />
              : <ListState kind="empty" title="Nothing is on any of them" action={{ label: "Show all", run: () => setFilter("networks", "all") }} />}
          </div>
        </div>
        {row ? <NetworkPanel key={row.id} row={row} /> : null}
      </div>
    </>
  );
}
