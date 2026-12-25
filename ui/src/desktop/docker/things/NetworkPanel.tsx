// Everything about one network: who is on it, at which address, and how it is set up.
import { IconButton } from "../../../components/basics";
import { Icon } from "../../../components/icons";
import { openMenu } from "../../../components/overlay";
import { closeRow, goTo, type NetworkDetail, type NetworkRow } from "../data";
import { plural } from "../format";
import { Copy, Facts, Inspector, PanelHead, Section } from "../parts";
import { age, ContainerList, moment, useAnswer, Values, Waiting } from "./common";
import { connectTo, disconnect, networkMenu } from "./network-actions";

export function NetworkPanel({ row }: { row: NetworkRow }) {
  // Addresses change when a container starts or stops, which changes who is on it.
  const answer = useAnswer<NetworkDetail>(`/docker/networks/detail?id=${encodeURIComponent(row.id)}`, { stamp: row.usedBy.join() });
  const close = () => closeRow("networks");
  const { data } = answer;
  const at = new Map(data?.containers.map((entry) => [entry.id, entry]));
  const fixed = row.name === "host" || row.name === "none";
  return (
    <Inspector label={`Network ${row.name}`} close={close}>
      <PanelHead title={row.name} close={close} sub={<><span>{row.driver || "No driver"}</span>{row.subnets[0] ? <span className="num">{row.subnets[0]}</span> : null}<span>{row.usedBy.length ? `${plural(row.usedBy.length, "container")} on it` : "Nothing is on it"}</span></>}
        actions={<IconButton icon="more" label="More" onClick={(event) => openMenu(event.currentTarget, networkMenu(row))} />} />
      <div className="dk-panel-body padded dk-lined">
        <Section title="Containers" count={row.usedBy.length} action={fixed ? null : <button className="small" onClick={() => connectTo(row)}><Icon name="plus" size={14} />Connect</button>}>
          {row.usedBy.length ? <ContainerList ids={row.usedBy}
            note={(id) => { const entry = at.get(id); return entry ? (entry.ipv4 || entry.ipv6 ? <code>{[entry.ipv4, entry.ipv6].filter(Boolean).join("  ")}</code> : "No address while it does not run") : undefined; }}
            end={fixed ? undefined : (container) => <IconButton icon="x" label={`Disconnect ${container.name}`} className="quiet small" onClick={() => disconnect(row, container)} />} />
            : <p className="faint">{row.name === "none" ? "What is started on “none” has no network at all." : row.name === "host" ? "What is started on “host” uses this computer's own network." : "Containers that are put on it find each other by name."}</p>}
        </Section>
        <Section title="Facts">
          <Facts rows={[
            ["Subnet", row.subnets.map((subnet) => <Copy key={subnet} text={subnet} />)], row.gateways.length > 0 && ["Gateway", row.gateways.map((gateway) => <Copy key={gateway} text={gateway} />)], ["Kind", `${row.driver || "none"}, ${row.scope || "local"}`],
            ["Outside", row.internal ? "Closed: containers on it reach only each other" : fixed ? "" : "Open: containers on it reach the internet"], data?.ipv6 && ["IPv6", "On"], row.stack !== "" && ["Stack", <button className="link-button" onClick={() => goTo("stack", row.stack)}>{row.stack}</button>],
            ["Made", row.createdAt ? `${moment(row.createdAt)} (${age(row.createdAt)})` : ""], ["Id", <Copy text={row.id} what="Id copied" />],
          ].map((fact) => (Array.isArray(fact) && Array.isArray(fact[1]) && !fact[1].length ? null : fact)) as Parameters<typeof Facts>[0]["rows"]} />
        </Section>
        {!data ? <Waiting of={answer} lines={2} /> : <>{data.options.length ? <Section title="Options" count={data.options.length}><Values rows={data.options} empty="" /></Section> : null}{data.labels.length ? <Section title="Labels" count={data.labels.length}><Values rows={data.labels} empty="" /></Section> : null}</>}
      </div>
    </Inspector>
  );
}
