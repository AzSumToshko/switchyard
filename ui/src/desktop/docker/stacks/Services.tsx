// The services of a stack as a table: how each is doing, what it uses and what it waits for. A
// row opens the containers of its service under it.
import { useEffect, useRef, useState } from "react";
import { IconButton, ListState } from "../../../components/basics";
import { Icon } from "../../../components/icons";
import { openMenu } from "../../../components/overlay";
import { arrowList } from "../../../lib/keys";
import { useNow } from "../../../lib/store";
import type { StackRow } from "../data";
import { shortImage } from "../format";
import { HealthMark, rowKeys } from "../parts";
import { names, PortLinks, Scale, ServiceGlyph, Use, WHEN } from "./bits";
import { serviceMenu, stackDo } from "./deeds";
import { met, serviceWords, stateOf, troubled, type Service } from "./model";
import { ContainerLine, NewerImage } from "./ServicePanel";

function Row({ stack, service, by, open, toggle }: { stack: StackRow; service: Service; by: ReadonlyMap<string, Service>; open: boolean; toggle: () => void }) {
  const state = stateOf(service);
  const up = state === "running" || state === "partial" || state === "restarting" || state === "paused";
  const busy = Boolean(stack.job);
  const only = { services: [service.name] };
  const unhealthy = service.rows.find((row) => row.health === "unhealthy") ?? service.rows.find((row) => row.health === "starting") ?? service.rows.find((row) => row.health);
  const missing = up ? [] : service.needs.filter((need) => !met(by.get(need.id), need.when));
  return (
    <div className="dk-st-service" role="rowgroup">
      <div className={`dk-row dk-st-services ${open ? "wide" : ""} ${up ? "" : "off"}`} data-row role="row" tabIndex={0} aria-expanded={open} aria-label={`${service.name}, ${serviceWords(service)}`} onClick={toggle}
        onContextMenu={(event) => { event.preventDefault(); openMenu(event.currentTarget.querySelector<HTMLElement>("[data-more]")!, serviceMenu(stack, service)); }}
        onKeyDown={(event) => { if (event.target === event.currentTarget && ((event.key === "ArrowRight" && !open) || (event.key === "ArrowLeft" && open))) { event.preventDefault(); toggle(); } else rowKeys(toggle)(event); }}>
        <Icon name="chevronRight" size={14} />
        <div className="name"><ServiceGlyph service={service} /><strong className="truncate" title={service.name}>{service.name}</strong>{unhealthy ? <HealthMark health={unhealthy.health} /> : null}</div>
        <span className={`state truncate ${troubled(service) ? "bad" : ""}`} title={serviceWords(service)}>{serviceWords(service)}</span>
        <Scale stack={stack} service={service} />
        <span className="image" title={service.image}><span className="truncate">{service.image ? shortImage(service.image) : "–"}</span><NewerImage stack={stack} service={service} short /></span>
        <span className="ports">{service.ports.some((port) => port.host !== null) ? <PortLinks ports={service.ports} most={service.ports.some((port) => port.host !== null && port.proto !== "tcp") ? 1 : 2} live={up} /> : <span className="faint">–</span>}</span>
        <span className="right cpu">{up ? <Use rows={service.rows} part="cpu" /> : null}</span>
        <span className="right">{up ? <Use rows={service.rows} part="memory" /> : null}</span>
        <span className={`waits truncate ${missing.length ? "" : "faint"}`} title={service.needs.map((need) => `${need.id}: ${WHEN[need.when]}`).join("\n")}>{service.needs.length ? names(service.needs.map((need) => need.id), 2) : "–"}</span>
        <span className="dk-actions" onClick={(event) => event.stopPropagation()}>
          {up ? <IconButton icon="stop" label={`Stop ${service.name}`} className="quiet small" disabled={busy} onClick={() => void stackDo(stack.name, "stop", only)} />
            : <IconButton icon="play" label={`Start ${service.name}`} className="quiet small" disabled={busy || (!service.rows.length && stack.fileMissing)} onClick={() => void stackDo(stack.name, service.rows.length ? "start" : "up", { ...only, ...(service.rows.length || !service.profiles.length ? {} : { profiles: service.profiles }) })} />}
          <IconButton icon="refresh" label={`Restart ${service.name}`} className="quiet small" disabled={busy || !service.rows.length} onClick={() => void stackDo(stack.name, "restart", only)} />
          <IconButton icon="more" label={`More for ${service.name}`} className="quiet small" data-more onClick={(event) => openMenu(event.currentTarget, serviceMenu(stack, service))} />
        </span>
      </div>
      {open ? <div className="dk-st-boxes inside">{service.rows.length ? service.rows.map((row) => <ContainerLine key={row.id} row={row} />) : <p className="faint">{service.profiles.length ? `It is started only with the profile ${service.profiles.join(" or ")}.` : "It has no containers. Bring it up to make them."}</p>}</div> : null}
    </div>
  );
}

export function Services({ stack, services }: { stack: StackRow; services: Service[] }) {
  const list = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<string[]>([]);
  useNow(60_000);
  useEffect(() => arrowList(list.current!, "[data-row], .dk-st-box"), []);
  const by = new Map(services.map((service) => [service.name, service]));
  return (
    <div className="dk-list" role="grid" aria-label={`Services of ${stack.name}`}>
      <div className="dk-cols dk-st-services" role="row"><span /><span>Service</span><span className="state">State</span><span className="scale">Containers</span><span className="image">Image</span><span className="ports">Ports</span><span className="right cpu">CPU</span><span className="right">Memory</span><span className="waits">Waits for</span><span /></div>
      <div className="dk-scroll" ref={list}>
        {services.map((service) => <Row key={service.name} stack={stack} service={service} by={by} open={open.includes(service.name)} toggle={() => setOpen((was) => (was.includes(service.name) ? was.filter((name) => name !== service.name) : [...was, service.name]))} />)}
        {services.length ? null : <ListState kind="empty" title="No services" text="Its compose file names none, and it has no containers." />}
      </div>
    </div>
  );
}
