// The Tasks page: the tree of tasks (who manages whom) with its filters and search, and beside it
// the inspector of the selected task.
import { useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { AgentLabel, AgentMark, ElapsedLabel, Skeleton, StatusIcon, Tabs } from "../../components/basics";
import { Icon } from "../../components/icons";
import { dialogOpen, menuOpen } from "../../components/overlay";
import { agentName, formatAgo, isActive, statusMeta, taskElapsed, taskModel } from "../../lib/format";
import { saved } from "../../lib/storage";
import { useNow } from "../../lib/store";
import type { TaskRow } from "../../lib/types";
import { setView } from "../navigate";
import { app, closeInspector, outsideAgents, projectOf, select, useApp, type AppState, type TaskFilter } from "../state";
import { Inspector } from "./Inspector";
import { openNewTask } from "./NewTask";
import { openPlan, PlanBlocks, visiblePlans } from "./plans";

const RECENT_ROOTS = 15;
const FILTERS: [TaskFilter, string][] = [["active", "Active"], ["recent", "Recent"], ["all", "All"]];

const setFilter = (filter: TaskFilter) => app.set({ filter });

/** Tasks to show: the filters pick tasks, and every picked task brings its ancestors with it. */
function visibleTasks(state: Pick<AppState, "tasks" | "query" | "project" | "filter">): TaskRow[] {
  const { tasks } = state;
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const isRoot = (t: TaskRow) => !t.parentId || !byId.has(t.parentId);
  const query = state.query.trim().toLowerCase();
  const inProject = (t: TaskRow) => !state.project || projectOf(t, tasks) === state.project;
  let picked: TaskRow[];
  if (query) picked = tasks.filter((t) => inProject(t) && `${t.title}\n${t.prompt}\n${t.agent}\n${t.manager}\n${t.kind ?? ""}\n${projectOf(t, tasks)}`.toLowerCase().includes(query));
  else if (state.filter === "active") picked = tasks.filter((t) => inProject(t) && isActive(t));
  else if (state.filter === "all") picked = tasks.filter(inProject);
  else {
    const roots = tasks.filter((t) => isRoot(t) && inProject(t)).sort((a, b) => b.createdAt - a.createdAt);
    const keep = new Set(roots.slice(0, RECENT_ROOTS).map((t) => t.id));
    picked = tasks.filter((t) => {
      let root = t;
      while (root.parentId && byId.has(root.parentId)) root = byId.get(root.parentId)!;
      return keep.has(root.id) || (isActive(t) && inProject(t));
    });
  }
  const shown = new Set<string>();
  for (const start of picked) {
    let task: TaskRow | undefined = start;
    while (task && !shown.has(task.id)) {
      shown.add(task.id);
      task = task.parentId ? byId.get(task.parentId) : undefined;
    }
  }
  return tasks.filter((t) => shown.has(t.id));
}

type Row = { group: string; count: number } | { task: TaskRow; guides: string[] };

function buildRows(tasks: TaskRow[]): Row[] {
  const ids = new Set(tasks.map((t) => t.id));
  const children = new Map<string, TaskRow[]>();
  const groups = new Map<string, TaskRow[]>();
  for (const task of tasks) {
    const nested = task.parentId && ids.has(task.parentId);
    const bucket = nested ? children : groups;
    const key = nested ? task.parentId! : task.manager;
    if (!bucket.has(key)) bucket.set(key, []);
    bucket.get(key)!.push(task);
  }
  const rows: Row[] = [];
  const walk = (task: TaskRow, ancestors: boolean[], last: boolean) => {
    rows.push({ task, guides: [...ancestors.map((more) => (more ? "line" : "blank")), last ? "elbow" : "tee"] });
    const kids = (children.get(task.id) ?? []).sort((a, b) => a.createdAt - b.createdAt);
    kids.forEach((kid, i) => walk(kid, [...ancestors, !last], i === kids.length - 1));
  };
  const newest = (list: TaskRow[]) => Math.max(...list.map((t) => t.createdAt));
  for (const [manager, roots] of [...groups].sort((a, b) => newest(b[1]) - newest(a[1]))) {
    rows.push({ group: manager, count: roots.length });
    roots.sort((a, b) => b.createdAt - a.createdAt).forEach((root, i) => walk(root, [], i === roots.length - 1));
  }
  return rows;
}

/** One task of the tree. */
function TaskLine({ task, guides, selected, tasks }: { task: TaskRow; guides: string[]; selected: boolean; tasks: TaskRow[] }) {
  const active = isActive(task);
  const quiet = task.status === "cancelled" || task.status === "interrupted";
  const model = taskModel(task) ?? "";
  return (
    <div className={`task-row ${selected ? "selected" : ""} ${quiet ? "dim" : ""} ${active ? "live" : ""}`} role="button" tabIndex={0}
      aria-label={`${task.title}. ${statusMeta(task.status).label}. ${agentName(task.agent)}.`} aria-pressed={selected} data-id={task.id}
      onClick={() => select(task.id)}
      onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); select(task.id); } }}>
      <div className="name">
        <span className="guides">{guides.map((kind, index) => <span key={index} className={`guide ${kind}`} />)}</span>
        <StatusIcon status={task.status} />
        <span className="title truncate" title={task.title}>{task.title}</span>
        {task.kind ? <span className="kind">{task.kind}</span> : null}
        {task.worktree?.state === "active" ? <span className="flag" title={active ? "Working in an isolated copy" : "Isolated copy, waiting to be applied or discarded"}><Icon name="branch" size={14} /></span> : null}
        {task.pipeline ? <span className="flag" title={`Review loop with ${agentName(task.pipeline.reviewer)}: ${task.pipeline.state}`}><Icon name="loop" size={14} /></span> : null}
        {task.compareId ? <span className="flag" title="Part of a comparison between agents"><Icon name="columns" size={14} /></span> : null}
        {task.check?.status === "failed" ? <span className="kind bad" title={`The project's check failed: ${task.check.command ?? ""}`}>check failed</span> : null}
        {task.status === "needs_approval" ? <span className="attention">Approval needed</span> : null}
      </div>
      <AgentLabel id={task.agent} />
      <span className="model mono truncate" title={model}>{model}</span>
      <span className="project truncate" title={task.worktree?.repo ?? task.cwd}>{projectOf(task, tasks)}</span>
      <span className="when num" title={active ? undefined : `Took ${taskElapsed(task)}`}>{active ? <ElapsedLabel task={task} /> : formatAgo(task.endedAt ?? task.createdAt)}</span>
    </div>
  );
}

