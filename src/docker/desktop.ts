// Docker Desktop, used for its engine alone.
//
// Docker Desktop is two programs: a backend that runs the engine, and a window that the backend
// starts when somebody opens it. The engine needs only the first. So Switchyard starts the backend,
// tells it to keep its window closed, and stops it, and the user never has to see it.
//
// Its settings are asked of and given to the backend itself while it runs, over the pipe its own
// window uses; while it does not run they are in a file. Docker describes neither, so a setting
// that cannot be read is null and one that cannot be changed is an error in words, never a guess.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processImage } from "../peer";
import { listProcesses } from "../procs";
import { DESKTOP_DIR, docker } from "./cli";
import { DockerError, Engine } from "./engine";
import type { DesktopView } from "./types";
import { existsSync } from "../files";

const PROGRAM = join(DESKTOP_DIR, "Docker Desktop.exe");
const SETTINGS = join(process.env.APPDATA ?? "", "Docker", "settings-store.json");
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The pipe Docker Desktop's own window talks to its backend over. Asked without a version in the path. */
async function backend(method: "GET" | "POST", path: string, body?: unknown): Promise<any> {
  const engine = new Engine({ kind: "pipe", path: "\\\\.\\pipe\\dockerBackendApiServer" });
  return engine.plain(method, path, body, 5000);
}

export const desktopInstalled = (): boolean => process.platform === "win32" && existsSync(PROGRAM);

let version: string | null = null;

function processes(): { running: boolean; windows: number[] } {
  const all = listProcesses() ?? [];
  const windows = all.filter((entry) => same(entry.name, "Docker Desktop.exe") && /[\\/]frontend[\\/]/i.test(processImage(entry.pid) ?? "")).map((entry) => entry.pid);
  return { running: all.some((entry) => same(entry.name, "com.docker.backend.exe")), windows };
}

function fileSettings(): Record<string, unknown> | undefined {
  try { return JSON.parse(readFileSync(SETTINGS, "utf8")) as Record<string, unknown>; } catch { return undefined; }
}

const flag = (value: unknown): boolean | null => (typeof value === "boolean" ? value : typeof (value as { value?: unknown })?.value === "boolean" ? (value as { value: boolean }).value : null);

export async function desktopView(): Promise<DesktopView | null> {
  if (!desktopInstalled()) return null;
  const { running, windows } = processes();
  let quiet: boolean | null = null;
  let autostart: boolean | null = null;
  if (running) {
    try {
      const settings = await backend("GET", "/app/settings");
      quiet = flag(settings?.desktop?.openUIOnStartupDisabled);
      autostart = flag(settings?.desktop?.autoStart);
      version ??= String((await backend("GET", "/versions"))?.appVersion ?? "") || null;
    } catch {
      // it is starting or stopping: the file says it
    }
  }
  if (quiet === null || autostart === null) {
    const file = fileSettings();
    quiet ??= file ? flag(file.OpenUIOnStartupDisabled) ?? false : null;
    autostart ??= file ? flag(file.AutoStart) : null;
  }
  return { version, running, window: windows.length > 0, quiet, autostart };
}

export async function desktopSettings(change: { quiet?: boolean; autostart?: boolean }): Promise<void> {
  const desktop: Record<string, boolean> = {};
  if (typeof change.quiet === "boolean") desktop.openUIOnStartupDisabled = change.quiet;
  if (typeof change.autostart === "boolean") desktop.autoStart = change.autostart;
  if (!Object.keys(desktop).length) return;
  if (processes().running) {
    try {
      await backend("POST", "/app/settings", { desktop });
    } catch (err) {
      throw new DockerError(`Docker Desktop did not take the setting: ${(err as Error).message}`);
    }
    return;
  }
  const file = fileSettings();
  if (!file) throw new DockerError("Docker Desktop's settings could not be read. Start Docker once, then try again.");
  if (typeof change.quiet === "boolean") file.OpenUIOnStartupDisabled = change.quiet;
  if (typeof change.autostart === "boolean") file.AutoStart = change.autostart;
  // Written beside it and put in its place in one step: half a settings file would reset them all.
  writeFileSync(`${SETTINGS}.switchyard`, JSON.stringify(file, null, 2));
  renameSync(`${SETTINGS}.switchyard`, SETTINGS);
}

/**
 * Starts the engine. Not tied to the daemon as other programs are: Docker is the user's and stays
 * when Switchyard goes. Without `detached` Bun holds it in a job of its own, with which Windows
 * ends it when the daemon ends.
 */
export async function startDesktop(quiet: boolean): Promise<void> {
  if (!desktopInstalled()) throw new DockerError("Docker Desktop is not on this computer.");
  if (quiet) await desktopSettings({ quiet: true }).catch(() => {}); // a window that opens is no reason not to start
  startApart([PROGRAM]);
}

/** Starts a program that goes on when the daemon ends. */
export function startApart(command: string[]): number {
  const child = Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
  child.unref();
  return child.pid;
}

export async function stopDesktop(signal?: AbortSignal): Promise<void> {
  await docker("default", ["desktop", "stop"], { timeoutMs: 180_000, signal });
}

/** Closes Docker Desktop's window as its own X does. The engine and the containers go on. */
export async function closeDesktopWindow(): Promise<boolean> {
  const { windows } = processes();
  if (!windows.length) return false;
  const child = Bun.spawn(["powershell", "-NoProfile", "-NonInteractive", "-Command", `$n=0; foreach($p in Get-Process -Id ${windows.join(",")} -ErrorAction SilentlyContinue){ if($p.MainWindowHandle -ne 0 -and $p.CloseMainWindow()){ $n++ } }; $n`], { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true });
  return Number((await new Response(child.stdout).text()).trim()) > 0;
}
