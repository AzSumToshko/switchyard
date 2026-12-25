// How a build's state looks and what can be done with one, the same in the list and in the panel.
import { Icon, type IconName } from "../../../components/icons";
import { confirmAction, copyText, type MenuEntry } from "../../../components/overlay";
import { bridge } from "../../../lib/bridge";
import { say, send } from "../actions";
import { openRow, type ActionResult, type BuildDetail, type BuildRow } from "../data";
import type { BuildEntry } from "./builds";
import { forget, tell } from "./common";
import { newBuild } from "./NewBuild";

export const STATUS_WORDS: Record<BuildRow["status"], string> = { running: "Building", completed: "Built", error: "Failed", canceled: "Stopped" };
const GLYPHS: Record<BuildRow["status"], [IconName, string]> = { running: ["refresh", ""], completed: ["checkCircle", "running"], error: ["xCircle", "bad"], canceled: ["slashCircle", ""] };
export function BuildGlyph({ status }: { status: BuildRow["status"] }) {
  if (status === "running") return <span className="dk-state" title={STATUS_WORDS[status]}><span className="spinner" /></span>;
  const [icon, tone] = GLYPHS[status];
  return <span className={`dk-state ${tone}`} title={STATUS_WORDS[status]}><Icon name={icon} /></span>;
}

export function removeBuilds(entries: BuildEntry[], done?: () => void): void {
  const known = entries.filter((entry) => entry.build);
  const jobs = entries.filter((entry) => !entry.build && entry.status !== "running");
  if (!known.length && !jobs.length) return;
  confirmAction(entries.length === 1 ? "Take this build off the list?" : `Take ${entries.length} builds off the list?`, "Their logs go with them. The images they made stay.", "Take off", async () => {
    for (const entry of jobs) await send("/jobs/clear", { id: entry.job!.id });
    if (known.length) tell(await send<ActionResult>("/builds/remove", { refs: known.map((entry) => entry.id) }));
    forget("/docker/builds");
    done?.();
  });
}

/** Opens the build dialog filled in as this one was. */
async function buildAgain(entry: BuildEntry): Promise<void> {
  try {
    const detail = await bridge.get<BuildDetail>(`/docker/builds/detail?ref=${encodeURIComponent(entry.id)}`);
    newBuild({ folder: detail.context, dockerfile: detail.dockerfile === "Dockerfile" ? "" : detail.dockerfile, tag: /dockerfile$/i.test(entry.name) ? "" : entry.name });
  } catch (err) { say(err); }
}

export function buildMenu(entry: BuildEntry): MenuEntry[] {
  return [
    { label: "Read its log", icon: "list", run: () => openRow("builds", "build", entry.id, "log") },
    entry.build && { label: "Build it again", icon: "hammer", run: () => buildAgain(entry) },
    { label: "Copy its name", icon: "copy", run: () => copyText(entry.name, "Name copied") },
    entry.status === "running" && entry.job && { label: "Stop it", icon: "stop", run: () => send("/jobs/cancel", { id: entry.job!.id }) },
    "-",
    { label: "Take it off the list", icon: "trash", danger: true, disabled: entry.status === "running", run: () => removeBuilds([entry]) },
  ];
}
