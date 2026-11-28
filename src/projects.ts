// Per-project profiles: what every agent working in a project should know and how its work is checked.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { HOME } from "./config";

export const PROJECTS_PATH = join(HOME, "projects.json");

export interface ProjectProfile {
  /** Root folder of the project. A task belongs to the profile whose path contains its folder. */
  path: string;
  name: string;
  /** Added to every worker's brief: conventions, quirks, where things live. */
  notes: string;
  /** Command run in the task's folder after each task; exit code 0 means the work passes. */
  check: string;
  /** Agent tasks in this project default to. Empty = route as usual. */
  agent: string;
  /** Run tasks in an isolated copy unless told otherwise. */
  isolate: boolean;
  /** URL or HTML file to screenshot before and after UI tasks. Empty = no screenshots. */
  preview: string;
}

const text = (value: unknown, max: number) => (typeof value === "string" ? value.slice(0, max) : "");

function clean(raw: any): ProjectProfile | undefined {
  if (!raw || typeof raw.path !== "string" || !raw.path.trim()) return undefined;
  const path = resolve(raw.path.trim());
  return {
    path,
    name: text(raw.name, 80).trim() || path.split(/[\\/]/).filter(Boolean).pop() || path,
    notes: text(raw.notes, 8000),
    check: text(raw.check, 500).trim(),
    agent: text(raw.agent, 40).trim(),
    isolate: raw.isolate === true,
    preview: text(raw.preview, 500).trim(),
  };
}

export function loadProjects(): ProjectProfile[] {
  if (!existsSync(PROJECTS_PATH)) return [];
  try {
    const raw = JSON.parse(readFileSync(PROJECTS_PATH, "utf8"));
    return (Array.isArray(raw) ? raw : []).map(clean).filter((p): p is ProjectProfile => Boolean(p));
  } catch {
    return [];
  }
}

/** Validates and stores the profiles. Two profiles may not share a folder. */
export function saveProjects(input: unknown): ProjectProfile[] {
  if (!Array.isArray(input)) throw new Error("Expected a list of projects.");
  const profiles = input.map(clean).filter((p): p is ProjectProfile => Boolean(p));
  const seen = new Set<string>();
  for (const profile of profiles) {
    const key = profile.path.toLowerCase();
    if (seen.has(key)) throw new Error(`${profile.path} is listed twice.`);
    if (!existsSync(profile.path)) throw new Error(`The folder ${profile.path} does not exist.`);
    seen.add(key);
  }
  writeFileSync(PROJECTS_PATH, JSON.stringify(profiles, null, 2));
  return profiles;
}

/** The profile a folder belongs to: the deepest profile path that contains it. */
export function profileFor(folder: string, profiles: ProjectProfile[]): ProjectProfile | undefined {
  const target = `${resolve(folder).toLowerCase().replace(/[\\/]+$/, "")}\\`;
  return profiles
    .filter((p) => target.startsWith(`${p.path.toLowerCase().replace(/[\\/]+$/, "")}\\`))
    .sort((a, b) => b.path.length - a.path.length)[0];
}
