// Builds the interface.
//   bun ui/build.ts            both targets, minified
//   bun ui/build.ts --dev      unminified, with source maps (what the dev servers use)
//
// Two targets come out of the one codebase in ui/src:
//   ui/dist/desktop/   the desktop app's windows (index, popup, gauge, terminal). Tauri embeds
//                      this folder in the app (app/tauri.conf.json, frontendDist).
//   ui/dist/phone/index.html   the phone page as ONE file, scripts and styles inside it. The
//                      daemon carries it as text (src/remote.ts) and allows exactly these scripts
//                      to run by their hash, so nothing injected into the page can.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const root = import.meta.dir;
const dist = join(root, "dist");

export interface BuildOptions {
  dev?: boolean;
  /** Where to write instead of ui/dist, for a build that must not disturb the usual one. */
  out?: string;
}

async function bundle(entrypoints: string[], outdir: string, dev: boolean): Promise<void> {
  rmSync(outdir, { recursive: true, force: true });
  const result = await Bun.build({
    entrypoints,
    outdir,
    target: "browser",
    minify: !dev,
    sourcemap: dev ? "inline" : "none",
    define: { "process.env.NODE_ENV": JSON.stringify(dev ? "development" : "production") },
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error("The interface did not build.");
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

export async function build(options: BuildOptions = {}): Promise<{ desktop: string; phone: string }> {
  const dev = options.dev === true;
  const out = options.out ?? dist;
  const desktop = join(out, "desktop");
  const pages = readdirSync(join(root, "desktop")).filter((name) => name.endsWith(".html")).map((name) => join(root, "desktop", name));
  await bundle(pages, desktop, dev);
  // Files the pages name by address (pictures drawn through CSS, the window icon) are copied as they are.
  if (existsSync(join(root, "public"))) cpSync(join(root, "public"), desktop, { recursive: true });

  const staging = join(out, ".phone");
  await bundle([join(root, "phone", "index.html")], staging, dev);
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
