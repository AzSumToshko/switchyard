// Map: every project with the agents on it and who started whom.
import { useEffect, type ReactNode } from "react";
import { cap, level } from "../lib/format";
import { saved } from "../lib/storage";
import { api, type DigestSession, type LiveAgent, type Made, type PhoneState, type PhoneTask, type Plan, type PlanStep, type Schedule } from "./api";
import { Glyph, ICONS, join, useHold, Who } from "./parts";
import { act, ask, go, load, loadMapDigest, menu, openTask, setDraft, setOpen, toast, ui, type MenuItem, type Ui } from "./state";
import { useStore } from "../lib/store";
import { see } from "./see";
import { ago, clock, count, firstWait, lasted, limitSoon, liveLine, PLAN, span, taskLine, taskTone, tokens } from "./words";
import { pressKey } from "../lib/keys";

const RANGES: [string, string][] = [["now", "Now"], ["hour", "Last hour"], ["today", "Today"]];
const QUIET_MS = 120000;

/** One card on the map: a task, an agent started elsewhere, a plan or one of its steps, a schedule, a conversation that is over. */
interface MapNode {
  id: string; title: string; project: string; parent: string | null; tone: string; line: string; files: string[];
  task?: PhoneTask; live?: LiveAgent; plan?: Plan; step?: PlanStep; schedule?: Schedule; session?: DigestSession;
  provider?: string; manager?: string; tag?: string; busy?: boolean; needs?: boolean; ghost?: boolean; past?: boolean;
  startedAt?: number; lastAt?: number; copy?: boolean; tokens?: number; watched?: boolean; order?: number; clash?: string; claims?: string[];
}

