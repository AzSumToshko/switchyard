// What is known of the service chosen on the topology, over its edge: its containers and what can
// be done with them, what it waits for, its ports and its data.
import { IconButton } from "../../../components/basics";
import { Icon } from "../../../components/icons";
import { openMenu } from "../../../components/overlay";
import { containerMenu } from "../actions";
import { goTo, useDocker, type ContainerRow, type StackRow } from "../data";
import { stateText } from "../format";
import { Copy, HealthMark, Section, StateGlyph } from "../parts";
import { PortLinks, Scale, ServiceGlyph, Use, WHEN } from "./bits";
import { mainRow, openLogs, openShell, serviceMenu, showPlace, stackDo } from "./deeds";
import { met, outdated, serviceWords, shortName, stateOf, troubled, type Service } from "./model";
import { pressKey } from "../../../lib/keys";

/** One container of a service, as a line that opens it. */
export function ContainerLine({ row }: { row: ContainerRow }) {
  const show = () => goTo("container", row.id);
  return (
    <div className="dk-st-box" role="button" tabIndex={0} data-container={row.id} title={`Open ${row.name}`} onClick={show} onKeyDown={pressKey(show)} onContextMenu={(event) => { event.preventDefault(); openMenu(event.currentTarget, containerMenu(row), { start: true }); }}>
      <StateGlyph row={row} /><span className="truncate name">{row.name}</span><HealthMark health={row.health} />
      <span className="grow" />
      {row.state === "running" ? <Use rows={[row]} /> : <span className={`truncate ${row.problem ? "bad-text" : "faint"}`} title={row.status}>{stateText(row)}</span>}
      <Icon name="chevronRight" size={14} />
    </div>
  );
}

/** What there is to do when the image's name has gone to a newer one. */
export function NewerImage({ stack, service, short }: { stack: StackRow; service: Service; short?: boolean }) {
  const images = useDocker((state) => state.images);
  if (!outdated(service.rows, images)) return null;
  const words = "A newer image of this name is here. It still runs from the old one; Recreate takes the new one.";
  if (short) return <span className="dk-st-newer" title={words}><Icon name="arrowUp" size={12} />newer</span>;
  return <p className="dk-st-note"><Icon name="arrowUp" size={14} /><span className="grow">A newer image is here. It still runs from the old one.</span><button className="small" disabled={Boolean(stack.job) || stack.fileMissing} onClick={() => void stackDo(stack.name, "recreate", { services: [service.name] })}>Use it</button></p>;
}

