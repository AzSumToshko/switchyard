// The History page: every conversation with Claude Code and Codex from the last month, wherever
// it was started, searchable by what was asked; and the dialog that shows one of them.
import { useEffect, useRef } from "react";
import { AgentLabel, AgentMark, IconButton, ListState, StaleNote, Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, copyText, openDialog } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { formatAgo, formatClock, formatTokens, resumeCommand } from "../../lib/format";
import { arrowList, pressKey } from "../../lib/keys";
import { createStore, useNow, useStore } from "../../lib/store";
import { setView } from "../navigate";
import { app, openFolder } from "../state";
import { openNewTask } from "../tasks/NewTask";
import { openInTerminal } from "../terminal-open";
import { useKeptScroll } from "./kept-scroll";

/** One conversation with an agent, as GET /sessions/:id returns it (Session in src/insights.ts). */
interface Session {
  id: string;
  provider: "claude" | "codex";
  cwd: string;
  project: string;
  startedAt: number;
  lastAt: number;
  /** What the user typed, oldest first, shortened. */
  prompts: { t: number; text: string }[];
  tokens: number;
  delegated: boolean;
}
/** The same in a list: its first prompt as the title, and the prompt that matched the search when it is another one. */
type SessionSummary = Omit<Session, "prompts"> & { title: string; turns: number; match?: string };
/** GET /sessions. */
interface SessionsAnswer { scanning: boolean; warnings?: string[]; sessions: SessionSummary[]; projects: string[] }

// Kept between visits, so the page shows the last answer at once while it asks again.
const sessionsView = createStore({ query: "", project: "", delegated: false, result: null as SessionsAnswer | null, error: "", readAt: 0 });
let searchTimer: ReturnType<typeof setTimeout> | undefined;
/** The search box takes the focus the first time the page is opened, and not again. */
let focusedOnce = false;

function loadHistory(): void {
  const { query, project, delegated } = sessionsView.get();
  const params = new URLSearchParams({ q: query });
  if (project) params.set("project", project);
  if (delegated) params.set("delegated", "1");
  bridge.get<SessionsAnswer>(`/sessions?${params}`).then((result) => {
    // An answer that is not a list of sessions is a failure to read the history, not an empty history.
    if (!Array.isArray(result?.sessions) || !Array.isArray(result.projects)) throw new Error("The answer was not a list of sessions.");
    sessionsView.set({ result, readAt: Date.now(), error: "" });
    // The first scan of a month of logs takes a little while; fill in when it lands.
    if (result.scanning && !result.sessions.length && app.get().view === "history") setTimeout(loadHistory, 3000);
  }).catch((err) => {
    sessionsView.set({ error: String(err.message ?? err) });
  });
}