function mapNodes(s: Ui): Map<string, MapNode> {
  const state = s.state!;
  const now = Date.now();
  const since = s.mapRange === "today" ? new Date(now).setHours(0, 0, 0, 0) : now - (s.mapRange === "hour" ? 3600000 : 600000);
  const nodes = new Map<string, MapNode>();
  const watched = new Set(state.watches || []);
  for (const t of state.tasks) {
    const ended = t.endedAt || t.createdAt;
    const waits = Boolean(t.pending && !t.planId);
    if (!t.active && ended < since && !waits && !(t.canResume && now - ended < 86400000)) continue;
    nodes.set("task:" + t.id, { id: "task:" + t.id, task: t, title: t.title, provider: t.agent, project: t.project, parent: t.parentId ? "task:" + t.parentId : null, manager: t.manager,
      tone: waits ? "asking" : taskTone(t), line: t.ask ? "Asks to: " + t.ask : waits ? "Its work waits to be applied" : taskLine(t), busy: t.active && !t.paused, needs: Boolean(t.ask) || Boolean(t.canResume) || waits || Boolean(t.paused),
      past: !t.active && now - ended > 600000 && !waits && !t.canResume, startedAt: t.startedAt || t.createdAt, lastAt: t.active ? t.lastAt : 0, files: t.files || [], copy: Boolean(t.isolated && !t.planId), tokens: t.tokens });
  }
  for (const a of state.live) nodes.set(a.id, { id: a.id, live: a, title: a.title, provider: a.provider, project: a.project, parent: a.parentId || null,
    tone: a.state, line: liveLine(a), tag: a.kind === "subagent" ? "Sub-agent" : a.source === "terminal" ? "Terminal" : "Zed", busy: a.state === "working", needs: a.state === "limited" || a.state === "stalled",
    startedAt: a.kind === "subagent" ? a.startedAt : 0, lastAt: a.lastAt, files: a.files || [], watched: watched.has(a.id), tokens: a.tokens });
  // A task a session delegated hangs under that session. The computer says which one it was; nothing is guessed.
  for (const node of nodes.values()) {
    if (node.parent && !nodes.has(node.parent)) node.parent = null;
    if (node.task && !node.parent && node.task.from && node.task.from !== node.id && nodes.get(node.task.from)?.project === node.project) node.parent = node.task.from;
  }
  // A plan is a branch of its own: its steps in order, the ones not started yet included.
  for (const p of state.plans) {
    if (!["running", "blocked", "ready"].includes(p.state)) continue;
    const id = "plan:" + p.id;
    const needs = p.state !== "running";
    nodes.set(id, { id, plan: p, title: p.goal, project: p.project, parent: null, tone: needs ? "asking" : "working", tag: "Plan", line: p.state === "running" ? p.merged + " of " + p.steps.length + " steps merged" : PLAN[p.state]!, busy: p.state === "running", needs, files: [] });
    p.steps.forEach((step, index) => {
      const made = step.taskId ? nodes.get("task:" + step.taskId) : null;
      if (made) { if (!made.parent) made.parent = id; made.tag = "Step " + (index + 1); made.order = index; }
      else if (step.state === "waiting") nodes.set(id + ":" + index, { id: id + ":" + index, step, plan: p, ghost: true, title: step.title, project: p.project, parent: id, tone: "", tag: "Step " + (index + 1), order: index,
        line: step.after && step.after.length ? "Waits for step " + step.after.map((i) => i + 1).join(" and ") : "Starts next", files: [] });
    });
  }
  // What starts by itself within a day.
  for (const schedule of state.schedules) {
    if (!schedule.enabled || !schedule.nextRunAt || schedule.nextRunAt - now > 86400000) continue;
    nodes.set("sched:" + schedule.id, { id: "sched:" + schedule.id, schedule, ghost: true, title: schedule.name, project: schedule.project, parent: null, tone: "", tag: "Schedule", line: "Runs " + (new Date(schedule.nextRunAt).getDate() === new Date(now).getDate() ? "at " : "tomorrow at ") + clock(schedule.nextRunAt), files: [] });
  }
  // Conversations of the day that are over, when the map looks further back than now.
  if (s.mapRange !== "now" && s.mapDigest) for (const day of s.mapDigest.projects) for (const session of day.sessions || []) {
    if (session.lastAt < since || now - session.lastAt < 20 * 60000) continue;
    const id = "past:" + day.name + session.provider + session.lastAt;
    nodes.set(id, { id, session, past: true, title: session.title, provider: session.provider, project: [...nodes.values()].find((n) => n.project.toLowerCase() === day.name.toLowerCase())?.project || day.name, parent: null, tone: "", tag: "Ended", line: session.prompts + (session.prompts === 1 ? " prompt" : " prompts") + " · " + ago(session.lastAt), files: [], tokens: session.tokens });
  }
  // Two agents in one file: each says so, and with whom.
  for (const c of state.collisions || []) {
    const hit = c.agents.map((id) => nodes.get(id)).filter((node): node is MapNode => Boolean(node));
    for (const node of hit) {
      const others = hit.filter((other) => other !== node).map((other) => other.title);
      node.clash = c.file + (others.length ? ", also edited by " + others.join(", ") : " is being edited by another agent too");
      node.needs = true;
    }
  }
  // ---- coordination: the files each agent claimed, and two agents reaching for the same one ----
  for (const p of state.coord || []) {
    for (const c of p.claims) { const node = nodes.get(c.agent); if (node) (node.claims = node.claims || []).push(c.shown); }
    for (const c of p.conflicts) c.agents.forEach((id, i) => {
      const node = nodes.get(id);
      if (!node || node.clash) return;
      const other = c.titles[i ? 0 : 1];
      node.clash = c.kind === "claimed" ? "Claimed " + c.file + ", as did " + other : i === 0 ? "Claimed " + c.file + ", which " + other + " just edited" : "Edited " + c.file + ", which " + other + " claimed";
      node.needs = true;
    });
  }
  // ---- end coordination ----
  return nodes;
}

const stopSession = (a: LiveAgent): MenuItem => (a.kind === "subagent"
  ? { label: "Stop its session", tone: "no", run: () => ask("Stop the session that started it? A sub-agent cannot be stopped on its own. Its session, all its agents and their commands end. The conversation is kept.", "Stop session", () => act("POST", "/live/stop", { id: a.id }, "Session stopped")) }
  : { label: "Stop session", tone: "no", run: () => ask("Stop this session? Its process, its sub-agents and every command it runs end. The conversation is kept and can be resumed.", "Stop session", () => act("POST", "/live/stop", { id: a.id }, "Session stopped")) });

