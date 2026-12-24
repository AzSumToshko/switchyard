// What the universe and the graph both ask of the notes: how they hang together, and which of them the
// filters leave.
import { useMemo } from "react";
import type { MemoryRow } from "../../lib/types";
import { count, degrees, neighbours, projectLabel, useMemory } from "./data";
import { typeLabel } from "./types";

export const ghostId = (name: string) => `?${name.toLowerCase()}`;
/** A link as it is drawn: `dotted` ones only say that two notes are alike. */
export interface Thread { from: string; to: string; dotted?: boolean }

export function useRelations(rows: MemoryRow[]) {
  const data = useMemory((s) => s.data);
  const project = useMemory((s) => s.project);
  const focus = useMemory((s) => s.focus);
  const selected = useMemory((s) => s.selected);
  const byId = useMemo(() => new Map((data?.notes ?? []).map((note) => [note.id, note])), [data]);
  const shown = useMemo(() => new Set(rows.map((note) => note.id)), [rows]);
  const links = useMemo(() => (data ? degrees(data) : new Map<string, number>()), [data]);
  /** The notes named in a link that nobody has written yet. */
  const missing = useMemo(() => {
    const out = new Map<string, { name: string; from: string[] }>();
    for (const { from, name } of data?.missing ?? []) { const id = ghostId(name); out.set(id, { name, from: [...(out.get(id)?.from ?? []), from] }); }
    return out;
  }, [data]);
  const near = useMemo(() => {
    const out = data ? neighbours(data) : new Map<string, Set<string>>();
    const join = (a: string, b: string) => { const all = out.get(a) ?? new Set<string>(); all.add(b); out.set(a, all); };
    for (const [id, { from }] of missing) for (const one of from) { join(one, id); join(id, one); }
    return out;
  }, [data, missing]);
  const threads = useMemo<Thread[]>(() => [...(data?.edges ?? []), ...[...missing].flatMap(([id, { from }]) => from.map((one) => ({ from: one, to: id }))), ...(data?.related ?? []).map(({ from, to }) => ({ from, to, dotted: true }))], [data, missing]);

  /** 1 for a note the filters leave, `elsewhere` for one in another project than the one looked at, 0 for the others. */
  const there = (id: string, elsewhere: number): number => {
    const own = missing.get(id)?.from ?? [id];
    if (id === selected || own.some((one) => shown.has(one))) return 1;
    return !focus && project !== null && own.some((one) => byId.get(one)?.project.toLowerCase() !== project) ? elsewhere : 0;
  };
  /** A note in words, for whoever goes through them with the keyboard. */
  const say = (id: string): string => {
    const note = byId.get(id);
    return note ? `${note.title}. ${typeLabel(note.type)}, ${projectLabel(data, note.project)}, ${count(links.get(id) ?? 0, "link")}.` : `${missing.get(id)?.name}. Not written yet.`;
  };
  return { data, project, focus, selected, byId, shown, links, missing, near, threads, there, say };
}
