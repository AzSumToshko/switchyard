// Screenshots Switchyard takes itself for a report, when the work changed something people can see
// and the agent took none. It finds an address to photograph (the deployed site, a server still
// running, the project's preview page, the project's own dev server started for the purpose, or a
// plain index.html), photographs it at a desktop and a phone size, and says plainly why when it
// could not. It has a time limit of its own, never holds the report up beyond it, and stops any
// server it started, whatever happens.
import { readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ReportLink } from "./reportkit";
import { canCapturePages, capturePage, IMAGE_TYPES } from "./shots";
import type { BrowserService } from "./toolbox/browser";
import type { Caller } from "./toolbox/outputs";
import type { ServeService } from "./toolbox/serve";
import { copyFileSync, existsSync } from "./files";

/** The whole job's time limit: finding an address, starting a server and taking the pictures. */
export const SHOTS_TIMEOUT_MS = 90_000;
const SERVER_TIMEOUT_S = 45;
const MAX_SHOT_BYTES = 12 * 1024 * 1024;

export interface Shot {
  /** The picture, wherever the camera left it; it is copied into the report. */
  file: string;
  caption: string;
}

/** Takes pictures of an address at a desktop and a phone size. Throws when the page cannot be opened. */
export interface Camera {
  /** `folder` is the project's: a page on disk is opened only from inside it. */
  shoot(url: string, key: string, folder?: string): Promise<Shot[]>;
}

/** What the screenshots need from the daemon: its browser, and its way of starting servers. Both optional. */
export interface ShotTools {
  camera?: Camera;
  serve?: Pick<ServeService, "start" | "stopFor" | "list">;
}

export interface ShotInput {
  /** The report's id; servers and browsers it starts are named after it. */
  id: string;
  /** The task's id, when it is one: servers it left running can be photographed. */
  taskId?: string;
  links: ReportLink[];
  /** The project's preview page as an address, when one is set. */
  preview?: string;
  /** The folder the work is in. */
  cwd: string;
  /** The files it changed, relative to `cwd`. */
  files: string[];
  /**
   * Whether the project's own dev server may be started: its script is the repository's code, so
   * only where the task could run code unasked anyway, or in a project registered in Switchyard.
   */
  mayStartServer?: boolean;
}

export interface ShotResult {
  images: { file: string; caption: string; size: number }[];
  /** In plain words: what was photographed, or why nothing was. */
  note: string;
  url?: string;
}

/** Pictures through the Edge or Chrome on this computer, run headless once per size. Used where the toolbox's browser is not at hand. */
export const plainCamera: Camera = {
  async shoot(url, key) {
    if (!canCapturePages()) throw new Error("no Edge or Chrome was found to take screenshots with");
    const out: Shot[] = [];
    const base = join(process.env.TEMP ?? process.env.TMPDIR ?? ".", `switchyard-${key}`);
    for (const [size, name, caption] of [["1280,800", "desktop", "Desktop, 1280 px wide"], ["390,844", "phone", "Phone, 390 px wide"]] as const) {
      const file = `${base}-${name}.png`;
      if (await capturePage(url, file, size)) out.push({ file, caption });
    }
    if (!out.length) throw new Error("the browser could not open the page");
    return out;
  },
};

/** Pictures through the toolbox's own browser, with a phone's screen size and touch, in a browser context of its own that is closed afterwards. */
export function toolboxCamera(browser: Pick<BrowserService, "open" | "screenshot" | "close">): Camera {
  return {
    async shoot(url, key, folder) {
      const caller: Caller = { key, label: "Report screenshots", roots: folder ? [folder] : [], cwd: folder, client: "switchyard" };
      try {
        const opened = await browser.open(caller, { url, wait: "idle", timeout_seconds: 30, snapshot: false });
        if (/^Could not open/m.test(opened.text)) throw new Error(opened.text.split("\n")[0]);
        const result = await browser.screenshot(caller, { viewports: ["desktop", "phone"], inline: false, attach: false, caption: "page" });
        if (result.isError) throw new Error(result.text);
        return (result.images ?? []).map((image, index) => ({ file: image.path, caption: index === 0 ? "Desktop, 1280 px wide" : "Phone, 390 px wide" }));
      } finally {
        await browser.close(key, true).catch(() => false);
      }
    },
  };
}