function nodeMenu(n: MapNode): MenuItem[] {
  const t = n.task;
  const a = n.live;
  const items: MenuItem[] = [];
  if (t) {
    if (t.ask) items.push({ label: "Allow", tone: "go", run: () => act("POST", `/tasks/${t.id}/permission`, { allow: true, ask: t.askId }, "Allowed") }, { label: "Deny", tone: "no", run: () => act("POST", `/tasks/${t.id}/permission`, { allow: false, ask: t.askId }, "Denied") });
    if (t.paused) items.push({ label: "Resume", tone: "go", run: () => act("POST", `/tasks/${t.id}/unpause`, {}, "Resumed") });
    else if (t.active) items.push({ label: "Pause", run: () => act("POST", `/tasks/${t.id}/pause`, {}, "Paused") });
    if (t.canResume) items.push({ label: "Continue the work", tone: "go", run: () => act("POST", `/tasks/${t.id}/resume`, {}, "Continuing") });
    items.push({ label: t.pending && !t.planId ? "Review and apply" : "Open", tone: t.pending && !t.planId ? "go" : "", run: () => openTask(t.id) });
    if (t.active) items.push({ label: "Stop", tone: "no", run: () => ask("Stop this task?", "Stop task", () => act("POST", `/tasks/${t.id}/cancel`, {}, "Stopping")) });
  } else if (a) {
    if (a.state === "limited" && a.kind === "session") items.push({ label: "Continue it from here", tone: "go", run: async () => { const made = await act<Made>("POST", "/live/resume", { id: a.id }, "It will continue as a task"); if (made?.id) void openTask(made.id); } });
    if (a.state === "working" || a.state === "stalled") items.push(n.watched
      ? { label: "Stop telling me about it", run: () => act("POST", "/watch", { id: a.id, on: false }, "You will not be told") }
      : { label: "Tell me when it stops", tone: "go", run: () => act("POST", "/watch", { id: a.id, on: true }, "You will be told when it stops") });
    if (a.canContinue) items.push({ label: "Tell it what to do next", run: () => setOpen({ kind: "live", id: a.id }) });
    items.push({ label: "Open", run: () => setOpen({ kind: "live", id: a.id }) });
    items.push({ label: "What it was asked, and more", run: () => setOpen({ kind: "agent", id: a.id }) });
    // Stopping and dismissing an agent Switchyard did not start.
    if (a.canStop && a.state !== "done") items.push(stopSession(a));
    if (a.canDismiss) items.push({ label: "Dismiss", run: () => ask("Dismiss this session? It leaves the map until it is busy again. It keeps running where it is.", "Dismiss", () => act("POST", "/live/dismiss", { id: a.id }, "Dismissed"), "go") });
  } else if (n.schedule) {
    const schedule = n.schedule;
    items.push({ label: "Run it now", tone: "go", run: () => act("POST", `/schedules/${schedule.id}/run`, {}, "Started") }, { label: "Open schedules", run: () => { ui.set({ moreTab: "schedules" }); go("more"); } });
  } else if (n.plan) {
    const plan = n.plan;
    items.push({ label: "Open the plan", tone: n.needs && !n.step ? "go" : "", run: () => setOpen({ kind: "plan", id: plan.id }) });
  } else if (n.session) {
    const session = n.session;
    items.push({ label: "Open", run: () => setOpen({ kind: "session", ...session }) });
  }
  return items;
}

