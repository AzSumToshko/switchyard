// Which engine is asked: Docker's "contexts", read from the files the docker command keeps them in.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEndpoint, type Endpoint } from "./engine";
import type { ContextRow } from "./types";
import { existsSync } from "../files";

const DOCKER_DIR = () => process.env.DOCKER_CONFIG || join(homedir(), ".docker");
const DEFAULT_ENDPOINT = process.platform === "win32" ? "npipe:////./pipe/docker_engine" : "unix:///var/run/docker.sock";
/** The pipe Docker Desktop's Linux engine listens on, also when its context is not the chosen one. */
export const DESKTOP_ENDPOINT = "npipe:////./pipe/dockerDesktopLinuxEngine";

export function dockerConfig(): Record<string, any> {
  try {
    return JSON.parse(readFileSync(join(DOCKER_DIR(), "config.json"), "utf8")) as Record<string, any>;
  } catch {
    return {};
  }
}

function meta(name: string): { description: string; endpoint: string } | undefined {
  const path = join(DOCKER_DIR(), "contexts", "meta", createHash("sha256").update(name).digest("hex"), "meta.json");
  if (!existsSync(path)) return undefined;
  try {
    const read = JSON.parse(readFileSync(path, "utf8")) as { Metadata?: { Description?: string }; Endpoints?: { docker?: { Host?: string } } };
    return { description: read.Metadata?.Description ?? "", endpoint: read.Endpoints?.docker?.Host ?? "" };
  } catch {
    return undefined;
  }
}

function names(): string[] {
  try {
    const dir = join(DOCKER_DIR(), "contexts", "meta");
    return [...new Bun.Glob("*/meta.json").scanSync({ cwd: dir })].flatMap((file) => {
      try { return [String((JSON.parse(readFileSync(join(dir, file), "utf8")) as { Name?: string }).Name ?? "")].filter(Boolean); } catch { return []; }
    });
  } catch {
    return [];
  }
}

const problemOf = (endpoint: string): string =>
  parseEndpoint(endpoint) ? "" : /^ssh:/.test(endpoint) ? "This one is reached over ssh, which Switchyard does not do yet. Use a terminal for it." : "Switchyard cannot reach an engine at this kind of address.";

/** The contexts there are. `chosen` is the one Switchyard was told to use; without it, the one the docker command uses. */
export function contexts(chosen?: string): ContextRow[] {
  const all = new Map<string, { description: string; endpoint: string }>([["default", { description: "The engine this computer's docker command finds by itself", endpoint: process.env.DOCKER_HOST || DEFAULT_ENDPOINT }]]);
  for (const name of names()) { const read = meta(name); if (read) all.set(name, read); }
  const wanted = chosen && all.has(chosen) ? chosen : process.env.DOCKER_HOST ? "default" : process.env.DOCKER_CONTEXT || String(dockerConfig().currentContext || "default");
  const current = all.has(wanted) ? wanted : "default";
  return [...all].map(([name, entry]) => ({ name, ...entry, current: name === current, problem: problemOf(entry.endpoint) }));
}

export function currentContext(chosen?: string): { name: string; endpoint: Endpoint | undefined; text: string } {
  const row = contexts(chosen).find((entry) => entry.current)!;
  return { name: row.name, endpoint: parseEndpoint(row.endpoint), text: row.endpoint };
}
