// The map's model: every agent that is working, as nodes that know their parent and their project.
// A project sits on top; the agents working on it directly hang below it, and the agents those
// agents started hang below them, one step further in, like the roots of a tree.
// It holds Switchyard's own tasks and agents found running outside it (see src/live.ts) alike.
// No React and no DOM here: what goes in is the daemon's state and the user's choices, what comes
// out is plain data, so it can be tested by itself.
import type { IconName } from "../../components/icons";
import { activityLabel, baseName, formatClock, isActive } from "../../lib/format";
import type { Collision, CoordOverview, LiveAgent, Plan, PlanStep, TaskRow, UsageSnapshot, Wait } from "../../lib/types";

/** A finished task or sub-agent stays on the map this long when the map shows "Now". */
export const MAP_DONE_MS = 10 * 60_000;
/** Past this long without a sign of life, a working agent is shown as quiet. */
export const MAP_QUIET_MS = 2 * 60_000;
/** A limit that runs out within this long is mentioned on the cards of the agent it belongs to. */
export const MAP_LIMIT_SOON_MS = 45 * 60_000;
/** An agent's card: wide and tall enough for a title of two lines above its line of state, and the More button beside them. */
export const CARD_W = 272;
export const CARD_H = 68;
export const HUB_W = 248;
export const HUB_H = 76;
/** A command or check an agent waits on is drawn as a smaller card under it. */
export const WAIT_W = 232;
export const WAIT_H = 32;
/** At most this many of an agent's waits are drawn; the panel lists them all. */
export const MAP_WAITS_SHOWN = 4;
/** A command running longer than this is marked, as it may be stuck. */
export const MAP_WAIT_LONG_MS = 15 * 60_000;
export const cardW = (node: MapNode): number => (node.wait ? WAIT_W : CARD_W);
export const cardH = (node: MapNode): number => (node.wait ? WAIT_H : CARD_H);

/** What each kind of wait is drawn with. */
export const WAIT_KIND = {
  test: { icon: "flask", label: "Tests" }, build: { icon: "box", label: "Build" }, lint: { icon: "listCheck", label: "Lint" },
  typecheck: { icon: "braces", label: "Type check" }, install: { icon: "download", label: "Install" }, command: { icon: "terminal", label: "Command" },
  web: { icon: "globe", label: "Web" }, tool: { icon: "sliders", label: "Tool" }, wait: { icon: "clock", label: "Waiting" }, check: { icon: "checkCircle", label: "Project check" },
} satisfies Record<string, { icon: IconName; label: string }>;
/** The look of a kind of wait; one this version does not know is drawn as a command. */
export const waitKind = (kind: string): { icon: IconName; label: string } => (WAIT_KIND as Record<string, { icon: IconName; label: string }>)[kind] ?? WAIT_KIND.command;

export interface MapStateMeta { label: string; tone: "" | "idle" | "warn" | "ok" | "bad" }
export const MAP_STATE = {
  working: { label: "Working", tone: "" },
  asking: { label: "Needs your approval", tone: "warn" },
  queued: { label: "Queued", tone: "idle" },
  waiting: { label: "Waiting for its turn", tone: "idle" },
  stalled: { label: "No activity for a while", tone: "warn" },
  limited: { label: "Stopped by its usage limit", tone: "warn" },
  ready: { label: "Ready to apply", tone: "warn" },
  blocked: { label: "Needs attention", tone: "warn" },
  planned: { label: "Planned", tone: "idle" },
  scheduled: { label: "Scheduled", tone: "idle" },
  paused: { label: "Paused", tone: "warn" },
  done: { label: "Finished", tone: "ok" },
  failed: { label: "Failed", tone: "bad" },
  stopped: { label: "Stopped", tone: "idle" },
  ended: { label: "Ended", tone: "idle" },
} satisfies Record<string, MapStateMeta>;
/** The words and tone of a state; undefined for one this version does not know. */
export const mapState = (state: string): MapStateMeta | undefined => (MAP_STATE as Record<string, MapStateMeta>)[state];

const TASK_STATE: Record<string, string> = { running: "working", needs_approval: "asking", paused: "paused", queued: "queued", scheduled: "queued", done: "done", failed: "failed", cancelled: "stopped", interrupted: "stopped" };
const PLAN_STATE_ON_MAP: Record<string, string> = { running: "working", blocked: "blocked", ready: "ready" };
export const SOURCE: Record<string, string> = { editor: "Zed", terminal: "Terminal", desktop: "Desktop app", switchyard: "Switchyard" };
export const BUSY = new Set(["working", "asking", "queued"]);
/** States that wait for the user. */
export const NEEDS = new Set(["asking", "limited", "stalled", "ready", "blocked", "paused"]);
export type MapRange = "now" | "hour" | "today";
export const MAP_RANGES: [MapRange, string][] = [["now", "Now"], ["hour", "Last hour"], ["today", "Today"]];

