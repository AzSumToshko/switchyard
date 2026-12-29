// Builds the interface.
//   bun ui/build.ts            both targets, minified
//   bun ui/build.ts --dev      unminified, with source maps (what the dev servers use)
//
// Two targets come out of the one codebase in ui/src:
//   ui/dist/desktop/   the desktop app's windows (index, popup, gauge, terminal, jarvis, display). Tauri embeds
//                      this folder in the app (app/tauri.conf.json, frontendDist).
//   ui/dist/phone/index.html   the phone page as ONE file, scripts and styles inside it. The
//                      daemon carries it as text (src/remote.ts) and allows exactly these scripts
//                      to run by their hash, so nothing injected into the page can.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const root = import.meta.dir;
const dist = join(root, "dist");

export interface BuildOptions {
  dev?: boolean;
  /** Where to write instead of ui/dist, for a build that must not disturb the usual one. */
  out?: string;
}

/**
 * `split` puts what is imported with import() in files of its own, fetched when first used (the
 * desktop windows: the editor and the memory's map are loaded with their pages). The phone page
 * must stay one file, so it is built without.
 */
async function bundle(entrypoints: string[], outdir: string, dev: boolean, split = false): Promise<void> {
  const result = await Bun.build({
    entrypoints,
    outdir,
    target: "browser",
    splitting: split,
    minify: !dev,
    sourcemap: dev ? "inline" : "none",
    define: { "process.env.NODE_ENV": JSON.stringify(dev ? "development" : "production") },
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error("The interface did not build.");
  }
  for (const page of entrypoints) {
    // A page linked to a script that is not its own opens as an empty window or as another one, and
    // nothing else says so. Each page's script names it: document.body.dataset.page = "<name>".
    const name = basename(page);
    const own = basename(dirname(page)) === "phone" ? "phone" : basename(page, ".html");
    const script = readFileSync(join(outdir, name), "utf8").match(/<script\b[^>]*\bsrc="([^"]+)"/)?.[1];
    if (!script || !new RegExp(`\\.dataset\\.page\\s*=\\s*["'\`]${own}["'\`]`).test(readFileSync(join(outdir, script), "utf8"))) throw new Error(`The build gave ${name} a script that is not its own (one with document.body.dataset.page = "${own}").`);
  }
}

/** Puts every script and stylesheet a built page refers to inside the page itself. */
function inline(dir: string): string {
  const page = readFileSync(join(dir, "index.html"), "utf8");
  // The tags are swapped for the files in one pass over the page as it was built, so text inside
  // an inlined script that happens to look like a tag is left alone.
  const html = page.replace(/<link\b[^>]*\brel="stylesheet"[^>]*>|<script\b[^>]*\bsrc="[^"]+"[^>]*><\/script>/g, (tag) => {
    const file = tag.match(/\b(?:href|src)="([^"]+)"/)?.[1];
    if (!file) throw new Error(`The phone page has a tag that names no file: ${tag}`);
    const text = readFileSync(join(dir, file), "utf8");
    // A literal "</script" or "</style" inside the text would end the element early.
    return tag.startsWith("<link") ? `<style>${text.replace(/<\/style/gi, "<\\/style")}</style>` : `<script type="module">${text.replace(/<\/script/gi, "<\\/script")}</script>`;
  });
  // Anything else the build wrote beside the page (a picture imported from a script) would be missing on the phone.
  const others = readdirSync(dir).filter((name) => !/\.(html|js|css)$/.test(name));
  if (others.length) throw new Error(`The phone page must be one file, but its build also wrote: ${others.join(", ")}. Inline it (a data: address) instead of importing it as a file.`);
  return html;
}

/**
 * The grammars copied from npm packages: the file a language asks for, and the package it is in.
 * tools/notices.ts lists these packages too, since their files ship with the app.
 */
