// The action log: what agents did on this computer, newest first (src/actionlog.ts). The arguments
// are shown as the daemon gives them, with passwords taken out and typed text as its length.
//
// The newest 200 are read again every few seconds. Older ones are read only when asked for, and
// only a hundred rows at a time are drawn.
import { useState } from "react";
import { ListState, StaleNote } from "../../components/basics";
import { Icon } from "../../components/icons";
import { bridge } from "../../lib/bridge";
import { formatDuration } from "../../lib/format";
import { createStore, useStore } from "../../lib/store";
import type { Action } from "../../../../src/actionlog";
import { usePoll, useWho, type Who } from "./data";
import { WhoLabel } from "./parts";

const NEWEST = 200, MOST = 5000, ROWS = 100, KEPT_DAYS = 30;

const pad = (n: number) => String(n).padStart(2, "0");
const isoDay = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const today = () => isoDay(new Date());
const daysAgo = (days: number) => { const date = new Date(); date.setDate(date.getDate() - days); return isoDay(date); };
/** When a day begins and ends here. Moving by calendar day keeps it right when the clocks change. */
function span(day: string): { since: number; until: number } {
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  return { since: new Date(year, month - 1, date).getTime(), until: new Date(year, month - 1, date + 1).getTime() };
}

interface Log {
  day: string;
  caller: string;
  tool: string;
  risk: string;
  outcome: string;
  /** What has been read for this day and agent, newest first. Null before the first answer. */
  actions: Action[] | null;
  /** Everyone seen in the log so far, for the choice of agent: choosing one narrows what is read. */
  callers: Record<string, string | undefined>;
  /** There are older ones that have not been read. */
  more: boolean;
  limit: number;
  shown: number;
  error: string;
  readAt: number;
  reading: boolean;
}
const fresh = { actions: null, more: false, limit: NEWEST, shown: ROWS, error: "", readAt: 0 };
const log = createStore<Log>({ day: today(), caller: "", tool: "", risk: "", outcome: "", callers: {}, reading: false, ...fresh });

/** One action, told apart from the others: the same one is read many times. */
const keyOf = (action: Action) => `${action.at}|${action.caller}|${action.kind}|${action.tool}|${action.ms ?? ""}`;

async function read(limit = NEWEST): Promise<void> {
  const { day, caller } = log.get();
  const { since, until } = span(day);
  try {
    const answer = await bridge.get<{ actions?: Action[] }>(`/policy/actions?since=${since}&until=${until}&limit=${limit}${caller ? `&caller=${encodeURIComponent(caller)}` : ""}`);
    if (!Array.isArray(answer?.actions)) throw new Error("The background service is older than this window and keeps no action log.");
    const got = answer.actions;
    log.set((state) => {
      // Answered after another day or agent was chosen: not what is on screen.
      if (state.day !== day || state.caller !== caller) return {};
      const all = new Map([...got, ...(state.actions ?? [])].filter((action) => action.at >= since && action.at < until).map((action) => [keyOf(action), action]));
      const callers = { ...state.callers };
      for (const action of got) callers[action.caller] ??= action.who;
      const news = !state.actions || all.size !== state.actions.length;
      return {
        actions: news ? [...all.values()].sort((a, b) => b.at - a.at) : state.actions,
        callers: Object.keys(callers).length === Object.keys(state.callers).length ? state.callers : callers,
        // Only a reading that went at least as far back as the last one knows whether there is more.
        more: limit >= state.limit ? got.length >= limit : state.more,
        limit: Math.max(state.limit, limit), error: "", readAt: Date.now(),
      };
    });
  } catch (err) {
    log.set({ error: String((err as Error)?.message ?? err) });
  }
}

async function showMore(have: number): Promise<void> {
  const { shown, more, limit } = log.get();
  log.set({ shown: shown + ROWS });
  if (!more || have >= shown + ROWS || limit >= MOST) return;
  log.set({ reading: true });
  await read(Math.min(MOST, limit * 2));
  log.set({ reading: false });
}

// ---------------- in words ----------------

const RISKS: Record<string, string> = { observe: "Looks", act: "Acts", system: "Changes the computer", outward: "Reaches outside" };
type Outcome = "done" | "failed" | "allowed" | "refused" | "switch";
const OUTCOMES: Record<Outcome, { label: string; tone: string }> = {
  done: { label: "Done", tone: "" }, failed: { label: "Failed", tone: "bad" }, allowed: { label: "Allowed", tone: "ok" }, refused: { label: "Refused", tone: "warn" }, switch: { label: "Kill switch", tone: "warn" },
};
const outcomeOf = (action: Action): Outcome =>
  action.kind === "stop" ? "switch" : action.kind === "permission" ? (action.ok ? "allowed" : "refused") : action.kind === "refused" || action.kind === "hook" ? "refused" : action.ok ? "done" : "failed";