export const pathKey = (path: string | null | undefined): string => String(path ?? "").replace(/[\\/]+$/, "").toLowerCase();
export const shortFile = (path: string): string => String(path).split(/[\\/]/).filter(Boolean).slice(-2).join("/");
export const shortSpan = (ms: number): string => { const m = Math.max(0, Math.round(ms / 60_000)); return m < 1 ? "now" : m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`; };

// ---------------- what the map is made of ----------------

/** A project's day as GET /digest tells it: the part of it the map reads. */
export interface MapDigestProject {
  name: string;
  path: string;
  sessions: { provider: string; title: string; prompts: number; tokens: number; lastAt: number }[];
  tasks: unknown[];
  commits: unknown[];
  tokens: number;
}
export interface MapDigest { projects?: MapDigestProject[] }

/** A schedule as GET /schedules lists it: the part of it the map reads. */
export interface MapSchedule { id: string; name: string; enabled: boolean; prompt: string; cwd: string; agent: string; nextRunAt: number }

/** One card of the map: a task, an agent started elsewhere, a plan, a step or a schedule yet to start, a conversation that is over, or something an agent waits on. */
export interface MapNode {
  id: string;
  title: string;
  /** The agent it runs on; null for a plan, a wait, and a step or schedule routed by kind. */
  provider: string | null;
  /** A key of MAP_STATE. */
  state: string;
  /** The folder of the project it is drawn under. */
  project: string;
  projectName?: string;
  /** What it is doing, in a few words. */
  detail: string | null;
  /** The id of the card it hangs under; none when it hangs from its project. */
  parent?: string | null;
  tag?: string | null;
  source: string;
  startedAt?: number;
  lastAt: number;
  tokens?: number;
  files: string[];

  task?: TaskRow;
  agent?: LiveAgent;
  plan?: Plan;
  step?: PlanStep;
  schedule?: MapSchedule;
  wait?: Wait;
  /** The card a wait belongs to. */
  owner?: MapNode;

  manager?: string;
  /** Its work waits to be applied. */
  pendingWork?: boolean;
  /** It works in its own copy of the project. */
  isolated?: boolean;
  /** Over for a while: drawn faded. */
  past?: boolean;
  /** Not started yet: a step that waits, a schedule that is due. */
  ghost?: boolean;
  /** A conversation from the day's summary that is over. */
  ended?: boolean;
  /** The user asked to be told when it stops. */
  watched?: boolean;
  /** A task an agent started elsewhere handed out through the tools. */
  delegated?: boolean;
  /** The files it claimed (src/coord.ts). */
  claims?: CoordOverview["claims"];
  /** With whom it edits the same file, in words. */
  clash?: string;
  /** It waits for the user. */
  needs?: boolean;
}

export interface MapProject {
  key: string;
  path: string;
  name: string;
  nodes: MapNode[];
  /** What the day's summary says about it. */
  today: MapDigestProject | null;
}

/** A project as the map draws it after the search and the filters: `nodes` is what is shown, `all` everything it has. */
export interface ShownProject extends MapProject { all: MapNode[]; shown: number }

export interface MapModel {
  projects: MapProject[];
  nodes: Map<string, MapNode>;
  /** A step that waits for another: from the one it waits for, to it. */
  waits: { from: string; to: string }[];
  /** Agents that edited the same file a moment ago. */
  clashes: { file: string; ids: string[]; claimed?: boolean }[];
}

/** The part of the daemon's state the map is drawn from. */
export interface MapSources { tasks: TaskRow[]; live: LiveAgent[]; plans: Plan[]; collisions: Collision[]; coord: CoordOverview | null; watches: string[] }
/** The user's choices, and what is fetched now and then, that decide what is on the map. */
export interface MapChoices { range: MapRange; digest: MapDigest | null; schedules: MapSchedule[]; order: string[] }
/** The search box and the filters. */
export interface MapFilters { query: string; agent: string; only: string; focus: string; collapsed: ReadonlySet<string> }

/** How long until an agent's limit runs out at the current pace, when that is soon. */
export function limitSoon(usage: UsageSnapshot[], provider: string, now = Date.now()): number | null {
  const snapshot = (usage ?? []).find((u) => u.provider === provider && u.status === "ok");
  const ends = (snapshot?.windows ?? []).map((w) => w.exhaustsAt).filter((at): at is number => Boolean(at && at > now && at - now < MAP_LIMIT_SOON_MS));
  return ends.length ? Math.min(...ends) - now : null;
}

/** Everything the map shows, as nodes that know their parent and their project. */
export function mapModel(state: MapSources, view: MapChoices, now = Date.now()): MapModel {
  const since = view.range === "today" ? new Date(now).setHours(0, 0, 0, 0) : now - (view.range === "hour" ? 3_600_000 : MAP_DONE_MS);
  const nodes = new Map<string, MapNode>();
  const alias = new Map<string, string>(); // a live session Switchyard started is drawn as its task
  const watched = new Set(state.watches ?? []);

  for (const task of state.tasks) {
    const ended = !isActive(task);
    const endedAt = task.endedAt ?? task.createdAt;
    // Work that waits to be applied, or that a limit stopped, stays until it is dealt with.
    const pendingWork = ended && !task.planId && task.worktree?.state === "active" && !task.worktree.pending;
    const limited = ended && Boolean(task.limitHit) && Boolean(task.sessionId);
    if (ended && endedAt < since && !pendingWork && !(limited && now - endedAt < 86_400_000)) continue;
    const reviewed = task.reviewOf ? state.tasks.find((t) => t.id === task.reviewOf) : null;
    nodes.set(`task:${task.id}`, {
      id: `task:${task.id}`, task, provider: task.agent, title: task.title, projectName: task.projectName,
      state: limited ? "limited" : pendingWork ? "ready" : TASK_STATE[task.status] ?? "stopped",
      detail: isActive(task) ? activityLabel(task) : pendingWork ? "Its work waits to be applied" : null,
      parent: task.parentId ? `task:${task.parentId}` : null,
      manager: task.manager, pendingWork,
      project: task.projectRoot ?? task.worktree?.repo ?? reviewed?.projectRoot ?? reviewed?.worktree?.repo ?? task.cwd,
      tag: task.reviewOf ? "review" : task.planId ? "plan step" : task.kind ?? null,
      source: "switchyard", startedAt: task.startedAt ?? task.createdAt, lastAt: ended ? endedAt : task.lastAt ?? now, tokens: task.usage?.totalTokens,
      files: task.filesChanged ?? [], isolated: Boolean(task.worktree),
      past: ended && now - endedAt > MAP_DONE_MS && !pendingWork && !limited,
    });
  }
  for (const agent of state.live ?? []) {
    if (agent.taskId) alias.set(agent.id, `task:${agent.taskId}`);
  }
  for (const agent of state.live ?? []) {
    if (agent.taskId) continue;
    nodes.set(agent.id, {
      id: agent.id, agent, provider: agent.provider, title: agent.title, state: agent.state, projectName: agent.projectName,
      detail: agent.activity ?? null,
      parent: agent.parentId ? alias.get(agent.parentId) ?? agent.parentId : null,
      tokens: agent.tokens,
      project: agent.project || agent.cwd, tag: agent.kind === "subagent" && agent.role && agent.role !== "general-purpose" ? agent.role : null,
      source: agent.source, startedAt: agent.kind === "subagent" ? agent.startedAt : undefined, lastAt: agent.lastAt, files: agent.files ?? [], watched: watched.has(agent.id),
    });
  }

  // A sub-agent of a session Switchyard started belongs to that task's project, not to the copy it runs in.
  for (const node of nodes.values()) {
    if (node.parent && !nodes.has(node.parent)) node.parent = null;
    const above = node.parent ? nodes.get(node.parent) : undefined;
    if (above && node.agent) {
      node.project = above.project;
      node.projectName = above.projectName;
    }
  }
  // A task an agent delegated through the tools hangs under the session that delegated it. The
  // service reads which one it was from that session's own log; nothing is guessed here. When that
  // session is gone the task stands on its own under the project.
  for (const node of nodes.values()) {
    const from = node.task?.managerSession;
    if (!from || node.parent) continue;
    const session = from.split("/")[0] ?? "";
    const parent = [alias.get(from) ?? from, alias.get(session) ?? session].find((id) => id !== node.id && nodes.has(id));
    if (!parent) continue;
    node.parent = parent;
    node.delegated = Boolean(nodes.get(parent)?.agent);
  }

  // A plan is drawn as a card of its own with its steps behind it, the ones not started yet included.
  const waits: MapModel["waits"] = [];
  for (const plan of state.plans ?? []) {
    const planState = PLAN_STATE_ON_MAP[plan.state];
    if (!planState) continue;
    const merged = plan.steps.filter((step) => step.state === "done").length;
    const planId = `plan:${plan.id}`;
    nodes.set(planId, {
      id: planId, plan, provider: null, title: plan.goal, state: planState, project: plan.projectRoot,
      detail: plan.state === "running" ? `${merged} of ${plan.steps.length} steps merged` : plan.note ?? null,
      tag: "plan", source: "switchyard", startedAt: plan.createdAt, lastAt: now, files: [],
    });
    const idOf = new Map<string, string>();
    plan.steps.forEach((step, index) => {
      const taskNode = step.taskId ? nodes.get(`task:${step.taskId}`) : null;
      if (taskNode) {
        if (!taskNode.parent) taskNode.parent = planId;
        taskNode.tag = `step ${index + 1}`;
        idOf.set(step.id, taskNode.id);
      } else if (step.state === "waiting") {
        const id = `step:${plan.id}:${step.id}`;
        const after = step.dependsOn.map((dep) => plan.steps.findIndex((other) => other.id === dep) + 1).filter(Boolean);
        nodes.set(id, {
          id, step, plan, ghost: true, provider: step.agent === "auto" ? null : step.agent, title: step.title, state: "planned", parent: planId, project: plan.projectRoot,
          detail: after.length ? `Waits for step ${after.join(" and ")}` : "Starts next", tag: `step ${index + 1}`, source: "switchyard", lastAt: now, files: [],
        });
        idOf.set(step.id, id);
      }
    });
    for (const step of plan.steps) {
      for (const dep of step.dependsOn) {
        const [from, to] = [idOf.get(dep), idOf.get(step.id)];
        if (to !== undefined && from !== undefined) waits.push({ from, to });
      }
    }
  }

  // Two agents that edited the same file a moment ago: each is marked, and says with whom.
  const clashes: MapModel["clashes"] = [];
  for (const collision of state.collisions ?? []) {
    const ids = [...new Set(collision.agents.map((id) => alias.get(id) ?? id))].filter((id) => nodes.has(id));
    for (const id of ids) {
      const others = collision.titles.filter((_, index) => { const agent = collision.agents[index]; return (agent === undefined ? agent : alias.get(agent) ?? agent) !== id; });
      const node = nodes.get(id);
      if (node) node.clash = `Editing ${shortFile(collision.file)} at the same time as ${others.join(", ")}`;
    }
    if (ids.length > 1) clashes.push({ file: shortFile(collision.file), ids });
  }
  // ---- coordination (src/coord.ts) ----
  // The files each agent claimed go with its card; two unrelated agents reaching for the same file are
  // drawn like a collision, and each card says with whom.
  for (const claim of state.coord?.claims ?? []) {
    const node = nodes.get(alias.get(claim.agent) ?? claim.agent);
    if (node) (node.claims ??= []).push(claim);
  }
  for (const conflict of state.coord?.conflicts ?? []) {
    const ids = conflict.agents.map((id) => alias.get(id) ?? id);
    const file = shortFile(conflict.file);
    ids.forEach((id, index) => {
      const node = nodes.get(id);
      if (!node || node.clash) return;
      const other = conflict.titles[index === 0 ? 1 : 0];
      node.clash = conflict.kind === "claimed" ? `Claimed ${file}, as did ${other}` : index === 0 ? `Claimed ${file}, which ${other} just edited` : `Edited ${file}, which ${other} claimed`;
    });
    if (ids.every((id) => nodes.has(id)) && !clashes.some((clash) => clash.file === file && ids.every((id) => clash.ids.includes(id)))) clashes.push({ file, ids, claimed: true });
  }
  // ---- end coordination ----
  // A session whose own turn is over but whose agents are still at it is waiting for them.
  for (const node of nodes.values()) {
    if (node.state !== "waiting") continue;
    const busy = [...nodes.values()].filter((other) => other.parent === node.id && BUSY.has(other.state)).length;
    if (busy) node.detail = `Waiting for ${busy} ${busy === 1 ? "agent" : "agents"}`;
  }

  // ---- what each agent is waiting on ----
  // The commands, checks and tool calls an agent started that have not come back yet hang under it
  // as small cards of their own, each with how long it has been running.
  for (const node of [...nodes.values()]) {
    const list = node.task ? (isActive(node.task) ? node.task.waits : null) : node.agent && node.state !== "done" ? node.agent.waits : null;
    for (const wait of (list ?? []).slice(0, MAP_WAITS_SHOWN)) {
      const id = `wait:${node.id}:${wait.id}`;
      nodes.set(id, {
        id, wait, owner: node, provider: null, title: wait.label, state: "working", parent: node.id, project: node.project, projectName: node.projectName,
        detail: wait.background ? "In the background" : null, source: node.source, startedAt: wait.since, lastAt: now, files: [],
      });
    }
  }

  const projects = new Map<string, MapProject>();
  const projectOfPath = (path: string, name?: string): MapProject => {
    const key = pathKey(path) || "(unknown)";
    let project = projects.get(key);
    if (!project) projects.set(key, (project = { key, path, name: name ?? baseName(path || "Unknown folder"), nodes: [], today: null }));
    return project;
  };
  for (const node of nodes.values()) projectOfPath(node.project, node.projectName).nodes.push(node);

  // What the day already saw: conversations that are over. They come from the day's summary, which knows the projects.
  for (const day of view.range === "now" ? [] : view.digest?.projects ?? []) {
    for (const session of day.sessions) {
      // One that is recent enough to be live is on the map already.
      if (session.lastAt < since || now - session.lastAt < 20 * 60_000) continue;
      const id = `past:${pathKey(day.path)}:${session.provider}:${session.lastAt}`;
      const node: MapNode = { id, past: true, ended: true, provider: session.provider, title: session.title, state: "ended", project: day.path, detail: `${session.prompts} ${session.prompts === 1 ? "prompt" : "prompts"}`, tokens: session.tokens, source: "editor", lastAt: session.lastAt, files: [] };
      nodes.set(id, node);
      projectOfPath(day.path, day.name).nodes.push(node);
    }
  }
  // What is about to start by itself.
  for (const schedule of view.schedules) {
    if (!schedule.enabled || schedule.nextRunAt - now > 86_400_000) continue;
    const cwd = pathKey(schedule.cwd);
    const home = [...projects.values()].find((project) => cwd === project.key || cwd.startsWith(`${project.key}\\`) || cwd.startsWith(`${project.key}/`)) ?? projectOfPath(schedule.cwd);
    const id = `sched:${schedule.id}`;
    const node: MapNode = { id, schedule, ghost: true, provider: schedule.agent === "auto" ? null : schedule.agent, title: schedule.name, state: "scheduled", project: home.path, detail: `Runs ${formatClock(schedule.nextRunAt)}`, tag: "schedule", source: "switchyard", lastAt: now, files: [] };
    nodes.set(id, node);
    home.nodes.push(node);
  }

  for (const node of nodes.values()) node.needs = NEEDS.has(node.state) || Boolean(node.clash);
  for (const project of projects.values()) project.today = (view.digest?.projects ?? []).find((day) => pathKey(day.path) === project.key) ?? null;
  const rank = (project: MapProject) => { const at = view.order.indexOf(project.key); return at < 0 ? 1e6 : at; };
  const list = [...projects.values()].sort((a, b) => rank(a) - rank(b) || b.nodes.length - a.nodes.length || a.name.localeCompare(b.name));
  return { projects: list, nodes, waits, clashes };
}

/** Narrows the map to what the search box and the filters ask for. Whoever started a match stays, so it is not left hanging. */
export function filterMap(model: MapModel, view: MapFilters): ShownProject[] {
  const words = view.query.toLowerCase().split(/\s+/).filter(Boolean);
  const wanted = (node: MapNode, project: MapProject) => {
    if (view.agent && node.provider !== view.agent) return false;
    if (view.only === "needs" && !node.needs) return false;
    if (view.only === "working" && !BUSY.has(node.state)) return false;
    const text = `${node.title} ${project.name} ${node.detail ?? ""} ${node.tag ?? ""} ${(node.files ?? []).join(" ")}`.toLowerCase();
    return words.every((word) => text.includes(word));
  };
  const filtering = Boolean(words.length || view.agent || view.only);
  const out: ShownProject[] = [];
  for (const project of model.projects) {
    if (view.focus && project.key !== view.focus) continue;
    let nodes = project.nodes;
    if (filtering) {
      const keep = new Set<string>();
      for (const node of nodes) {
        if (!wanted(node, project)) continue;
        for (let at: MapNode | null | undefined = node; at && !keep.has(at.id); at = at.parent ? model.nodes.get(at.parent) : null) keep.add(at.id);
      }
      nodes = nodes.filter((node) => keep.has(node.id));
      if (!nodes.length) continue;
    }
    out.push({ ...project, all: project.nodes, nodes: view.collapsed.has(project.key) ? [] : nodes, shown: nodes.length });
  }
  return out;
}
