// Who is in the editor besides the user: which agent is working on which file right now, for the
// file tree and the tabs.
import { useMemo } from "react";
import { AgentMark } from "../../components/basics";
import { agentName, isActive } from "../../lib/format";
import { pressKey } from "../../lib/keys";
import type { LiveAgent, TaskRow } from "../../lib/types";
import { useApp } from "../state";
import { openThread } from "./agent";
import { parentOf, pathKey } from "./api";

const isAbsolute = (path: string) => /^([a-zA-Z]:[\\/]|[\\/])/.test(path);
const inFolder = (folder: string, path: string) => (isAbsolute(path) ? path : `${folder.replace(/[\\/]+$/, "")}\\${path}`);

export interface Presence { agent: string; title: string; taskId?: string }

/**
 * The files agents are working on now, by file (pathKey): what a running task has edited, and
 * what a session started elsewhere edited in the last few minutes. `folders` holds every folder
 * above such a file, for the tree's closed folders.
 */
export function presenceOf(tasks: TaskRow[], live: LiveAgent[]): { files: Map<string, Presence>; folders: Set<string> } {
  const files = new Map<string, Presence>();
  for (const task of tasks) {
    if (!isActive(task) || task.status === "scheduled" || task.status === "queued") continue;
    for (const file of task.filesChanged) files.set(pathKey(inFolder(task.cwd, file)), { agent: task.agent, title: task.title, taskId: task.id });
  }
  for (const agent of live) {
    // A task's own session is the task, counted above.
    if (agent.taskId || (agent.state !== "working" && agent.state !== "stalled")) continue;
    for (const file of agent.files ?? []) {
      const key = pathKey(inFolder(agent.cwd, file));
      if (!files.has(key)) files.set(key, { agent: agent.provider, title: agent.title });
    }
  }
  const folders = new Set<string>();
  for (const key of files.keys()) {
    for (let folder = parentOf(key), guard = 0; folder && !folders.has(folder) && guard < 64; folder = parentOf(folder), guard++) {
      folders.add(folder);
      if (!/[\\/]/.test(folder)) break;
    }
  }
  return { files, folders };
}

export function usePresence(): { files: Map<string, Presence>; folders: Set<string> } {
  const tasks = useApp((s) => s.tasks);
  const live = useApp((s) => s.live);
  return useMemo(() => presenceOf(tasks, live), [tasks, live]);
}

/** The mark of the agent working on a file. A task's mark opens its conversation in the agent panel. */
export function AgentOn({ here }: { here: Presence }) {
  const taskId = here.taskId;
  const open = taskId ? (event: { stopPropagation(): void }) => { event.stopPropagation(); openThread(taskId); } : undefined;
  return (
    <span className={`agent-on ${taskId ? "link" : ""}`} title={`${agentName(here.agent)} is working on this file: ${here.title}${taskId ? ". Click for its conversation." : ""}`}
      {...(open ? { role: "button", tabIndex: -1, onClick: open, onKeyDown: pressKey(() => openThread(taskId!)) } : {})}>
      <AgentMark id={here.agent} size={12} />
    </span>
  );
}