/** A tool by its short name: Switchyard's own alone, others with whose they are. */
const toolName = (tool: string) => tool.replace(/^mcp:switchyard(?:-tools)?:/, "").replace(/^builtin:([\w-]+):(.+)$/, "$2 ($1)").replace(/^mcp:([^:]+):(.+)$/, "$2 ($1)");
const TOLD = ["url", "command", "target", "path", "window", "name", "title", "question", "query", "selector", "app", "id", "action", "text"];
/** What it was used on: the argument that says most, or the first few. */
function usedOn(action: Action): string {
  const args = action.args && typeof action.args === "object" ? (action.args as Record<string, unknown>) : {};
  const said = TOLD.map((name) => args[name]).find((value) => typeof value === "string" && value) as string | undefined;
  return (said ?? Object.entries(args).filter(([, value]) => value !== null && typeof value !== "object").slice(0, 3).map(([name, value]) => `${name}: ${String(value)}`).join(", ")).replace(/\s+/g, " ").slice(0, 200);
}
const timeOf = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function ActionRow({ action, who }: { action: Action; who: Who }) {
  const [open, setOpen] = useState(false);
  const outcome = OUTCOMES[outcomeOf(action)];
  const args = action.args && typeof action.args === "object" && Object.keys(action.args).length ? JSON.stringify(action.args, null, 2) : "";
  return (
    <div className={`computer-action ${open ? "open" : ""}`}>
      <button className="line" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={open ? "chevronDown" : "chevronRight"} size={14} />
        <span className="num faint">{timeOf(action.at)}</span>
        <span className="who truncate" title={who.name}>{who.name}</span>
        <span className="what truncate"><b>{toolName(action.tool)}</b> <span className="muted">{usedOn(action)}</span></span>
        <span className={`status ${outcome.tone}`}>{outcome.label}</span>
      </button>
      {open ? (
        <div className="details selectable">
          <dl>
            <dt>Who</dt><dd><WhoLabel who={who} /></dd>
            <dt>Tool</dt><dd className="mono">{action.tool}</dd>
            {action.risk ? <><dt>Risk</dt><dd>{RISKS[action.risk] ?? action.risk}</dd></> : null}
            {action.ms !== undefined ? <><dt>Took</dt><dd className="num">{action.ms < 1000 ? `${action.ms} ms` : formatDuration(action.ms)}</dd></> : null}
            {action.outcome ? <><dt>Outcome</dt><dd className="text">{action.outcome}</dd></> : null}
            {args ? <><dt>Arguments</dt><dd><pre>{args}</pre></dd></> : null}
            {action.images?.length ? <><dt>Pictures</dt><dd className="mono text">{action.images.join("\n")}</dd></> : null}
          </dl>
        </div>
      ) : null}
    </div>
  );
}

export function ActionsTab() {
  const state = useStore(log, (s) => s);
  const { day, caller, tool, risk, outcome, actions, callers, more, limit, shown, error, readAt, reading } = state;
  const who = useWho();
  // An earlier day does not change any more: it is read when it is chosen, and then left alone.
  usePoll(() => read(), day === today() ? 4000 : 60_000, `${day}|${caller}`);

  const tools = [...new Set([...(actions ?? []).map((action) => toolName(action.tool)), ...(tool ? [tool] : [])])].sort();
  const found = (actions ?? []).filter((action) =>
    (!tool || toolName(action.tool) === tool) && (!outcome || outcomeOf(action) === outcome)
    && (!risk || (risk === "changes" ? action.risk !== "observe" : action.risk === risk)));
  const filtered = Boolean(caller || tool || risk || outcome);
  const drawn = found.slice(0, shown);
  const older = found.length > shown || (more && limit < MOST);
  return (
    <section>
      <div className="section-head"><div className="grow"><h2>What agents did</h2><p>Every use of a Switchyard tool, every permission and every refusal. Passwords are left out, and typed text is kept only as its length. Days are kept for a month.</p></div></div>
      <div className="computer-filters">
        <input type="date" aria-label="Day" value={day} min={daysAgo(KEPT_DAYS)} max={today()} onChange={(event) => { if (/^\d{4}-\d{2}-\d{2}$/.test(event.target.value)) log.set({ day: event.target.value, ...fresh, callers: caller ? { [caller]: callers[caller] } : {} }); }} />
        <select aria-label="Agent" value={caller} onChange={(event) => log.set({ caller: event.target.value, ...fresh })}>
          <option value="">Every agent</option>{Object.entries(callers).map(([key, said]) => <option key={key} value={key}>{who(key, said).name}</option>)}
        </select>
        <select aria-label="Tool" value={tool} onChange={(event) => log.set({ tool: event.target.value, shown: ROWS })}>
          <option value="">Every tool</option>{tools.map((name) => <option key={name} value={name}>{name}</option>)}
        </select>
        <select aria-label="Risk" value={risk} onChange={(event) => log.set({ risk: event.target.value, shown: ROWS })}>
          <option value="">Every risk</option><option value="changes">All but looking</option>{Object.entries(RISKS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
        <select aria-label="Outcome" value={outcome} onChange={(event) => log.set({ outcome: event.target.value, shown: ROWS })}>
          <option value="">Every outcome</option>{Object.entries(OUTCOMES).map(([id, { label }]) => <option key={id} value={id}>{label}</option>)}
        </select>
        <button className="small quiet" disabled={!filtered} onClick={() => log.set({ caller: "", tool: "", risk: "", outcome: "", ...(caller ? fresh : { shown: ROWS }) })}>Clear</button>
      </div>
      {error && readAt ? <StaleNote readAt={readAt} retry={() => void read()} /> : null}
      {!actions ? error ? <ListState kind="error" title="The action log could not be loaded" text={error} action={{ label: "Try again", icon: "refresh", run: () => void read() }} /> : <ListState kind="loading" text="Reading the action log." />
        : drawn.length ? <div className="table-box computer-log">{drawn.map((action) => <ActionRow key={keyOf(action)} action={action} who={who(action.caller, action.who)} />)}</div>
        : <div className="note">{filtered ? `Nothing like that among the ${actions.length} newest actions of this day.` : "Nothing was done on this day."}</div>}
      {actions ? (
        <div className="computer-foot">
          <span className="help">{found.length ? `${drawn.length} of ${found.length}${more ? "+" : ""} actions` : ""}{more && limit >= MOST ? `. Only the newest ${MOST} of a day can be read; choose an agent to see further back.` : ""}</span>
          {older ? <button className="small" disabled={reading} onClick={() => void showMore(found.length)}>{reading ? "Reading" : "Show older"}</button> : null}
        </div>
      ) : null}
    </section>
  );
}
