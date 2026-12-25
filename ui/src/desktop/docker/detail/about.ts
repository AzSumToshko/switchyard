// What the parts of a container's panel share: its inspection, read again when it changes, and
// what an exit code means in words.
import { useCallback, useEffect, useRef, useState } from "react";
import { bridge } from "../../../lib/bridge";
import type { ContainerDetail, ContainerRow } from "../data";
import { bytes, memory, plural } from "../format";

/** The last inspections, so a panel that opens again, or changes its tab, shows something at once. */
const known = new Map<string, ContainerDetail>();

export interface Inspection { detail: ContainerDetail | undefined; error: string; again(): void }
/** Everything Docker knows of one container. `every` reads it again that often as well: health checks come and go without the row changing. */
export function useInspection(row: ContainerRow, every = 0): Inspection {
  const [turn, setTurn] = useState(0);
  const [found, setFound] = useState<{ id: string; detail?: ContainerDetail; error: string }>({ id: "", error: "" });
  // What of the row tells that an inspection would say something new.
  const mark = [row.id, row.name, row.state, row.startedAt, row.finishedAt, row.restarts, row.health, row.networks.join()].join("|");
  useEffect(() => {
    let over = false;
    bridge.get<ContainerDetail>(`/docker/containers/inspect?id=${row.id}`).then(
      (detail) => { known.set(row.id, detail); if (known.size > 40) known.delete(known.keys().next().value!); if (!over) setFound({ id: row.id, detail, error: "" }); },
      (err: Error) => { if (!over) setFound({ id: row.id, error: err.message }); },
    );
    return () => { over = true; };
  }, [mark, turn]);
  useEffect(() => {
    if (!every) return;
    const timer = setInterval(() => { if (!document.hidden) setTurn((now) => now + 1); }, every);
    return () => clearInterval(timer);
  }, [every]);
  const mine = found.id === row.id ? found : undefined;
  return { detail: mine?.detail ?? known.get(row.id), error: mine?.error ?? "", again: useCallback(() => setTurn((now) => now + 1), []) };
}

/** What each container was last measured to have written, so that it is there at once the next time. */
const measured = new Map<string, number | null>();
/** How much a container has written of its own. Docker adds it up file by file, which takes it seconds, so it is asked for by itself. Undefined while it is being measured, null when it could not be. */
export function useWritten(id: string): number | null | undefined {
  const [size, setSize] = useState<{ id: string; size: number | null }>();
  useEffect(() => {
    let over = false;
    const keep = (size: number | null) => { measured.set(id, size ?? measured.get(id) ?? null); if (!over) setSize({ id, size: measured.get(id) ?? null }); };
    bridge.get<ContainerDetail>(`/docker/containers/inspect?id=${id}&size=1`).then((detail) => keep(detail.sizeRw), () => keep(null));
    return () => { over = true; };
  }, [id]);
  return size?.id === id ? size.size : measured.get(id) ?? undefined;
}

/** What a code says: a few words for beside it, and a sentence for whoever has not met it before. */
const CODES: Record<number, [string, string]> = {
  1: ["error in the program", "The program ended because of an error of its own. Its last lines in the log usually say which."],
  2: ["called the wrong way", "The program was started with something it does not understand, or a line of its script failed."],
  125: ["could not be started", "Docker could not start it: one of its settings is wrong."],
  126: ["command may not run", "Its command is there but cannot be run: it is not a program, or it is not allowed to run."],
  127: ["command not found", "Its command is not in the image. A misspelt name, or a script with Windows line ends, does this."],
  130: ["Ctrl+C", "It was asked to end with Ctrl+C."],
  134: ["ended itself", "The program found something it could not go on with and ended itself."],
  137: ["killed", "It was ended by force: by a person, because it did not stop in time, or because memory ran out."],
  139: ["crashed", "The program crashed: it touched memory that is not its own."],
  143: ["asked to stop", "It was asked to stop and did."],
};
export const codeWord = (code: number): string => CODES[code]?.[0] ?? (code > 128 && code < 160 ? `ended by signal ${code - 128}` : "");

/** Why a container needs looking at: a title, and what it means. Null when nothing is wrong. */
export function reason(row: ContainerRow, detail?: ContainerDetail): { title: string; text: string } | null {
  if (!row.problem || row.doing) return null;
  const code = row.exitCode ?? detail?.exitCode ?? null;
  const said = detail?.error?.trim();
  const why = code !== null ? CODES[code]?.[1] ?? "The program ended with a number of its own choosing. Its last lines in the log usually say why." : "";
  if (row.oom && row.state !== "running") return { title: "It ran out of memory", text: `It used more than ${detail?.limits.memory ? `its limit of ${memory(detail.limits.memory)}` : "there was"} and was ended.` };
  if (row.state === "restarting") return { title: `It keeps restarting${row.restarts ? `, ${plural(row.restarts, "time")} so far` : ""}`, text: code ? `Each time it ends with code ${code}. ${why}` : why || "It ends soon after each start." };
  if (row.state === "dead") return { title: "Docker could not remove it whole", text: "It is of no use any more. Removing it again usually works once the engine has restarted." };
  if (row.state === "running" && row.health === "unhealthy") {
    const last = detail?.health?.log[0];
    return { title: `Its health check fails${detail?.health?.failing ? `, ${plural(detail.health.failing, "time")} in a row` : ""}`, text: last?.output.split("\n")[0]?.slice(0, 220) || "The check gives no reason." };
  }
  if (code !== null) return { title: `It ended with code ${code}${codeWord(code) ? `: ${codeWord(code)}` : ""}`, text: said || why };
  return { title: row.problem, text: said ?? "" };
}

/** The width of an element, followed. */
export function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const box = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry!.contentRect.width)));
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);
  return [box, width];
}
