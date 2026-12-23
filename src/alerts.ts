// Things worth interrupting the user for, and the watcher that raises them for agents
// Switchyard did not start: a session that finished its turn, a sub-agent that finished,
// an agent that went quiet in the middle of a turn, and two agents editing the same file.
import type { LiveAgent } from "./live";

export interface Alert {
  id: number;
  at: number;
  /** What it is about; the app uses it to choose where a click leads. */
  kind: "outside" | "collision" | "forecast" | "digest" | "stuck" | "voice" | "update" | "agent" | "report";
  title: string;
  body: string;
}

/** The recent alerts. The desktop app shows each new one as a notification; the daemon pushes it to the phone. */
export class Alerts {
  private list: Alert[] = [];
  private next = Date.now();
  onAlert: (alert: Alert) => void = () => {};

  add(kind: Alert["kind"], title: string, body: string): Alert {
    const alert: Alert = { id: this.next++, at: Date.now(), kind, title, body };
    this.list = [...this.list, alert].slice(-30);
    try {
      this.onAlert(alert);
    } catch {
      // a failed push must not stop the watcher
    }
    return alert;
  }

  recent(): Alert[] {
    return this.list;
  }
}

/** Two or more agents that edited the same file recently. */
export interface Collision {
  file: string;
  /** Ids of the agents (live agent ids, or "task:<id>" for Switchyard's own tasks). */
  agents: string[];
  titles: string[];
}

/** Someone who is editing files right now. */
export interface Editor {
  id: string;
  title: string;
  files: string[];
}

const fileKey = (path: string) => path.replace(/\//g, "\\").toLowerCase();

/** Files that more than one of the given editors has touched. */
export function findCollisions(editors: Editor[]): Collision[] {
  const byFile = new Map<string, { file: string; editors: Editor[] }>();
  for (const editor of editors) {
    for (const file of new Set(editor.files.map(fileKey))) {
      const entry = byFile.get(file) ?? { file: editor.files.find((f) => fileKey(f) === file)!, editors: [] };
      entry.editors.push(editor);
      byFile.set(file, entry);
    }
  }
  return [...byFile.values()]
    .filter((entry) => entry.editors.length > 1)
    .map((entry) => ({ file: entry.file, agents: entry.editors.map((e) => e.id), titles: entry.editors.map((e) => e.title) }));
}

/** A turn shorter than this is a quick question, not work someone walked away from. */
const WORTH_TELLING_MS = 45_000;
const name = (agent: LiveAgent) => (agent.provider === "claude" ? "Claude" : "Codex");
const where = (agent: LiveAgent) => agent.project.split(/[\\/]/).filter(Boolean).pop() ?? "";

/** Compares each look at the live agents with the one before and raises alerts for what changed. */
export class LiveWatch {
  private before = new Map<string, { state: LiveAgent["state"]; workingSince: number }>();
  private told = new Set<string>();
  private first = true;
  collisions: Collision[] = [];
  /** Agents the user asked to be told about: the next time one stops, whatever the reason, they hear of it once. */
  watched = new Set<string>();

  constructor(private alerts: Alerts, private enabled: () => boolean) {}

  /** `agents` are the ones Switchyard did not start; `editors` is everyone editing files, its own tasks included. */
  look(agents: LiveAgent[], editors: Editor[], now = Date.now()): void {
    const next = new Map<string, { state: LiveAgent["state"]; workingSince: number }>();
    for (const agent of agents) {
      const previous = this.before.get(agent.id);
      const workingSince = agent.state === "working" ? (previous?.state === "working" ? previous.workingSince : now) : previous?.workingSince ?? now;
      // An agent the user asked about is reported whatever the setting says and however short its turn was.
      const asked = this.watched.has(agent.id);
      // A session that ended its turn to wait for its own sub-agents is not waiting for the user yet.
      const delegating = agents.some((other) => other.parentId === agent.id && other.state === "working");
      // For one that was asked about, that pause counts as still working, so the moment it really stops is not missed.
      const state = asked && agent.state === "waiting" && delegating ? "working" : agent.state;
      next.set(agent.id, { state, workingSince });
      // Whatever was already going on when Switchyard started is not news.
      if (this.first || !previous || previous.state === state || (!this.enabled() && !asked)) continue;
      const worked = now - previous.workingSince;
      if (asked && state !== "working") this.watched.delete(agent.id);
      if (previous.state === "working" && agent.state === "waiting" && agent.kind === "session" && (asked || worked >= WORTH_TELLING_MS) && !delegating) {
        this.alerts.add("outside", `${name(agent)} finished its turn`, `${agent.title}\n${where(agent)}: it is waiting for you.`);
      } else if (previous.state === "working" && agent.state === "done") {
        this.alerts.add("outside", `Sub-agent finished: ${agent.title}`, `${where(agent)}${agent.branch ? ` · ${agent.branch}` : ""}`);
      } else if (agent.state === "limited") {
        this.alerts.add("outside", `${name(agent)} was stopped by its usage limit`, `${agent.title}\n${where(agent)}${agent.note ? `: ${agent.note}` : ""}\nIt can be continued from Switchyard once the limit has reset.`);
      } else if (agent.state === "stalled") {
        this.alerts.add("outside", `${name(agent)} may be stuck`, `${agent.title}\n${where(agent)}: no activity for a while in the middle of a turn${agent.activity ? ` (last: ${agent.activity})` : ""}.`);
      }
    }
    // One that was asked about and is simply gone (its window was closed) is reported too.
    for (const id of this.watched) {
      if (next.has(id)) continue;
      this.watched.delete(id);
      if (this.before.has(id)) this.alerts.add("outside", "An agent you asked about is no longer running", "It ended, or its window was closed.");
    }
    this.before = next;
    this.first = false;

    this.collisions = findCollisions(editors);
    const current = new Set<string>();
    for (const collision of this.collisions) {
      const key = `${fileKey(collision.file)}|${[...collision.agents].sort().join(",")}`;
      current.add(key);
      if (this.told.has(key)) continue;
      this.told.add(key);
      const file = collision.file.split(/[\\/]/).slice(-2).join("/");
      this.alerts.add("collision", "Two agents are editing the same file", `${file}\n${collision.titles.join(" and ")}. One may overwrite the other's work.`);
    }
    // Forgotten once it is over, so the same pair meeting again later is reported again.
    for (const key of this.told) if (!current.has(key)) this.told.delete(key);
  }
}