export const GRAMMAR_PACKAGES: Record<string, string> = {
  "tree-sitter-bash": "tree-sitter-bash", "tree-sitter-c": "tree-sitter-c", "tree-sitter-cpp": "tree-sitter-cpp", "tree-sitter-css": "tree-sitter-css",
  "tree-sitter-go": "tree-sitter-go", "tree-sitter-html": "tree-sitter-html", "tree-sitter-javascript": "tree-sitter-javascript", "tree-sitter-jsdoc": "tree-sitter-jsdoc",
  "tree-sitter-json": "tree-sitter-json", "tree-sitter-python": "tree-sitter-python", "tree-sitter-regex": "tree-sitter-regex", "tree-sitter-rust": "tree-sitter-rust",
  "tree-sitter-tsx": "tree-sitter-typescript", "tree-sitter-typescript": "tree-sitter-typescript", "tree-sitter-yaml": "@tree-sitter-grammars/tree-sitter-yaml",
};

/** The pages the interface is built from: the desktop windows, then the phone's page. */
export function pageEntrypoints(): { desktop: string[]; phone: string } {
  return {
    desktop: readdirSync(join(root, "desktop")).filter((name) => name.endsWith(".html")).map((name) => join(root, "desktop", name)),
    phone: join(root, "phone", "index.html"),
  };
}

/**
 * What the editor loads by address while it runs: the grammars (tree-sitter parsers compiled to
 * WebAssembly, from the npm packages in ui/package.json and from ui/zed/grammars), tree-sitter's
 * own runtime, and Zed's file icons. Each grammar is named by the file a language asks for
 * (ui/zed/index.ts, `wasm`).
 */
function copyEditorFiles(desktop: string): void {
  const modules = [join(root, "node_modules"), join(root, "..", "node_modules")];
  const find = (path: string): string => {
    const found = modules.map((dir) => join(dir, path)).find((candidate) => existsSync(candidate));
    if (!found) throw new Error(`The editor needs ${path}, which is not installed. Run bun install.`);
    return found;
  };
  const grammars = join(desktop, "grammars");
  mkdirSync(grammars, { recursive: true });
  cpSync(find("web-tree-sitter/web-tree-sitter.wasm"), join(grammars, "web-tree-sitter.wasm"));
  for (const [grammar, pkg] of Object.entries(GRAMMAR_PACKAGES)) cpSync(find(`${pkg}/${grammar}.wasm`), join(grammars, `${grammar}.wasm`));
  for (const name of readdirSync(join(root, "zed", "grammars"))) if (name.endsWith(".wasm")) cpSync(join(root, "zed", "grammars", name), join(grammars, name));
  cpSync(join(root, "zed", "icons", "file_icons"), join(desktop, "file-icons"), { recursive: true });
}

export async function build(options: BuildOptions = {}): Promise<{ desktop: string; phone: string }> {
  const dev = options.dev === true;
  const out = options.out ?? dist;
  const desktop = join(out, "desktop");
  const pages = pageEntrypoints();
  // Two builds into one folder, whose files are named after what is in them. Bun (1.3.11) mixes up
  // which script belongs to which page when six or more pages are split in one build. The small
  // windows share their code with each other, and the main window's is its own.
  const main = pages.desktop.filter((page) => basename(page) === "index.html");
  rmSync(desktop, { recursive: true, force: true });
  await bundle(main, desktop, dev, true);
  await bundle(pages.desktop.filter((page) => !main.includes(page)), desktop, dev, true);
  // Files the pages name by address (pictures drawn through CSS, the window icon) are copied as they are.
  if (existsSync(join(root, "public"))) cpSync(join(root, "public"), desktop, { recursive: true });
  copyEditorFiles(desktop);

  const staging = join(out, ".phone");
  rmSync(staging, { recursive: true, force: true });
  await bundle([pages.phone], staging, dev);
  const phone = join(out, "phone", "index.html");
  mkdirSync(join(out, "phone"), { recursive: true });
  writeFileSync(phone, inline(staging));
  rmSync(staging, { recursive: true, force: true });
  return { desktop, phone };
}

if (import.meta.main) {
  const started = performance.now();
  const { desktop, phone } = await build({ dev: process.argv.includes("--dev") });
  const kb = (path: string) => `${Math.round(readFileSync(path).length / 1024)} KB`;
  const scripts = readdirSync(desktop).filter((name) => name.endsWith(".js"));
  console.log(`${desktop} (${scripts.map((name) => `${basename(name)} ${kb(join(desktop, name))}`).join(", ")})`);
  console.log(`${phone} (${kb(phone)})`);
  console.log(`built in ${Math.round(performance.now() - started)} ms`);
}