function Tree() {
  const loaded = useApp((s) => s.loaded);
  const tasks = useApp((s) => s.tasks);
  const filter = useApp((s) => s.filter);
  const query = useApp((s) => s.query);
  const project = useApp((s) => s.project);
  const selectedId = useApp((s) => s.selectedId);
  // The plans' own state is read by PlanBlocks; it is read here too so the list follows it.
  useApp((s) => s.plans);
  // Relative times ("5m ago") go stale without a periodic redraw.
  useNow(60_000);

  let content: ReactNode;
  let empty = false;
  if (!loaded) content = <Skeleton widths={[62, 48, 55, 40, 58]} label="Loading tasks" />;
  else {
    const shown = visibleTasks({ tasks, query, project, filter });
    // Tasks that belong to a plan are listed under their plan, not under who started them.
    const plans = visiblePlans(shown);
    if (!shown.length && !plans.length) {
      empty = true;
      const none = !tasks.length;
      const filtered = Boolean(query || project);
      content = (
        <div className="empty">
          {none ? <div className="art" style={{ "--art": "url('img/empty-tasks.svg')" } as CSSProperties} /> : null}
          <h2>{none ? "Nothing has been delegated yet" : filtered ? "No tasks match" : "Nothing is running"}</h2>
          <p>{none
            ? "Start a task here, or ask an agent in Zed to hand work to another agent. Every hand-off appears in this list as it happens."
            : filtered ? "Try a different search or project." : "Finished tasks are under Recent."}</p>
          <div className="row">
            {!filtered ? <button className="primary" onClick={() => openNewTask()}><Icon name="plus" />New task</button> : null}
            {filtered ? <button onClick={() => app.set({ query: "", project: "" })}>Clear filters</button> : null}
            {!none && !filtered ? <button onClick={() => setFilter("recent")}>Show recent</button> : null}
          </div>
        </div>
      );
    } else {
      const line = (row: { task: TaskRow; guides: string[] }) => <TaskLine key={row.task.id} task={row.task} guides={row.guides} selected={row.task.id === selectedId} tasks={tasks} />;
      content = (
        <>
          <PlanBlocks renderRow={line} />
          {buildRows(shown.filter((t) => !t.planId)).map((row) => "group" in row ? (
            <div key={`group:${row.group}`} className="group-head" role="heading" aria-level={2}>
              <AgentMark id={row.group} />
              <span><b>{agentName(row.group)}</b>{row.group === "you" ? " started" : " delegated"}</span>
              <span className="count">{`${row.count} ${row.count === 1 ? "task" : "tasks"}`}</span>
            </div>
          ) : line(row))}
        </>
      );
    }
  }
  return <div className="tree" id="tree" aria-label="Tasks" style={empty ? { display: "flex" } : undefined}>{content}</div>;
}

/** Up and Down move the selection through the rows as they are on screen, plan steps included. */
function moveSelection(delta: number): void {
  const rowOrder = [...document.querySelectorAll<HTMLElement>("#tree .task-row[data-id]")].map((el) => el.dataset.id!);
  if (!rowOrder.length) return;
  const index = rowOrder.indexOf(app.get().selectedId ?? "");
  const next = rowOrder[Math.max(0, Math.min(rowOrder.length - 1, index < 0 ? 0 : index + delta))]!;
  select(next);
  const row = document.querySelector<HTMLElement>(`.task-row[data-id="${CSS.escape(next)}"]`);
  row?.scrollIntoView({ block: "nearest" });
  row?.focus();
}

