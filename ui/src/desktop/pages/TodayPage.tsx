// The Today page: the daily digest. What was asked of agents, which tasks ended and what was
// committed on one day, grouped by project.
import { useEffect, type ReactNode } from "react";
import { AgentMark, IconButton, ListState, StaleNote, StatusIcon } from "../../components/basics";
import { Icon } from "../../components/icons";
import { copyText } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { agentName, formatClock, formatTokens } from "../../lib/format";
import { pressKey } from "../../lib/keys";
import { createStore, useNow, useStore } from "../../lib/store";
import type { SessionReportBrief } from "../../lib/types";
import { navigate, setView } from "../navigate";
import { useApp } from "../state";
import { openNewTask } from "../tasks/NewTask";
import { readSessionReports, SessionReportRows } from "../tasks/session-reports";
import { ChangesCard, InboxCard } from "./today-cards";
import { useKeptScroll } from "./kept-scroll";

/** One project's day (DigestProject in src/digest.ts). */
interface DigestProject {
  name: string;
  path: string;
  /** Conversations with agents that had activity that day. */
  sessions: { provider: string; title: string; prompts: number; tokens: number; lastAt: number }[];
  /** Switchyard tasks that ended that day. */
  tasks: { id: string; title: string; agent: string; status: string; endedAt: number }[];
  commits: { hash: string; subject: string; author: string; at: number }[];
  /** Things that still need the user: unapplied work, agents waiting for an answer. */
  open: string[];
  tokens: number;
}
/** GET /digest. */
interface Digest {
  /** Local date, YYYY-MM-DD. */
  date: string;
  projects: DigestProject[];
  totals: { sessions: number; tasks: number; commits: number; tokens: number };
}