function MapCard({ n, state, pinned }: { n: MapNode; state: PhoneState; pinned?: boolean }) {
  const now = Date.now();
  const items = nodeMenu(n);
  // An agent waiting on a long command writes nothing, but it is not stuck.
  const quiet = Boolean(n.busy && n.lastAt && now - n.lastAt > QUIET_MS && !n.plan && !firstWait(n.live || n.task));
  const time = n.ghost || n.past ? "" : quiet ? "quiet " + span(now - n.lastAt!) : n.busy && n.startedAt ? span(now - n.startedAt) : n.live && !n.busy && n.lastAt ? ago(n.lastAt) : "";
  const soon = n.busy && n.provider ? limitSoon(state, n.provider) : 0;
  const files = n.files.length ? count(n.files.length, "file") : "";
  const waiting = n.ghost || n.past ? null : firstWait(n.live || n.task);
  const first = items.find((item) => item.label === "Open" || item.label === "Review and apply" || item.label === "Open the plan") || items[0];
  // A card that only opens has nothing to offer on a long press.
  const held = useHold(items.length > 1 || (items[0] && items[0].label !== "Open") ? () => menu(n.title, items) : null);
  return (
    <div ref={held} className={"card tap map" + (n.needs ? " attn" : "") + (n.ghost ? " ghost" : "") + (n.past ? " past" : "")} role="button" tabIndex={0} onClick={() => void (first && first.run())} onKeyDown={pressKey(() => void (first && first.run()))}>
      <div className="row">{n.provider ? <Who id={n.provider} /> : <span className="who line"><Glyph paths={n.schedule ? ICONS.clock : ICONS.plan} /></span>}
        <div className="grow">
          <div className="t one">{n.title}</div>
          <div className="m one">{join([pinned ? n.project : "", n.tag, n.line])}</div>
          {time || files || n.copy || soon || n.watched || waiting || n.claims ? <div className="meta">
            {time ? <span className={quiet ? "warn" : ""}>{time}</span> : null}
            {waiting ? <span title={waiting.detail || waiting.label}>{waiting.label + " · " + lasted(now - waiting.since)}</span> : null}{files ? <span>{files}</span> : null}
            {n.claims ? <span title={"Claimed: " + n.claims.join(", ")}>{"claimed " + n.claims[0]!.split("/").filter(Boolean).pop() + (n.claims.length > 1 ? " +" + (n.claims.length - 1) : "")}</span> : null}{n.copy ? <span title="Works in its own copy of the project">own copy</span> : null}
            {soon ? <span className="warn">{"limit in " + span(soon)}</span> : null}{n.watched ? <span className="bell" title="You will be told when it stops"><Glyph paths={ICONS.bell} />watching</span> : null}
          </div> : null}
          {n.clash ? <div className="m bad">{n.clash}</div> : null}
        </div>
        <span className={"dot " + n.tone} /></div>
      {/* What it waits for can be answered right on the card. */}
      {pinned && n.task && n.task.ask ? <div className="btns">{items.filter((item) => item.label === "Deny" || item.label === "Allow").reverse().map((item) => <button key={item.label} className={"b " + item.tone} onClick={(event) => { event.stopPropagation(); void item.run(); }}>{item.label}</button>)}</div> : null}
      {pinned && n.task && n.task.canResume ? <div className="btns"><button className="b go" onClick={(event) => { event.stopPropagation(); void items[0]!.run(); }}>Continue the work</button></div> : null}
    </div>
  );
}

function ProjectHead({ name, list, s, shut, toggle }: { name: string; list: MapNode[]; s: Ui; shut: boolean; toggle: () => void }) {
  const state = s.state!;
  const known = state.projects.find((p) => p.name === name);
  const running = list.filter((n) => n.task && n.task.active);
  const need = list.filter((n) => n.needs).length;
  const busy = busyOf(list);
  const day = s.mapDigest ? s.mapDigest.projects.find((p) => p.name.toLowerCase() === name.toLowerCase()) : null;
  const today = day ? join([day.tasks.length ? count(day.tasks.length, "task") : "", day.commits.length ? count(day.commits.length, "commit") : "", tokens(day.tokens)]) : "";
  const actions = () => menu(name, [
    known ? { label: "New task here", tone: "go", run: () => { setDraft({ cwd: known.path }); go("new"); } } : null,
    { label: running.length ? "Stop all " + running.length + " here" : "Nothing to stop here", tone: "no", off: !running.length, run: () => ask("Stop the " + count(running.length, "task") + " Switchyard started in " + name + "?", "Stop them", async () => { for (const n of running) await api("POST", `/tasks/${n.task!.id}/cancel`, {}).catch(() => {}); toast("Stopping"); void load(); }) },
    { label: see.get().mapProject === name ? "Show every project" : "Show only this project", run: () => see.set({ mapProject: see.get().mapProject === name ? "" : name }) },
    known ? { label: "Its tasks", run: () => { see.set({ history: "tasks", filter: { q: "", state: "", project: name, agent: "" } }); ui.set({ moreTab: "history" }); go("more"); } } : null,
    { label: shut ? "Show its agents" : "Hide its agents", run: toggle }]);
  const held = useHold(actions);
  return (
    <div ref={held} className={"proj" + (need ? " attn" : "")} role="button" tabIndex={0} aria-expanded={!shut} onClick={toggle} onKeyDown={pressKey(toggle)}>
      <Glyph paths={shut ? ICONS.right : ICONS.down} /><div className="grow"><div className="t one">{name}</div>
        <div className="m one">{join([busy ? busy + " working" : count(list.length, "agent"), need ? need + (need === 1 ? " needs you" : " need you") : ""])}</div>
        {today ? <div className="meta"><span>{"Today " + today}</span></div> : null}</div>
      <button className="dots" aria-label={"What can be done in " + name} onClick={(event) => { event.stopPropagation(); actions(); }}><Glyph paths={ICONS.more} /></button>
    </div>
  );
}

