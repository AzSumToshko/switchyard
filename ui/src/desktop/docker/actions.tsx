// What can be done with containers, from wherever one is shown. Each says at once that it is on
// its way (the daemon marks the row), and what went wrong in words when it did.
import { confirmAction, openDialog, toast, type MenuEntry } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { setView } from "../navigate";
import { openNewTask } from "../tasks/NewTask";
import { docker, goTo, openRow, type ActionResult, type ContainerAction, type ContainerRow, type DockerBrief, type JobRow } from "./data";
import { plural, portUrl } from "./format";
import { openLink } from "./parts";

export const say = (err: unknown): void => toast(String((err as Error)?.message ?? err), "error");

/** Calls the daemon; a failure is shown and gives undefined. */
export async function send<T = unknown>(path: string, body?: unknown): Promise<T | undefined> {
  try { return await bridge.post<T>(`/docker${path}`, body); } catch (err) { say(err); return undefined; }
}

/** Starts a job and shows it: the corner has it from then on. */
export async function sendJob(path: string, body?: unknown): Promise<string | undefined> {
  const answer = await send<{ job?: string }>(path, body);
  return answer?.job;
}

/** Resolves when a job has ended, with how; for a dialog that goes on with what the job made. */
export function jobEnd(id: string): Promise<JobRow | undefined> {
  return new Promise((resolve) => {
    const look = () => { const job = docker.get().jobs.find((row) => row.id === id); if (job && job.state !== "running") { stop(); resolve(job); } };
    const stop = docker.subscribe(look);
    look();
  });
}

export async function act(rows: ContainerRow[], action: ContainerAction, options: { force?: boolean; volumes?: boolean } = {}): Promise<void> {
  if (!rows.length) return;
  const answer = await send<ActionResult>("/containers/action", { ids: rows.map((row) => row.id), action, ...options });
  if (!answer?.failed.length) return;
  const [first] = answer.failed;
  toast(answer.failed.length === 1 ? `${first!.name}: ${first!.error}` : `${answer.failed.length} of ${rows.length} failed. ${first!.name}: ${first!.error}`, "error");
}

export function removeContainers(rows: ContainerRow[]): void {
  if (!rows.length) return;
  const running = rows.filter((row) => row.state === "running" || row.state === "paused").length;
  confirmAction(
    rows.length === 1 ? `Remove ${rows[0]!.name}?` : `Remove ${rows.length} containers?`,
    `${running ? `${running === rows.length ? (rows.length === 1 ? "It is running and" : "They are running and") : `${plural(running, "of them is", "of them are")} running and`} will be stopped first. ` : ""}What was written inside, outside of volumes, is lost. Volumes and images are kept.`,
    "Remove", () => act(rows, "remove", { force: running > 0 }),
  );
}

/** Opens a new task with everything an agent needs to find out what is wrong (src/docker/brief.ts). */
export async function askAgent(what: { container: string } | { stack: string }, /** The line of its log that is meant. */ line = ""): Promise<void> {
  try {
    const [key, value] = Object.entries(what)[0]!;
    const brief = await bridge.get<DockerBrief>(`/docker/brief?${key}=${encodeURIComponent(value)}${line ? `&line=${encodeURIComponent(line.slice(0, 1500))}` : ""}`);
    setView("tasks");
    openNewTask({ prompt: brief.prompt, cwd: brief.cwd || undefined });
  } catch (err) { say(err); }
}

function RenameDialog({ row, close }: { row: ContainerRow; close: () => void }) {
  return (
    <form onSubmit={async (event) => { event.preventDefault(); const name = String(new FormData(event.currentTarget).get("name") ?? "").trim(); if (name && name !== row.name && !(await send("/containers/rename", { id: row.id, name }))) return; close(); }}>
      <div className="dialog-body"><h1 id="dialog-title">Rename {row.name}</h1><input name="name" type="text" defaultValue={row.name} autoFocus spellCheck={false} aria-label="New name" /></div>
      <div className="dialog-foot"><span className="grow" /><button type="button" onClick={close}>Cancel</button><button className="primary" type="submit">Rename</button></div>
    </form>
  );
}

const isUp = (row: ContainerRow) => row.state === "running" || row.state === "restarting";

/** The menu of one container: the same everywhere. */
export function containerMenu(row: ContainerRow): MenuEntry[] {
  const up = isUp(row);
  const url = row.ports.map(portUrl).find((one) => one !== undefined);
  const show = (tab: string) => () => goTo("container", row.id, tab);
  return [
    up ? { label: "Stop", icon: "stop", run: () => act([row], "stop") } : row.state === "paused" ? { label: "Resume", icon: "play", run: () => act([row], "unpause") } : { label: "Start", icon: "play", run: () => act([row], "start") },
    { label: "Restart", icon: "refresh", run: () => act([row], "restart") },
    row.state === "running" && { label: "Pause", icon: "pause", run: () => act([row], "pause") },
    up && { label: "End at once", icon: "xCircle", hint: "Kill", run: () => act([row], "kill") },
    "-",
    url !== undefined && { label: `Open ${url.replace(/^https?:\/\//, "")}`, icon: "open", run: () => openLink(url) },
    { label: "Logs", icon: "list", run: show("logs") },
    row.state === "running" && { label: "Terminal", icon: "terminal", run: show("terminal") },
    { label: "Files", icon: "folder", run: show("files") },
    { label: "Inspect", icon: "search", run: show("inspect") },
    "-",
    { label: row.problem ? "Ask an agent why this fails" : "Ask an agent about it", icon: "spark", run: () => askAgent({ container: row.id }) },
    row.stack !== "" && { label: `Show stack ${row.stack}`.slice(0, 40), icon: "versions", run: () => goTo("stack", row.stack) },
    row.stack !== "" && { label: "Make it anew", icon: "loop", hint: "Recreate", run: () => sendJob("/containers/recreate", { id: row.id }) },
    { label: "Rename", icon: "pencil", run: () => openDialog((close) => <RenameDialog row={row} close={close} />, "confirm") },
    "-",
    { label: "Remove", icon: "trash", danger: true, run: () => removeContainers([row]) },
  ];
}

export const openContainer = (row: ContainerRow, tab?: string) => openRow("containers", "container", row.id, tab);
