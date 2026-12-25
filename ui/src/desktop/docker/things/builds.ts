// What the Builds page works out from what buildx tells: which job a build belongs to, and the
// steps of a build with how long each took, read from its log.
import { useEffect, useState } from "react";
import { bridge } from "../../../lib/bridge";
import type { BuildRow, CacheRow, JobOutput, JobRow } from "../data";

/** A line of the history: a build that is recorded, or a job whose build is not (yet). */
export interface BuildEntry { id: string; name: string; status: BuildRow["status"]; createdAt: number; duration: number | null; steps: number; cached: number; build: BuildRow | undefined; job: JobRow | undefined }

const STATUS: Record<JobRow["state"], BuildRow["status"]> = { running: "running", done: "completed", failed: "error", cancelled: "canceled" };
/** Buildx writes a build down a moment after the job for it has begun. */
const NEAR_MS = 20_000;

/** The history and the jobs as one list. A job says what it was asked for and how far it is; the record says what came of it. */
export function entriesOf(builds: BuildRow[], jobs: JobRow[]): BuildEntry[] {
  const loose = new Map(jobs.filter((job) => job.kind === "build").map((job) => [job.id, job]));
  // From the oldest, so that each takes the job that began just before it.
  const rows = [...builds].sort((a, b) => a.createdAt - b.createdAt).map((build): BuildEntry => {
    const job = [...loose.values()].filter((entry) => build.createdAt >= entry.startedAt - 2000 && build.createdAt - entry.startedAt < NEAR_MS).sort((a, b) => build.createdAt - a.startedAt - (build.createdAt - b.startedAt))[0];
    if (job) loose.delete(job.id);
    return { id: build.ref, name: build.name || job?.title.replace(/^Build /, "") || "A build without a name", status: build.status, createdAt: build.createdAt, duration: build.duration, steps: build.steps, cached: build.cached, build, job };
  });
  // One that ended well is in the history: only what is still under way or never got that far stands by itself.
  for (const job of loose.values()) if (job.state !== "done") rows.push({ id: `job:${job.id}`, name: job.title.replace(/^Build /, ""), status: STATUS[job.state], createdAt: job.startedAt, duration: job.endedAt ? job.endedAt - job.startedAt : null, steps: 0, cached: 0, build: undefined, job });
  return rows.sort((a, b) => b.createdAt - a.createdAt);
}

export interface Step { id: string; name: string; state: "running" | "done" | "cached" | "error" | "canceled"; ms: number | null; lines: string[] }
/** Reads a log as BuildKit writes it: "#7 [build 2/5] RUN npm ci", what it prints, "#7 DONE 12.3s". */
export function stepsOf(log: string): Step[] {
  const steps = new Map<string, Step>();
  for (const line of log.split("\n")) {
    const [, id = "", rest = ""] = /^#(\d+) (.*)$/.exec(line.trimEnd()) ?? [];
    if (!id) continue;
    const step = steps.get(id);
    if (!step) { steps.set(id, { id, name: rest, state: "running", ms: null, lines: [] }); continue; }
    const done = /^DONE ([\d.]+)s$/.exec(rest);
    if (done) { if (step.state !== "error") step.state = "done"; step.ms = Number(done[1]) * 1000; }
    else if (rest === "CACHED") step.state = "cached";
    else if (/^CANCELED/.test(rest)) step.state = "canceled";
    else if (/^ERROR\b/.test(rest)) { step.state = "error"; step.lines.push(rest); }
    else if (rest !== step.name) step.lines.push(rest.replace(/^\d+\.\d+ /, ""));
  }
  return [...steps.values()];
}
/** "[build 2/5] RUN npm ci" in its parts; a step of BuildKit's own has no place in the Dockerfile. */
export function stepName(name: string): { place: string; text: string } {
  const [, place = "", text = name] = /^\[([^\]]+)\]\s+(.*)$/.exec(name) ?? [];
  const own = !place || place === "internal";
  return { place: own ? "" : place, text: own ? text.replace(/^./, (first) => first.toUpperCase()) : text };
}

/** What a job has said, followed while it runs. */
export function useJobLog(id: string | undefined): string {
  const [text, setText] = useState("");
  useEffect(() => {
    setText("");
    if (!id) return;
    let over = false;
    void (async () => {
      for (let after = 0; !over; ) {
        try {
          const read = await bridge.get<JobOutput>(`/docker/jobs/output?id=${id}&after=${after}&wait=1`);
          if (over) return;
          after = read.seq;
          if (read.lines.length) setText((old) => `${old}${read.lines.join("\n")}\n`);
          if (read.state !== "running" && !read.lines.length) return;
        } catch { return; }
      }
    })();
    return () => { over = true; };
  }, [id]);
  return text;
}

// ---------------- the cache ----------------

const KINDS: Record<string, string> = { regular: "A step", "exec.cachemount": "Kept folder", "source.local": "Files of a folder", "source.git.checkout": "Files from Git", frontend: "Dockerfile syntax", internal: "BuildKit's own" };
export const cacheKind = (row: CacheRow): string => KINDS[row.kind] ?? (row.kind || "Something else");
/** Without what an image still shares, and without the builder's own tools: what the usual cleaning takes. */
export const canGo = (row: CacheRow): boolean => !row.inUse && !row.shared && row.kind !== "internal" && row.kind !== "frontend";
/** "mount / from exec /bin/sh -c npm ci" is npm ci to whoever wrote it. */
export const cacheText = (row: CacheRow): string => row.description.replace(/^mount \S+ from exec /, "").replace(/^\/bin\/\w*sh -[a-z]*c /, "").trim() || row.id;
