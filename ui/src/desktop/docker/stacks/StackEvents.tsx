// What has happened to one stack, newest first, while Switchyard listened to Docker.
import { useEffect, useState } from "react";
import { ListState } from "../../../components/basics";
import { Icon, type IconName } from "../../../components/icons";
import { bridge } from "../../../lib/bridge";
import { docker, goTo, type EventRow, type EventsAnswer } from "../data";

const KEEP = 1000;
const ICONS: Record<EventRow["type"], IconName> = { container: "box", image: "versions", volume: "disk", network: "network", builder: "hammer", daemon: "power" };
/** Docker's words for what happened, as people say them. What is not here is shown as Docker put it. */
const WORDS: Record<string, string> = { die: "ended", destroy: "removed", create: "made", start: "started", stop: "stopped", restart: "restarted", kill: "told to end", pause: "paused", unpause: "resumed", oom: "ran out of memory", connect: "joined", disconnect: "left", mount: "mounted", unmount: "let go", rename: "renamed", update: "changed", pull: "fetched", tag: "named", untag: "lost its name", delete: "deleted", attach: "attached", resize: "resized" };
const words = (event: EventRow): string => (event.action.startsWith("health_status") ? `is ${event.action.split(":")[1]?.trim() || event.detail || "checked"}` : WORDS[event.action] ?? event.action.replace(/_/g, " "));
/** Something ended badly or is unwell. Ending with 0 is how a task ends. */
const bad = (event: EventRow): boolean => event.action === "oom" || /unhealthy/.test(`${event.action} ${event.detail}`) || (event.action === "die" && /[1-9]/.test(/(\d+)/.exec(event.detail)?.[1] ?? "0") && !/\b(143|137)\b/.test(event.detail));

const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const day = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long" });

export function StackEvents({ stack }: { stack: string }) {
  const [events, setEvents] = useState<EventRow[] | null>(null);
  const [problem, setProblem] = useState("");
  useEffect(() => {
    let over = false;
    let after = 0;
    void (async () => {
      while (!over) {
        try {
          const read = await bridge.get<EventsAnswer>(`/docker/events?after=${after}${after ? "&wait=1" : ""}`);
          if (over) return;
          // The daemon counts from one again after a restart: what came before is of another count.
          if (read.seq < after) { after = 0; setEvents([]); continue; }
          after = read.seq;
          const own = read.events.filter((event) => event.stack === stack);
          setEvents((was) => [...own.reverse(), ...(was ?? [])].slice(0, KEEP));
          setProblem("");
          if (!read.events.length) await new Promise((resolve) => setTimeout(resolve, 400));
        } catch (err) {
          if (over) return;
          setProblem(String((err as Error)?.message ?? err));
          await new Promise((resolve) => setTimeout(resolve, 3000));
        }
      }
    })();
    return () => { over = true; };
  }, [stack]);

  if (!events) return problem ? <ListState kind="error" title="The events could not be read" details={problem} /> : <ListState kind="loading" text="Reading what happened" />;
  if (!events.length) return <ListState kind="empty" title="Nothing has happened yet" text="What is started, stopped, made or removed in this stack is listed here as it happens. Docker itself keeps no older list." />;
  let last = "";
  return (
    <div className="dk-scroll dk-st-events selectable" tabIndex={0} aria-label={`What happened to ${stack}`}>
      <ul>
        {events.map((event) => {
          const date = day.format(event.at);
          const head = date !== last ? date : "";
          last = date;
          const known = event.type === "container" && docker.get().containers.some((row) => row.id === event.id);
          return (
            <li key={event.seq} className={bad(event) ? "bad" : ""}>
              {head ? <h4>{head}</h4> : null}
              <div>
                <time className="num" title={new Date(event.at).toLocaleString()}>{time.format(event.at)}</time>
                <span className="kind" title={event.type}><Icon name={ICONS[event.type]} size={14} /></span>
                {known ? <button className="dk-st-link calm who truncate" title={`Open ${event.name}`} onClick={() => goTo("container", event.id)}>{event.name}</button> : <span className="who truncate" title={event.name}>{event.name}</span>}
                <span className="what">{words(event)}</span>
                <span className="detail truncate" title={event.detail}>{event.action.startsWith("health_status") ? "" : event.detail}</span>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