/** Does something answer at this address right now? */
async function answers(url: string): Promise<boolean> {
  if (url.startsWith("file:")) return true;
  return fetch(url, { signal: AbortSignal.timeout(2500), redirect: "manual" }).then(() => true, () => false);
}

const WEB_DEPENDENCY = /^(?:react|react-dom|vue|svelte|@sveltejs\/kit|next|nuxt|vite|astro|solid-js|preact|lit|@angular\/core|@remix-run\/\w+|gatsby|@11ty\/eleventy|parcel|webpack-dev-server|expo|hono|express|fastify|elysia)$/;
const WEB_SCRIPT = /\b(?:vite|next|nuxt|astro|svelte-kit|remix|react-scripts|webpack(?:-dev-server)?\s+serve|webpack\s+serve|parcel|eleventy|gatsby|ng\s+serve|vue-cli-service\s+serve|serve|http-server|live-server|bun\b[^\n]*(?:--hot|serve|server)|node\b[^\n]*server|expo\s+start\s+--web)\b/i;
const PORT_FLAG = /\b(?:vite|astro|next|nuxt|svelte-kit|remix|ng\s+serve)\b/i;

/** The command that starts the project's dev server, when it has one that serves a web page and can run as it is. */
export function devCommand(cwd: string): { command?: string; why?: string } {
  const path = join(cwd, "package.json");
  if (!existsSync(path)) return { why: "the project has no package.json with a dev script" };
  let pkg: any;
  try {
    pkg = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { why: "its package.json could not be read" };
  }
  const scripts: Record<string, string> = pkg?.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
  const deps = Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies });
  const web = deps.some((name) => WEB_DEPENDENCY.test(name));
  const name = ["dev", "start", "serve", "preview"].find((candidate) => typeof scripts[candidate] === "string" && (WEB_SCRIPT.test(scripts[candidate]!) || web));
  if (!name) return { why: "its package.json has no dev script that serves a page" };
  if (deps.length && !existsSync(join(cwd, "node_modules"))) return { why: "its dependencies are not installed (no node_modules), so its dev server cannot start" };
  const manager = existsSync(join(cwd, "bun.lock")) || existsSync(join(cwd, "bun.lockb")) ? "bun" : existsSync(join(cwd, "pnpm-lock.yaml")) ? "pnpm" : existsSync(join(cwd, "yarn.lock")) ? "yarn" : "npm";
  // Most dev servers ignore PORT and pick their own; the common ones are told which port to take.
  const port = PORT_FLAG.test(scripts[name]!) ? (manager === "npm" ? " -- --port {port}" : " --port {port}") : "";
  return { command: `${manager} run ${name}${port}` };
}

/** A page that opens straight from disk: one the work changed, or the project's index.html. */
export function staticPage(cwd: string, files: string[]): string | undefined {
  const changed = files.find((file) => /\.html?$/i.test(file) && existsSync(join(cwd, file)));
  const candidates = [changed, "index.html", "public/index.html", "dist/index.html", "build/index.html", "docs/index.html"].filter((file): file is string => Boolean(file));
  const found = candidates.find((file) => existsSync(join(cwd, file)));
  return found ? pathToFileURL(join(cwd, found)).href : undefined;
}

/** Runs `work` with a time limit; on the limit, gives up waiting (the work itself is told through `abandoned`). */
function limited<T>(ms: number, work: (abandoned: () => boolean) => Promise<T>): Promise<T | "timeout"> {
  let over = false;
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([work(() => over), new Promise<"timeout">((done) => (timer = setTimeout(() => { over = true; done("timeout"); }, ms)))]).finally(() => clearTimeout(timer));
}

/**
 * Photographs the work for its report, into `folder` (the report's pictures folder). Never throws:
 * whatever goes wrong is said in the note. Servers it starts are stopped before it returns, or, if
 * the time limit comes first, the moment they are no longer waited for.
 */