// ---- coordination: agents of one project working together ----
/** Under a project on the map: how many files are claimed, any clash, and the last message. Opens the whole of it. */
function CoordBlock({ name, state }: { name: string; state: PhoneState }) {
  const p = (state.coord || []).find((one) => one.name === name);
  if (!p || (!p.claims.length && !p.messages.length)) return null;
  const last = p.messages[p.messages.length - 1];
  return (
    <div className={"card tap" + (p.conflicts.length ? " attn" : "")} role="button" tabIndex={0} onClick={() => setOpen({ kind: "coord", id: p.root })} onKeyDown={pressKey(() => setOpen({ kind: "coord", id: p.root }))}>
      <div className="t">Working together</div>
      <div className="m">{[p.claims.length ? p.claims.length + (p.claims.length === 1 ? " file claimed" : " files claimed") : "", p.conflicts.length ? p.conflicts.length + (p.conflicts.length === 1 ? " clash" : " clashes") : "", p.messages.length ? p.messages.length + (p.messages.length === 1 ? " message" : " messages") : ""].filter(Boolean).join(" · ")}</div>
      {last ? <div className="m one">{last.from + " → " + last.to + ": " + last.text}</div> : null}
    </div>
  );
}

const busyOf = (list: MapNode[]): number => list.filter((n) => n.busy && !n.plan).length;
const weight = (n: MapNode): number => (n.busy || n.needs ? 0 : n.ghost ? 2 : n.past ? 3 : 1);

function Branch({ list, parent, state }: { list: MapNode[]; parent: string | null; state: PhoneState }): ReactNode {
  const kids = list.filter((n) => n.parent === parent).sort((a, b) => (a.order !== undefined && b.order !== undefined ? a.order - b.order : weight(a) - weight(b)));
  if (!kids.length) return null;
  return <div className="tree">{kids.map((n) => <div key={n.id} className={"node" + (n.live || n.ghost ? " live" : "")}><MapCard n={n} state={state} /><Branch list={list} parent={n.id} state={state} /></div>)}</div>;
}

