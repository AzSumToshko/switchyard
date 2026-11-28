// Before/after screenshots of a project's preview page, taken with the Edge or Chrome already on the machine.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { HOME } from "./config";

export const SHOTS_DIR = join(HOME, "shots");
const CAPTURE_TIMEOUT_MS = 40_000;

function findBrowser(): string | undefined {
  const roots = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean) as string[];
  const candidates = roots.flatMap((root) => [join(root, "Microsoft", "Edge", "Application", "msedge.exe"), join(root, "Google", "Chrome", "Application", "chrome.exe")]);
  return candidates.find((path) => existsSync(path)) ?? Bun.which("msedge") ?? Bun.which("chrome") ?? Bun.which("chromium") ?? undefined;
}

export const shotPath = (taskId: string, which: "before" | "after") => join(SHOTS_DIR, `${taskId}-${which}.png`);

/**
 * Captures `preview` (a URL, or a path to an HTML file relative to `cwd`) into the task's
 * before or after image. Returns false when it could not be captured; that never fails a task.
 */
export async function capture(taskId: string, which: "before" | "after", preview: string, cwd: string): Promise<boolean> {
  const browser = findBrowser();
  if (!browser || !preview) return false;
  const target = /^https?:\/\//i.test(preview) ? preview : pathToFileURL(join(cwd, preview)).href;
  if (!existsSync(SHOTS_DIR)) mkdirSync(SHOTS_DIR, { recursive: true });
  const out = shotPath(taskId, which);
  try {
    const child = Bun.spawn(
      [browser, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--window-size=1280,800", `--user-data-dir=${join(SHOTS_DIR, ".profile")}`, `--screenshot=${out}`, target],
      { stdout: "ignore", stderr: "ignore", stdin: "ignore", windowsHide: true },
    );
    const timer = setTimeout(() => child.kill(), CAPTURE_TIMEOUT_MS);
    await child.exited;
    clearTimeout(timer);
    return existsSync(out);
  } catch {
    return false;
  }
}