export function ServicePanel({ stack, service, by, pick, close }: { stack: StackRow; service: Service; by: ReadonlyMap<string, Service>; pick: (id: string) => void; close: () => void }) {
  const state = stateOf(service);
  const row = mainRow(service);
  const busy = Boolean(stack.job);
  const up = state === "running" || state === "partial" || state === "restarting" || state === "paused";
  const only = { services: [service.name] };
  const waiting = [...by.values()].filter((other) => other.needs.some((need) => need.id === service.name));
  const problem = troubled(service);
  const published = service.ports.filter((port) => port.host !== null);
  const inside = service.ports.filter((port) => port.host === null);
  return (
    <aside className="dk-svc-panel" aria-label={service.name}>
      <header>
        <div className="who"><h3><ServiceGlyph service={service} /><span className="truncate" title={service.name}>{service.name}</span></h3><p className={problem ? "bad-text" : "muted"}>{serviceWords(service)}</p></div>
        <IconButton icon="x" label="Close (Esc)" className="quiet small" onClick={close} />
      </header>
      <div className="acts">
        {up ? <button className="small" disabled={busy} onClick={() => void stackDo(stack.name, "stop", only)}><Icon name="stop" size={14} />Stop</button>
          : row ? <button className="small" disabled={busy} onClick={() => void stackDo(stack.name, "start", only)}><Icon name="play" size={14} />Start</button>
          : <button className="small" disabled={busy || stack.fileMissing} onClick={() => void stackDo(stack.name, "up", { ...only, ...(service.profiles.length ? { profiles: service.profiles } : {}) })}><Icon name="playCircle" size={14} />Up</button>}
        {row ? <button className="small" disabled={busy} onClick={() => void stackDo(stack.name, "restart", only)}><Icon name="refresh" size={14} />Restart</button> : null}
        {row ? <button className="small" onClick={() => openLogs(row)}><Icon name="list" size={14} />Logs</button> : null}
        {row?.state === "running" ? <IconButton icon="terminal" label="Terminal" className="small" onClick={() => openShell(row)} /> : null}
        <span className="grow" />
        <IconButton icon="more" label={`More for ${service.name}`} className="small" aria-haspopup="menu" onClick={(event) => openMenu(event.currentTarget, serviceMenu(stack, service))} />
      </div>
      <div className="body">
        {service.orphan ? <p className="dk-st-note"><Icon name="alert" size={14} />The compose file no longer names it. Its containers are from before.</p> : null}
        <NewerImage stack={stack} service={service} />
        <Section title={service.rows.length === 1 ? "Container" : "Containers"} action={row && !service.once ? <Scale stack={stack} service={service} /> : null}>
          {service.rows.length ? <div className="dk-st-boxes">{service.rows.map((one) => <ContainerLine key={one.id} row={one} />)}</div> : <p className="faint">{stack.state === "down" ? "None: the stack is down." : "None yet."}</p>}
        </Section>
        {service.needs.length || waiting.length ? (
          <Section title="Order">
            <ul className="dk-st-needs">
              {service.needs.map((need) => {
                const done = met(by.get(need.id), need.when);
                return <li key={need.id}><Icon name={done ? "check" : "clock"} size={14} /><button className="quiet small" onClick={() => pick(need.id)}>{need.id}</button><span className="faint">{need.when === "started" ? "started before it" : need.when === "healthy" ? "has to be healthy first" : `has to be ${WHEN.completed} first`}</span></li>;
              })}
              {waiting.map((other) => <li key={`w${other.name}`}><Icon name="arrowRight" size={14} /><button className="quiet small" onClick={() => pick(other.name)}>{other.name}</button><span className="faint">comes after it</span></li>)}
            </ul>
          </Section>
        ) : null}
        <dl className="dk-st-facts">
          <dt>Image</dt><dd><Copy text={service.image} what="Image copied" />{service.build ? <span className="faint">built from this project</span> : null}</dd>
          {published.length ? <><dt>Ports</dt><dd><PortLinks ports={published} most={8} live={up} /></dd></> : null}
          {inside.length ? <><dt>Inside only</dt><dd className="num">{inside.map((port) => `${port.container}/${port.proto}`).join(", ")}</dd></> : null}
          {service.networks.length ? <><dt>{service.networks.length === 1 ? "Network" : "Networks"}</dt><dd>{service.networks.map((name) => shortName(stack.name, name)).join(", ")}</dd></> : null}
          {service.volumes.map((volume) => <div key={volume.name + volume.target} className="pair"><dt>Volume</dt><dd><button className="dk-st-link" title={volume.name} onClick={() => goTo("volume", volume.name)}>{shortName(stack.name, volume.name)}</button><span className="faint">{volume.target}{volume.writable ? "" : ", only to read"}</span></dd></div>)}
          {service.binds.map((bind) => <div key={bind.source + bind.target} className="pair"><dt>Folder</dt><dd><button className="dk-st-link" title={`Show ${bind.source}`} onClick={() => showPlace(bind.source)}>{bind.source.split(/[\\/]/).filter(Boolean).at(-1)}</button><span className="faint">{bind.target}{bind.writable ? "" : ", only to read"}</span></dd></div>)}
          {service.profiles.length ? <><dt>Profile</dt><dd>{service.profiles.join(", ")}</dd></> : null}
        </dl>
      </div>
    </aside>
  );
}
