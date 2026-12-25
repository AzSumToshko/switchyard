// The stacks at the left of their page: how each is doing, what is being done to it, and which one
// is open. The arrow keys go from one to the next and open it on the way.
import { useRef, type KeyboardEvent } from "react";
import { IconButton, ListState, Tabs } from "../../../components/basics";
import { Icon } from "../../../components/icons";
import { openMenu } from "../../../components/overlay";
import { goTo, setFilter, setQuery, useDocker, type JobRow, type StackRow } from "../data";
import { plural } from "../format";
import { JobBar } from "../Jobs";
import { Search } from "../parts";
import { addStack, stackMenu } from "./deeds";
import { countWords, isLive, jobOf, STATE_WORDS, hasTrouble, useStacks } from "./model";

export type StackFilter = "running" | "all" | "problems";

/** How a stack is, as a shape and a colour: all of it runs, half of it, none of it, or it is not there. */
export function StackGlyph({ stack }: { stack: StackRow }) {
  if (stack.job) return <span className="dk-state busy" title="Something is being done to it"><span className="spinner" /></span>;
  return (
    <span className={`dk-state dk-st-glyph ${stack.state}`} title={STATE_WORDS[stack.state]} key={stack.state}>
      {stack.state === "partial"
        ? <svg className="icon" width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true"><circle cx={8} cy={8} r={6} /><path d="M8 4.5a3.5 3.5 0 0 1 0 7z" fill="currentColor" stroke="none" /></svg>
        : <Icon name={stack.state === "running" ? "playCircle" : stack.state === "stopped" ? "stop" : "circle"} />}
    </span>
  );
}

const matches = (stack: StackRow, query: string): boolean => {
  const text = [stack.name, stack.folder, ...stack.services.flatMap((service) => [service.name, service.image])].join(" ").toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((word) => text.includes(word));
};
/** What runs comes first, then by name; a stack that is only known by its file is last. */
const rank = (stack: StackRow): number => (isLive(stack) ? 0 : stack.state === "down" ? 2 : 1);
export const sorted = (stacks: StackRow[]): StackRow[] => [...stacks].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));

function Row({ stack, open, job, unsaved }: { stack: StackRow; open: boolean; job: JobRow | undefined; unsaved: boolean }) {
  const running = job?.state === "running" ? job : undefined;
  const words = running ? running.line || running.title : countWords(stack);
  return (
    <div className={`dk-st-row ${open ? "open" : ""} ${isLive(stack) ? "" : "off"}`} role="option" aria-selected={open} tabIndex={open ? 0 : -1} data-stack={stack.name} {...(open ? { "data-row": "" } : {})} title={stack.name}
      onClick={() => goTo("stack", stack.name)} onContextMenu={(event) => { event.preventDefault(); openMenu(event.currentTarget.querySelector<HTMLElement>("[data-more]")!, stackMenu(stack), { start: true }); }}>
      <StackGlyph stack={stack} />
      <span className="text"><strong className="truncate">{stack.name}</strong><span className="truncate num" title={words}>{words}</span></span>
      {unsaved ? <span className="dk-st-dot" title="Its compose file has changes that are not saved" /> : null}
      {stack.problems ? <span className="dk-problem num" title={plural(stack.problems, "problem")}><Icon name="alert" size={14} />{stack.problems}</span> : null}
      <IconButton icon="more" label={`More for ${stack.name}`} className="quiet small" tabIndex={-1} data-more onClick={(event) => { event.stopPropagation(); openMenu(event.currentTarget, stackMenu(stack), { start: true }); }} />
      {running ? <JobBar job={running} /> : null}
    </div>
  );
}

export function StackList({ stacks, open }: { stacks: StackRow[]; open: string }) {
  const query = useDocker((state) => state.query.stacks ?? "");
  const wanted = useDocker((state) => state.filter.stacks) as StackFilter | undefined;
  const jobs = useDocker((state) => state.jobs);
  const unsaved = useStacks((state) => state.unsaved);
  const list = useRef<HTMLDivElement>(null);
  const [live, troubled] = [stacks.filter(isLive).length, stacks.filter(hasTrouble).length];
  const filter: StackFilter = wanted === "running" || wanted === "all" || wanted === "problems" ? wanted : live ? "running" : "all";
  const passes = (stack: StackRow) => filter === "all" || (filter === "running" ? isLive(stack) : hasTrouble(stack));
  // The open one stays in the list though the filter would hide it: it is what the page is about.
  const shown = sorted(stacks).filter((stack) => (query ? matches(stack, query) && passes(stack) : passes(stack) || stack.name === open));

  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = shown.findIndex((stack) => stack.name === (event.target as HTMLElement).dataset.stack);
    if (at < 0 || event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) { event.preventDefault(); openMenu((event.target as HTMLElement).querySelector<HTMLElement>("[data-more]")!, stackMenu(shown[at]!), { start: true }); return; }
    const next = event.key === "ArrowDown" ? at + 1 : event.key === "ArrowUp" ? at - 1 : event.key === "Home" ? 0 : event.key === "End" ? shown.length - 1 : null;
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); goTo("stack", shown[at]!.name); }
    if (next === null) return;
    event.preventDefault();
    const stack = shown[Math.max(0, Math.min(shown.length - 1, next))]!;
    goTo("stack", stack.name);
    const row = list.current?.querySelector<HTMLElement>(`[data-stack="${CSS.escape(stack.name)}"]`);
    row?.focus();
    row?.scrollIntoView({ block: "nearest" });
  };

  return (
    <aside className="dk-st-list" aria-label="Stacks">
      <div className="dk-st-find"><Search view="stacks" placeholder="Search stacks" /><IconButton icon="plus" label="Add a stack" className="" onClick={addStack} /></div>
      <div className="dk-st-filter"><Tabs variant="filter" label="Show" value={filter} onChange={(id) => setFilter("stacks", id)} items={[{ id: "running", label: "Running", count: live }, { id: "all", label: "All", count: stacks.length }, { id: "problems", label: "Problems", count: troubled }]} /></div>
      <div className="dk-st-rows" role="listbox" aria-label="Stacks" ref={list} data-docker-list onKeyDown={move}>
        {shown.map((stack) => <Row key={stack.name} stack={stack} open={stack.name === open} job={jobOf(jobs, stack.name)} unsaved={Boolean(unsaved[stack.name]?.length)} />)}
        {shown.length ? null : query ? <ListState kind="empty" title="Nothing matches" text={`No ${filter === "all" ? "" : filter === "running" ? "running " : "troubled "}stack matches “${query}”.`} action={filter !== "all" ? { label: "Search in all", run: () => setFilter("stacks", "all") } : { label: "Clear the search", run: () => setQuery("stacks", "") }} />
          : <ListState kind="empty" title={filter === "problems" ? "No problems" : "Nothing is running"} action={{ label: "Show all", run: () => setFilter("stacks", "all") }} />}
      </div>
    </aside>
  );
}
