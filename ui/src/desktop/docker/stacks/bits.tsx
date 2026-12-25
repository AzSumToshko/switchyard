// Small pieces the topology, its panel and the table of services share.
import { useEffect, useRef, useState } from "react";
import { IconButton } from "../../../components/basics";
import { Icon, type IconName } from "../../../components/icons";
import type { ContainerRow, PortRow, StackRow } from "../data";
import { cpu, memory, plural, portUrl } from "../format";
import { openLink } from "../parts";
import { scaleTo } from "./deeds";
import { serviceWords, stateOf, useUse, type Service, type ServiceState } from "./model";
import type { When } from "./topology";

/** What a condition of depends_on asks of the other service. */
export const WHEN: Record<When, string> = { started: "started", healthy: "healthy", completed: "finished" };

const GLYPHS: Record<Exclude<ServiceState, "busy" | "partial">, IconName> = { none: "circle", running: "playCircle", paused: "pauseCircle", restarting: "refresh", finished: "check", stopped: "stop", failed: "stop", created: "circle" };

/** A service's state as a shape and a colour; of several containers it says what holds for all of them together. */
export function ServiceGlyph({ service }: { service: Service }) {
  const state = stateOf(service);
  const title = serviceWords(service);
  if (state === "busy") return <span className="dk-state busy" title={title}><span className="spinner" /></span>;
  return (
    <span className={`dk-state dk-st-glyph ${state}`} title={title} key={state}>
      {state === "partial" ? <svg className="icon" width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true"><circle cx={8} cy={8} r={6} /><path d="M8 4.5a3.5 3.5 0 0 1 0 7z" fill="currentColor" stroke="none" /></svg> : <Icon name={GLYPHS[state]} />}
    </span>
  );
}

/** What a service uses now, redrawn by itself once a second. */
export function Use({ rows, part }: { rows: ContainerRow[]; part?: "cpu" | "memory" }) {
  const use = useUse(rows);
  if (!use) return part ? <span className="faint">–</span> : <span className="faint">Up</span>;
  if (part) return <span className="num">{part === "cpu" ? cpu(use.cpu) : memory(use.memory)}</span>;
  return <span className="use num"><span title="Of one processor">{cpu(use.cpu)}</span><span title="Memory">{memory(use.memory)}</span></span>;
}

/** Published ports, short: where they can be opened they do so. On a card they are not in the way of the Tab key; its panel has them too. */
export function PortLinks({ ports, most, live, still }: { ports: PortRow[]; most: number; /** It runs: there is somebody to answer. */ live: boolean; still?: boolean }) {
  const shown = ports.filter((port) => port.host !== null);
  if (!shown.length) return null;
  return (
    <span className="dk-ports">
      {shown.slice(0, most).map((port) => {
        const url = live ? portUrl(port) : undefined;
        const words = `:${port.host}${port.proto === "tcp" ? "" : `/${port.proto}`}`;
        const full = `${port.ip && port.ip !== "0.0.0.0" ? `${port.ip}:` : ""}${port.host} on this computer is ${port.container}/${port.proto} inside`;
        return url ? <button key={words} className="dk-port" tabIndex={still ? -1 : 0} title={`Open ${url}\n${full}`} onClick={(event) => { event.stopPropagation(); openLink(url); }} onDoubleClick={(event) => event.stopPropagation()}>{words}</button> : <span key={words} className="dk-port plain" title={full}>{words}</span>;
      })}
      {shown.length > most ? <span className="faint num" title={shown.slice(most).map((port) => `${port.host}:${port.container}/${port.proto}`).join("\n")}>+{shown.length - most}</span> : null}
    </span>
  );
}

/** How many containers a service has, with a step up and down. Several quick steps are one wish. */
export function Scale({ stack, service }: { stack: StackRow; service: Service }) {
  const count = service.rows.length;
  const [wish, setWish] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const busy = Boolean(stack.job);
  useEffect(() => () => clearTimeout(timer.current), []);
  // Once it is so, or somebody is doing something else to the stack, the wish is over.
  useEffect(() => { if (wish !== null && (wish === count || !busy)) { const over = setTimeout(() => setWish(null), wish === count ? 0 : 1500); return () => clearTimeout(over); } }, [count, busy, wish]);
  const off = busy || stack.fileMissing || service.orphan || service.once;
  const step = (by: number) => {
    const next = Math.max(0, Math.min(20, (wish ?? count) + by));
    setWish(next);
    clearTimeout(timer.current);
    if (next !== count) timer.current = setTimeout(() => scaleTo(stack, service.name, count, next), 700);
  };
  const fixed = service.ports.some((port) => port.host !== null);
  const why = service.once ? "It runs once and ends" : stack.fileMissing ? "Its file is missing" : service.orphan ? "Its file does not name it any more" : "";
  return (
    <span className="dk-st-scale" role="group" aria-label={`Containers of ${service.name}`} title={why || (fixed ? "Its port on this computer is fixed, so a second container may not start beside the first" : `${plural(count, "container")}; its file asks for ${service.wanted}`)} onClick={(event) => event.stopPropagation()}>
      <IconButton icon="minus" label="One fewer" className="quiet small" disabled={off || (wish ?? count) < 1} onClick={() => step(-1)} />
      <span className={`num ${wish !== null && wish !== count ? "wish" : ""}`} aria-live="polite">{wish ?? count}</span>
      <IconButton icon="plus" label="One more" className="quiet small" disabled={off} onClick={() => step(1)} />
    </span>
  );
}

/** "postgres, redis and 2 more" */
export function names(list: string[], most = 3): string {
  if (list.length <= 1) return list[0] ?? "";
  if (list.length > most) return `${list.slice(0, most - 1).join(", ")} and ${list.length - most + 1} more`;
  return `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;
}