// Kept between visits: the day that was open and what was read for it, so the page shows it at once while it asks again.
const today = createStore({ date: "", digest: null as Digest | null, before: null as Digest | null, reports: { date: "", list: [] as SessionReportBrief[] }, loading: false, open: new Set<string>(), error: "", readAt: 0 });
const isoDay = (time: number): string => { const d = new Date(time); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const dayParts = (date: string): [number, number, number] => { const [y = 0, m = 1, d = 1] = date.split("-").map(Number); return [y, m, d]; };
const shiftDay = (date: string, by: number): string => { const [y, m, d] = dayParts(date); return isoDay(new Date(y, m - 1, d + by).getTime()); };

function loadToday(): void {
  // What could not be read last time stays on screen while it is tried again.
  today.set({ loading: true });
  bridge.get<Digest>(`/digest?date=${today.get().date}`)
    .then((digest) => today.set({ digest, readAt: Date.now(), error: "", loading: false }))
    .catch((err) => today.set({ error: String(err.message ?? err), loading: false }));
  // The day before, to say what changed. Without it the figures are shown alone.
  bridge.get<Digest>(`/digest?date=${shiftDay(today.get().date, -1)}`).then((before) => today.set({ before })).catch(() => {});
  // The day's reports of sessions started outside Switchyard, read alongside.
  const date = today.get().date;
  const [y, m, d] = dayParts(date);
  readSessionReports(`?since=${new Date(y, m - 1, d).getTime()}&limit=60`)
    .then((list) => { if (today.get().date === date) today.set({ reports: { date, list: list.filter((brief) => isoDay(brief.at) === date) } }); }).catch(() => {});
}

/** Opens the page on one day (YYYY-MM-DD), from the calendar on the Usage page. */
export function openDay(date: string): void {
  today.set({ date });
  setView("today");
  loadToday();
}

/** The digest as plain text, for pasting into a note or a message. */
function digestText(digest: Digest): string {
  const lines = [`Agent work on ${digest.date}`, ""];
  for (const project of digest.projects) {
    lines.push(`${project.name}`);
    for (const session of project.sessions) lines.push(`  asked ${agentName(session.provider)}: ${session.title}${session.prompts > 1 ? ` (+${session.prompts - 1} more)` : ""}`);
    for (const task of project.tasks) lines.push(`  ${agentName(task.agent)} ${task.status}: ${task.title}`);
    for (const commit of project.commits) lines.push(`  commit ${commit.hash}: ${commit.subject}`);
    for (const open of project.open) lines.push(`  open: ${open}`);
    lines.push("");
  }
  return lines.join("\n").trim();
}

function DayLine({ mark, text, sub, onClick }: { mark: ReactNode; text: string; sub?: string; onClick?: (() => void) | null }) {
  return (
    <div className={`day-line ${onClick ? "link-row" : ""}`} onClick={onClick ?? undefined} role={onClick ? "button" : undefined} tabIndex={onClick ? 0 : undefined} onKeyDown={onClick ? pressKey(onClick) : undefined}>
      {mark}<span className="grow truncate" title={text}>{text}</span>{sub ? <span className="faint num flex-none">{sub}</span> : null}
    </div>
  );
}

export function TodayPage() {
  // The page opens on today the first time, and on the day it was left on after that.
  if (!today.get().date) today.set({ date: isoDay(Date.now()) });
  const view = useStore(today, (s) => s);
  const tasks = useApp((s) => s.tasks);
  const body = useKeptScroll("today");
  useNow(60_000);
  useEffect(loadToday, []);

  const isToday = view.date === isoDay(Date.now());
  const [y, m, d] = dayParts(view.date);
  const digest = view.digest?.date === view.date ? view.digest : null;
  const before = view.before?.date === shiftDay(view.date, -1) ? view.before : null;
  const reports = view.reports.date === view.date ? view.reports.list : [];
  const go = (date: string) => { today.set({ date }); loadToday(); };
  const toggleCommits = (path: string) => { const open = new Set(view.open); if (!open.delete(path)) open.add(path); today.set({ open }); };
  return (
    <>
      <header className="page-head">
        <h1 id="today-title">{isToday ? "Today" : new Date(y, m - 1, d).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" })}</h1>
        <span className="faint" id="today-count">{digest ? `${digest.totals.sessions} ${digest.totals.sessions === 1 ? "conversation" : "conversations"} · ${digest.totals.tasks} ${digest.totals.tasks === 1 ? "task" : "tasks"} · ${digest.totals.commits} ${digest.totals.commits === 1 ? "commit" : "commits"}${digest.totals.tokens ? ` · ${formatTokens(digest.totals.tokens)} tokens` : ""}` : ""}</span>
        <span className="grow" />
        <div className="day-nav" role="group" aria-label="Which day">
          <IconButton icon="chevronRight" label="The day before" className="quiet flip" onClick={() => go(shiftDay(today.get().date, -1))} />
          <button className="quiet" onClick={() => go(isoDay(Date.now()))}>Today</button>
          <IconButton icon="chevronRight" label="The day after" disabled={isToday} onClick={() => { if (today.get().date < isoDay(Date.now())) go(shiftDay(today.get().date, 1)); }} />
        </div>
        <button onClick={() => { const read = today.get().digest; if (read) void copyText(digestText(read), "Summary copied"); }}><Icon name="copy" size={14} />Copy as text</button>
      </header>
      <div className="page-body padded" ref={body}>
        <div className="narrow" id="today-body">
          {digest || isToday ? (
            <div className="kit-pair">
              {digest ? <ChangesCard day={digest} before={before} isToday={isToday} /> : null}
              {isToday ? <InboxCard /> : null}
            </div>
          ) : null}
          {view.error && !digest ? <ListState kind="error" title="The day could not be put together" text={view.error} action={{ label: "Try again", icon: "refresh", run: loadToday }} />
            : !digest ? <ListState kind="loading" text="Putting the day together…" />
            : !digest.projects.length && !reports.length ? (
              <ListState kind="empty" title={isToday ? "Nothing yet today" : "Nothing that day"} text="Conversations with agents, tasks that finished and commits appear here, grouped by project."
                action={isToday ? { label: "New task", icon: "plus", run: () => { setView("tasks"); openNewTask(); } } : null} />
            ) : (
              <>
                {view.error ? <StaleNote readAt={view.readAt} retry={loadToday} /> : null}
                {reports.length ? (
                  <section>
                    <div className="section-head"><div><h2>Reports</h2><p>Turns of sessions started outside Switchyard that changed files or shipped something</p></div></div>
                    <div className="table-box day-box"><SessionReportRows list={reports} /></div>
                  </section>
                ) : null}
                {digest.projects.map((project) => {
                  const all = view.open.has(project.path);
                  return (
                    <section key={project.path}>
                      <div className="section-head">
                        <div><h2>{project.name}</h2><p className="mono truncate">{project.path}</p></div>
                        <button className="small" onClick={() => void bridge.invoke("open_in_editor", { path: project.path }).catch(() => {})}><Icon name="open" size={14} />Open</button>
                      </div>
                      {project.open.length ? (
                        <div className="suggestion align-items-flex-start"><span className="status warn"><Icon name="alert" /></span>
                          <div className="grow"><b>Still open</b>{project.open.map((text, index) => <p key={index}>{text}</p>)}</div></div>
                      ) : null}
                      <div className="table-box day-box">
                        {project.sessions.length ? (
                          <>
                            <div className="day-label">You asked</div>
                            {project.sessions.map((session, index) => <DayLine key={index} mark={<AgentMark id={session.provider} size={14} />} text={session.title} sub={`${session.prompts} ${session.prompts === 1 ? "prompt" : "prompts"}${session.tokens ? ` · ${formatTokens(session.tokens)}` : ""}`} />)}
                          </>
                        ) : null}
                        {project.tasks.length ? (
                          <>
                            <div className="day-label">Tasks that ended</div>
                            {project.tasks.map((task) => <DayLine key={task.id} mark={<StatusIcon status={task.status} />} text={task.title} sub={`${agentName(task.agent)} · ${formatClock(task.endedAt)}`} onClick={tasks.some((t) => t.id === task.id) ? () => navigate(`task:${task.id}`) : null} />)}
                          </>
                        ) : null}
                        {/* A busy day has a hundred commits; the summary must not drown in them. */}
                        {project.commits.length ? (
                          <>
                            <div className="day-label">{`Commits (${project.commits.length})`}</div>
                            {(all ? project.commits : project.commits.slice(0, 5)).map((commit, index) => <DayLine key={index} mark={<span className="mono faint flex-none">{commit.hash}</span>} text={commit.subject} sub={formatClock(commit.at)} />)}
                            {project.commits.length > 5 ? <div className="day-line"><button className="small quiet" onClick={() => toggleCommits(project.path)}>{all ? "Show fewer" : `Show all ${project.commits.length}`}</button></div> : null}
                          </>
                        ) : null}
                      </div>
                    </section>
                  );
                })}
              </>
            )}
        </div>
      </div>
    </>
  );
}
