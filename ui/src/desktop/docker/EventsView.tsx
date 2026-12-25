// What happens in Docker, newest first, by the minute. A click goes to the thing an event is about,
// as long as it is still there.
import { useEffect, useMemo, useRef } from "react";
import { IconButton, ListState } from "../../components/basics";
import { Icon } from "../../components/icons";
import { copyText, openMenu, type MenuEntry } from "../../components/overlay";
import { formatTime } from "../../lib/format";
import { arrowList } from "../../lib/keys";
import { useStore } from "../../lib/store";
import { askAgent } from "./actions";
import { goTo, setFilter, setQuery, useDocker, type EventRow } from "./data";
import { plural, shortId } from "./format";
import { Bar, rowKeys } from "./parts";
import { has, moment, Waiting } from "./things/common";
import { byMinute, eventWords, placeOf, stream, TYPE_ICONS, TYPE_WORDS, useEventFeed, type Happening } from "./things/events";

type Filter = "all" | "container" | "image" | "volume" | "network" | "engine";
const FILTERS: { id: Filter; label: string }[] = [{ id: "all", label: "All" }, { id: "container", label: "Containers" }, { id: "image", label: "Images" }, { id: "volume", label: "Volumes" }, { id: "network", label: "Networks" }, { id: "engine", label: "Engine" }];
const passes = (event: EventRow, filter: Filter): boolean => filter === "all" || event.type === filter || (filter === "engine" && (event.type === "daemon" || event.type === "builder"));
/** A volume's or an image's name can be 64 letters and digits, which nobody reads. */
const nameOf = (event: EventRow): string => (/^(?:sha256:)?[0-9a-f]{64}$/.test(event.name) ? shortId(event.name) : event.name || TYPE_WORDS[event.type]);

function Row({ happening: { event, times } }: { happening: Happening }) {
  const { text, detail, bad } = eventWords(event);
  const place = placeOf(event);
  const name = nameOf(event);
  const go = () => { if (place) goTo(place.type, place.id); };
  const menu = (): MenuEntry[] => [
    { label: "Go to it", icon: "arrowRight", disabled: !place, hint: place ? undefined : "It is gone", run: go },
    { label: `Only what is about ${name}`.slice(0, 44), icon: "search", run: () => setQuery("events", event.name) },
    event.type === "container" && place !== undefined && { label: "Ask an agent about it", icon: "spark", run: () => askAgent({ container: event.id }) },
    "-",
    { label: "Copy", icon: "copy", run: () => copyText(`${new Date(event.at).toISOString()} ${event.type} ${event.action} ${event.name}${event.detail ? ` (${event.detail})` : ""}`) },
  ];
  return (
    <div className={`dk-row dk-events ${place ? "" : "flat gone"}`} data-row role="row" tabIndex={0} onClick={go} onKeyDown={rowKeys(go)} title={place ? undefined : event.type === "daemon" || event.type === "builder" ? undefined : `This ${TYPE_WORDS[event.type].toLowerCase()} is not there any more`}
      onContextMenu={(event_) => { event_.preventDefault(); openMenu(event_.currentTarget.querySelector<HTMLElement>("[data-more]")!, menu()); }}>
      <span className="num when" title={moment(event.at)}>{formatTime(event.at, true)}</span>
      <span className="kind" title={TYPE_WORDS[event.type]}><Icon name={TYPE_ICONS[event.type]} /></span>
      <div className="name"><strong className="truncate" title={event.name}>{name}</strong></div>
      <span className={`what truncate ${bad ? "bad-text" : ""}`}>{bad ? <Icon name="alert" size={14} /> : null}<span className="truncate">{text}{detail ? ` ${detail}` : ""}</span>{times > 1 ? <span className="dk-tag num" title={`${times} times in a row`}>{times}×</span> : null}</span>
      <span className="truncate of" title={event.stack}>{event.stack}</span>
      <span className="dk-actions" onClick={(clicked) => clicked.stopPropagation()}><IconButton icon="more" label={`More about ${name}`} className="quiet small" data-more onClick={(clicked) => openMenu(clicked.currentTarget, menu())} /></span>
    </div>
  );
}

export function EventsView() {
  useEventFeed();
  const { rows, loaded, error, until } = useStore(stream, (state) => state);
  const query = useDocker((state) => state.query.events ?? "");
  const wanted = useDocker((state) => state.filter.events) as Filter | undefined;
  const filter = FILTERS.some((entry) => entry.id === wanted) ? wanted! : "all";
  // Something that comes or goes changes where a click may lead.
  useDocker((state) => [state.containers, state.images, state.volumes, state.networks]);
  const list = useRef<HTMLDivElement>(null);
  const still = until !== null;
  const shown = useMemo(() => rows.filter((event) => (until === null || event.seq <= until) && passes(event, filter) && has(`${event.name} ${event.stack} ${event.type} ${event.action} ${eventWords(event).text} ${event.detail}`, query)), [rows, until, filter, query]);
  const minutes = useMemo(() => byMinute(shown), [shown]);
  const missed = until === null ? 0 : rows.filter((event) => event.seq > until && passes(event, filter)).length;
  const toggle = () => { stream.set((state) => ({ until: still ? null : state.seq })); if (still && list.current) list.current.scrollTop = 0; };
  useEffect(() => arrowList(list.current!, "[data-row]"), []);
  const today = new Date().toDateString();

  return (
    <>
      <Bar view="events" filter={filter} onFilter={(id) => setFilter("events", id)} search="Search events" filters={FILTERS}>
        <button aria-pressed={still} title={still ? "Show what came meanwhile, and follow again" : "Keep the list as it is while you read"} onClick={toggle}><Icon name={still ? "play" : "pause"} />{still ? (missed ? `Go on, ${missed} new` : "Go on") : "Pause"}</button>
      </Bar>
      <div className="dk-split">
        <div className="dk-list" role="grid" aria-label="Events">
          {error ? <div className="dk-pad"><Waiting of={{ data: undefined, error: `The newest events could not be read: ${error}`, busy: false, again: () => stream.set({ error: "" }) }} /></div> : null}
          <div className="dk-scroll" ref={list} data-docker-list>
            {minutes.map((minute) => (
              <div key={minute.at} role="rowgroup" className="dk-minute">
                <div className="dk-group"><strong className="num">{formatTime(minute.at)}</strong>{new Date(minute.at).toDateString() === today ? null : <span className="faint">{new Date(minute.at).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" })}</span>}<span className="faint num">{plural(minute.count, "event")}</span></div>
                {minute.rows.map((happening) => <Row key={happening.event.seq} happening={happening} />)}
              </div>
            ))}
            {minutes.length ? null : !loaded ? <div className="dk-pad"><Waiting of={{ data: undefined, error: "", busy: true, again: () => {} }} lines={8} /></div>
              : query || filter !== "all" ? <ListState kind="empty" title="Nothing matches" text={query ? `Nothing that happened matches “${query}”.` : "Nothing of this kind has happened."} action={{ label: "Show everything", run: () => { setQuery("events", ""); setFilter("events", "all"); } }} />
              : <ListState full kind="empty" title="Nothing has happened yet" text="Containers that start and stop, images that are fetched, networks that are joined: it all shows up here as it happens." />}
          </div>
        </div>
      </div>
    </>
  );
}