function Filter() {
  const filter = useApp((s) => s.filter);
  const active = useApp((s) => s.tasks.filter(isActive).length);
  return <Tabs variant="filter" id="filter" label="Which tasks" items={FILTERS.map(([id, label]) => ({ id, label, count: id === "active" ? active : null }))} value={filter} onChange={setFilter} />;
}

function ProjectFilter() {
  const tasks = useApp((s) => s.tasks);
  const project = useApp((s) => s.project);
  const loaded = useApp((s) => s.loaded);
  const projects = [...new Set(tasks.map((task) => projectOf(task, tasks)))].sort((a, b) => a.localeCompare(b));
  // A project whose last task has gone is no longer something to narrow to.
  const gone = loaded && project !== "" && !projects.includes(project);
  useEffect(() => { if (gone) app.set({ project: "" }); }, [gone]);
  return (
    <select id="project" className="project-filter" aria-label="Project" hidden={projects.length < 2} value={gone ? "" : project} onChange={(event) => app.set({ project: event.target.value })}>
      <option value="">All projects</option>
      {projects.map((name) => <option key={name} value={name}>{name}</option>)}
    </select>
  );
}

/** Agents working outside Switchyard are not in the task list; say that they exist and where to see them. */
function OutsideChip() {
  const outsideBusy = useApp((s) => outsideAgents(s.live).filter((agent) => agent.state === "working").length);
  return (
    <button id="outside-chip" className="outside-chip" hidden={!outsideBusy} title="Agents working that were not started in Switchyard. Open the map to see them." onClick={() => setView("map")}>
      <span className="spinner" />{`${outsideBusy} working outside Switchyard`}
    </button>
  );
}

/** The inspector's width is the user's to set, and it is remembered. */
function Splitter() {
  const shown = useApp((s) => s.selectedId !== null);
  const apply = (width: number) => document.documentElement.style.setProperty("--insp-w", `${width}px`);
  useEffect(() => { apply(saved.get("inspectorWidth", 448)); }, []);
  return (
    <div className="splitter" id="splitter" role="separator" aria-orientation="vertical" title="Drag to resize. Double-click to reset." hidden={!shown}
      onPointerDown={(event) => {
        const splitter = event.currentTarget;
        splitter.setPointerCapture(event.pointerId);
        splitter.classList.add("dragging");
        const move = (e: PointerEvent) => apply(Math.max(360, Math.min(window.innerWidth * 0.7, window.innerWidth - e.clientX)));
        const up = () => {
          splitter.classList.remove("dragging");
          splitter.removeEventListener("pointermove", move);
          saved.set("inspectorWidth", parseInt(getComputedStyle(document.documentElement).getPropertyValue("--insp-w")) || 448);
        };
        splitter.addEventListener("pointermove", move);
        splitter.addEventListener("pointerup", up, { once: true });
      }}
      onDoubleClick={() => { apply(448); saved.set("inspectorWidth", 448); }} />
  );
}

export function TasksPage() {
  const query = useApp((s) => s.query);
  // The Model column is there only while some task names its model; otherwise the titles get its room.
  const showModel = useApp((s) => s.tasks.some((task) => Boolean(taskModel(task))));
  const search = useRef<HTMLInputElement>(null);

  // The page's keys: "/" goes to the search, Escape leaves a field or closes the inspector, Up and
  // Down move the selection. Not while a dialog or a menu is open, nor while another page is shown.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName ?? "");
      if (dialogOpen() || menuOpen() || app.get().view !== "tasks") return;
      if (event.key === "/" && !typing) {
        event.preventDefault();
        search.current?.focus();
      } else if (event.key === "Escape") {
        if (typing) (document.activeElement as HTMLElement).blur();
        else closeInspector();
      } else if (!typing && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault();
        moveSelection(event.key === "ArrowDown" ? 1 : -1);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  return (
    <>
      <header className="page-head">
        <h1>Tasks</h1>
        <span className="grow" />
        <OutsideChip />
        <button id="plan-task" title="Break a larger goal into steps for several agents" onClick={() => openPlan()}><Icon name="tasks" />Plan</button>
        <button className="primary" id="new-task" onClick={() => openNewTask()}><Icon name="plus" />New task</button>
      </header>
      <div className="page-sub">
        <Filter />
        <span className="grow" />
        <ProjectFilter />
        <div className="search" id="search-box"><Icon name="search" /><input id="search" ref={search} type="search" placeholder="Search tasks" aria-label="Search tasks" spellCheck={false} autoComplete="off" value={query} onChange={(event) => app.set({ query: event.target.value })} /></div>
      </div>
      <div className="split">
        <div className={`tree-wrap ${showModel ? "" : "no-model"}`}>
          <div className="tree-cols" aria-hidden="true"><span className="c-task">Task</span><span>Agent</span><span className="c-model">Model</span><span className="c-project">Project</span><span>Time</span></div>
          <Tree />
        </div>
        <Splitter />
        <Inspector />
      </div>
    </>
  );
}