export function MapView({ s }: { s: Ui }) {
  const state = s.state!;
  // Drawing the map is what asks for the day's summary, as often as it is worth asking.
  useEffect(() => loadMapDigest());
  const all = [...mapNodes(s).values()];
  const busy = all.filter((n) => n.busy && !n.plan).length;
  // One project alone. A project that left the map gives the whole map back.
  const picked = useStore(see, (v) => v.mapProject);
  const alone = picked && all.some((n) => n.project === picked) ? picked : "";
  const needing = all.filter((n) => n.needs && (!alone || n.project === alone));
  const providers = [...new Set(all.map((n) => n.provider).filter((id): id is string => Boolean(id)))].sort();
  // An agent that left the map takes its filter with it.
  const gone = Boolean(s.mapOnly && s.mapOnly !== "needs" && s.mapOnly !== "busy" && !providers.includes(s.mapOnly));
  useEffect(() => { if (gone) ui.set({ mapOnly: "" }); }, [gone]);
  const only = gone ? "" : s.mapOnly;
  const chip = (label: string, on: boolean, click: () => void) => <button key={label} className={"chip" + (on ? " on" : "")} aria-pressed={on} onClick={click}>{label}</button>;
  // How much of each agent's limit is left, where it matters: next to the agents using it.
  const limits = state.usage.filter((u) => u.windows.length && (u.status === "ok" || u.status === "estimated" || u.status === "stale"));

  const wanted = (n: MapNode) => (only === "needs" ? n.needs : only === "busy" ? n.busy : only ? n.provider === only : true);
  // Whoever started a match stays, so it is not left hanging.
  const shown = new Set<string>();
  for (const n of all) if (wanted(n)) for (let at: MapNode | null | undefined = n; at && !shown.has(at.id); at = at.parent ? all.find((other) => other.id === at!.parent) : null) shown.add(at.id);
  const projects = new Map<string, MapNode[]>();
  for (const n of all) if (shown.has(n.id) && (!alone || n.project === alone)) projects.set(n.project, [...(projects.get(n.project) || []), n]);
  const toggle = (name: string) => {
    const mapShut = { ...ui.get().mapShut };
    if (mapShut[name]) delete mapShut[name]; else mapShut[name] = 1;
    saved.set("mapShut", mapShut);
    ui.set({ mapShut });
  };
  return (
    <>
      {limits.length ? <div className="limits" role="button" tabIndex={0} aria-label="Usage" onClick={() => go("usage")} onKeyDown={pressKey(() => go("usage"))}>{limits.map((u) => {
        const worst = [...u.windows].sort((a, b) => b.used - a.used)[0]!;
        const soon = limitSoon(state, u.provider);
        const used = Math.round(worst.used * 100);
        return <div key={u.provider} className="limit"><Who id={u.provider} /><div className="grow"><div className={"bar " + level(worst.used)}><i style={{ width: Math.min(100, used) + "%" }} /></div></div><span className={soon ? "warn" : ""}>{soon ? span(soon) + " left" : used + "%"}</span></div>;
      })}</div> : null}
      <div className="chips seg" role="group" aria-label="What the map shows">
        {chip("All", !only, () => ui.set({ mapOnly: "" }))}
        {chip(needing.length ? "Needs you (" + needing.length + ")" : "Needs you", only === "needs", () => ui.set({ mapOnly: "needs" }))}
        {chip(busy ? "Working (" + busy + ")" : "Working", only === "busy", () => ui.set({ mapOnly: "busy" }))}
        {providers.length > 1 ? providers.map((id) => chip(cap(id), only === id, () => ui.set({ mapOnly: id }))) : null}
      </div>
      <div className="chips seg back-to" role="group" aria-label="How far back the map looks">
        {RANGES.map(([id, label]) => chip(label, s.mapRange === id, () => { ui.set({ mapRange: id }); saved.set("mapRange", id); loadMapDigest(true); }))}
      </div>
      {alone ? <div className="btns" style={{ margin: "0 0 12px" }}><button className="b" onClick={() => see.set({ mapProject: "" })}>{"Only " + alone + ". Show every project"}</button></div> : null}
      {/* What waits for you comes first, whatever project it is in. */}
      {needing.length && only !== "needs" ? <><h2>{needing.length === 1 ? "1 needs you" : needing.length + " need you"}</h2>{needing.map((n) => <MapCard key={n.id} n={n} state={state} pinned />)}</> : null}
      {!projects.size
        ? <div className="empty"><div className="t">{all.length ? "Nothing matches" : "No agents are working"}</div><div className="m" style={{ marginTop: "8px" }}>{all.length ? "No agent on the map fits what is chosen above." : "Agents appear here while they work, each under the project it is working on, with the agents it started below it."}</div></div>
        : [...projects].sort((a, b) => busyOf(b[1]) - busyOf(a[1]) || a[0].localeCompare(b[0])).map(([name, list]) => {
          const shut = Boolean(s.mapShut[name]);
          return [<ProjectHead key={"p:" + name} name={name} list={list} s={s} shut={shut} toggle={() => toggle(name)} />, shut ? null : <Branch key={"b:" + name} list={list} parent={null} state={state} />, shut ? null : <CoordBlock key={"c:" + name} name={name} state={state} />];
        })}
      {(state.coord ?? []).some((p) => p.peers.length) ? <div className="btns" style={{ marginTop: "24px" }}><button className="b" onClick={() => setOpen({ kind: "coord", id: "all" })}>Who works on what</button></div> : null}
    </>
  );
}
