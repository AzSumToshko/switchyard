// Where Blender is on this computer. It is looked for in the places its installers use; nothing is
// ever downloaded. SWITCHYARD_BLENDER names one that is somewhere else (a portable copy).
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { existsSync, which } from "../files";

export interface BlenderInstall {
  path: string;
  /** "4.2", from its own folder of scripts; empty when it could not be told. */
  version: string;
  /** Arguments that come before Blender's own: tests start a stand-in this way. */
  before?: string[];
}

const PROGRAM = process.platform === "win32" ? "blender.exe" : "blender";
/** Older ones lack the Python functions the bridge is written with. */
export const OLDEST = 4.1;

const folders = (path: string): string[] => {
  try {
    return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => join(path, entry.name));
  } catch {
    return [];
  }
};

/** Blender keeps its scripts in a folder named after its version, beside the program. */
export function versionOf(program: string): string {
  const named = folders(dirname(program)).map((path) => path.split(/[\\/]/).at(-1)!).filter((name) => /^\d+\.\d+$/.test(name));
  return named.sort((a, b) => Number(b) - Number(a))[0] ?? "";
}

/** Every Blender that can be found, the newest first; one the user named comes before all. */
export function findBlenders(env: Record<string, string | undefined> = process.env): BlenderInstall[] {
  const places: string[] = [];
  if (process.platform === "win32") {
    for (const base of new Set([env.ProgramFiles, env["ProgramFiles(x86)"], env.ProgramW6432])) {
      if (!base) continue;
      places.push(...folders(join(base, "Blender Foundation")), join(base, "Steam", "steamapps", "common", "Blender"));
    }
    if (env.LOCALAPPDATA) places.push(...folders(join(env.LOCALAPPDATA, "Programs", "Blender Foundation")));
  } else places.push("/Applications/Blender.app/Contents/MacOS", "/usr/bin", "/usr/local/bin", "/snap/bin");
  const programs = places.map((place) => join(place, PROGRAM));
  const onPath = which("blender", { PATH: env.PATH ?? env.Path ?? "" });
  if (onPath && /\.exe$/i.test(onPath) === (process.platform === "win32")) programs.push(onPath);
  const found = [...new Set(programs)].filter((path) => existsSync(path)).map((path) => ({ path, version: versionOf(path) }));
  found.sort((a, b) => Number(b.version || 0) - Number(a.version || 0));
  const named = env.SWITCHYARD_BLENDER;
  return named && existsSync(named) ? [{ path: named, version: versionOf(named) }, ...found.filter((one) => one.path !== named)] : found;
}