export async function autoShots(input: ShotInput, folder: string, tools: ShotTools = {}, timeoutMs = SHOTS_TIMEOUT_MS): Promise<ShotResult> {
  const camera = tools.camera ?? plainCamera;
  const key = `report-${input.id}`;
  const tried: string[] = [];
  const result: ShotResult = { images: [], note: "" };
  const keep = (shots: Shot[], url: string, what: string) => {
    shots.forEach((shot, index) => {
      if (!existsSync(shot.file)) return;
      const size = statSync(shot.file).size;
      const ext = extname(shot.file).toLowerCase();
      if (!size || size > MAX_SHOT_BYTES || !IMAGE_TYPES[ext]) return;
      const name = `auto-${index === 0 ? "desktop" : index === 1 ? "phone" : index}${ext}`;
      copyFileSync(shot.file, join(folder, name));
      result.images.push({ file: name, caption: `${what}: ${shot.caption}`, size });
    });
    result.url = url;
  };
  const attempt = async (url: string, what: string): Promise<boolean> => {
    try {
      const shots = await camera.shoot(url, key, input.cwd);
      keep(shots, url, what);
      if (result.images.length) result.note = `Switchyard took these itself after the work ended, from ${url}.`;
      return result.images.length > 0;
    } catch (err) {
      tried.push(`${url} could not be photographed (${String((err as Error).message ?? err).split("\n")[0]!.slice(0, 160)})`);
      return false;
    }
  };
  const outcome = await limited(timeoutMs, async (abandoned) => {
    // 1. What it deployed: the live site.
    for (const link of input.links.filter((l) => l.kind === "live").slice(0, 2)) {
      if (abandoned()) return;
      if (await attempt(link.url, "The deployed site")) return;
    }
    // 2. A server the task itself left running, or one it printed that still answers.
    const running = tools.serve && input.taskId ? tools.serve.list().filter((entry) => entry.taskId === input.taskId && entry.state === "running").map((entry) => entry.url) : [];
    for (const url of [...running, ...input.links.filter((l) => l.kind === "preview").map((l) => l.url)].slice(0, 3)) {
      if (abandoned()) return;
      if (!(await answers(url))) {
        tried.push(`${url} no longer answers`);
        continue;
      }
      if (await attempt(url, "Its server")) return;
    }
    // 3. The project's preview page, as set in its settings.
    if (input.preview && !abandoned()) {
      if (await answers(input.preview)) {
        if (await attempt(input.preview, "The preview page")) return;
      } else tried.push(`the preview page ${input.preview} does not answer`);
    }
    // 4. The project's own dev server, started for this and stopped again.
    const dev = existsSync(input.cwd) ? devCommand(input.cwd) : { why: "its folder no longer exists" };
    if (dev.command && !input.mayStartServer) tried.push(`its dev server (${dev.command}) is not started in a folder that is not a registered project`);
    else if (dev.command && tools.serve && !abandoned()) {
      const caller: Caller = { key, label: "Report screenshots", taskId: undefined, cwd: input.cwd, roots: [input.cwd], client: "switchyard" };
      try {
        const started = await tools.serve.start(caller, { command: dev.command, cwd: input.cwd, timeout_seconds: SERVER_TIMEOUT_S });
        const entry = tools.serve.list().find((one) => one.owner === key && one.state === "running");
        if (entry && !abandoned()) {
          if (await attempt(entry.url, "Its dev server")) return;
        } else tried.push(`its dev server (${dev.command}) did not come up: ${started.text.split("\n")[0]!.slice(0, 160)}`);
      } catch (err) {
        tried.push(`its dev server (${dev.command}) could not start: ${String((err as Error).message).split("\n")[0]!.slice(0, 160)}`);
      } finally {
        await tools.serve.stopFor(key, true).catch(() => 0);
      }
    } else if (dev.why) tried.push(dev.why);
    else if (dev.command && !tools.serve) tried.push(`its dev server (${dev.command}) can only be started by the running service`);
    // 5. A page that opens from disk.
    const page = existsSync(input.cwd) ? staticPage(input.cwd, input.files) : undefined;
    if (page && !abandoned()) {
      if (await attempt(page, "The page")) return;
    }
  });
  if (outcome === "timeout") {
    await tools.serve?.stopFor(key, true).catch(() => 0);
    if (!result.images.length) result.note = `No screenshot: it took longer than ${Math.round(timeoutMs / 1000)} seconds${tried.length ? ` (${tried.join("; ")})` : ""}.`;
  }
  if (!result.images.length && !result.note) {
    result.note = tried.length ? `No screenshot could be taken: ${tried.join("; ")}.` : "No screenshot: no deployed link, running server, dev script or page to open was found.";
  }
  return result;
}
