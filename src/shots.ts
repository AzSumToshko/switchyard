// Pictures of the work: before/after screenshots of a project's preview page, images an agent
// attaches to its task, and on request a picture of this computer's screen.
//
// Pages are captured with the Edge or Chrome already on the machine, headless. The screen is
// captured through PowerShell and .NET, which every Windows has.
import { mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { HOME } from "./config";
import { canonical, remotePath } from "./gitops";
import { guard, release } from "./procguard";
import { copyFileSync, existsSync, rmSync, which as findProgram } from "./files";
import { APART_FLAGS, offFeatures } from "./toolbox/browser-flags";

export const SHOTS_DIR = join(HOME, "shots");
const CAPTURE_TIMEOUT_MS = 40_000;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
export const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

function findBrowser(): string | undefined {
  const roots = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean) as string[];
  const candidates = roots.flatMap((root) => [join(root, "Microsoft", "Edge", "Application", "msedge.exe"), join(root, "Google", "Chrome", "Application", "chrome.exe")]);
  return candidates.find((path) => existsSync(path)) ?? findProgram("msedge") ?? findProgram("chrome") ?? findProgram("chromium") ?? undefined;
}

/** True when pages can be captured on this computer. */
export const canCapturePages = () => Boolean(findBrowser());

export const shotPath = (taskId: string, which: "before" | "after") => join(SHOTS_DIR, `${taskId}-${which}.png`);

/** Where a task's attached images are kept. They outlive the task's isolated copy. */
export const imageDir = (taskId: string) => join(SHOTS_DIR, taskId.replace(/[^\w]/g, ""));

/** Turns a preview setting (a URL, or a path to an HTML file relative to `cwd`) into an address. */
export function previewTarget(preview: string, cwd: string): string {
  return /^https?:\/\//i.test(preview) ? preview : pathToFileURL(join(cwd, preview)).href;
}

/** Captures `url` into `out` as a PNG. Returns false when it could not; that never fails a task. */
export async function capturePage(url: string, out: string, size = "1280,800"): Promise<boolean> {
  const browser = findBrowser();
  if (!browser || !url) return false;
  if (!existsSync(SHOTS_DIR)) mkdirSync(SHOTS_DIR, { recursive: true });
  rmSync(out, { force: true });
  try {
    const child = Bun.spawn(
      // Its own profile, not signed in to the user's Windows account and not synced (browser-flags.ts).
      [browser, "--headless=new", "--disable-gpu", "--hide-scrollbars", ...APART_FLAGS, offFeatures(), `--window-size=${size}`, `--user-data-dir=${join(SHOTS_DIR, ".profile")}`, `--screenshot=${out}`, url],
      { stdout: "ignore", stderr: "ignore", stdin: "ignore", windowsHide: true },
    );
    guard(child.pid, "page capture");
    const timer = setTimeout(() => child.kill(), CAPTURE_TIMEOUT_MS);
    await child.exited;
    clearTimeout(timer);
    release(child.pid);
    return existsSync(out);
  } catch {
    return false;
  }
}

/**
 * Captures `preview` (a URL, or a path to an HTML file relative to `cwd`) into the task's
 * before or after image. Returns false when it could not be captured; that never fails a task.
 */
export function capture(taskId: string, which: "before" | "after", preview: string, cwd: string): Promise<boolean> {
  return capturePage(previewTarget(preview, cwd), shotPath(taskId, which));
}

/**
 * Captures every screen of this computer into one JPEG. Works only while someone is signed in at
 * the computer and the screen is not locked; a locked screen comes out black.
 */
export async function captureScreen(out: string): Promise<boolean> {
  if (process.platform !== "win32") return false;
  if (!existsSync(SHOTS_DIR)) mkdirSync(SHOTS_DIR, { recursive: true });
  rmSync(out, { force: true });
  // The path goes in through the environment, never into the script text.
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms, System.Drawing",
    "$b = [System.Windows.Forms.SystemInformation]::VirtualScreen",
    "$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height",
    "$g = [System.Drawing.Graphics]::FromImage($bmp)",
    "$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)",
    "$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }",
    "$params = New-Object System.Drawing.Imaging.EncoderParameters 1",
    "$params.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), 80L",
    "$bmp.Save($env:SWITCHYARD_SHOT, $codec, $params)",
    "$g.Dispose(); $bmp.Dispose()",
  ].join("; ");
  try {
    const child = Bun.spawn(["powershell", "-NoProfile", "-NonInteractive", "-STA", "-Command", script], {
      stdout: "ignore", stderr: "ignore", stdin: "ignore", windowsHide: true, env: { ...process.env, SWITCHYARD_SHOT: out },
    });
    guard(child.pid, "screen capture");
    const timer = setTimeout(() => child.kill(), 20_000);
    await child.exited;
    clearTimeout(timer);
    release(child.pid);
    return existsSync(out) && statSync(out).size > 0;
  } catch {
    return false;
  }
}

/** Removes screen captures older than an hour; they are only ever looked at right away. */
export function pruneScreens(): void {
  try {
    for (const name of readdirSync(SHOTS_DIR)) {
      if (!name.startsWith("screen-")) continue;
      const path = join(SHOTS_DIR, name);
      if (Date.now() - statSync(path).mtimeMs > 3_600_000) rmSync(path, { force: true });
    }
  } catch {
    // nothing to prune
  }
}

/** Is `file` inside `folder`? Both are resolved first, so ".." cannot climb out. */
export function inside(file: string, folder: string): boolean {
  // Where the path really leads: a link or junction inside the folder that points out of it does not
  // count as inside. A file that is not there yet is placed by its folder, which is followed, so a
  // short 8.3 name (RUNNER~1) and the long one (runneradmin) are the same folder. A path on another
  // computer is inside nothing here, and is never looked at to find out (remotePath).
  if (remotePath(file) || remotePath(folder)) return false;
  const a = canonical(file).toLowerCase();
  const b = canonical(folder).toLowerCase().replace(/[\\/]+$/, "");
  return a === b || a.startsWith(`${b}\\`) || a.startsWith(`${b}/`);
}

/**
 * Copies an image into the task's attachments and returns its file name. Only image files, of a
 * sensible size, from inside one of `allowed` folders: an agent cannot use this to read anything else.
 */
export function keepImage(taskId: string, source: string, allowed: string[], name: string): string {
  const type = IMAGE_TYPES[extname(source).toLowerCase()];
  if (!type) throw new Error("Only PNG, JPEG, GIF and WebP images can be attached.");
  if (!allowed.some((folder) => inside(source, folder))) throw new Error("The image has to be inside the task's folder.");
  if (!existsSync(source)) throw new Error(`There is no file at ${source}.`);
  const size = statSync(source).size;
  if (!size || size > MAX_IMAGE_BYTES) throw new Error("The image is empty or larger than 12 MB.");
  const dir = imageDir(taskId);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const file = `${name}${extname(source).toLowerCase()}`;
  copyFileSync(source, join(dir, file));
  return file;
}