export function HistoryPage() {
  const { query, project, delegated, result, error, readAt } = useStore(sessionsView, (s) => s);
  // Redrawn once a minute, so "5m ago" stays true; the time itself is read when it is drawn.
  useNow(60_000);
  const now = Date.now();
  const search = useRef<HTMLInputElement>(null);
  const list = useKeptScroll("history");

  useEffect(() => {
    const undoArrows = arrowList(list.current!, ".hist-row[role=button]");
    const focus = focusedOnce ? undefined : setTimeout(() => { focusedOnce = true; search.current?.focus(); }, 50);
    // "/" goes to the search box from anywhere on the page.
    const onKey = (event: KeyboardEvent) => {
      const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName ?? "");
      if (event.key === "/" && !typing) {
        event.preventDefault();
        search.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    loadHistory();
    return () => {
      undoArrows();
      clearTimeout(focus);
      document.removeEventListener("keydown", onKey);
    };
  }, [list]);

  const count = result?.sessions.length ?? 0;
  return (
    <>
      <header className="page-head">
        <h1>History</h1>
        <span className="faint" id="history-count">{count ? `${count}${count >= 100 ? "+" : ""} sessions` : ""}</span>
      </header>
      {/* What narrows the list has a row of its own, as on the Tasks page; the header keeps the title and the count. */}
      <div className="page-sub">
        <label className="row muted head-check" title="Sessions Switchyard started are in the task list, so they are hidden here by default.">
          <Toggle checked={delegated} onChange={(value) => { sessionsView.set({ delegated: value }); loadHistory(); }} label="Include delegated sessions" />Include delegated
        </label>
        <span className="grow" />
        <select id="history-project" className="project-filter" aria-label="Project" value={project} onChange={(event) => { sessionsView.set({ project: event.target.value }); loadHistory(); }}>
          {result ? <><option value="">All projects</option>{result.projects.map((name) => <option key={name} value={name}>{name}</option>)}</> : null}
        </select>
        <div className="search wide">
          <Icon name="search" />
          <input ref={search} type="search" placeholder="Search what you asked" aria-label="Search sessions" spellCheck={false} autoComplete="off" value={query}
            onChange={(event) => {
              sessionsView.set({ query: event.target.value });
              clearTimeout(searchTimer);
              searchTimer = setTimeout(loadHistory, 180);
            }}
            // Down from the search box goes into the results.
            onKeyDown={(event) => { if (event.key === "ArrowDown") { event.preventDefault(); list.current?.querySelector<HTMLElement>(".hist-row[role=button]")?.focus(); } }} />
        </div>
      </div>
      <div className="hist-row hist-head" id="history-head" hidden={!count}>
        <span className="hist-mark" /><span className="grow">Asked</span><span className="hist-meta c-project">Project</span>
        <span className="hist-meta c-num">Prompts</span><span className="hist-meta c-num">Tokens</span><span className="hist-meta c-when">Last active</span>
      </div>
      <div className="page-body" id="history-list" ref={list}>
        {error && !result ? <ListState full kind="error" title="The history could not be read" text="Your sessions could not be loaded just now. Nothing is lost: they are read from the agents' own logs." details={error} action={{ label: "Try again", icon: "refresh", run: loadHistory }} />
          : !result ? <ListState full kind="loading" text="Reading your session logs…" />
          : (
            <>
              {error ? <StaleNote readAt={readAt} retry={loadHistory} /> : null}
              {(result.warnings ?? []).map((text, index) => (
                <div key={index} className="suggestion in-page"><span className="status warn"><Icon name="alert" /></span><div className="grow"><p>{text}</p></div></div>
              ))}
              {!result.sessions.length ? (
                <div className="empty">
                  <h2>{result.scanning ? "Reading your session logs" : query ? "No session matches" : "No sessions yet"}</h2>
                  <p>{result.scanning ? "The first read of a month of logs takes a moment." : query ? "Every word has to appear in a session's prompts or project name." : "Sessions with Claude Code and Codex from the last 30 days appear here, wherever you started them."}</p>
                </div>
              ) : result.sessions.map((session) => (
                <div key={session.id} className="hist-row" role="button" tabIndex={0} onClick={() => void openSession(session.id)} onKeyDown={pressKey(() => void openSession(session.id))}>
                  <span className="hist-mark"><AgentMark id={session.provider} /></span>
                  <div className="grow">
                    <div className="truncate">{session.title}</div>
                    {session.match ? <div className="hist-match truncate">{session.match}</div> : null}
                  </div>
                  <span className="hist-meta c-project truncate" title={session.cwd}>{session.project}</span>
                  <span className="hist-meta c-num num">{session.turns}</span>
                  <span className="hist-meta c-num num">{formatTokens(session.tokens) || "–"}</span>
                  <span className="hist-meta c-when num" title={new Date(session.lastAt).toLocaleString()}>{formatAgo(session.lastAt, now)}</span>
                </div>
              ))}
            </>
          )}
      </div>
    </>
  );
}

export async function openSession(id: string): Promise<void> {
  const session = await attempt(() => bridge.get<Session>(`/sessions/${encodeURIComponent(id)}`));
  if (!session?.id) return;
  openDialog((close) => <SessionDialog session={session} close={close} />);
}

function SessionDialog({ session, close }: { session: Session; close: () => void }) {
  const resume = session.provider === "claude" ? `claude --resume ${session.id}` : `codex resume ${session.id}`;
  return (
    <>
      <div className="dialog-head"><h1 className="grow truncate" id="dialog-title">{session.prompts[0]?.text ?? "Session"}</h1><IconButton icon="x" label="Close (Esc)" onClick={close} /></div>
      <div className="dialog-body">
        <div className="insp-route">
          <AgentLabel id={session.provider} /><span className="sep">·</span><span className="link mono" role="button" tabIndex={0} title="Open in Explorer" onClick={() => void openFolder(session.cwd)} onKeyDown={pressKey(() => void openFolder(session.cwd))}>{session.cwd}</span>
          <span className="sep">·</span><span className="num">{new Date(session.startedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</span>
          {session.tokens ? <><span className="sep">·</span><span className="num">{`${formatTokens(session.tokens)} tokens`}</span></> : null}
        </div>
        <div className="stack">
          {session.prompts.map((prompt, index) => (
            <div key={index} className="entry-user"><div className="who num">{formatClock(prompt.t)}</div><div className="text selectable max-height-none">{prompt.text}</div></div>
          ))}
        </div>
      </div>
      <div className="dialog-foot">
        <span className="help grow mono selectable truncate" title="Run this in the session's folder to continue it">{resume}</span>
        <button onClick={() => void copyText(resumeCommand(session.provider, session.id, session.cwd), "Command copied")}><Icon name="copy" size={14} />Copy resume command</button>
        <button onClick={() => { close(); openInTerminal({ provider: session.provider, sessionId: session.id, cwd: session.cwd, title: session.prompts[0]?.text }); }}><Icon name="terminal" size={14} />Open in terminal</button>
        <button className="primary" onClick={() => { close(); setView("tasks"); openNewTask({ prompt: session.prompts.at(-1)?.text ?? "", cwd: session.cwd }); }}>New task from last prompt</button>
      </div>
    </>
  );
}
